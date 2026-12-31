package handlers

import (
	"database/sql"
	"errors"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
)

// A Luna entry (table lunas) is the account-owned record for one Luna. The
// device token row identifies the hardware token, luna_ids rows are its offsite
// identities over time, and the entry groups them: it keeps the account link,
// the display name and address mirror, and the setup progress for that Luna.
// Billing fields live on the entry: each Luna has its own Stripe customer,
// subscription, credit and retention state, and the account row carries only
// sign-in and ownership.

// ensureLunaEntryTx returns the entry for a device on an account, creating it
// when this account has none yet. It never detaches or creates over another
// account's entry: when the device currently points at a foreign entry it
// returns "" and callers treat the device as entry-less. Resolution order:
//   - the entry currently pointing at the device, when it is this account's;
//   - the entry an existing offsite identity of this device on this account
//     already belongs to (an unlinked Luna being paired again);
//   - a fresh entry copying the device's current name and address.
func ensureLunaEntryTx(exec storageQueryExec, accountID, deviceID string, now int64) (string, error) {
	return ensureLunaEntryModeTx(exec, accountID, deviceID, now, false)
}

// ensureLunaEntryForMoveTx is ensureLunaEntryTx for the one legitimate move:
// a device pairing to a new account under the device lock. The entry it
// leaves behind on the old account keeps its billing, and its unstamped
// legacy identities are stamped onto it first, so they stay attributed to
// that entry (metered, purgeable) after the device pointer moves away.
func ensureLunaEntryForMoveTx(exec storageQueryExec, accountID, deviceID string, now int64) (string, error) {
	return ensureLunaEntryModeTx(exec, accountID, deviceID, now, true)
}

func ensureLunaEntryModeTx(exec storageQueryExec, accountID, deviceID string, now int64, detachForeign bool) (string, error) {
	var entryID, entryAccount string
	err := exec.QueryRow(`SELECT id, account_id FROM lunas WHERE device_id = ?`, deviceID).
		Scan(&entryID, &entryAccount)
	if err == nil {
		if entryAccount == accountID {
			return entryID, nil
		}
		if !detachForeign {
			return "", nil
		}
		if _, err := exec.Exec(`UPDATE luna_ids SET entry_id = ?
WHERE account_id = ? AND device_id = ? AND (entry_id IS NULL OR entry_id = '')`,
			entryID, entryAccount, deviceID); err != nil {
			return "", err
		}
		if _, err := exec.Exec(`UPDATE lunas SET device_id = NULL, subdomain = NULL, updated_at = ?
WHERE id = ?`, now, entryID); err != nil {
			return "", err
		}
		entryID = ""
	} else if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}

	if entryID == "" {
		err = exec.QueryRow(`SELECT entry_id FROM luna_ids
WHERE account_id = ? AND device_id = ? AND entry_id IS NOT NULL AND entry_id <> ''
ORDER BY created_at DESC, luna_id DESC LIMIT 1`, accountID, deviceID).Scan(&entryID)
		if err == nil && entryID != "" {
			if _, err := exec.Exec(`UPDATE lunas SET device_id = ?, updated_at = ?
WHERE id = ? AND account_id = ?`, deviceID, now, entryID, accountID); err != nil {
				return "", err
			}
			return entryID, nil
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return "", err
		}
		entryID = ""
	}

	entryID = security.NewID("luna")
	var name, subdomain sql.NullString
	if err := exec.QueryRow(`SELECT name, subdomain FROM devices WHERE id = ?`, deviceID).
		Scan(&name, &subdomain); err != nil {
		return "", err
	}
	// The subdomain column is unique, so no address stays a real NULL, never ''.
	var subdomainArg any
	if subdomain.Valid && subdomain.String != "" {
		subdomainArg = subdomain.String
	}
	if _, err := exec.Exec(`INSERT INTO lunas (id, account_id, device_id, name, subdomain, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?)`, entryID, accountID, deviceID,
		nullStringValue(name), subdomainArg, now, now); err != nil {
		return "", err
	}
	return entryID, nil
}

func nullStringValue(v sql.NullString) string {
	if v.Valid {
		return v.String
	}
	return ""
}

// entryIDForDeviceRead resolves a device's entry id for response maps,
// returning "" when there is none or the read fails. Read-only.
func entryIDForDeviceRead(db *database.DB, accountID, deviceID string) string {
	entryID, err := lunaEntryIDForDeviceTx(db, accountID, deviceID)
	if err != nil {
		return ""
	}
	return entryID
}

// lunaEntryIDForDeviceTx reads the entry currently pointing at a device on an
// account without creating one. Empty when the device has no entry yet.
func lunaEntryIDForDeviceTx(exec storageQueryExec, accountID, deviceID string) (string, error) {
	var entryID string
	err := exec.QueryRow(`SELECT id FROM lunas WHERE device_id = ? AND account_id = ?`,
		deviceID, accountID).Scan(&entryID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return entryID, err
}

// mirrorLunaEntryNameTx copies a device's display name and address onto its
// current entry. The devices row stays the operative source until the address
// and tunnel fields move onto the entry; this keeps the entry from drifting.
func mirrorLunaEntryNameTx(exec storageQueryExec, deviceID string, now int64) error {
	_, err := exec.Exec(`UPDATE lunas SET
  name = COALESCE((SELECT name FROM devices WHERE id = ?), name),
  subdomain = (SELECT subdomain FROM devices WHERE id = ?),
  updated_at = ?
WHERE device_id = ?`, deviceID, deviceID, now, deviceID)
	return err
}

// clearLunaEntryAddressTx drops the address mirror when a device leaves an
// account or loses its address, freeing the name for reuse. The entry itself
// stays, with its name and setup progress, as a past Luna.
func clearLunaEntryAddressTx(exec storageQueryExec, deviceID string, now int64) error {
	_, err := exec.Exec(`UPDATE lunas SET subdomain = NULL, updated_at = ?
WHERE device_id = ?`, now, deviceID)
	return err
}

// countActiveLunasTx counts an account's linked Lunas (bound or pairing),
// excluding one device. Devices without an entry yet (rows written before
// entries existed) still count, so the cap cannot be bypassed by a missing
// entry row.
func countActiveLunasTx(exec storageQueryExec, accountID, excludeDeviceID string) (int, error) {
	var other int
	err := exec.QueryRow(`SELECT COUNT(*) FROM devices
WHERE account_id = ? AND id != ? AND state IN ('bound', 'pairing')`,
		accountID, excludeDeviceID).Scan(&other)
	return other, err
}

// setLunaEntryOnboardingTx writes setup progress on the device's entry. It
// never creates an entry: progress handlers that know the device ensure one
// first. An empty path keeps the stored path, matching the account mirror.
func setLunaEntryOnboardingTx(exec storageQueryExec, entryID, path, step string, now int64) error {
	if entryID == "" {
		return nil
	}
	_, err := exec.Exec(`UPDATE lunas SET
  onboarding_path = CASE WHEN ? <> '' THEN ? ELSE onboarding_path END,
  onboarding_step = ?,
  updated_at = ?
WHERE id = ?`, path, path, step, now, entryID)
	return err
}

// lunaEntryOnboardingTx reads setup progress from an entry by id.
func lunaEntryOnboardingTx(exec storageQueryExec, entryID string) (path, step string, found bool, err error) {
	err = exec.QueryRow(`SELECT COALESCE(onboarding_path, ''), COALESCE(onboarding_step, '')
FROM lunas WHERE id = ?`, entryID).Scan(&path, &step)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", false, nil
	}
	return path, step, err == nil, err
}

// lunaEntryDeviceAllows reports whether an identity's entry is the presenting
// device's current entry. Identities recorded before entries existed (empty
// entry id) fall back to the device check in luna_ids itself.
func lunaEntryDeviceAllows(exec storageQueryExec, entryID, deviceID string) (bool, error) {
	if entryID == "" {
		return true, nil
	}
	var bound sql.NullString
	err := exec.QueryRow(`SELECT device_id FROM lunas WHERE id = ?`, entryID).Scan(&bound)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return bound.Valid && bound.String == deviceID, nil
}

// lunaEntry is one Luna entry row with its billing state. It is the billing
// source of truth for that Luna.
type lunaEntry struct {
	ID               string
	AccountID        string
	DeviceID         string
	Name             string
	Subdomain        string
	HasCard          bool
	BillingStatus    string
	StripeCustomer   string
	StripeSub        string
	BackupQuotaBytes sql.NullInt64
	BackupPurgeAfter int64
	PurgeMailDay     sql.NullInt64
}

const lunaEntryColumns = `id, account_id, COALESCE(device_id, ''), COALESCE(name, ''), COALESCE(subdomain, ''),
  has_card, billing_status, COALESCE(stripe_customer_id, ''), COALESCE(stripe_subscription_id, ''),
  backup_quota_bytes, COALESCE(backup_purge_after, 0), purge_mail_day`

func scanLunaEntry(row interface {
	Scan(...any) error
}) (lunaEntry, error) {
	var e lunaEntry
	var has int
	var quota sql.NullInt64
	var purgeMail sql.NullInt64
	err := row.Scan(&e.ID, &e.AccountID, &e.DeviceID, &e.Name, &e.Subdomain, &has, &e.BillingStatus,
		&e.StripeCustomer, &e.StripeSub, &quota, &e.BackupPurgeAfter, &purgeMail)
	e.HasCard = has == 1
	e.BackupQuotaBytes = quota
	e.PurgeMailDay = purgeMail
	return e, err
}

// loadEntryBilling loads one entry by id. found is false when no such entry
// exists.
func loadEntryBilling(exec storageQueryExec, entryID string) (lunaEntry, bool, error) {
	if entryID == "" {
		return lunaEntry{}, false, nil
	}
	e, err := scanLunaEntry(exec.QueryRow(`SELECT `+lunaEntryColumns+` FROM lunas WHERE id = ?`, entryID))
	if errors.Is(err, sql.ErrNoRows) {
		return lunaEntry{}, false, nil
	}
	return e, err == nil, err
}

// entryForDeviceOnAccount resolves the entry for a device on an account
// without taking any lock the caller does not already hold: the entry
// pointing at the device, else the entry an existing identity of the device
// belongs to, else a fresh entry (via ensureLunaEntryTx). Callers that hold
// the device lock get the same answer as under that lock.
func entryForDeviceOnAccount(exec storageQueryExec, accountID, deviceID string) (lunaEntry, bool, error) {
	if accountID == "" || deviceID == "" {
		return lunaEntry{}, false, nil
	}
	entryID, err := lunaEntryIDForDeviceTx(exec, accountID, deviceID)
	if err != nil {
		return lunaEntry{}, false, err
	}
	if entryID == "" {
		entryID, err = ensureLunaEntryTx(exec, accountID, deviceID, time.Now().Unix())
		if err != nil {
			return lunaEntry{}, false, err
		}
	}
	return loadEntryBilling(exec, entryID)
}

// entryIDForLunaIdentity resolves the entry an offsite identity belongs to,
// read-only: its stored entry_id, falling back (for identities written before
// entry ids existed) to the entry this account currently points at the
// identity's bound device. It never creates or detaches an entry: this runs
// on download paths, where a legacy identity on the old account must not be
// able to steal the device pointer from the account the device moved to.
// Empty means no entry could be resolved within this account.
func entryIDForLunaIdentity(exec storageQueryExec, accountID, lunaID string) (string, error) {
	var entryID sql.NullString
	var deviceID string
	err := exec.QueryRow(`SELECT entry_id, device_id FROM luna_ids WHERE account_id = ? AND luna_id = ?`,
		accountID, lunaID).Scan(&entryID, &deviceID)
	if err != nil {
		return "", err
	}
	if entryID.Valid && entryID.String != "" {
		return entryID.String, nil
	}
	resolved, err := lunaEntryIDForDeviceTx(exec, accountID, deviceID)
	if err != nil {
		return "", err
	}
	return resolved, nil
}

// primaryEntryForAccount returns the account's primary entry: the entry of
// its first bound device, else its earliest entry, else none.
func primaryEntryForAccount(db *database.DB, accountID string) (lunaEntry, bool, error) {
	if dev := loadBoundDevice(db, accountID); dev.ID != "" {
		return entryForDeviceOnAccount(db, accountID, dev.ID)
	}
	e, err := scanLunaEntry(db.QueryRow(`SELECT `+lunaEntryColumns+` FROM lunas WHERE account_id = ?
ORDER BY created_at, id LIMIT 1`, accountID))
	if errors.Is(err, sql.ErrNoRows) {
		return lunaEntry{}, false, nil
	}
	return e, err == nil, err
}

// createPendingEntryTx inserts an entry with no device yet, for a checkout
// that starts before any Luna is linked (DIY activation). fulfillCheckout
// links the minted device token onto it.
func createPendingEntryTx(exec storageQueryExec, accountID string, now int64) (string, error) {
	entryID := security.NewID("luna")
	if _, err := exec.Exec(`INSERT INTO lunas (id, account_id, device_id, name, created_at, updated_at)
VALUES (?, ?, NULL, '', ?, ?)`, entryID, accountID, now, now); err != nil {
		return "", err
	}
	return entryID, nil
}

// entryIdentityIDsSQL matches an entry's offsite identities: those stamped
// with its id, plus legacy rows with no entry id whose bound device is the
// entry's current device.
const entryIdentityIDsSQL = `(SELECT luna_id FROM luna_ids li WHERE li.account_id = ?
  AND (li.entry_id = ? OR ((li.entry_id IS NULL OR li.entry_id = '') AND ? <> '' AND li.device_id = ?)))`

// storedBytesForEntry is an entry's current stored bytes: its identities'
// packs, records and pending-delete bytes, including legacy identities with
// no entry id whose bound device's current entry is this entry.
func storedBytesForEntry(exec storageQueryExec, e lunaEntry) int64 {
	args := func() []any {
		return []any{e.AccountID, e.AccountID, e.ID, e.DeviceID, e.DeviceID}
	}
	var n int64
	_ = exec.QueryRow(`SELECT
COALESCE((SELECT SUM(size) FROM storage_packs p WHERE p.account_id = ? AND p.luna_id IN `+entryIdentityIDsSQL+`), 0)
+ COALESCE((SELECT SUM(bytes) FROM storage_records r WHERE r.account_id = ? AND r.luna_id IN `+entryIdentityIDsSQL+`), 0)
+ COALESCE((SELECT SUM(size) FROM storage_pending_deletes q WHERE q.account_id = ? AND q.luna_id IN `+entryIdentityIDsSQL+`), 0)`,
		append(append(args(), args()...), args()...)...).Scan(&n)
	return n
}

// queuedBytesForEntry is an entry's pending-delete bytes.
func queuedBytesForEntry(exec storageQueryExec, e lunaEntry) int64 {
	var n int64
	_ = exec.QueryRow(`SELECT COALESCE(SUM(q.size), 0) FROM storage_pending_deletes q
WHERE q.account_id = ? AND q.luna_id IN `+entryIdentityIDsSQL,
		e.AccountID, e.AccountID, e.ID, e.DeviceID, e.DeviceID).Scan(&n)
	return n
}

// entryBackupCap is one entry's storage cap: its own quota when set, else
// the site-wide per-account cap from config, else the default.
func entryBackupCap(exec storageQueryExec, e lunaEntry) int64 {
	if e.BackupQuotaBytes.Valid && e.BackupQuotaBytes.Int64 > 0 {
		return e.BackupQuotaBytes.Int64
	}
	return accountBackupCapDefault()
}

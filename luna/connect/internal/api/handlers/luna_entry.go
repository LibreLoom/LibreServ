package handlers

import (
	"database/sql"
	"errors"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
)

// A Luna entry (table lunas) is the account-owned record for one Luna. The
// device token row identifies the hardware token, luna_ids rows are its cloud
// identities over time, and the entry groups them: it keeps the account link,
// the display name and address mirror, and the setup progress for that Luna.
// Billing fields move onto the entry with the per-Luna billing stage; until
// then the account columns stay the billing source and the entry mirrors the
// onboarding step beside them.

// ensureLunaEntryTx returns the entry for a device on an account, creating it
// when this account has none yet. Resolution order:
//   - the entry currently pointing at the device (its most recent entry),
//     detached first when it belongs to a different account;
//   - the entry an existing cloud identity of this device on this account
//     already belongs to (an unlinked Luna being paired again);
//   - a fresh entry copying the device's current name and address.
//
// The returned entry points at the device. Callers run under the device lock
// (or the account lock for storage binds), so the detach cannot race another
// pairing of the same device.
func ensureLunaEntryTx(exec storageQueryExec, accountID, deviceID string, now int64) (string, error) {
	var entryID, entryAccount string
	err := exec.QueryRow(`SELECT id, account_id FROM lunas WHERE device_id = ?`, deviceID).
		Scan(&entryID, &entryAccount)
	if err == nil {
		if entryAccount == accountID {
			return entryID, nil
		}
		if _, err := exec.Exec(`UPDATE lunas SET device_id = NULL, subdomain = NULL, updated_at = ?
WHERE id = ?`, now, entryID); err != nil {
			return "", err
		}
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

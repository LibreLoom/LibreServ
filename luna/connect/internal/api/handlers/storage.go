package handlers

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/billing"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/config"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/providers"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/store"
)

const (
	maxStoragePackBytes   = 64 << 20
	maxStorageRecordBytes = 1 << 20
	identityKind          = "identity"
	identityPublicName    = "public"
	// maxLunasPerAccount caps the Luna IDs one account can claim. Each Luna that stores
	// something gets its own Backblaze bucket, and the Backblaze account allows only so many.
	maxLunasPerAccount       = 25
	maxStorageRecordPageSize = 256
)

var (
	storageLunaIDPattern  = regexp.MustCompile(`^[a-z0-9-]{1,64}$`)
	storageScopePattern   = regexp.MustCompile(`^[a-z0-9-]{1,64}$`)
	storagePackIDPattern  = regexp.MustCompile(`^[0-9a-f]{64}$`)
	storageNamePattern    = regexp.MustCompile(`^[a-z0-9._-]{1,128}$`)
	shareUserValuePattern = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

// StorageHandler serves /api/v1/storage: content-addressed packs and small
// named records, kept per account and per Luna. Connect never reads the bytes.
type StorageHandler struct {
	Deps
}

// storageAccount returns the account of the calling device.
func storageAccount(w http.ResponseWriter, r *http.Request) (string, bool) {
	dev, found := DeviceFrom(r.Context())
	if !found || dev.State != "bound" || dev.AuthTokenHash == "" || !dev.AccountID.Valid || dev.AccountID.String == "" {
		JSONError(w, http.StatusForbidden, "Link this Luna at connect.luna.libreloom.org first.")
		return "", false
	}
	return dev.AccountID.String, true
}

// deviceIDFrom returns the id of the calling device. Call it only after storageAccount.
func deviceIDFrom(r *http.Request) string {
	dev, _ := DeviceFrom(r.Context())
	return dev.ID
}

// storageScope checks the device and the X-Luna-Id header, then returns the
// account and the Luna id that the call is scoped to.
func storageScope(d Deps, w http.ResponseWriter, r *http.Request) (accountID, lunaID string, tx *database.Tx, ok bool) {
	if _, ok = storageAccount(w, r); !ok {
		return "", "", nil, false
	}
	lunaID = strings.TrimSpace(r.Header.Get("X-Luna-Id"))
	if !storageLunaIDPattern.MatchString(lunaID) {
		JSONError(w, http.StatusBadRequest, "Luna did not say which Luna is asking. Update Luna and try again.")
		return "", "", nil, false
	}
	dev, _ := DeviceFrom(r.Context())
	tx, err := d.DB.BeginTx(r.Context(), nil)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not check this Luna. Try again.")
		return "", "", nil, false
	}
	// Re-read the credential after any request-body spooling and hold the device
	// row through the final commit. Device-before-account matches pairing and
	// avoids the old account-before-device deadlock.
	current, err := lockDeviceAuth(tx, dev)
	if err != nil {
		_ = tx.Rollback()
		writeDeviceAuthError(w, err)
		return "", "", nil, false
	}
	accountID = current.AccountID.String
	// A PUT checks the account's storage cap and then records the bytes in the
	// same transaction. Take the account row exclusively for it: a shared lock
	// lets two uploads read the same "bytes used" and both pass, putting the
	// account over its cap. Deletes and listings keep the shared lock so they
	// still run together.
	lockAccount := database.LockStorageAccountWrite
	if r.Method == http.MethodPut {
		lockAccount = database.LockStorageAccount
	}
	if err := lockAccount(tx, accountID); err != nil {
		_ = tx.Rollback()
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not check this Luna. Try again.")
		return "", "", nil, false
	}
	// Only a PUT may claim a Luna. Other calls find the Luna's existing owner and
	// never create a row.
	if !authorizeLuna(tx, w, accountID, lunaID, current.ID, r.Method == http.MethodPut) {
		_ = tx.Rollback()
		return "", "", nil, false
	}
	if r.Method != http.MethodPut && r.Method != http.MethodDelete {
		if err := commitDeviceTx(tx, dev); err != nil {
			writeStorageCommitError(w, err)
			return "", "", nil, false
		}
		return accountID, lunaID, nil, true
	}
	return accountID, lunaID, tx, true
}

type storageQueryExec interface {
	Exec(query string, args ...any) (sql.Result, error)
	QueryRow(query string, args ...any) *sql.Row
}

func commitDeviceTx(tx *database.Tx, dev Device) error {
	if _, err := lockDeviceAuth(tx, dev); err != nil {
		return err
	}
	return tx.Commit()
}

func writeStorageCommitError(w http.ResponseWriter, err error) {
	if errors.Is(err, errInvalidDeviceCredential) || errors.Is(err, errDeviceUnbound) || errors.Is(err, errDeviceRevoked) {
		writeDeviceAuthError(w, err)
		return
	}
	JSONError(w, http.StatusInternalServerError, "Offsite storage could not save that data. Try again.")
}

// validStorageName accepts the documented pattern and rejects dot segments,
// so a name can never climb out of its folder.
func validStorageName(s string) bool {
	return storageNamePattern.MatchString(s) && s != "." && !strings.Contains(s, "..")
}

// bindLuna returns the device that owns a Luna's offsite storage. The first device
// to bind a Luna id claims it, under that device's Luna entry. An identity whose
// entry now belongs to a different device can never be rebound: the entry check
// in authorizeLuna refuses it, and Luna mints a fresh identity for a new device.
func bindLuna(exec storageQueryExec, accountID, lunaID, deviceID string) (boundDevice string, err error) {
	const query = `SELECT device_id FROM luna_ids WHERE account_id = ? AND luna_id = ?`
	err = exec.QueryRow(query, accountID, lunaID).Scan(&boundDevice)
	if errors.Is(err, sql.ErrNoRows) {
		entryID, err := ensureLunaEntryTx(exec, accountID, deviceID, time.Now().Unix())
		if err != nil {
			return "", err
		}
		// One statement counts and inserts, so parallel claims cannot pass the cap together.
		// The Luna keeps the device's name at this point so it still has one after unlinking.
		if _, err = exec.Exec(`INSERT INTO luna_ids (account_id, luna_id, device_id, entry_id, signing_public, name, created_at)
SELECT ?, ?, ?, ?, '', COALESCE((SELECT name FROM devices WHERE id = ?), ''), ?
WHERE (SELECT COUNT(*) FROM luna_ids WHERE account_id = ?) < ?
ON CONFLICT(account_id, luna_id) DO NOTHING`, accountID, lunaID, deviceID, entryID, deviceID, time.Now().Unix(),
			accountID, maxLunasPerAccount); err != nil {
			return "", err
		}
		err = exec.QueryRow(query, accountID, lunaID).Scan(&boundDevice)
		if errors.Is(err, sql.ErrNoRows) {
			return "", errLunaLimit
		}
		return boundDevice, nil
	}
	if err != nil {
		return "", err
	}
	// Backfill the entry on identities recorded before entries existed, so the
	// entry check covers them from their first write under the entry model.
	// Only the owning device may stamp its entry onto the identity.
	if boundDevice == deviceID {
		if entryID, err := ensureLunaEntryTx(exec, accountID, deviceID, time.Now().Unix()); err == nil {
			_, _ = exec.Exec(`UPDATE luna_ids SET entry_id = ?
WHERE account_id = ? AND luna_id = ? AND (entry_id IS NULL OR entry_id = '')`,
				entryID, accountID, lunaID)
		}
	}
	return boundDevice, nil
}

// lookupLuna reads a Luna's owner and signing key without claiming or changing it.
// Share-link handlers use this to verify signed private-scope records.
func lookupLuna(d Deps, accountID, lunaID string) (boundDevice, signingHex string, found bool, err error) {
	err = d.DB.QueryRow(`SELECT device_id, signing_public FROM luna_ids WHERE account_id = ? AND luna_id = ?`,
		accountID, lunaID).Scan(&boundDevice, &signingHex)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", false, nil
	}
	return boundDevice, signingHex, err == nil, err
}

// errLunaLimit means the account already holds maxLunasPerAccount Luna IDs.
var errLunaLimit = errors.New("too many Lunas on this account")

// writeLunaBindError answers a failed bindLuna: the cap gets its own sentence, anything else is a retry.
func writeLunaBindError(w http.ResponseWriter, err error) {
	if errors.Is(err, errLunaLimit) {
		JSONError(w, http.StatusConflict, "This account already has 25 Lunas with offsite backups. Delete the backups of one you no longer use, then try again.")
		return
	}
	JSONError(w, http.StatusInternalServerError, "Offsite storage could not check this Luna. Try again.")
}

// authorizeLuna lets the owning device use a Luna's storage. A PUT claims an
// unclaimed Luna. Other requests leave unknown Luna IDs unclaimed.
func authorizeLuna(exec storageQueryExec, w http.ResponseWriter, accountID, lunaID, deviceID string, write bool) bool {
	var bound, entryID string
	var err error
	if write {
		bound, err = bindLuna(exec, accountID, lunaID, deviceID)
	} else {
		err = exec.QueryRow(`SELECT device_id, COALESCE(entry_id, '') FROM luna_ids WHERE account_id = ? AND luna_id = ?`,
			accountID, lunaID).Scan(&bound, &entryID)
		if errors.Is(err, sql.ErrNoRows) {
			return true
		}
	}
	if err != nil {
		writeLunaBindError(w, err)
		return false
	}
	if bound != deviceID {
		JSONError(w, http.StatusForbidden, "This Luna's offsite storage belongs to another Luna on your account.")
		return false
	}
	// Storage access derives from the device's current entry link, not from
	// the X-Luna-Id header alone: an identity whose entry has moved to another
	// device (or been detached) is refused even when presented by a device
	// that was once bound to it.
	if entryID == "" && write {
		err = exec.QueryRow(`SELECT COALESCE(entry_id, '') FROM luna_ids WHERE account_id = ? AND luna_id = ?`,
			accountID, lunaID).Scan(&entryID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			writeLunaBindError(w, err)
			return false
		}
	}
	allowed, err := lunaEntryDeviceAllows(exec, entryID, deviceID)
	if err != nil {
		writeLunaBindError(w, err)
		return false
	}
	if !allowed {
		JSONError(w, http.StatusForbidden, "This Luna's offsite storage belongs to another Luna on your account.")
		return false
	}
	keepLunaWith(exec, accountID, lunaID)
	// A write means the owning device is linked and using this Luna's storage
	// again, so its identity is not unlinked. A read proves nothing: a stale
	// X-Luna-Id from a Luna that left must not erase its unlink date.
	if write {
		_, _ = exec.Exec(`UPDATE luna_ids SET unlinked_at = 0
WHERE account_id = ? AND luna_id = ? AND unlinked_at <> 0`, accountID, lunaID)
	}
	return true
}

// keepLunaQuery cancels a pending purge.
const keepLunaQuery = `UPDATE luna_ids SET purge_after = 0
WHERE luna_ids.account_id = ? AND luna_ids.luna_id = ? AND (luna_ids.purge_after > 0 OR luna_ids.purge_after = -1)`

// keepLuna cancels a pending purge, or one that was claimed and never finished: the Luna is
// linked and using its storage again.
func keepLuna(d Deps, accountID, lunaID string) {
	_, _ = d.DB.Exec(keepLunaQuery, accountID, lunaID)
}

func keepLunaWith(exec storageQueryExec, accountID, lunaID string) {
	_, _ = exec.Exec(keepLunaQuery, accountID, lunaID)
}

// setSigningPublic pins the Luna's signing key and accepts retries by the owning device.
func setSigningPublic(exec storageQueryExec, w http.ResponseWriter, accountID, lunaID, deviceID, keyHex string) bool {
	keyHex = strings.ToLower(strings.TrimSpace(keyHex))
	if pub, err := hex.DecodeString(keyHex); err != nil || len(pub) != lunaSigPublicLen {
		JSONError(w, http.StatusBadRequest, "That signing key is not valid. Update Luna and try again.")
		return false
	}
	bound, err := bindLuna(exec, accountID, lunaID, deviceID)
	if err != nil {
		writeLunaBindError(w, err)
		return false
	}
	if bound != deviceID {
		JSONError(w, http.StatusForbidden, "This Luna's offsite storage belongs to another Luna on your account.")
		return false
	}
	// Check the key and owner in the write itself so concurrent registrations
	// cannot replace the first key that commits.
	result, err := exec.Exec(`UPDATE luna_ids SET signing_public = COALESCE(NULLIF(signing_public, ''), ?)
WHERE account_id = ? AND luna_id = ? AND device_id = ?
  AND (signing_public = '' OR LOWER(signing_public) = ?)`,
		keyHex, accountID, lunaID, deviceID, keyHex)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not save that signing key. Try again.")
		return false
	}
	updated, err := result.RowsAffected()
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not save that signing key. Try again.")
		return false
	}
	if updated == 0 {
		JSONError(w, http.StatusConflict, "Offsite storage already has a different signing key for this Luna.")
		return false
	}
	return true
}

// deleteGraceSeconds is how long the bytes of a deleted pack or record stay in storage after Luna
// deletes them. Luna's row disappears at once, so the data is gone from the user's side, but a stolen
// device token or a bug in Luna cannot destroy the offsite copy faster than support can notice.
const deleteGraceSeconds = 7 * 24 * 3600

// removeStored schedules a deleted blob for removal from the backend that holds it. The row that
// pointed at it is already gone. A background job removes the bytes after deleteGraceSeconds and
// retries until the backend confirms, so a failed removal never leaves bytes behind for good.
// A blob that is uploaded again before then is kept (see cancelRemoval).
func removeStored(exec storageQueryExec, backend, accountID, lunaID, relPath string, size int64) error {
	_, err := exec.Exec(`INSERT INTO storage_pending_deletes (account_id, luna_id, path, storage_backend, size, delete_after)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(account_id, luna_id, path) DO NOTHING`,
		accountID, lunaID, relPath, backend, size, time.Now().Unix()+deleteGraceSeconds)
	return err
}

// cancelRemoval keeps a blob that was deleted and then stored again.
func cancelRemoval(d Deps, accountID, lunaID, relPath string) {
	_, _ = d.DB.Exec(`DELETE FROM storage_pending_deletes WHERE account_id = ? AND luna_id = ? AND path = ?`,
		accountID, lunaID, relPath)
}

func storageUsed(exec storageQueryExec, accountID string) int64 {
	var used int64
	_ = exec.QueryRow(`SELECT COALESCE((SELECT SUM(size) FROM storage_packs WHERE account_id = ?), 0)
+ COALESCE((SELECT SUM(bytes) FROM storage_records WHERE account_id = ?), 0)`, accountID, accountID).Scan(&used)
	return used
}

// queuedBytes is what the 7-day deletion queue still holds for the account.
// It is still stored, so it is still billed until it is physically deleted.
func queuedBytes(exec storageQueryExec, accountID string) int64 {
	var n int64
	_ = exec.QueryRow(`SELECT COALESCE(SUM(size), 0) FROM storage_pending_deletes WHERE account_id = ?`, accountID).Scan(&n)
	return n
}

func storageFull(w http.ResponseWriter) {
	JSONError(w, http.StatusInsufficientStorage, "Your offsite storage is full.")
}

// putPackPrecheck runs PutPack's refusals with plain reads and no transaction, so a
// request that will be turned away never streams its body, and the slow body read
// that follows never holds the account write fence (on SQLite that fence is the
// database-wide writer lock). PutPack repeats every check under the fence.
// existing reports a pack that is already stored, so its body need not be read.
func (h StorageHandler) putPackPrecheck(w http.ResponseWriter, r *http.Request) (remain int64, existing, ok bool) {
	accountID, ok := storageAccount(w, r)
	if !ok {
		return 0, false, false
	}
	lunaID := strings.TrimSpace(r.Header.Get("X-Luna-Id"))
	if !storageLunaIDPattern.MatchString(lunaID) {
		JSONError(w, http.StatusBadRequest, "Luna did not say which Luna is asking. Update Luna and try again.")
		return 0, false, false
	}
	bound, _, found, err := lookupLuna(h.Deps, accountID, lunaID)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not check this Luna. Try again.")
		return 0, false, false
	}
	if found && bound != deviceIDFrom(r) {
		JSONError(w, http.StatusForbidden, "This Luna's offsite storage belongs to another Luna on your account.")
		return 0, false, false
	}
	entry, entryFound := resolveEntryReadOnly(h.DB, accountID, lunaID, deviceIDFrom(r))
	if entryFound && !backupUnlockedForEntry(entry) {
		JSONError(w, http.StatusPaymentRequired, "Add a payment card at connect.luna.libreloom.org to store your offsite backup.")
		return 0, false, false
	}
	id := chi.URLParam(r, "id")
	if !storagePackIDPattern.MatchString(id) {
		JSONError(w, http.StatusBadRequest, "That pack ID is not valid. Try the upload again from Luna.")
		return 0, false, false
	}
	if scope := strings.TrimSpace(r.Header.Get("X-Luna-Scope")); scope != "" && !storageScopePattern.MatchString(scope) {
		JSONError(w, http.StatusBadRequest, "That pack label is not valid. Try the upload again from Luna.")
		return 0, false, false
	}
	var n int
	_ = h.DB.QueryRow(`SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = ? AND id = ?`,
		accountID, lunaID, id).Scan(&n)
	if n > 0 {
		return 0, true, true
	}
	if entryFound {
		remain = entryBackupCap(h.DB, entry) - storedBytesForEntry(h.DB, entry)
	} else {
		remain = accountBackupCapDefault()
	}
	if remain <= 0 {
		storageFull(w)
		return 0, false, false
	}
	return remain, false, true
}

// spoolPack reads the body into a temp file and checks its hash before the store
// is touched, so a mismatched upload never replaces bytes already stored under
// this ID. The caller closes and removes the file.
func spoolPack(w http.ResponseWriter, r *http.Request, id string, remain int64) (*os.File, int64, bool) {
	limit := int64(maxStoragePackBytes)
	if remain < limit {
		limit = remain
	}
	spool, err := os.CreateTemp("", "luna-pack-*")
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not save that data. Try again.")
		return nil, 0, false
	}
	fail := func() (*os.File, int64, bool) {
		_ = spool.Close()
		_ = os.Remove(spool.Name())
		return nil, 0, false
	}
	hasher := sha256.New()
	size, err := io.Copy(io.MultiWriter(spool, hasher), http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			if remain < maxStoragePackBytes {
				storageFull(w)
				return fail()
			}
			JSONError(w, http.StatusRequestEntityTooLarge, "That data is too large to store in offsite storage. The limit is 64 MB per piece.")
			return fail()
		}
		JSONError(w, http.StatusBadRequest, "The upload stopped before it finished. Try again.")
		return fail()
	}
	if hex.EncodeToString(hasher.Sum(nil)) != id {
		JSONError(w, http.StatusBadRequest, "The data did not match its ID. Try the upload again from Luna.")
		return fail()
	}
	if _, err := spool.Seek(0, io.SeekStart); err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not save that data. Try again.")
		return fail()
	}
	return spool, size, true
}

func (h StorageHandler) PutPack(w http.ResponseWriter, r *http.Request) {
	remain, existingBefore, ok := h.putPackPrecheck(w, r)
	if !ok {
		return
	}
	id := chi.URLParam(r, "id")
	scope := strings.TrimSpace(r.Header.Get("X-Luna-Scope"))
	var spool *os.File
	var size int64
	spoolStart := time.Now()
	if !existingBefore {
		if spool, size, ok = spoolPack(w, r, id, remain); !ok {
			return
		}
		defer func() {
			_ = spool.Close()
			_ = os.Remove(spool.Name())
		}()
	}
	spoolDur := time.Since(spoolStart)

	// The fence is taken only now, with the body already on disk. The store Put stays
	// inside it so a purge or the pending-delete worker cannot remove these bytes
	// between the Put and the row that records them.
	accountID, lunaID, tx, ok := storageScope(h.Deps, w, r)
	if !ok {
		return
	}
	defer tx.Rollback()
	dev, _ := DeviceFrom(r.Context())
	entry, err := entryForStorageTx(tx, accountID, lunaID, dev.ID)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not check this Luna. Try again.")
		return
	}
	if !backupUnlockedForEntry(entry) {
		JSONError(w, http.StatusPaymentRequired, "Add a payment card at connect.luna.libreloom.org to store your offsite backup.")
		return
	}
	var existing int
	_ = tx.QueryRow(`SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = ? AND id = ?`,
		accountID, lunaID, id).Scan(&existing)
	if existing > 0 {
		if err := commitDeviceTx(tx, dev); err != nil {
			writeStorageCommitError(w, err)
			return
		}
		JSON(w, http.StatusOK, map[string]any{"ok": true, "id": id, "created": false})
		return
	}
	if spool == nil {
		// The pack was deleted after the precheck saw it; its body was never read.
		JSONError(w, http.StatusConflict, "That data changed while it was being saved. Try the upload again from Luna.")
		return
	}
	// Quota may have shrunk while the body streamed in.
	if size > entryBackupCap(tx, entry)-storedBytesForEntry(tx, entry) {
		storageFull(w)
		return
	}

	putStart := time.Now()
	n, backend, err := h.Store.Put(accountID, store.StorageSlot(lunaID), store.StoragePackPath(id), spool)
	if err != nil {
		if errors.Is(err, providers.ErrBackupNotConfigured) {
			JSONError(w, http.StatusServiceUnavailable, "Offsite storage is not set up yet. Contact support.")
			return
		}
		JSONError(w, http.StatusBadRequest, "Offsite storage could not save that data. Try again.")
		return
	}
	putDur := time.Since(putStart)
	// If this insert fails the stored bytes are left in place: a concurrent upload of
	// the same pack may have recorded them, and an unrecorded copy is harmless.
	commitStart := time.Now()
	if err := recordPack(tx, accountID, lunaID, id, scope, n, backend); err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not record that data. Try again.")
		return
	}
	if err := commitDeviceTx(tx, dev); err != nil {
		writeStorageCommitError(w, err)
		return
	}
	cancelRemoval(h.Deps, accountID, lunaID, store.StoragePackPath(id))
	// Phase split for the C5 offsite backup journey: body read, store upload, row commit.
	w.Header().Set("Server-Timing", fmt.Sprintf("spool;dur=%d, put;dur=%d, commit;dur=%d",
		spoolDur.Milliseconds(), putDur.Milliseconds(), time.Since(commitStart).Milliseconds()))
	JSON(w, http.StatusOK, map[string]any{"ok": true, "id": id, "size": n, "created": true})
}

// recordPack saves where a pack's bytes live. If a concurrent upload of the same pack
// already recorded a row, the row takes the backend that now holds the bytes.
func recordPack(db storageQueryExec, accountID, lunaID, id, scope string, size int64, backend string) error {
	_, err := db.Exec(`INSERT INTO storage_packs (account_id, luna_id, id, scope, size, storage_backend, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(account_id, luna_id, id) DO UPDATE SET storage_backend = excluded.storage_backend`,
		accountID, lunaID, id, scope, size, backend, time.Now().Unix())
	return err
}

func (h StorageHandler) GetPack(w http.ResponseWriter, r *http.Request) {
	accountID, lunaID, _, ok := storageScope(h.Deps, w, r)
	if !ok {
		return
	}
	dev, _ := DeviceFrom(r.Context())
	if _, err := revalidateDeviceAuth(h.DB, dev); err != nil {
		writeDeviceAuthError(w, err)
		return
	}
	id := chi.URLParam(r, "id")
	if !storagePackIDPattern.MatchString(id) {
		JSONError(w, http.StatusNotFound, "That pack is not in offsite storage.")
		return
	}
	var size int64
	if err := h.DB.QueryRow(`SELECT size FROM storage_packs
 WHERE account_id = ? AND luna_id = ? AND id = ?
   AND EXISTS (SELECT 1 FROM devices WHERE id = ? AND account_id = ? AND state = 'bound' AND auth_token_hash = ?)`,
		accountID, lunaID, id, dev.ID, accountID, dev.AuthTokenHash).Scan(&size); err != nil {
		JSONError(w, http.StatusNotFound, "That pack is not in offsite storage.")
		return
	}
	rc, err := h.Store.Get(accountID, store.StorageSlot(lunaID), store.StoragePackPath(id))
	if err != nil {
		JSONError(w, http.StatusNotFound, "That pack is not in offsite storage.")
		return
	}
	defer rc.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	n, _ := io.Copy(w, rc)
	// Bytes already sent are egress even when the client went away mid-copy;
	// charging only completed copies would make aborted downloads free.
	if n > 0 {
		recordEgressForIdentity(h.DB, accountID, lunaID, n)
	}
}

// recordEgressForIdentity bills downloaded bytes to the entry behind an offsite
// identity. A resolution failure skips the charge rather than failing a read
// that already succeeded.
func recordEgressForIdentity(db *database.DB, accountID, lunaID string, n int64) {
	entryID, err := entryIDForLunaIdentity(db, accountID, lunaID)
	if err != nil || entryID == "" {
		return
	}
	billing.RecordEgress(db, entryID, n)
}

func (h StorageHandler) DeletePack(w http.ResponseWriter, r *http.Request) {
	accountID, lunaID, tx, ok := storageScope(h.Deps, w, r)
	if !ok {
		return
	}
	defer tx.Rollback()
	dev, _ := DeviceFrom(r.Context())
	id := chi.URLParam(r, "id")
	if !storagePackIDPattern.MatchString(id) {
		JSONError(w, http.StatusNotFound, "That pack is not in offsite storage.")
		return
	}
	var backend string
	var size int64
	err := tx.QueryRow(`SELECT COALESCE(storage_backend, ''), size FROM storage_packs WHERE account_id = ? AND luna_id = ? AND id = ?`,
		accountID, lunaID, id).Scan(&backend, &size)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not delete that pack. Try again.")
		return
	}
	res, err := tx.Exec(`DELETE FROM storage_packs WHERE account_id = ? AND luna_id = ? AND id = ?`,
		accountID, lunaID, id)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not delete that pack. Try again.")
		return
	}
	n, err := res.RowsAffected()
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not delete that pack. Try again.")
		return
	}
	if n > 0 {
		if err := removeStored(tx, backend, accountID, lunaID, store.StoragePackPath(id), size); err != nil {
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not delete that pack. Try again.")
			return
		}
	}
	if err := commitDeviceTx(tx, dev); err != nil {
		writeStorageCommitError(w, err)
		return
	}
	// Remove the bytes only when this call removed the row. A pack that is already
	// gone still counts as deleted, so retries are safe and never touch the store.
	w.WriteHeader(http.StatusNoContent)
}

func (h StorageHandler) PutRecord(w http.ResponseWriter, r *http.Request) {
	if _, ok := storageAccount(w, r); !ok {
		return
	}
	kind, name := chi.URLParam(r, "kind"), chi.URLParam(r, "name")
	if !validStorageName(kind) || !validStorageName(name) {
		JSONError(w, http.StatusBadRequest, "That record name is not valid. Use only lowercase letters, numbers, dots, dashes and underscores.")
		return
	}
	lunaID := strings.TrimSpace(r.Header.Get("X-Luna-Id"))
	if !storageLunaIDPattern.MatchString(lunaID) {
		JSONError(w, http.StatusBadRequest, "Luna did not say which Luna is asking. Update Luna and try again.")
		return
	}
	// Spool the bounded record before taking the device/account write fences.
	// storageScope revalidates the credential after this read.
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxStorageRecordBytes))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			JSONError(w, http.StatusRequestEntityTooLarge, "That record is too large. The limit is 1 MB.")
			return
		}
		JSONError(w, http.StatusBadRequest, "Could not read that record. Try again.")
		return
	}
	accountID, lunaID, tx, ok := storageScope(h.Deps, w, r)
	if !ok {
		return
	}
	defer tx.Rollback()
	dev, _ := DeviceFrom(r.Context())
	entry, err := entryForStorageTx(tx, accountID, lunaID, dev.ID)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not check this Luna. Try again.")
		return
	}
	if !backupUnlockedForEntry(entry) {
		JSONError(w, http.StatusPaymentRequired, "Add a payment card at connect.luna.libreloom.org to store your offsite backup.")
		return
	}
	var oldBytes int64
	_ = tx.QueryRow(`SELECT bytes FROM storage_records WHERE account_id = ? AND luna_id = ? AND kind = ? AND name = ?`,
		accountID, lunaID, kind, name).Scan(&oldBytes)
	used := storedBytesForEntry(tx, entry) - oldBytes
	if used+int64(len(data)) > entryBackupCap(tx, entry) {
		storageFull(w)
		return
	}

	// Register the identity record's public key for signed record verification.
	if kind == identityKind && name == identityPublicName {
		if !setSigningPublic(tx, w, accountID, lunaID, deviceIDFrom(r), string(data)) {
			return
		}
	}
	// Hold the inventory row lock until both the object and its row/version are settled.
	// ListRecords takes the same lock, so no page can accept an intermediate inventory.
	if err := database.BumpStorageRecordVersion(tx, accountID, lunaID); err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not prepare that save. Try again.")
		return
	}
	if _, err := tx.Exec(`SAVEPOINT storage_record_row`); err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not prepare that save. Try again.")
		return
	}

	slot := store.StorageSlot(lunaID)
	rel := store.StorageRecordPath(kind, name)
	n, backend, err := h.Store.Put(accountID, slot, rel, bytes.NewReader(data))
	if err != nil {
		// A provider may have changed an object before returning an error. Publish
		// the bumped version before releasing the row lock so old pages cannot pass.
		if commitErr := commitDeviceTx(tx, dev); commitErr != nil {
			if errors.Is(commitErr, errInvalidDeviceCredential) || errors.Is(commitErr, errDeviceUnbound) || errors.Is(commitErr, errDeviceRevoked) {
				writeDeviceAuthError(w, commitErr)
				return
			}
			bumpStorageRecordInventory(h.Deps, accountID, lunaID)
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not confirm that save. Try again.")
			return
		}
		if errors.Is(err, providers.ErrBackupNotConfigured) {
			JSONError(w, http.StatusServiceUnavailable, "Offsite storage is not set up yet. Contact support.")
			return
		}
		JSONError(w, http.StatusBadRequest, "Offsite storage could not save that record. Try again.")
		return
	}
	if _, err := tx.Exec(`INSERT INTO storage_records (account_id, luna_id, kind, name, bytes, storage_backend, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(account_id, luna_id, kind, name) DO UPDATE SET bytes = excluded.bytes, storage_backend = excluded.storage_backend, updated_at = excluded.updated_at`,
		accountID, lunaID, kind, name, n, backend, time.Now().Unix()); err != nil {
		// Keep the inventory invalidation even when the row write fails. The
		// savepoint lets the transaction commit that version on both SQLite/PG.
		if _, rollbackErr := tx.Exec(`ROLLBACK TO SAVEPOINT storage_record_row`); rollbackErr != nil {
			bumpStorageRecordInventory(h.Deps, accountID, lunaID)
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not record that save. Try again.")
			return
		}
		if commitErr := commitDeviceTx(tx, dev); commitErr != nil {
			if !errors.Is(commitErr, errInvalidDeviceCredential) && !errors.Is(commitErr, errDeviceUnbound) && !errors.Is(commitErr, errDeviceRevoked) {
				bumpStorageRecordInventory(h.Deps, accountID, lunaID)
			} else {
				writeDeviceAuthError(w, commitErr)
				return
			}
		}
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not record that save. Try again.")
		return
	}
	if err := commitDeviceTx(tx, dev); err != nil {
		if errors.Is(err, errInvalidDeviceCredential) || errors.Is(err, errDeviceUnbound) || errors.Is(err, errDeviceRevoked) {
			writeDeviceAuthError(w, err)
			return
		}
		// A failed commit has an uncertain outcome. Make a best-effort follow-up
		// generation bump so a restored old version cannot be accepted afterward.
		bumpStorageRecordInventory(h.Deps, accountID, lunaID)
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not record that save. Try again.")
		return
	}
	cancelRemoval(h.Deps, accountID, lunaID, rel)
	JSON(w, http.StatusOK, map[string]any{"ok": true, "bytes": n})
}

func bumpStorageRecordInventory(d Deps, accountID, lunaID string) error {
	tx, err := d.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := database.BumpStorageRecordVersion(tx, accountID, lunaID); err != nil {
		return err
	}
	return tx.Commit()
}

func (h StorageHandler) GetRecord(w http.ResponseWriter, r *http.Request) {
	accountID, lunaID, _, ok := storageScope(h.Deps, w, r)
	if !ok {
		return
	}
	dev, _ := DeviceFrom(r.Context())
	if _, err := revalidateDeviceAuth(h.DB, dev); err != nil {
		writeDeviceAuthError(w, err)
		return
	}
	kind, name := chi.URLParam(r, "kind"), chi.URLParam(r, "name")
	if !validStorageName(kind) || !validStorageName(name) {
		JSONError(w, http.StatusNotFound, "That record is not in offsite storage.")
		return
	}
	var size int64
	if err := h.DB.QueryRow(`SELECT bytes FROM storage_records
 WHERE account_id = ? AND luna_id = ? AND kind = ? AND name = ?
   AND EXISTS (SELECT 1 FROM devices WHERE id = ? AND account_id = ? AND state = 'bound' AND auth_token_hash = ?)`,
		accountID, lunaID, kind, name, dev.ID, accountID, dev.AuthTokenHash).Scan(&size); err != nil {
		JSONError(w, http.StatusNotFound, "That record is not in offsite storage.")
		return
	}
	rc, err := h.Store.Get(accountID, store.StorageSlot(lunaID), store.StorageRecordPath(kind, name))
	if err != nil {
		JSONError(w, http.StatusNotFound, "That record is not in offsite storage.")
		return
	}
	defer rc.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	n, _ := io.Copy(w, rc)
	// Bytes already sent are egress even when the client went away mid-copy;
	// charging only completed copies would make aborted downloads free.
	if n > 0 {
		recordEgressForIdentity(h.DB, accountID, lunaID, n)
	}
}

// DeleteRecord is idempotent: deleting a record that is already gone is a success.
func (h StorageHandler) DeleteRecord(w http.ResponseWriter, r *http.Request) {
	accountID, lunaID, tx, ok := storageScope(h.Deps, w, r)
	if !ok {
		return
	}
	defer tx.Rollback()
	dev, _ := DeviceFrom(r.Context())
	kind, name := chi.URLParam(r, "kind"), chi.URLParam(r, "name")
	if !validStorageName(kind) || !validStorageName(name) {
		JSONError(w, http.StatusBadRequest, "That record name is not valid. Use only lowercase letters, numbers, dots, dashes and underscores.")
		return
	}
	var backend string
	var size int64
	err := tx.QueryRow(`SELECT COALESCE(storage_backend, ''), bytes FROM storage_records WHERE account_id = ? AND luna_id = ? AND kind = ? AND name = ?`,
		accountID, lunaID, kind, name).Scan(&backend, &size)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not delete that record. Try again.")
		return
	}
	res, err := tx.Exec(`DELETE FROM storage_records WHERE account_id = ? AND luna_id = ? AND kind = ? AND name = ?`,
		accountID, lunaID, kind, name)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not delete that record. Try again.")
		return
	}
	n, err := res.RowsAffected()
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not delete that record. Try again.")
		return
	}
	if n > 0 {
		if err := database.BumpStorageRecordVersion(tx, accountID, lunaID); err != nil {
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not delete that record. Try again.")
			return
		}
		if err := removeStored(tx, backend, accountID, lunaID, store.StorageRecordPath(kind, name), size); err != nil {
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not delete that record. Try again.")
			return
		}
	}
	if err := commitDeviceTx(tx, dev); err != nil {
		writeStorageCommitError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h StorageHandler) ListRecords(w http.ResponseWriter, r *http.Request) {
	accountID, lunaID, _, ok := storageScope(h.Deps, w, r)
	if !ok {
		return
	}
	kind := chi.URLParam(r, "kind")
	if !validStorageName(kind) {
		JSONError(w, http.StatusBadRequest, "That record kind is not valid. Use only lowercase letters, numbers, dots, dashes and underscores.")
		return
	}
	if r.URL.Query().Has("limit") || r.URL.Query().Has("after") || r.URL.Query().Has("prefix") || r.URL.Query().Has("version") || r.URL.Query().Has("total") {
		limit, after, prefix, requestedVersion, requestedTotal, err := parseStorageRecordPage(r)
		if err != nil {
			JSONError(w, http.StatusBadRequest, "That backup listing page is not valid. Try again.")
			return
		}
		// This transaction intentionally takes the inventory row write lock. A PUT
		// keeps it while replacing object bytes and publishing the matching DB row.
		tx, err := h.DB.BeginTx(r.Context(), nil)
		if err != nil {
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not list those records. Try again.")
			return
		}
		defer tx.Rollback()
		// storageScope checks ownership in its own short transaction. Recheck the
		// credential and ownership under the same device/account fences as the page read.
		dev, _ := DeviceFrom(r.Context())
		current, err := lockDeviceAuth(tx, dev)
		if err != nil {
			writeDeviceAuthError(w, err)
			return
		}
		accountID = current.AccountID.String
		if err := database.LockStorageAccountWrite(tx, accountID); err != nil {
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not check this Luna. Try again.")
			return
		}
		if !authorizeLuna(tx, w, accountID, lunaID, current.ID, false) {
			return
		}
		if err := database.LockStorageRecordInventory(tx, accountID, lunaID); err != nil {
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not list those records. Try again.")
			return
		}
		version, versionErr := storageRecordVersion(tx, accountID, lunaID)
		if versionErr != nil {
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not list those records. Try again.")
			return
		}
		if requestedVersion != nil && *requestedVersion != version {
			JSONError(w, http.StatusConflict, "Offsite backup list changed during restore. Try restoring again.")
			return
		}
		var total uint64
		if requestedTotal != nil {
			// The first page counted this inventory. Its version is checked above, so later pages
			// can reuse that total without rescanning every record for each small response.
			total = *requestedTotal
		} else {
			var countErr error
			if prefix == "" {
				countErr = tx.QueryRow(`SELECT COUNT(*) FROM storage_records WHERE account_id = ? AND luna_id = ? AND kind = ?`,
					accountID, lunaID, kind).Scan(&total)
			} else {
				prefixEnd := storageNamePrefixEnd(prefix)
				countErr = tx.QueryRow(`SELECT COUNT(*) FROM storage_records WHERE account_id = ? AND luna_id = ? AND kind = ? AND name >= ? AND name < ?`,
					accountID, lunaID, kind, prefix, prefixEnd).Scan(&total)
			}
			if countErr != nil {
				JSONError(w, http.StatusInternalServerError, "Offsite storage could not list those records. Try again.")
				return
			}
		}
		var rows *sql.Rows
		if prefix == "" {
			rows, err = tx.Query(`SELECT name FROM storage_records WHERE account_id = ? AND luna_id = ? AND kind = ? AND name > ? ORDER BY name LIMIT ?`,
				accountID, lunaID, kind, after, limit+1)
		} else {
			prefixEnd := storageNamePrefixEnd(prefix)
			rows, err = tx.Query(`SELECT name FROM storage_records WHERE account_id = ? AND luna_id = ? AND kind = ? AND name >= ? AND name < ? AND name > ? ORDER BY name LIMIT ?`,
				accountID, lunaID, kind, prefix, prefixEnd, after, limit+1)
		}
		if err != nil {
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not list those records. Try again.")
			return
		}
		defer rows.Close()
		names := make([]string, 0, limit+1)
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err != nil {
				JSONError(w, http.StatusInternalServerError, "Offsite storage could not list those records. Try again.")
				return
			}
			names = append(names, name)
		}
		if err := rows.Err(); err != nil {
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not list those records. Try again.")
			return
		}
		currentVersion, versionErr := storageRecordVersion(tx, accountID, lunaID)
		if versionErr != nil {
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not list those records. Try again.")
			return
		}
		if currentVersion != version {
			JSONError(w, http.StatusConflict, "Offsite backup list changed during restore. Try restoring again.")
			return
		}
		if err := commitDeviceTx(tx, dev); err != nil {
			if errors.Is(err, errInvalidDeviceCredential) || errors.Is(err, errDeviceUnbound) || errors.Is(err, errDeviceRevoked) {
				writeDeviceAuthError(w, err)
				return
			}
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not list those records. Try again.")
			return
		}
		var nextAfter *string
		if len(names) > limit {
			names = names[:limit]
			last := names[len(names)-1]
			nextAfter = &last
		}
		JSON(w, http.StatusOK, struct {
			Names     []string `json:"names"`
			Total     uint64   `json:"total"`
			NextAfter *string  `json:"next_after,omitempty"`
			Version   uint64   `json:"version"`
		}{Names: names, Total: total, NextAfter: nextAfter, Version: version})
		return
	}
	dev, _ := DeviceFrom(r.Context())
	if _, err := revalidateDeviceAuth(h.DB, dev); err != nil {
		writeDeviceAuthError(w, err)
		return
	}
	rows, err := h.DB.Query(`SELECT name FROM storage_records
 WHERE account_id = ? AND luna_id = ? AND kind = ?
   AND EXISTS (SELECT 1 FROM devices WHERE id = ? AND account_id = ? AND state = 'bound' AND auth_token_hash = ?)
 ORDER BY name`, accountID, lunaID, kind, dev.ID, accountID, dev.AuthTokenHash)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not list those records. Try again.")
		return
	}
	defer rows.Close()
	names := []string{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err == nil {
			names = append(names, name)
		}
	}
	JSON(w, http.StatusOK, map[string]any{"names": names})
}

// parseStorageRecordPage requires a bounded limit for every paged request. Cursor names use the
// same restricted alphabet as stored names, so each continuation is safe and unambiguous.
func parseStorageRecordPage(r *http.Request) (limit int, after, prefix string, version, total *uint64, err error) {
	query := r.URL.Query()
	limits := query["limit"]
	if len(limits) != 1 {
		return 0, "", "", nil, nil, errors.New("missing or repeated page limit")
	}
	limit, err = strconv.Atoi(limits[0])
	if err != nil || limit < 1 || limit > maxStorageRecordPageSize {
		return 0, "", "", nil, nil, errors.New("page limit out of range")
	}
	cursors := query["after"]
	if len(cursors) > 1 {
		return 0, "", "", nil, nil, errors.New("repeated page cursor")
	}
	if len(cursors) == 1 {
		after = cursors[0]
		if !validStorageName(after) {
			return 0, "", "", nil, nil, errors.New("invalid page cursor")
		}
	}
	prefixes := query["prefix"]
	if len(prefixes) > 1 {
		return 0, "", "", nil, nil, errors.New("repeated page prefix")
	}
	if len(prefixes) == 1 {
		prefix = prefixes[0]
		if !validStorageName(prefix) || !strings.HasSuffix(prefix, ".") ||
			(after != "" && !strings.HasPrefix(after, prefix)) {
			return 0, "", "", nil, nil, errors.New("invalid page prefix")
		}
	}
	versions := query["version"]
	if len(versions) > 1 {
		return 0, "", "", nil, nil, errors.New("repeated page version")
	}
	if len(versions) == 1 {
		parsed, err := strconv.ParseUint(versions[0], 10, 64)
		if err != nil {
			return 0, "", "", nil, nil, errors.New("invalid page version")
		}
		version = &parsed
	}
	totals := query["total"]
	if len(totals) > 1 {
		return 0, "", "", nil, nil, errors.New("repeated page total")
	}
	if len(totals) == 1 {
		parsed, err := strconv.ParseUint(totals[0], 10, 64)
		if err != nil {
			return 0, "", "", nil, nil, errors.New("invalid page total")
		}
		total = &parsed
	}
	if (version == nil) != (total == nil) || (after != "" && version == nil) {
		return 0, "", "", nil, nil, errors.New("page continuation needs both version and total")
	}
	return limit, after, prefix, version, total, nil
}

func storageRecordVersion(tx *database.Tx, accountID, lunaID string) (uint64, error) {
	var version uint64
	err := tx.QueryRow(`SELECT version FROM storage_record_versions WHERE account_id = ? AND luna_id = ?`, accountID, lunaID).Scan(&version)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return version, err
}

// storageNamePrefixEnd is the exclusive upper bound for all names beginning with prefix. The
// page prefix is validated to end in '.', whose next byte '/' bounds every allowed suffix.
func storageNamePrefixEnd(prefix string) string { return prefix[:len(prefix)-1] + "/" }

// SetSigningPublic registers a Luna's signing key from the request body (hex of its Ed25519 and ML-DSA public keys).
func (h StorageHandler) SetSigningPublic(w http.ResponseWriter, r *http.Request) {
	dev, ok := DeviceFrom(r.Context())
	if !ok {
		deviceCredentialError(w)
		return
	}
	lunaID := chi.URLParam(r, "id")
	if !storageLunaIDPattern.MatchString(lunaID) {
		JSONError(w, http.StatusBadRequest, "That Luna ID is not valid. Update Luna and try again.")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 2*lunaSigPublicLen+64))
	if err != nil {
		JSONError(w, http.StatusBadRequest, "Could not read that signing key. Try again.")
		return
	}
	tx, err := h.DB.BeginTx(r.Context(), nil)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not check this Luna. Try again.")
		return
	}
	defer tx.Rollback()
	current, err := lockDeviceAuth(tx, dev)
	if err != nil {
		writeDeviceAuthError(w, err)
		return
	}
	accountID := current.AccountID.String
	// This route can claim a Luna and consume the per-account cap, so it needs
	// the exclusive account fence just like a storage PUT.
	if err := database.LockStorageAccount(tx, accountID); err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not check this Luna. Try again.")
		return
	}
	// Same fences as a storage write: this route claims an identity, so the
	// entry behind it must belong to this device and be paid up.
	if entry, entryFound := resolveEntryReadOnly(tx, accountID, lunaID, current.ID); entryFound {
		allowed, err := lunaEntryDeviceAllows(tx, entry.ID, current.ID)
		if err != nil {
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not check this Luna. Try again.")
			return
		}
		if !allowed {
			JSONError(w, http.StatusForbidden, "This Luna's offsite storage belongs to another Luna on your account.")
			return
		}
		if !backupUnlockedForEntry(entry) {
			JSONError(w, http.StatusPaymentRequired, "Add a payment card at connect.luna.libreloom.org to store your offsite backup.")
			return
		}
	}
	if !setSigningPublic(tx, w, accountID, lunaID, current.ID, string(body)) {
		return
	}
	if err := commitDeviceTx(tx, dev); err != nil {
		writeStorageCommitError(w, err)
		return
	}
	JSON(w, http.StatusOK, map[string]any{"ok": true})
}

// RevokeUserShareLinks turns off this Luna's share link when a person is removed or their recovery
// phrase is replaced. A link is per Luna now, so it cannot be cut down to one person: the whole
// link is turned off and the owner makes a new one. Links created after the revocation are left on.
// The body's user_id is still validated so an old Luna's call is understood, but it no longer
// selects a scope.
func (h StorageHandler) RevokeUserShareLinks(w http.ResponseWriter, r *http.Request) {
	accountID, lunaID, _, ok := storageScope(h.Deps, w, r)
	if !ok {
		return
	}
	var req struct {
		UserID string `json:"user_id"`
		// Before is when Luna recorded the revocation; links made later are left on. 0 means all.
		Before int64 `json:"before"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, shareCreateBodyLimit)).Decode(&req); err != nil || !shareUserValuePattern.MatchString(req.UserID) || req.Before < 0 {
		JSONError(w, http.StatusBadRequest, "That person's ID is not valid. Update Luna and try again.")
		return
	}
	// storageScope has already checked that this device's Luna is this Luna, so one update is enough.
	before := req.Before
	if before == 0 {
		before = math.MaxInt64
	}
	if _, err := h.DB.Exec(`UPDATE share_links SET revoked_at = ? WHERE account_id = ? AND luna_id = ? AND revoked_at = 0 AND created_at <= ?`,
		time.Now().Unix(), accountID, lunaID, before); err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not turn off this link. Try again.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (h StorageHandler) Usage(w http.ResponseWriter, r *http.Request) {
	accountID, lunaID, _, ok := storageScope(h.Deps, w, r)
	if !ok {
		return
	}
	dev, _ := DeviceFrom(r.Context())
	if _, err := revalidateDeviceAuth(h.DB, dev); err != nil {
		writeDeviceAuthError(w, err)
		return
	}
	entry, err := entryForStorageTx(h.DB, accountID, lunaID, dev.ID)
	if err != nil {
		JSON(w, http.StatusOK, map[string]any{
			"used_bytes":  int64(0),
			"quota_bytes": accountBackupCapDefault(),
		})
		return
	}
	JSON(w, http.StatusOK, map[string]any{
		"used_bytes":  storedBytesForEntry(h.DB, entry),
		"quota_bytes": entryBackupCap(h.DB, entry),
	})
}

// backupUnlockedForEntry reports whether an entry's billing lets its Luna
// store offsite backups right now.
func backupUnlockedForEntry(e lunaEntry) bool {
	return billing.BackupsUnlocked(e.HasCard, e.BillingStatus)
}

// entryForStorageTx resolves the entry behind a storage identity inside a
// transaction: the identity's stamped entry, falling back to ensuring the
// bound device's entry (bindLuna has normally stamped it already).
func entryForStorageTx(exec storageQueryExec, accountID, lunaID, deviceID string) (lunaEntry, error) {
	entryID, err := entryIDForLunaIdentity(exec, accountID, lunaID)
	if err != nil {
		return lunaEntry{}, err
	}
	e, found, err := loadEntryBilling(exec, entryID)
	if err != nil {
		return lunaEntry{}, err
	}
	if !found {
		return lunaEntry{}, sql.ErrNoRows
	}
	return e, nil
}

// resolveEntryReadOnly finds an entry for precheck paths that must not
// write: the identity's stamped entry, else the device's current entry.
// found is false when neither exists yet (the fenced write path binds and
// decides authoritatively).
func resolveEntryReadOnly(exec storageQueryExec, accountID, lunaID, deviceID string) (lunaEntry, bool) {
	var entryID string
	_ = exec.QueryRow(`SELECT COALESCE(entry_id, '') FROM luna_ids WHERE account_id = ? AND luna_id = ?`,
		accountID, lunaID).Scan(&entryID)
	if entryID == "" {
		id, err := lunaEntryIDForDeviceTx(exec, accountID, deviceID)
		if err != nil || id == "" {
			return lunaEntry{}, false
		}
		entryID = id
	}
	e, found, err := loadEntryBilling(exec, entryID)
	return e, err == nil && found
}

// accountBackupCapDefault is the site-wide per-Luna storage cap used when an
// entry has no quota of its own.
func accountBackupCapDefault() int64 {
	if config.C.Backup.MaxAccountBytes > 0 {
		return config.C.Backup.MaxAccountBytes
	}
	return 2_000_000_000_000
}

// accountBackupCap reads one entry's cap by id. Kept for callers that hold
// only an entry id.
func accountBackupCap(exec storageQueryExec, entryID string) int64 {
	e, found, err := loadEntryBilling(exec, entryID)
	if err != nil || !found {
		return accountBackupCapDefault()
	}
	return entryBackupCap(exec, e)
}

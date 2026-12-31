package accounts

import (
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"log/slog"
	"sort"
	"strings"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/providers"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/store"
)

// PurgeStorage deletes an account's offsite storage: every pack and record blob
// in the store, then their metadata rows, share links and the account's Luna
// identities. A blob that is already gone counts as deleted. A local blob whose
// backend is not set up also counts as deleted, since it lives on this server. A
// B2 blob whose provider is not set up is an error: its bytes may still be in the
// offsite, so the rows are kept and a retry can find them. Any blob error stops the
// purge before rows are removed.
func PurgeStorage(ctx context.Context, db *database.DB, st store.Store, accountID string) error {
	return purgeStorage(ctx, db, st, accountID, "", nil, nil, false)
}

// PurgeStorageAnd runs finalize in the same transaction that removes the account's
// storage. Account-deletion callers use it so no new storage write can slip between
// storage cleanup and deleting the account row.
func PurgeStorageAnd(ctx context.Context, db *database.DB, st store.Store, accountID string, finalize func(*database.Tx) error) error {
	return purgeStorage(ctx, db, st, accountID, "", nil, finalize, false)
}

// PurgeLunaStorage deletes one Luna's offsite storage on an account: its pack and
// record blobs, their rows, its share links and its luna_ids row. Same blob rules
// as PurgeStorage. An empty lunaID deletes nothing, so a caller cannot wipe the
// whole account by accident.
func PurgeLunaStorage(ctx context.Context, db *database.DB, st store.Store, accountID, lunaID string) error {
	if lunaID == "" {
		return nil
	}
	return purgeStorage(ctx, db, st, accountID, lunaID, nil, nil, false)
}

// ErrLunaStillLinked means the identity is still the current one of a Luna that
// is linked on the account, so its backups are still in use and must not be
// deleted. Only an identity whose Luna left the account, or an earlier identity
// from before a factory reset, may go.
var ErrLunaStillLinked = errors.New("this Luna is still linked and using its storage")

// PurgeLunaStorageNow deletes one Luna's offsite storage right away, whether or
// not its purge_after says it is due. The account's delete action uses it. It
// takes the same claim as the retention purge, and a failed delete puts the
// identity back with the purge_after it had, so the person can try again. An
// identity that is still the current one of a linked Luna is refused with
// ErrLunaStillLinked; that check runs after the account storage lock is held, so
// a Luna re-paired just before the delete cannot lose its backups. An empty
// lunaID deletes nothing.
func PurgeLunaStorageNow(ctx context.Context, db *database.DB, st store.Store, accountID, lunaID string) error {
	if lunaID == "" {
		return nil
	}
	return purgeStorage(ctx, db, st, accountID, lunaID, nil, nil, true)
}

// PurgeEntryStorage deletes one Luna entry's offsite storage: every pack,
// record blob and pending-delete blob of the entry's offsite identities, their
// rows, share links and luna_ids rows. The lunas entry row itself is kept, so
// the Luna stays listed as a past Luna. Legacy identities with no entry id
// whose bound device is the entry's current device go with it. An entry with
// no identities deletes nothing.
func PurgeEntryStorage(ctx context.Context, db *database.DB, st store.Store, accountID, entryID string) error {
	if db == nil || accountID == "" || entryID == "" {
		return nil
	}
	var deviceID sql.NullString
	err := db.QueryRowContext(ctx, `SELECT device_id FROM lunas WHERE id = ? AND account_id = ?`, entryID, accountID).Scan(&deviceID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	rows, err := db.QueryContext(ctx, `SELECT luna_id FROM luna_ids WHERE account_id = ?
AND (entry_id = ? OR ((entry_id IS NULL OR entry_id = '') AND ? <> '' AND device_id = ?))`,
		accountID, entryID, deviceID.String, deviceID.String)
	if err != nil {
		return err
	}
	defer rows.Close()
	var lunaIDs []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return err
		}
		lunaIDs = append(lunaIDs, id)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(lunaIDs) == 0 {
		return nil
	}
	return purgeStorage(ctx, db, st, accountID, "", lunaIDs, nil, false)
}

// purgeStorage does the work for PurgeStorage, PurgeLunaStorage and
// PurgeEntryStorage. An empty lunaID with no lunaIDs means every Luna on the
// account; a lunaIDs list scopes the purge to those identities (entry purge,
// which never claims per-identity purge markers and never touches the entry
// row). force claims one Luna even when it is
// not due, for an immediate delete.
//
// For one Luna, the purge first claims it: purge_after moves to -1 while it is
// still due (or, with force, whatever it held), so a second run or a relink
// cannot overlap it. With force it also refuses an identity that is still the
// current one of a linked Luna. If the purge fails, the purge_after it claimed
// goes back to the value it had, so the next attempt can try again. A claim of
// -1 found by a non-forced purge can only be a crashed run's leftover, because
// every purge holds the account storage lock for its whole transaction; it is
// put back as -1 and claimed again on the next attempt. A forced purge turns
// that leftover into 0 instead, so a failed immediate delete is plainly
// retryable.
func purgeStorage(ctx context.Context, db *database.DB, st store.Store, accountID, lunaID string, lunaIDs []string, finalize func(*database.Tx) error, force bool) (err error) {
	if db == nil || accountID == "" {
		return nil
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := database.LockStorageAccount(tx, accountID); err != nil {
		return err
	}
	// The authoritative link check runs here, under the account storage lock, so
	// a Luna that was re-paired after a caller's own check cannot lose its current
	// identity's backups.
	if force && lunaID != "" {
		linked, err := lunaStillLinked(tx, accountID, lunaID)
		if err != nil {
			return err
		}
		if linked {
			return ErrLunaStillLinked
		}
	}
	var claimedPurgeAfter int64
	if lunaID != "" {
		var old int64
		var claimed bool
		var claimErr error
		if force {
			old, claimed, claimErr = claimLunaForcedPurgeExec(tx, accountID, lunaID)
		} else {
			old, claimed, claimErr = claimLunaForPurgeExec(tx, accountID, lunaID, time.Now().Unix())
		}
		if claimErr != nil {
			return claimErr
		}
		if !claimed {
			var exists int
			claimErr = tx.QueryRow(`SELECT 1 FROM luna_ids WHERE account_id = ? AND luna_id = ?`, accountID, lunaID).Scan(&exists)
			if claimErr == nil {
				return nil
			}
			if !errors.Is(claimErr, sql.ErrNoRows) {
				return claimErr
			}
		}
		claimedPurgeAfter = old
	}
	releaseClaim := func() {
		if lunaID != "" {
			_, _ = tx.Exec(`UPDATE luna_ids SET purge_after = ? WHERE account_id = ? AND luna_id = ? AND purge_after = -1`,
				claimedPurgeAfter, accountID, lunaID)
		}
	}
	lunaClause := ""
	args := []any{accountID}
	if lunaID != "" {
		lunaClause = " AND luna_id = ?"
		args = append(args, lunaID)
	} else if len(lunaIDs) > 0 {
		placeholders := make([]string, len(lunaIDs))
		for i, id := range lunaIDs {
			placeholders[i] = "?"
			args = append(args, id)
		}
		lunaClause = " AND luna_id IN (" + strings.Join(placeholders, ",") + ")"
	}
	type blob struct {
		backend, lunaID, slot, path string
		record                      bool
	}
	var blobs []blob
	// The account fence is held before inventory discovery so pack writes and new
	// Luna claims cannot appear after the purge has chosen its rows and blobs.
	// Record rows are read again after the per-Luna inventory locks below.
	inventorySet := map[string]struct{}{}
	if lunaID != "" {
		inventorySet[lunaID] = struct{}{}
	} else if len(lunaIDs) > 0 {
		for _, id := range lunaIDs {
			inventorySet[id] = struct{}{}
		}
	} else {
		lunas, err := tx.Query(`SELECT luna_id FROM luna_ids WHERE account_id = ?`, accountID)
		if err != nil {
			return err
		}
		for lunas.Next() {
			var id string
			if err := lunas.Scan(&id); err != nil {
				lunas.Close()
				return err
			}
			inventorySet[id] = struct{}{}
		}
		err = lunas.Err()
		lunas.Close()
		if err != nil {
			return err
		}
	}

	prows, err := tx.Query(`SELECT luna_id, id, COALESCE(storage_backend, '') FROM storage_packs WHERE account_id = ?`+lunaClause, args...)
	if err != nil {
		return err
	}
	for prows.Next() {
		var lunaID, id, backend string
		if err := prows.Scan(&lunaID, &id, &backend); err != nil {
			prows.Close()
			return err
		}
		blobs = append(blobs, blob{backend: backend, lunaID: lunaID, slot: store.StorageSlot(lunaID), path: store.StoragePackPath(id)})
	}
	err = prows.Err()
	prows.Close()
	if err != nil {
		return err
	}

	rrows, err := tx.Query(`SELECT DISTINCT luna_id FROM storage_records WHERE account_id = ?`+lunaClause, args...)
	if err != nil {
		return err
	}
	for rrows.Next() {
		var id string
		if err := rrows.Scan(&id); err != nil {
			rrows.Close()
			return err
		}
		inventorySet[id] = struct{}{}
	}
	err = rrows.Err()
	rrows.Close()
	if err != nil {
		return err
	}

	// Bytes still waiting out their delete grace period go with the rest.
	pend, err := tx.Query(`SELECT luna_id, path, storage_backend FROM storage_pending_deletes WHERE account_id = ?`+lunaClause, args...)
	if err != nil {
		return err
	}
	for pend.Next() {
		var lunaID, path, backend string
		if err := pend.Scan(&lunaID, &path, &backend); err != nil {
			pend.Close()
			return err
		}
		blobs = append(blobs, blob{backend: backend, lunaID: lunaID, slot: store.StorageSlot(lunaID), path: path})
	}
	err = pend.Err()
	pend.Close()
	if err != nil {
		return err
	}

	if len(blobs) > 0 && st == nil {
		return errors.New("offsite storage store is not configured")
	}
	lockedLunas := make([]string, 0, len(inventorySet))
	for id := range inventorySet {
		lockedLunas = append(lockedLunas, id)
	}
	sort.Strings(lockedLunas)
	for _, id := range lockedLunas {
		if err := database.LockStorageRecordInventory(tx, accountID, id); err != nil {
			return err
		}
	}
	// The lock wait may have allowed a PUT to finish after the initial scan. Read
	// current rows only after all known inventory locks are held so every removed
	// record has already had its generation invalidated.
	rrows, err = tx.Query(`SELECT luna_id, kind, name, COALESCE(storage_backend, '') FROM storage_records WHERE account_id = ?`+lunaClause, args...)
	if err != nil {
		return err
	}
	recordLunas := map[string]struct{}{}
	for rrows.Next() {
		var id, kind, name, backend string
		if err := rrows.Scan(&id, &kind, &name, &backend); err != nil {
			rrows.Close()
			return err
		}
		recordLunas[id] = struct{}{}
		blobs = append(blobs, blob{backend: backend, lunaID: id, slot: store.StorageSlot(id), path: store.StorageRecordPath(kind, name), record: true})
	}
	err = rrows.Err()
	rrows.Close()
	if err != nil {
		return err
	}
	if len(blobs) > 0 && st == nil {
		return errors.New("offsite storage store is not configured")
	}
	for id := range recordLunas {
		if err := database.BumpStorageRecordVersion(tx, accountID, id); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(`SAVEPOINT storage_purge_rows`); err != nil {
		return err
	}
	recordDeleteStarted := false
	for _, b := range blobs {
		if b.record {
			recordDeleteStarted = true
		}
		err := deleteBlob(st, b.backend, accountID, b.slot, b.path)
		switch {
		case err == nil, errors.Is(err, fs.ErrNotExist):
		case errors.Is(err, providers.ErrBackupNotConfigured) && b.backend == "local":
		default:
			// Give a per-Luna claim back and commit even when no record bytes were
			// touched, so a failed delete leaves a plain, retryable purge_after
			// instead of the -1 marker from an earlier crashed run.
			if recordDeleteStarted || lunaID != "" {
				releaseClaim()
				if commitErr := tx.Commit(); commitErr != nil {
					return errors.Join(err, commitErr)
				}
			}
			return err
		}
	}
	for _, table := range []string{"storage_packs", "storage_records", "storage_pending_deletes", "share_links"} {
		if _, err := tx.Exec(`DELETE FROM `+table+` WHERE account_id = ?`+lunaClause, args...); err != nil {
			if _, rollbackErr := tx.Exec(`ROLLBACK TO SAVEPOINT storage_purge_rows`); rollbackErr != nil {
				return errors.Join(err, rollbackErr)
			}
			releaseClaim()
			if commitErr := tx.Commit(); commitErr != nil {
				return errors.Join(err, commitErr)
			}
			return err
		}
	}
	if _, err := tx.Exec(`DELETE FROM luna_ids WHERE account_id = ?`+lunaClause, args...); err != nil {
		if _, rollbackErr := tx.Exec(`ROLLBACK TO SAVEPOINT storage_purge_rows`); rollbackErr != nil {
			return errors.Join(err, rollbackErr)
		}
		releaseClaim()
		if commitErr := tx.Commit(); commitErr != nil {
			return errors.Join(err, commitErr)
		}
		return err
	}
	if finalize != nil {
		if err := finalize(tx); err != nil {
			if _, rollbackErr := tx.Exec(`ROLLBACK TO SAVEPOINT storage_purge_rows`); rollbackErr != nil {
				return errors.Join(err, rollbackErr)
			}
			releaseClaim()
			if commitErr := tx.Commit(); commitErr != nil {
				return errors.Join(err, commitErr)
			}
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		if lunaID != "" {
			_, restoreErr := db.ExecContext(ctx, `UPDATE luna_ids SET purge_after = ? WHERE account_id = ? AND luna_id = ? AND purge_after = -1`,
				claimedPurgeAfter, accountID, lunaID)
			if restoreErr != nil {
				err = errors.Join(err, restoreErr)
			}
		}
		for id := range recordLunas {
			bumpErr := bumpStorageRecordInventory(db, accountID, id)
			if bumpErr != nil {
				err = errors.Join(err, bumpErr)
			}
		}
		return err
	}
	// The bytes are gone, so give the B2 buckets and keys back. This is best effort:
	// a bucket that cannot be deleted now is only a spare bucket, not lost data.
	//
	// It runs after the purge commits, not under the account storage lock: the
	// provisioner removes the bucket row through the shared pool, and on SQLite a
	// second connection cannot write while this goroutine holds the write lock,
	// so taking the lock around a release would stall every per-Luna purge. The
	// provider deletes the bucket before the key and its row, so a re-upload that
	// recreates the identity either leaves files in a bucket that is then kept, or
	// fails and retries with a fresh one.
	if rel, ok := st.(interface {
		ReleaseBuckets(accountID, lunaID string) error
	}); ok {
		release := func(slot string) {
			if relErr := rel.ReleaseBuckets(accountID, slot); relErr != nil && !errors.Is(relErr, providers.ErrBackupNotConfigured) {
				slog.Warn("purge storage: could not free Backblaze buckets", "error", relErr)
			}
		}
		if len(lunaIDs) > 0 {
			for _, id := range lunaIDs {
				release(id)
			}
		} else {
			release(lunaID)
		}
	}
	return nil
}

func bumpStorageRecordInventory(db *database.DB, accountID, lunaID string) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := database.BumpStorageRecordVersion(tx, accountID, lunaID); err != nil {
		return err
	}
	return tx.Commit()
}

// claimLunaForPurge sets a due Luna's purge_after to -1 and returns the value it had. A Luna at
// -1 was claimed by a purge that never finished, so it is claimed again to retry that purge. It
// reports false when the Luna is not due and not claimed, or is linked again.
type storagePurgeQueryExec interface {
	Exec(query string, args ...any) (sql.Result, error)
	QueryRow(query string, args ...any) *sql.Row
}

func claimLunaForPurge(ctx context.Context, db *database.DB, accountID, lunaID string, now int64) (int64, bool, error) {
	return claimLunaForPurgeExec(db, accountID, lunaID, now)
}

func claimLunaForPurgeExec(exec storagePurgeQueryExec, accountID, lunaID string, now int64) (int64, bool, error) {
	var old int64
	err := exec.QueryRow(`SELECT purge_after FROM luna_ids WHERE account_id = ? AND luna_id = ?`,
		accountID, lunaID).Scan(&old)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	res, err := exec.Exec(`UPDATE luna_ids SET purge_after = -1 WHERE account_id = ? AND luna_id = ? AND purge_after = ? AND (purge_after = -1 OR (purge_after > 0 AND purge_after <= ?))`,
		accountID, lunaID, old, now)
	if err != nil {
		return 0, false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, false, err
	}
	return old, n == 1, nil
}

// claimLunaForcedPurgeExec claims a Luna even when it is not due, for a delete
// the account asked for now. A purge cannot overlap this one: every purge holds
// the account storage lock for its whole transaction. A purge_after of -1 is
// therefore only a claim left behind by a purge that crashed, so it is claimed
// like any other value. The restore value comes back as 0 for it, so a failed
// delete leaves the identity retryable instead of looking forever in progress.
func claimLunaForcedPurgeExec(exec storagePurgeQueryExec, accountID, lunaID string) (int64, bool, error) {
	var old int64
	err := exec.QueryRow(`SELECT purge_after FROM luna_ids WHERE account_id = ? AND luna_id = ?`,
		accountID, lunaID).Scan(&old)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	restore := old
	if old == -1 {
		restore = 0
	}
	res, err := exec.Exec(`UPDATE luna_ids SET purge_after = -1 WHERE account_id = ? AND luna_id = ? AND purge_after = ?`,
		accountID, lunaID, old)
	if err != nil {
		return 0, false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, false, err
	}
	if n != 1 {
		// The identity changed under us; the delete did not start. Nothing that
		// keeps the account lock can write purge_after here, so this is a real
		// anomaly and the person can simply try again.
		return 0, false, errors.New("the Luna's identity changed before its delete started")
	}
	return restore, true, nil
}

// lunaStillLinked reports whether lunaID is the current identity of a Luna that
// is still linked on the account, so its backups are in use. It reads identities
// the way ListLunas does: rows in created_at then luna_id order, the newest per
// device, and a device only counts when it is joined on the same account. The
// caller holds the account storage lock, so a Luna cannot be paired or unlinked
// between this check and the rows the purge then removes. The delete handler
// keeps its own copy of this predicate for a fast 404 or 409 answer; this one is
// the one that decides.
func lunaStillLinked(tx *database.Tx, accountID, lunaID string) (bool, error) {
	rows, err := tx.Query(`SELECT l.luna_id, l.device_id, CASE WHEN d.id IS NULL THEN 0 ELSE 1 END
FROM luna_ids l
LEFT JOIN devices d ON d.id = l.device_id AND d.account_id = l.account_id
WHERE l.account_id = ? ORDER BY l.created_at, l.luna_id`, accountID)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	type identity struct {
		lunaID, deviceID string
		linked           bool
	}
	var identities []identity
	newest := map[string]int{}
	for rows.Next() {
		var it identity
		var linked int
		if err := rows.Scan(&it.lunaID, &it.deviceID, &linked); err != nil {
			return false, err
		}
		it.linked = linked == 1
		newest[it.deviceID] = len(identities)
		identities = append(identities, it)
	}
	if err := rows.Err(); err != nil {
		return false, err
	}
	for i, it := range identities {
		if it.lunaID == lunaID {
			return it.linked && newest[it.deviceID] == i, nil
		}
	}
	return false, nil
}

// deleteBlob removes a blob from the backend that recorded it, when the store can
// say which one that is. Rows without a recorded backend fall back to the store's
// own lookup.
func deleteBlob(st store.Store, backend, accountID, slot, path string) error {
	if ad, ok := st.(interface {
		DeleteBackend(backend, accountID, deviceID, relPath string) error
	}); ok && backend != "" {
		return ad.DeleteBackend(backend, accountID, slot, path)
	}
	return st.Delete(accountID, slot, path)
}

// pendingDeleteBatch is how many due blobs one pass removes.
const pendingDeleteBatch = 500

// pathIsLive says whether a stored pack or record row still points at a path.
type storageRowQuerier interface {
	QueryRow(query string, args ...any) *sql.Row
}

func pathIsLive(exec storageRowQuerier, accountID, lunaID, path string) (bool, error) {
	var n int
	var err error
	if id, ok := strings.CutPrefix(path, "packs/"); ok {
		err = exec.QueryRow(`SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = ? AND id = ?`,
			accountID, lunaID, id).Scan(&n)
	} else if rest, ok := strings.CutPrefix(path, "records/"); ok {
		kind, name, _ := strings.Cut(rest, "/")
		err = exec.QueryRow(`SELECT COUNT(*) FROM storage_records WHERE account_id = ? AND luna_id = ? AND kind = ? AND name = ?`,
			accountID, lunaID, kind, name).Scan(&n)
	}
	return n > 0, err
}

// ProcessPendingDeletes removes the bytes of packs and records that Luna deleted at least the grace
// period ago. A blob whose backend fails stays queued and is tried again on the next pass. It returns
// how many blobs it removed.
func ProcessPendingDeletes(ctx context.Context, db *database.DB, st store.Store, now int64) int {
	if db == nil || st == nil {
		return 0
	}
	rows, err := db.QueryContext(ctx, `SELECT account_id, luna_id, path, storage_backend FROM storage_pending_deletes
WHERE delete_after <= ? ORDER BY delete_after LIMIT ?`, now, pendingDeleteBatch)
	if err != nil {
		slog.Error("pending deletes: query", "error", err)
		return 0
	}
	type item struct{ account, luna, path, backend string }
	var due []item
	for rows.Next() {
		var it item
		if err := rows.Scan(&it.account, &it.luna, &it.path, &it.backend); err != nil {
			rows.Close()
			slog.Error("pending deletes: scan", "error", err)
			return 0
		}
		due = append(due, it)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		slog.Error("pending deletes: read", "error", err)
		return 0
	}
	removed := 0
	for _, it := range due {
		if ctx.Err() != nil {
			break
		}
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			slog.Warn("pending deletes: could not prepare a piece", "error", err)
			continue
		}
		// Deleting a blob must exclude every writer for this account until the
		// liveness check, object removal, and reminder removal have committed.
		// A shared write fence is insufficient here: a re-upload could otherwise
		// create a live row for bytes the worker is deleting.
		if err := database.LockStorageAccount(tx, it.account); err != nil {
			_ = tx.Rollback()
			slog.Warn("pending deletes: could not lock account storage", "error", err)
			continue
		}
		forget := func() error {
			_, err := tx.Exec(`DELETE FROM storage_pending_deletes WHERE account_id = ? AND luna_id = ? AND path = ?`,
				it.account, it.luna, it.path)
			return err
		}
		// Stored again since: the bytes are wanted, so only drop the reminder.
		if live, err := pathIsLive(tx, it.account, it.luna, it.path); err != nil {
			_ = tx.Rollback()
			slog.Warn("pending deletes: could not check a piece", "error", err)
			continue
		} else if live {
			if err := forget(); err != nil {
				_ = tx.Rollback()
				slog.Warn("pending deletes: could not forget a live piece", "error", err)
				continue
			}
			if err := tx.Commit(); err != nil {
				slog.Warn("pending deletes: could not finish a live piece", "error", err)
			}
			continue
		}
		err = deleteBlob(st, it.backend, it.account, store.StorageSlot(it.luna), it.path)
		if err != nil && !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, providers.ErrBackupNotConfigured) {
			_ = tx.Rollback()
			slog.Warn("pending deletes: a piece could not be removed yet", "backend", it.backend, "error", err)
			continue
		}
		if errors.Is(err, providers.ErrBackupNotConfigured) && it.backend != "local" {
			_ = tx.Rollback()
			continue
		}
		if err := forget(); err != nil {
			_ = tx.Rollback()
			slog.Warn("pending deletes: could not forget a removed piece", "error", err)
			continue
		}
		if err := tx.Commit(); err != nil {
			slog.Warn("pending deletes: could not finish a removed piece", "error", err)
			continue
		}
		removed++
	}
	return removed
}

func dropLiveRow(ctx context.Context, db *database.DB, accountID, lunaID, path string) error {
	if id, ok := strings.CutPrefix(path, "packs/"); ok {
		_, err := db.ExecContext(ctx, `DELETE FROM storage_packs WHERE account_id = ? AND luna_id = ? AND id = ?`, accountID, lunaID, id)
		return err
	} else if rest, ok := strings.CutPrefix(path, "records/"); ok {
		kind, name, _ := strings.Cut(rest, "/")
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		res, err := tx.Exec(`DELETE FROM storage_records WHERE account_id = ? AND luna_id = ? AND kind = ? AND name = ?`, accountID, lunaID, kind, name)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n > 0 {
			if err := database.BumpStorageRecordVersion(tx, accountID, lunaID); err != nil {
				return err
			}
		}
		return tx.Commit()
	}
	return nil
}

// RunPendingDeleteLoop removes due blobs once an hour until ctx ends.
func RunPendingDeleteLoop(ctx context.Context, db *database.DB, st store.Store) {
	t := time.NewTicker(time.Hour)
	defer t.Stop()
	for {
		ProcessPendingDeletes(ctx, db, st, time.Now().Unix())
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

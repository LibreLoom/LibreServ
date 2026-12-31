package handlers

import (
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/store"
)

// OffsiteReadHandler serves the account's own offsite backup data to its browser. Everything it
// returns is encrypted or signed by Luna; the browser checks it, Connect never opens it.
type OffsiteReadHandler struct{ Deps }

// readScope is what a caller may read on one Luna. The account owner and a
// share link both reach the Luna's whole encrypted store; the recovery phrase
// decides in the browser what decrypts.
type readScope struct {
	AccountID, LunaID string
}

// browserKinds are the record kinds a browser may read.
var browserKinds = map[string]bool{"snapshots": true, "keys": true, "recipients": true, "self": true, "pscopes": true, "psnapshots": true}

type storedRecord struct {
	Name string
	Data []byte
}

// offsiteAccountID returns the signed-in household account. It writes the error when there is none.
func offsiteAccountID(w http.ResponseWriter, r *http.Request) (string, bool) {
	acct, ok := AccountFrom(r.Context())
	if !ok || acct.ID == "" {
		JSONError(w, http.StatusUnauthorized, "Sign in again to see your offsite backups.")
		return "", false
	}
	return acct.ID, true
}

// offsiteLunaOnAccount reports whether a Luna has a row on the account. Any failure counts as no.
func offsiteLunaOnAccount(d Deps, accountID, lunaID string) bool {
	if !storageLunaIDPattern.MatchString(lunaID) {
		return false
	}
	var one int
	err := d.DB.QueryRow(`SELECT 1 FROM luna_ids WHERE account_id = ? AND luna_id = ?`,
		accountID, lunaID).Scan(&one)
	return err == nil
}

// ListLunas answers the Lunas on the signed-in account with their name, dates,
// stored size and last backup time. An unlinked Luna keeps the name and date it
// had, because its backups stay on the account.
func (h OffsiteReadHandler) ListLunas(w http.ResponseWriter, r *http.Request) {
	accountID, ok := offsiteAccountID(w, r)
	if !ok {
		return
	}
	// Size and last backup time come from rows Connect already holds, so nothing
	// is decrypted. Both grouped joins filter by account, so each one reads only
	// this account's rows through their (account_id, luna_id) keys.
	rows, err := h.DB.Query(`SELECT l.luna_id, l.name, d.name,
CASE WHEN d.id IS NULL THEN 0 ELSE 1 END, l.purge_after, l.device_id, COALESCE(l.entry_id, ''), l.created_at, l.unlinked_at,
COALESCE(sz.bytes, 0), COALESCE(lb.last_at, 0)
FROM luna_ids l
LEFT JOIN devices d ON d.id = l.device_id AND d.account_id = l.account_id
LEFT JOIN (
  SELECT luna_id, SUM(size) AS bytes FROM (
    SELECT luna_id, size FROM storage_packs WHERE account_id = ?
    UNION ALL
    SELECT luna_id, bytes FROM storage_records WHERE account_id = ?
    UNION ALL
    SELECT luna_id, size FROM storage_pending_deletes WHERE account_id = ?
  ) parts GROUP BY luna_id
) sz ON sz.luna_id = l.luna_id
LEFT JOIN (
  SELECT luna_id, MAX(last_at) AS last_at FROM (
    SELECT luna_id, created_at AS last_at FROM storage_packs WHERE account_id = ?
    UNION ALL
    SELECT luna_id, updated_at AS last_at FROM storage_records
    WHERE account_id = ? AND kind IN ('snapshots', 'psnapshots')
  ) stamps GROUP BY luna_id
) lb ON lb.luna_id = l.luna_id
WHERE l.account_id = ? ORDER BY l.created_at, l.luna_id`,
		accountID, accountID, accountID, accountID, accountID, accountID)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not list your Lunas. Try again.")
		return
	}
	defer rows.Close()
	type lunaItem struct {
		LunaID     string `json:"luna_id"`
		EntryID    string `json:"entry_id"`
		Name       string `json:"name"`
		Linked     bool   `json:"linked"`
		PurgeAfter int64  `json:"purge_after"`
		// BeforeReset is true for an offsite identity this Luna used before a factory reset
		// minted a newer one on the same device. Its backups stay, openable and billed to that Luna.
		BeforeReset  bool  `json:"before_reset"`
		CreatedAt    int64 `json:"created_at"`
		UnlinkedAt   int64 `json:"unlinked_at"`
		Size         int64 `json:"size"`
		LastBackupAt int64 `json:"last_backup_at"`
	}
	out := make([]lunaItem, 0)
	// Legacy identities carry no entry_id until their device writes again.
	// Resolve them read-only within this account so the website can group
	// them under their Luna; never create or move an entry on a listing path.
	resolvedEntries := map[string]string{}
	deviceOf := make([]string, 0)
	storedNames := make([]string, 0)
	deviceNames := make([]string, 0)
	newest := map[string]int{}
	for rows.Next() {
		var it lunaItem
		var storedName string
		var deviceName sql.NullString
		var linked int
		var deviceID string
		if err := rows.Scan(&it.LunaID, &storedName, &deviceName, &linked, &it.PurgeAfter, &deviceID, &it.EntryID,
			&it.CreatedAt, &it.UnlinkedAt, &it.Size, &it.LastBackupAt); err != nil {
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not list your Lunas. Try again.")
			return
		}
		it.Linked = linked == 1
		if it.EntryID == "" && deviceID != "" {
			if resolved, ok := resolvedEntries[deviceID]; ok {
				it.EntryID = resolved
			} else if resolved, err := lunaEntryIDForDeviceTx(h.DB, accountID, deviceID); err == nil {
				it.EntryID = resolved
				resolvedEntries[deviceID] = resolved
			} else {
				resolvedEntries[deviceID] = ""
			}
		}
		// -1 means a purge is running (or stopped mid-run): the browser only needs to know it is not scheduled.
		if it.PurgeAfter < 0 {
			it.PurgeAfter = 0
		}
		// Rows come oldest first, so the last one seen per device is its current identity.
		newest[deviceID] = len(out)
		deviceOf = append(deviceOf, deviceID)
		storedNames = append(storedNames, storedName)
		deviceNames = append(deviceNames, deviceName.String)
		out = append(out, it)
	}
	if err := rows.Err(); err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not list your Lunas. Try again.")
		return
	}
	for i := range out {
		out[i].BeforeReset = newest[deviceOf[i]] != i
		// A linked Luna shows the name it has now. An earlier identity, or one that
		// left the account, keeps the name stored back then: a later rename must not
		// rewrite the history of a past Luna. A linked device with no name (after a
		// revoke or recover, which clear it) keeps the identity's stored name.
		out[i].Name = storedNames[i]
		if out[i].Linked && !out[i].BeforeReset && deviceNames[i] != "" {
			out[i].Name = deviceNames[i]
		}
		if out[i].Name == "" {
			out[i].Name = deviceNames[i]
		}
	}
	JSON(w, http.StatusOK, map[string]any{"lunas": out})
}

// ListRecords answers one kind of record for a Luna on the signed-in account.
func (h OffsiteReadHandler) ListRecords(w http.ResponseWriter, r *http.Request) {
	accountID, ok := offsiteAccountID(w, r)
	if !ok {
		return
	}
	lunaID := chi.URLParam(r, "lunaID")
	if !offsiteLunaOnAccount(h.Deps, accountID, lunaID) {
		JSONError(w, http.StatusNotFound, "That Luna has no offsite backups on this account.")
		return
	}
	writeRecords(h.Deps, w, r, readScope{AccountID: accountID, LunaID: lunaID}, chi.URLParam(r, "kind"), "", r.Header.Get(privateTokenHeader), r.URL.Query().Get("namespace"))
}

// GetPack streams one pack of a Luna on the signed-in account.
func (h OffsiteReadHandler) GetPack(w http.ResponseWriter, r *http.Request) {
	accountID, ok := offsiteAccountID(w, r)
	if !ok {
		return
	}
	lunaID := chi.URLParam(r, "lunaID")
	if !offsiteLunaOnAccount(h.Deps, accountID, lunaID) {
		JSONError(w, http.StatusNotFound, "That Luna has no offsite backups on this account.")
		return
	}
	writePack(h.Deps, w, readScope{AccountID: accountID, LunaID: lunaID}, chi.URLParam(r, "id"), "", r, true)
}

// loadRecords reads every record of one kind for the scope's Luna, in name
// order. Callers that page use loadRecordPage.
func loadRecords(d Deps, s readScope, kind string) ([]storedRecord, error) {
	return loadRecordPage(d, s, kind, 0, 0)
}

// loadRecordPage reads one window of one kind. A zero limit keeps every row,
// for callers that already hold a bounded set.
func loadRecordPage(d Deps, s readScope, kind string, limit, offset int) ([]storedRecord, error) {
	query := `SELECT name FROM storage_records WHERE account_id = ? AND luna_id = ? AND kind = ? ORDER BY name`
	args := []any{s.AccountID, s.LunaID, kind}
	if limit > 0 {
		query += ` LIMIT ? OFFSET ?`
		args = append(args, limit, offset)
	}
	rows, err := d.DB.Query(query, args...)
	if err != nil {
		return nil, err
	}
	var names []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			rows.Close()
			return nil, err
		}
		names = append(names, name)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	out := make([]storedRecord, 0, len(names))
	for _, name := range names {
		rc, err := d.Store.Get(s.AccountID, store.StorageSlot(s.LunaID), store.StorageRecordPath(kind, name))
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		data, err := io.ReadAll(io.LimitReader(rc, maxStorageRecordBytes+1))
		rc.Close()
		if err != nil {
			return nil, err
		}
		if len(data) > maxStorageRecordBytes {
			return nil, fmt.Errorf("record %s/%s is larger than %d bytes", kind, name, maxStorageRecordBytes)
		}
		out = append(out, storedRecord{Name: name, Data: data})
	}
	return out, nil
}

// privateTokenHeader carries the private session token that opens a private scope.
const privateTokenHeader = "X-Private-Token"

// privatePackReadErr is the 500 answer when a pack's private scope cannot be checked.
const privatePackReadErr = "Offsite storage could not read this backup. Try again."

// writeRecords and writePack do the HTTP part for both the account and share routes.
// linkID is the share link, or "" for the account owner. token is the X-Private-Token header.
// namespace is only read for pscopes: the opaque private namespace the browser derived from the phrase.
const (
	shareRecordPage    = 50
	shareRecordPageMax = 100
)

// recordPageWindow reads the requested window, with a small default and a
// hard ceiling so one request cannot load a whole large record set.
func recordPageWindow(r *http.Request) (int, int) {
	offset := 0
	if parsed, err := strconv.Atoi(r.URL.Query().Get("offset")); err == nil && parsed > 0 {
		offset = parsed
	}
	limit := shareRecordPage
	if parsed, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && parsed > 0 {
		limit = min(parsed, shareRecordPageMax)
	}
	return limit, offset
}

func countRecords(d Deps, s readScope, kind string) (int, error) {
	var total int
	err := d.DB.QueryRow(`SELECT COUNT(*) FROM storage_records WHERE account_id = ? AND luna_id = ? AND kind = ?`,
		s.AccountID, s.LunaID, kind).Scan(&total)
	return total, err
}

func writeRecords(d Deps, w http.ResponseWriter, r *http.Request, s readScope, kind, linkID, token, namespace string) {
	if !browserKinds[kind] {
		JSONError(w, http.StatusNotFound, "That kind of backup record is not available.")
		return
	}
	const readErr = "Offsite storage could not read this backup. Try again."
	limit, offset := recordPageWindow(r)
	prefix := ""
	if kind == "psnapshots" {
		scope, err := privateSessionScope(d, s, linkID, token, time.Now())
		if err != nil {
			JSONError(w, http.StatusInternalServerError, readErr)
			return
		}
		if scope == "" {
			JSONError(w, http.StatusForbidden, privateTokenMessage)
			return
		}
		prefix = scope + "."
	}
	recs, err := loadRecordPage(d, s, kind, limit, offset)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, readErr)
		return
	}
	recordCount, err := countRecords(d, s, kind)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, readErr)
		return
	}
	pageLen := len(recs)
	if kind == "pscopes" {
		recs, err = filterPrivateScopes(d, s, recs, namespace)
		if err != nil {
			JSONError(w, http.StatusInternalServerError, readErr)
			return
		}
	}
	if prefix != "" {
		recs = keepWithPrefix(recs, prefix)
	}

	type recordItem struct {
		Name string `json:"name"`
		Data string `json:"data"`
	}
	out := make([]recordItem, 0, len(recs))
	var egressBytes int64
	for _, rec := range recs {
		egressBytes += int64(len(rec.Data))
		out = append(out, recordItem{Name: rec.Name, Data: base64.StdEncoding.EncodeToString(rec.Data)})
	}
	if egressBytes > 0 {
		recordEgressForIdentity(d.DB, s.AccountID, s.LunaID, egressBytes)
	}
	var next any
	if page := offset + pageLen; page < recordCount && pageLen > 0 {
		next = page
	}
	JSON(w, http.StatusOK, map[string]any{
		"records":     out,
		"next_offset": next,
		"total":       recordCount,
	})
}

// privateNamespacePattern is the shape of a private namespace: 32 lowercase hex characters.
var privateNamespacePattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

// filterPrivateScopes keeps the pscopes records of one private namespace, and nothing without one.
// Connect never lists private records before the browser asks for the namespace it derived from the
// phrase, so a missing, malformed or unused namespace all give the same empty answer.
func filterPrivateScopes(d Deps, s readScope, recs []storedRecord, namespace string) ([]storedRecord, error) {
	out := []storedRecord{}
	if !privateNamespacePattern.MatchString(namespace) {
		return out, nil
	}
	_, signingHex, found, err := lookupLuna(d, s.AccountID, s.LunaID)
	if err != nil {
		return nil, err
	}
	if !found {
		return out, nil
	}
	for _, rec := range recs {
		parsed, ok := parseScopeRecord(rec.Data, signingHex)
		// The signed record's user_id field carries the namespace, never a Luna user ID.
		if ok && parsed.UserID == namespace {
			out = append(out, rec)
		}
	}
	return out, nil
}

// keepWithPrefix keeps the records whose name starts with prefix.
func keepWithPrefix(recs []storedRecord, prefix string) []storedRecord {
	out := make([]storedRecord, 0, len(recs))
	for _, rec := range recs {
		if strings.HasPrefix(rec.Name, prefix) {
			out = append(out, rec)
		}
	}
	return out
}

// writePack streams one pack to the scope and returns the bytes it wrote, even when the copy
// stops early. Every refusal gets the same answer, so a caller cannot tell a pack that is missing
// from one it may not see. A pack in a private scope needs a session token for that scope: the
// account owner gets a 403 without one, and a share link gets the same 404 as any other refusal.
// linkID is the share link, or "" for the account owner. cache lets a pack the owner asked for be
// kept by the browser: a share link's own Cache-Control stands, because a link can be withdrawn.
func writePack(d Deps, w http.ResponseWriter, s readScope, packID, linkID string, r *http.Request, cache bool) int64 {
	notFound := func() {
		JSONError(w, http.StatusNotFound, "That backup file is not in offsite storage.")
	}
	if !storagePackIDPattern.MatchString(packID) {
		notFound()
		return 0
	}
	var packScope string
	var packSize int64
	if err := d.DB.QueryRow(`SELECT scope, size FROM storage_packs WHERE account_id = ? AND luna_id = ? AND id = ?`,
		s.AccountID, s.LunaID, packID).Scan(&packScope, &packSize); err != nil {
		notFound()
		return 0
	}
	token := r.Header.Get(privateTokenHeader)
	_, isPrivate, err := loadScopeRecord(d, s, packScope)
	if err != nil {
		slog.Error("offsite backup: could not check a pack's private scope",
			"account", s.AccountID, "luna", s.LunaID, "pack", packID, "error", err)
		JSONError(w, http.StatusInternalServerError, privatePackReadErr)
		return 0
	}
	if isPrivate {
		sess, err := privateSessionScope(d, s, linkID, token, time.Now())
		if err != nil {
			slog.Error("offsite backup: could not read the pack's private session",
				"account", s.AccountID, "luna", s.LunaID, "pack", packID, "error", err)
			JSONError(w, http.StatusInternalServerError, privatePackReadErr)
			return 0
		}
		if sess != packScope {
			if linkID == "" {
				JSONError(w, http.StatusForbidden, privateTokenMessage)
			} else {
				notFound()
			}
			return 0
		}
	}
	rc, err := d.Store.Get(s.AccountID, store.StorageSlot(s.LunaID), store.StoragePackPath(packID))
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			slog.Error("offsite backup: could not read a pack",
				"account", s.AccountID, "luna", s.LunaID, "pack", packID, "error", err)
		}
		notFound()
		return 0
	}
	defer rc.Close()
	// A pack's id is the SHA-256 of its bytes, so it never changes. Letting the browser keep it makes
	// a second look at the same backup free, and saves Backblaze the transfer.
	etag := `"` + packID + `"`
	w.Header().Set("Content-Type", "application/octet-stream")
	// Older rows may not have recorded a size; without one the response stays chunked rather than
	// claiming zero bytes and truncating the pack.
	if packSize > 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(packSize, 10))
	}
	w.Header().Set("ETag", etag)
	if cache {
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	}
	if seen := r.Header.Get("If-None-Match"); seen != "" && strings.Contains(seen, etag) {
		w.Header().Del("Content-Length")
		w.WriteHeader(http.StatusNotModified)
		return 0
	}
	n, _ := io.Copy(w, rc)
	if n > 0 {
		recordEgressForIdentity(d.DB, s.AccountID, s.LunaID, n)
	}
	return n
}

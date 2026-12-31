package handlers

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
)

// Share links let an Admin send one Luna's offsite backups to whoever holds a
// recovery phrase. There is one live link per Luna; making a new one turns the
// old one off. The link reaches the Luna's encrypted records and packs, and the
// phrase decides which of them decrypt. A link alone opens nothing.
//
// The token is 32 random bytes, shown once on create. Only its sha256 is stored.
// The web app puts the token in the URL fragment, so it never reaches server
// logs or a Referer, and it sends it in the X-Share-Token header. A link lives
// shareLinkTTL, and it is dead once revoked, replaced, or expired. Unknown,
// expired and revoked links all get the same 404, so nobody can probe which
// tokens exist.

const (
	shareLinkTTL         = 7 * 24 * time.Hour
	shareTokenHeader     = "X-Share-Token"
	shareGoneMessage     = "This link has expired, was turned off, or is not complete. Ask the person who sent it for a new one."
	shareReadErrMessage  = "Offsite storage could not open this link. Try again."
	shareLunaMessage     = "Choose a Luna to share."
	shareNoLunaMessage   = "That Luna has no offsite backups on this account."
	shareAlreadyOff      = "That link is already off."
	shareBusyMessage     = "A link was just made for this Luna. Reload the page and try again."
	shareCreateBodyLimit = 4096
	shareEgressMessage   = "This link has reached its download limit. Ask the person who sent it for a new link."
	// shareEgressFallbackCap is the download limit (2 TB) for a Luna with no stored packs.
	shareEgressFallbackCap int64 = 2 << 40
)

// ShareLinkHandler makes, lists and turns off share links, and serves what a link may read.
type ShareLinkHandler struct{ Deps }

// newShareToken returns 32 random bytes as 43 URL-safe characters.
func newShareToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// writeShareGone writes the one answer for every link that cannot be used.
func writeShareGone(w http.ResponseWriter) {
	JSONError(w, http.StatusNotFound, shareGoneMessage)
}

// resolveShare reads X-Share-Token and returns the live link's Luna and id. When
// the link is unknown, expired or revoked, it writes the 404 and returns false.
func resolveShare(d Deps, w http.ResponseWriter, r *http.Request, now time.Time) (readScope, string, bool) {
	token := r.Header.Get(shareTokenHeader)
	if token == "" || len(token) > 64 {
		writeShareGone(w)
		return readScope{}, "", false
	}
	var id string
	var s readScope
	err := d.DB.QueryRow(`SELECT id, account_id, luna_id FROM share_links
WHERE token_hash = ? AND revoked_at = 0 AND expires_at > ?`,
		security.HashToken(token), now.Unix()).Scan(&id, &s.AccountID, &s.LunaID)
	if errors.Is(err, sql.ErrNoRows) {
		writeShareGone(w)
		return readScope{}, "", false
	}
	if err != nil {
		JSONError(w, http.StatusInternalServerError, shareReadErrMessage)
		return readScope{}, "", false
	}
	return s, id, true
}

// Create makes a Luna's one live share link, turning off the previous one.
func (h ShareLinkHandler) Create(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	accountID, ok := offsiteAccountID(w, r)
	if !ok {
		return
	}
	var req struct {
		LunaID string `json:"luna_id"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, shareCreateBodyLimit)).Decode(&req); err != nil {
		JSONError(w, http.StatusBadRequest, shareLunaMessage)
		return
	}
	if !offsiteLunaOnAccount(h.Deps, accountID, req.LunaID) {
		JSONError(w, http.StatusNotFound, shareNoLunaMessage)
		return
	}

	token, err := newShareToken()
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not make a link. Try again.")
		return
	}
	id := security.NewID("share")
	now := time.Now()
	expiresAt := now.Add(shareLinkTTL).Unix()

	tx, err := h.DB.BeginTx(r.Context(), nil)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not make a link. Try again.")
		return
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(r.Context(), `UPDATE share_links SET revoked_at = ?
WHERE account_id = ? AND luna_id = ? AND revoked_at = 0`, now.Unix(), accountID, req.LunaID); err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not make a link. Try again.")
		return
	}
	if _, err := tx.ExecContext(r.Context(), `INSERT INTO share_links (id, account_id, luna_id, token_hash, created_at, expires_at)
VALUES (?, ?, ?, ?, ?, ?)`, id, accountID, req.LunaID, security.HashToken(token),
		now.Unix(), expiresAt); err != nil {
		if database.IsUniqueViolation(err) {
			JSONError(w, http.StatusConflict, shareBusyMessage)
			return
		}
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not make a link. Try again.")
		return
	}
	if err := tx.Commit(); err != nil {
		if database.IsUniqueViolation(err) {
			JSONError(w, http.StatusConflict, shareBusyMessage)
			return
		}
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not make a link. Try again.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{"id": id, "token": token, "expires_at": expiresAt})
}

// List answers the signed-in account's active share links, newest first.
func (h ShareLinkHandler) List(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	accountID, ok := offsiteAccountID(w, r)
	if !ok {
		return
	}
	rows, err := h.DB.Query(`SELECT id, luna_id, created_at, expires_at, last_opened_at
FROM share_links WHERE account_id = ? AND revoked_at = 0 AND expires_at > ?
ORDER BY created_at DESC, id DESC`, accountID, time.Now().Unix())
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not list your links. Try again.")
		return
	}
	defer rows.Close()
	type linkItem struct {
		ID           string `json:"id"`
		LunaID       string `json:"luna_id"`
		CreatedAt    int64  `json:"created_at"`
		ExpiresAt    int64  `json:"expires_at"`
		LastOpenedAt int64  `json:"last_opened_at"`
	}
	out := make([]linkItem, 0)
	for rows.Next() {
		var it linkItem
		if err := rows.Scan(&it.ID, &it.LunaID, &it.CreatedAt, &it.ExpiresAt, &it.LastOpenedAt); err != nil {
			JSONError(w, http.StatusInternalServerError, "Offsite storage could not list your links. Try again.")
			return
		}
		out = append(out, it)
	}
	if err := rows.Err(); err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not list your links. Try again.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{"links": out})
}

// Revoke turns off one of the signed-in account's share links.
func (h ShareLinkHandler) Revoke(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	accountID, ok := offsiteAccountID(w, r)
	if !ok {
		return
	}
	res, err := h.DB.Exec(`UPDATE share_links SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at = 0`,
		time.Now().Unix(), chi.URLParam(r, "id"), accountID)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Offsite storage could not turn off this link. Try again.")
		return
	}
	if n, err := res.RowsAffected(); err != nil || n == 0 {
		JSONError(w, http.StatusNotFound, shareAlreadyOff)
		return
	}
	JSON(w, http.StatusOK, map[string]any{"ok": true})
}

// Info tells the link page which Luna it reaches. It counts as opening the link.
func (h ShareLinkHandler) Info(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	now := time.Now()
	scope, linkID, ok := resolveShare(h.Deps, w, r, now)
	if !ok {
		return
	}
	var lunaName, sentBy string
	var expiresAt int64
	if err := h.DB.QueryRow(`SELECT COALESCE(NULLIF(d.name, ''), NULLIF(l.name, ''), ''), a.email, s.expires_at
FROM share_links s
JOIN accounts a ON a.id = s.account_id
LEFT JOIN luna_ids l ON l.account_id = s.account_id AND l.luna_id = s.luna_id
LEFT JOIN devices d ON d.id = l.device_id AND d.account_id = l.account_id
WHERE s.id = ?`, linkID).Scan(&lunaName, &sentBy, &expiresAt); err != nil {
		JSONError(w, http.StatusInternalServerError, shareReadErrMessage)
		return
	}
	if _, err := h.DB.Exec(`UPDATE share_links SET last_opened_at = ? WHERE id = ?`, now.Unix(), linkID); err != nil {
		JSONError(w, http.StatusInternalServerError, shareReadErrMessage)
		return
	}
	JSON(w, http.StatusOK, map[string]any{
		"luna_id":    scope.LunaID,
		"luna_name":  lunaName,
		"sent_by":    sentBy,
		"expires_at": expiresAt,
	})
}

// Records answers one kind of record for the Luna.
func (h ShareLinkHandler) Records(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	scope, linkID, ok := resolveShare(h.Deps, w, r, time.Now())
	if !ok {
		return
	}
	writeRecords(h.Deps, w, r, scope, chi.URLParam(r, "kind"), linkID, r.Header.Get(privateTokenHeader), r.URL.Query().Get("namespace"))
}

// Pack streams one pack the Luna holds. Each link may download up to 3 times the
// Luna's stored bytes, or 2 TB when the Luna has no packs; after that it answers
// 429. The pack's size is reserved before it streams, so downloads started
// together cannot all pass the limit.
func (h ShareLinkHandler) Pack(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	scope, linkID, ok := resolveShare(h.Deps, w, r, time.Now())
	if !ok {
		return
	}
	reserved, ok := reserveShareEgress(h.Deps, w, scope, linkID, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	n := writePack(h.Deps, w, scope, chi.URLParam(r, "id"), linkID, r, false)
	// Swap the reservation for what was actually sent.
	if delta := n - reserved; delta != 0 {
		_, _ = h.DB.Exec(`UPDATE share_links
SET egress_bytes = CASE WHEN egress_bytes + ? < 0 THEN 0 ELSE egress_bytes + ? END WHERE id = ?`,
			delta, delta, linkID)
	}
}

// shareEgressCap is 3 times the bytes stored for the link's Luna, or the 2 TB fallback when that is 0.
func shareEgressCap(d Deps, accountID, lunaID string) (int64, error) {
	var stored int64
	if err := d.DB.QueryRow(`SELECT COALESCE(SUM(size), 0) FROM storage_packs WHERE account_id = ? AND luna_id = ?`,
		accountID, lunaID).Scan(&stored); err != nil {
		return 0, err
	}
	if stored == 0 {
		return shareEgressFallbackCap, nil
	}
	return 3 * stored, nil
}

// reserveShareEgress adds the pack's size to the link's download count when the link is still under
// its limit, in one statement, and returns the size it reserved. It writes the answer and returns
// false when the link has used up its limit or the limit cannot be read. A pack that is not stored
// reserves nothing, and the pack call answers 404 for it.
func reserveShareEgress(d Deps, w http.ResponseWriter, scope readScope, linkID, packID string) (int64, bool) {
	limit, err := shareEgressCap(d, scope.AccountID, scope.LunaID)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, shareReadErrMessage)
		return 0, false
	}
	var size int64
	if storagePackIDPattern.MatchString(packID) {
		_ = d.DB.QueryRow(`SELECT size FROM storage_packs WHERE account_id = ? AND luna_id = ? AND id = ?`,
			scope.AccountID, scope.LunaID, packID).Scan(&size)
	}
	res, err := d.DB.Exec(`UPDATE share_links SET egress_bytes = egress_bytes + ? WHERE id = ? AND egress_bytes < ?`,
		size, linkID, limit)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, shareReadErrMessage)
		return 0, false
	}
	if n, _ := res.RowsAffected(); n != 1 {
		JSONError(w, http.StatusTooManyRequests, shareEgressMessage)
		return 0, false
	}
	return size, true
}

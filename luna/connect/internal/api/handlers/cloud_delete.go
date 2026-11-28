package handlers

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/accounts"
)

// lunaDeleteNotFound is the answer for an identity that is not on the account.
const lunaDeleteNotFound = "That Luna has no cloud backups on this account."

// lunaDeleteStillLinked is the 409 answer for an identity whose Luna is still
// linked on the account: its backups are still in use.
const lunaDeleteStillLinked = "A Luna that is still on this account keeps its backups. Disconnect it on the Luna Connect website first."

// deleteLunaReadErr is the 500 answer when the identities cannot be read.
const deleteLunaReadErr = "Cloud storage could not delete these backups. Try again."

// deleteLunaFailedErr is the 500 answer when the purge itself fails.
const deleteLunaFailedErr = "Could not delete these backups. Try again."

// DeleteLuna deletes one Luna identity's whole backup group from the account.
// The account password is checked first, exactly like Recover. Only an identity
// that is no longer the current one of a linked Luna may go; a Luna that is still
// linked keeps its backups until it is disconnected on this site, and the purge
// enforces that again under the account storage lock. The device row and its
// token are never touched. Billing is a month-to-date average of hourly samples,
// so a later sample only starts to dilute the old total; the UI says nothing
// about billing.
func (h CloudReadHandler) DeleteLuna(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	acct, ok := AccountFrom(r.Context())
	if !ok || !acct.EmailVerified {
		JSONError(w, http.StatusForbidden, "Verify your email address to continue.")
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Password == "" {
		JSONError(w, http.StatusBadRequest, "Enter your account password to delete these backups.")
		return
	}
	if status, message := verifyAccountPassword(h.DB, r, acct, req.Password,
		"That password is wrong. These backups were not deleted."); status != 0 {
		JSONError(w, status, message)
		return
	}
	lunaID := chi.URLParam(r, "lunaID")
	if status, message := lunaDeleteRefusal(h.Deps, acct.ID, lunaID); status != 0 {
		JSONError(w, status, message)
		return
	}
	err := accounts.PurgeLunaStorageNow(r.Context(), h.DB, h.Store, acct.ID, lunaID)
	if errors.Is(err, accounts.ErrLunaStillLinked) {
		JSONError(w, http.StatusConflict, lunaDeleteStillLinked)
		return
	}
	if err != nil {
		JSONError(w, http.StatusInternalServerError, deleteLunaFailedErr)
		return
	}
	JSON(w, http.StatusOK, map[string]any{"deleted": true})
}

// lunaDeleteRefusal says whether an identity may be deleted, for a fast and
// friendly answer before the purge runs. An identity that is not on the account
// is a 404. The current identity of a Luna that is still linked is a 409: its
// backups are still in use. An earlier identity (before a factory reset) and an
// identity whose Luna left the account may go.
//
// It finds the current identity the way ListLunas does: rows in created_at then
// luna_id order, newest per device. A device row that belongs to another account
// is not a link, also as ListLunas has it. This check is not the one that decides:
// a Luna can be re-paired between it and the purge, so the purge repeats it under
// the account storage lock.
func lunaDeleteRefusal(d Deps, accountID, lunaID string) (int, string) {
	if !storageLunaIDPattern.MatchString(lunaID) {
		return http.StatusNotFound, lunaDeleteNotFound
	}
	rows, err := d.DB.Query(`SELECT l.luna_id, l.device_id, CASE WHEN d.id IS NULL THEN 0 ELSE 1 END
FROM luna_ids l
LEFT JOIN devices d ON d.id = l.device_id AND d.account_id = l.account_id
WHERE l.account_id = ? ORDER BY l.created_at, l.luna_id`, accountID)
	if err != nil {
		return http.StatusInternalServerError, deleteLunaReadErr
	}
	defer rows.Close()
	type identity struct {
		lunaID   string
		deviceID string
		linked   bool
	}
	var identities []identity
	newest := map[string]int{}
	for rows.Next() {
		var it identity
		var linked int
		if err := rows.Scan(&it.lunaID, &it.deviceID, &linked); err != nil {
			return http.StatusInternalServerError, deleteLunaReadErr
		}
		it.linked = linked == 1
		newest[it.deviceID] = len(identities)
		identities = append(identities, it)
	}
	if err := rows.Err(); err != nil {
		return http.StatusInternalServerError, deleteLunaReadErr
	}
	for i, it := range identities {
		if it.lunaID != lunaID {
			continue
		}
		if it.linked && newest[it.deviceID] == i {
			return http.StatusConflict, lunaDeleteStillLinked
		}
		return 0, ""
	}
	return http.StatusNotFound, lunaDeleteNotFound
}

package handlers

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"golang.org/x/crypto/bcrypt"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/auth"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
)

// Revoke is the account's emergency invalidation action. Unlike unbind, the
// account link remains so the owner can recover the Luna with password step-up.
func (h DeviceHandler) Revoke(w http.ResponseWriter, r *http.Request) {
	acct, ok := AccountFrom(r.Context())
	if !ok || !acct.EmailVerified {
		JSONError(w, http.StatusForbidden, "Verify your email address to continue.")
		return
	}
	d, found, err := loadAccountDevice(h.DB, chi.URLParam(r, "deviceID"), acct.ID)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not revoke this Luna. Try again.")
		return
	}
	if !found {
		JSONError(w, http.StatusNotFound, "That Luna is not on this account.")
		return
	}
	if d.State == "revoked" {
		JSON(w, http.StatusOK, map[string]any{"ok": true, "id": d.ID, "status": "revoked"})
		return
	}
	if d.State == "unbound" {
		JSONError(w, http.StatusConflict, "That Luna is not linked to this account.")
		return
	}
	if err := revokeDevice(h.Deps, d, acct.ID); err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not revoke this Luna. Try again.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{"ok": true, "id": d.ID, "status": "revoked"})
}

func loadAccountDevice(db *database.DB, deviceID, accountID string) (Device, bool, error) {
	var d Device
	var account, sub, tunnelID, name, state sql.NullString
	err := db.QueryRow(`SELECT id, account_id, COALESCE(subdomain,''), COALESCE(tunnel_id,''),
 COALESCE(name,''), COALESCE(state,'unbound') FROM devices WHERE id = ?`, deviceID).
		Scan(&d.ID, &account, &sub, &tunnelID, &name, &state)
	if errors.Is(err, sql.ErrNoRows) {
		return Device{}, false, nil
	}
	if err != nil {
		return Device{}, false, err
	}
	if !account.Valid || account.String != accountID {
		return Device{}, false, nil
	}
	d.AccountID = account
	d.Subdomain = sub.String
	d.TunnelID = tunnelID.String
	d.Name = name.String
	d.State = state.String
	return d, true, nil
}

// passwordCheckErr is the answer when the account's stored password cannot be
// read. It is not a wrong guess, so it charges no sign-in attempt.
const passwordCheckErr = "Could not check your password. Try again."

// verifyAccountPassword re-checks the signed-in account's current password
// before a sensitive device action. It shares sign-in's persisted limits: a
// correct password is accepted even when the per-account bucket is full and
// then clears it, while a wrong password charges both buckets. A missing
// account row still runs a dummy bcrypt compare so timing never says which.
// A database read error answers 500 and charges nothing. A zero status means
// the password is correct.
func verifyAccountPassword(db *database.DB, r *http.Request, acct Account, password, wrongMessage string) (int, string) {
	email := strings.ToLower(strings.TrimSpace(acct.Email))
	ip := ClientIP(r)
	if authBlocked(db, ip, email, authAttemptMax, authAttemptWindow) {
		return http.StatusTooManyRequests, "Too many tries from this network. Wait a few minutes, then try again."
	}
	accountKey := signInAccountKey("customer", email)
	accountCapped := guessBlocked(db, accountKey, signInAccountAttemptMax, signInAccountAttemptWindow)
	var hash string
	err := db.QueryRow(`SELECT password_hash FROM accounts WHERE id = ?`, acct.ID).Scan(&hash)
	if errors.Is(err, sql.ErrNoRows) {
		_ = auth.VerifyDummyPassword(password)
	} else if err != nil {
		return http.StatusInternalServerError, passwordCheckErr
	}
	if err != nil || bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)) != nil {
		if accountCapped {
			return http.StatusTooManyRequests, "Too many tries from this network. Wait a few minutes, then try again."
		}
		_ = allowAuthAttempt(db, ip, email, authAttemptMax, authAttemptWindow)
		_ = allowGuess(db, accountKey, signInAccountAttemptMax, signInAccountAttemptWindow)
		return http.StatusForbidden, wrongMessage
	}
	clearSignInAccountAttempts(db, accountKey)
	return 0, ""
}

// RevealDeviceToken opens the sealed copy of this account's device token after
// the account owner re-enters their current password. It is the only account
// route that returns a full token; the devices list carries only a hint and
// whether revealing is possible. The password is checked before the device is
// read, so a signed-in session alone cannot probe another account's Luna.
func (h DeviceHandler) RevealDeviceToken(w http.ResponseWriter, r *http.Request) {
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
		JSONError(w, http.StatusBadRequest, "Enter your Luna Connect account password to see this device token.")
		return
	}
	if status, message := verifyAccountPassword(h.DB, r, acct, req.Password, "That password is wrong. The device token was not shown."); status != 0 {
		JSONError(w, status, message)
		return
	}
	var hint, sealed string
	err := h.DB.QueryRowContext(r.Context(),
		`SELECT COALESCE(device_token_hint,''), COALESCE(device_token_sealed,'') FROM devices WHERE id = ? AND account_id = ?`,
		strings.TrimSpace(chi.URLParam(r, "deviceID")), acct.ID).Scan(&hint, &sealed)
	if errors.Is(err, sql.ErrNoRows) {
		JSONError(w, http.StatusNotFound, "That Luna is not on this account.")
		return
	}
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not read this device token. Try again.")
		return
	}
	const onLuna = "Find the full token on Luna in Settings -> About -> Advanced -> Device token."
	if sealed == "" {
		JSONError(w, http.StatusConflict, "This device token was created before Luna Connect kept a readable copy. "+onLuna)
		return
	}
	token, err := security.OpenString(sealed)
	norm := security.NormalizeDeviceToken(token)
	if err != nil || !security.IsDeviceTokenShape(norm) {
		JSONError(w, http.StatusConflict, "This device token cannot be read. "+onLuna)
		return
	}
	slog.Info("device token revealed by account owner", "account_id", acct.ID, "device_id", strings.TrimSpace(chi.URLParam(r, "deviceID")))
	JSON(w, http.StatusOK, map[string]any{
		"device_token":      security.GroupCrockford(norm),
		"device_token_hint": hint,
	})
}

// Recover moves a revoked device back to pairing after the account owner enters
// their current password. Luna still has to claim with its device token.
func (h DeviceHandler) Recover(w http.ResponseWriter, r *http.Request) {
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
		JSONError(w, http.StatusBadRequest, "Enter your account password to recover this Luna.")
		return
	}
	if status, message := verifyAccountPassword(h.DB, r, acct, req.Password, "That password is wrong. This Luna was not recovered."); status != 0 {
		JSONError(w, status, message)
		return
	}

	pairingID, status, err := recoverDevicePairing(r.Context(), h.DB, chi.URLParam(r, "deviceID"), acct.ID, time.Now().Unix())
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not recover this Luna. Try again.")
		return
	}
	if status == http.StatusNotFound {
		JSONError(w, status, "That Luna is not on this account.")
		return
	}
	if status != http.StatusOK {
		JSONError(w, status, "This Luna cannot be recovered with the pairing details on file. Contact support.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{"pairing_id": pairingID})
}

func recoverDevicePairing(ctx context.Context, db *database.DB, deviceID, accountID string, now int64) (string, int, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return "", 0, err
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()
	if err := database.LockDevice(tx, deviceID); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", http.StatusNotFound, nil
		}
		return "", 0, err
	}
	var owner, state, tokenHash string
	err = tx.QueryRow(`SELECT COALESCE(account_id,''), COALESCE(state,''), COALESCE(device_token_hash,'')
FROM devices WHERE id = ?`, deviceID).Scan(&owner, &state, &tokenHash)
	if errors.Is(err, sql.ErrNoRows) {
		return "", http.StatusNotFound, nil
	}
	if err != nil {
		return "", 0, err
	}
	if owner != accountID {
		return "", http.StatusNotFound, nil
	}
	if state != "revoked" {
		return "", http.StatusConflict, nil
	}
	if tokenHash == "" {
		return "", http.StatusConflict, nil
	}
	pairingID := security.NewID("pair")
	res, err := tx.Exec(`UPDATE devices SET state = 'pairing', revoked = 0,
 auth_token_hash = NULL, auth_token_sealed = NULL,
 previous_auth_token_hash = NULL, previous_auth_token_valid_until = NULL,
 subdomain = NULL, tunnel_id = NULL, tunnel_token = NULL, name = NULL, local_port = 8090,
 last_seen_at = NULL, last_public_ip = NULL, last_public_ip_at = NULL
 WHERE id = ? AND account_id = ? AND state = 'revoked'`, deviceID, accountID)
	if err != nil {
		return "", 0, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return "", 0, err
	}
	if n != 1 {
		return "", http.StatusConflict, nil
	}
	if _, err := tx.Exec(`DELETE FROM device_pairings WHERE device_id = ?`, deviceID); err != nil {
		return "", 0, err
	}
	entryID, err := ensureLunaEntryTx(tx, accountID, deviceID, now)
	if err != nil {
		return "", 0, err
	}
	if _, err := tx.Exec(`UPDATE lunas SET name = '', subdomain = NULL, updated_at = ?
WHERE id = ?`, now, entryID); err != nil {
		return "", 0, err
	}
	if err := setLunaEntryOnboardingTx(tx, entryID, "", "pair", now); err != nil {
		return "", 0, err
	}
	_, err = tx.Exec(`INSERT INTO device_pairings (id, device_id, account_id, reopen, entry_id, created_at, expires_at)
VALUES (?, ?, ?, 0, ?, ?, ?)`, pairingID, deviceID, accountID, entryID, now, now+int64(pairingLifetime/time.Second))
	if err != nil {
		return "", 0, err
	}
	_, _ = tx.Exec(`UPDATE accounts SET onboarding_step = 'pair' WHERE id = ?`, accountID)
	if err := tx.Commit(); err != nil {
		return "", 0, err
	}
	committed = true
	return pairingID, http.StatusOK, nil
}

// errFreshOnboardingPairing means a first-time pairing window is open on a
// Luna that was never linked; reopening must not replace that window.
var errFreshOnboardingPairing = errors.New("device is in first-time pairing")

// ReopenPairing opens a pairing window for a Luna that is still on the account,
// without unlinking it. It is for a Luna whose saved credential was lost or
// wiped: the account link, name, address, tunnel, and local port stay, and only
// the credential is invalidated. Luna claims again with its device token.
func (h DeviceHandler) ReopenPairing(w http.ResponseWriter, r *http.Request) {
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
		JSONError(w, http.StatusBadRequest, "Enter your account password to reopen pairing.")
		return
	}
	if status, message := verifyAccountPassword(h.DB, r, acct, req.Password, "That password is wrong. Pairing was not reopened."); status != 0 {
		JSONError(w, status, message)
		return
	}

	pairingID, status, err := reopenDevicePairing(r.Context(), h.DB, chi.URLParam(r, "deviceID"), acct.ID, time.Now().Unix())
	if errors.Is(err, errFreshOnboardingPairing) {
		JSONError(w, http.StatusConflict, "This Luna is still pairing for the first time. Finish that pairing first.")
		return
	}
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not reopen pairing. Try again.")
		return
	}
	if status == http.StatusNotFound {
		JSONError(w, status, "That Luna is not on this account.")
		return
	}
	if status == http.StatusConflict {
		JSONError(w, status, "This Luna is revoked. Use Reconnect to pair it again.")
		return
	}
	if status == http.StatusUnprocessableEntity {
		JSONError(w, status, "This Luna has no device token saved, so it cannot pair again. Contact support.")
		return
	}
	if status != http.StatusOK {
		JSONError(w, http.StatusConflict, "This Luna cannot open pairing right now. Try again.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{"pairing_id": pairingID})
}

// reopenDevicePairing keeps the account link and the remote details while it
// opens (or refreshes) the ten-minute window. The current credential's hash
// stays as a tombstone: DeviceAuth accepts a hash only in state 'bound', so the
// old bearer cannot authenticate and gets the generic 401 (no 403 code), which
// Luna reads as an invalid credential rather than an unbind. The sealed value
// is cleared, so Connect can no longer produce that credential at all. The
// pairing row's reopen marker records that the Luna was linked before the
// window, so a window that lapses or is cancelled returns it to 'bound' with
// its details instead of unlinking it (see closePairingWindow). Only a 'bound'
// Luna, or a 'pairing' Luna whose existing window already has reopen=1, may
// reopen; a first-time onboarding pairing is refused with
// errFreshOnboardingPairing before anything in the transaction changes.
func reopenDevicePairing(ctx context.Context, db *database.DB, deviceID, accountID string, now int64) (string, int, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return "", 0, err
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()
	if err := database.LockDevice(tx, deviceID); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", http.StatusNotFound, nil
		}
		return "", 0, err
	}
	var owner, state, tokenHash string
	err = tx.QueryRow(`SELECT COALESCE(account_id,''), COALESCE(state,'unbound'), COALESCE(device_token_hash,'')
FROM devices WHERE id = ?`, deviceID).Scan(&owner, &state, &tokenHash)
	if errors.Is(err, sql.ErrNoRows) {
		return "", http.StatusNotFound, nil
	}
	if err != nil {
		return "", 0, err
	}
	if owner != accountID {
		return "", http.StatusNotFound, nil
	}
	// Revocation keeps the link on purpose, so it needs the recovery path, not
	// this one. An unbound Luna is not on the account any more.
	if state == "revoked" {
		return "", http.StatusConflict, nil
	}
	if state != "bound" && state != "pairing" {
		return "", http.StatusNotFound, nil
	}
	// Reopening is only for a Luna that was linked before, or is already inside
	// a reopen window this account opened (a second reopen refreshes it). A
	// first-time onboarding pairing must not be replaced with a reopen window:
	// that would turn a mid-onboarding Luna into a linked one with no details.
	if state == "pairing" {
		var reopened int
		err := tx.QueryRow(`SELECT COALESCE(reopen,0) FROM device_pairings WHERE device_id = ?`, deviceID).Scan(&reopened)
		if errors.Is(err, sql.ErrNoRows) {
			return "", http.StatusConflict, errFreshOnboardingPairing
		}
		if err != nil {
			return "", 0, err
		}
		if reopened != 1 {
			return "", http.StatusConflict, errFreshOnboardingPairing
		}
	}
	// Without a device token no Luna can claim the window, so opening one would
	// only lock the account out of a working pairing.
	if tokenHash == "" {
		return "", http.StatusUnprocessableEntity, nil
	}
	pairingID := security.NewID("pair")
	res, err := tx.Exec(`UPDATE devices SET state = 'pairing', revoked = 0,
  auth_token_sealed = NULL,
  previous_auth_token_hash = NULL, previous_auth_token_valid_until = NULL,
  last_seen_at = NULL, last_public_ip = NULL, last_public_ip_at = NULL
 WHERE id = ? AND account_id = ? AND (
   state = 'bound' OR (
     state = 'pairing' AND EXISTS (
       SELECT 1 FROM device_pairings p WHERE p.device_id = ? AND COALESCE(p.reopen,0) = 1
     )
   )
 )`, deviceID, accountID, deviceID)
	if err != nil {
		return "", 0, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return "", 0, err
	}
	if n != 1 {
		return "", http.StatusConflict, nil
	}
	if _, err := tx.Exec(`DELETE FROM device_pairings WHERE device_id = ?`, deviceID); err != nil {
		return "", 0, err
	}
	entryID, err := ensureLunaEntryTx(tx, accountID, deviceID, now)
	if err != nil {
		return "", 0, err
	}
	_, err = tx.Exec(`INSERT INTO device_pairings (id, device_id, account_id, reopen, entry_id, created_at, expires_at)
VALUES (?, ?, ?, 1, ?, ?, ?)`, pairingID, deviceID, accountID, entryID, now, now+int64(pairingLifetime/time.Second))
	if err != nil {
		return "", 0, err
	}
	if err := tx.Commit(); err != nil {
		return "", 0, err
	}
	committed = true
	return pairingID, http.StatusOK, nil
}

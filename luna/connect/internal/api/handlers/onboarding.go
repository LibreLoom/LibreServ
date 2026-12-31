package handlers

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/billing"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
)

type OnboardingHandler struct {
	Deps
}

// Backups skips the optional offsite backup step. Turning backup on goes
// through StartCheckout (kind "backup"), which finishes onboarding once paid.
// An optional device_id finishes that Luna's setup; without one it finishes
// the account's setup, as before.
func (h OnboardingHandler) Backups(w http.ResponseWriter, r *http.Request) {
	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	var req struct {
		DeviceID string `json:"device_id"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	if req.DeviceID != "" {
		if !deviceOnAccount(h.DB, acct.ID, req.DeviceID) {
			JSONError(w, http.StatusNotFound, "That Luna is not on this account.")
			return
		}
		entryID, _, _, _ := entryOnboardingForDevice(h.DB, acct.ID, req.DeviceID)
		if entryID == "" {
			entryID, _ = ensureLunaEntryTx(h.DB, acct.ID, req.DeviceID, time.Now().Unix())
		}
		_ = setLunaEntryOnboardingTx(h.DB, entryID, "", "done", time.Now().Unix())
	}
	_, _ = h.DB.Exec(`UPDATE accounts SET onboarding_step = 'done' WHERE id = ?`, acct.ID)
	JSON(w, http.StatusOK, map[string]any{"ok": true, "enabled": false})
}

// pendingPaidEntryForAccount is the earliest pending entry (no device yet)
// whose $1 card check succeeded.
func pendingPaidEntryForAccount(deps Deps, accountID string) (lunaEntry, bool, error) {
	e, err := scanLunaEntry(deps.DB.QueryRow(`SELECT `+lunaEntryColumns+` FROM lunas l
WHERE l.account_id = ? AND l.device_id IS NULL
  AND EXISTS (SELECT 1 FROM oss_payments o WHERE o.entry_id = l.id AND o.status = 'succeeded')
ORDER BY l.created_at, l.id LIMIT 1`, accountID))
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return lunaEntry{}, false, nil
		}
		return lunaEntry{}, false, err
	}
	return e, true, nil
}

// MintDIY returns the DIY device token for one Luna entry after its $1 card
// check. An entry that already has its token shows that same token again
// (unsealed from its sealed copy); it is never minted a second one. An entry
// with no device yet mints one and links it. The token is returned here and
// kept sealed so staff can show it again.
func (h OnboardingHandler) MintDIY(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	var req struct {
		EntryID string `json:"entry_id"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	entryID := strings.TrimSpace(req.EntryID)

	var entry lunaEntry
	found := false
	var err error
	if entryID != "" {
		entry, found, err = loadEntryBilling(h.DB, entryID)
		if err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not create a device token. Try again.")
			return
		}
		if !found || entry.AccountID != acct.ID {
			JSONError(w, http.StatusNotFound, "That Luna is not on this account.")
			return
		}
	} else {
		entry, found, err = pendingPaidEntryForAccount(h.Deps, acct.ID)
		if err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not create a device token. Try again.")
			return
		}
		if !found {
			entry, found, err = primaryEntryForAccount(h.DB, acct.ID)
			if err != nil {
				JSONError(w, http.StatusInternalServerError, "Could not create a device token. Try again.")
				return
			}
		}
	}

	// Already activated: show the entry's one token again, never a second.
	if found && entry.DeviceID != "" {
		h.respondDIYToken(w, acct, entry)
		return
	}

	// No device yet: the entry needs its paid card check (local dev may
	// create the entry and token without one).
	paid := found && humanVerified(h.DB, entry.ID)
	if !paid && !billing.DevBypass() {
		JSONError(w, http.StatusForbidden, "Add and confirm your card with the $1 check first.")
		return
	}
	if !found {
		newID, err := createPendingEntryTx(h.DB, acct.ID, time.Now().Unix())
		if err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not create a device token. Try again.")
			return
		}
		entry, found, err = loadEntryBilling(h.DB, newID)
		if err != nil || !found {
			JSONError(w, http.StatusInternalServerError, "Could not create a device token. Try again.")
			return
		}
	}
	if !allowGuess(h.DB, "diy-mint:"+acct.ID+":"+entry.ID, 5, 3600) {
		JSONError(w, http.StatusTooManyRequests, "Too many new device tokens on this account. Wait an hour, then try again.")
		return
	}
	id, token, minted, err := activateEntryDevice(h.Deps, entry.ID)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not create a device token. Try again.")
		return
	}
	if !minted {
		// The checkout webhook won the activation race between our entry load
		// and this call. The token exists now: show that one, not an error.
		if reloaded, foundNow, loadErr := loadEntryBilling(h.DB, entry.ID); loadErr == nil && foundNow && reloaded.DeviceID != "" {
			h.respondDIYToken(w, acct, reloaded)
			return
		}
		JSONError(w, http.StatusInternalServerError, "Could not create a device token. Try again.")
		return
	}
	_, _ = h.DB.Exec(`UPDATE accounts SET onboarding_path = 'diy', onboarding_step = 'diy-code' WHERE id = ?`, acct.ID)
	_ = setLunaEntryOnboardingTx(h.DB, entry.ID, "diy", "diy-code", time.Now().Unix())
	JSON(w, http.StatusCreated, map[string]any{
		"device_id":    id,
		"device_token": security.GroupCrockford(token),
		"entry_id":     entry.ID,
		"message":      "Save this device token now, then enter it on Luna and pair it on this website. Staff can show it again if you lose it.",
	})
}

// respondDIYToken shows an entry's DIY device token. Only a DIY token minted
// for this entry's own activation, not yet paired, may be shown here: every
// other full-token read on the account goes through the step-up-gated reveal
// on the Devices page, so a signed-in session alone can never harvest tokens.
func (h OnboardingHandler) respondDIYToken(w http.ResponseWriter, acct Account, entry lunaEntry) {
	w.Header().Set("Cache-Control", "no-store")
	var kind, state, sealed string
	if err := h.DB.QueryRow(`SELECT kind, COALESCE(state, 'unbound'), COALESCE(device_token_sealed, '')
FROM devices WHERE id = ?`, entry.DeviceID).Scan(&kind, &state, &sealed); err != nil {
		JSONError(w, http.StatusConflict, "This Luna's device token cannot be read. Contact support.")
		return
	}
	if kind != "diy" || state == "bound" {
		JSONError(w, http.StatusForbidden, "That token is shown on the Lunas page after you confirm it's you by email.")
		return
	}
	if !humanVerified(h.DB, entry.ID) && !billing.DevBypass() {
		JSONError(w, http.StatusForbidden, "Add and confirm your card with the $1 check first.")
		return
	}
	if !allowGuess(h.DB, "diy-mint:"+acct.ID+":"+entry.ID, 5, 3600) {
		JSONError(w, http.StatusTooManyRequests, "Too many new device tokens on this account. Wait an hour, then try again.")
		return
	}
	if sealed == "" {
		JSONError(w, http.StatusConflict, "This Luna's device token cannot be read. Contact support.")
		return
	}
	token, err := security.OpenString(sealed)
	norm := security.NormalizeDeviceToken(token)
	if err != nil || !security.IsDeviceTokenShape(norm) {
		JSONError(w, http.StatusConflict, "This Luna's device token cannot be read. Contact support.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{
		"device_id":    entry.DeviceID,
		"device_token": security.GroupCrockford(norm),
		"entry_id":     entry.ID,
		"message":      "Save this device token now, then enter it on Luna and pair it on this website. Staff can show it again if you lose it.",
	})
}

func (h OnboardingHandler) AdminMint(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var req struct {
		OrderRef string `json:"order_ref"`
		Count    int    `json:"count"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	if req.Count <= 0 {
		req.Count = 1
	}
	if req.Count > 100 {
		req.Count = 100
	}
	type minted struct {
		ID    string `json:"id"`
		Token string `json:"device_token"`
	}
	out := make([]minted, 0, req.Count)
	ids, tokens, err := insertDeviceBatch(h.DB, "official", req.OrderRef, req.Count)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not create a device token. Try again.")
		return
	}
	for i := range ids {
		out = append(out, minted{ID: ids[i], Token: security.GroupCrockford(tokens[i])})
	}
	if len(out) == 1 {
		JSON(w, http.StatusCreated, map[string]any{
			"id":           out[0].ID,
			"device_token": out[0].Token,
			"message":      "Print this device token on the quick-start card. Staff can show it again from the token list with their password.",
		})
		return
	}
	JSON(w, http.StatusCreated, map[string]any{"devices": out})
}

func (h OnboardingHandler) AdminMintBulk(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var req struct {
		Count    int    `json:"count"`
		OrderRef string `json:"order_ref"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	if req.Count <= 0 {
		req.Count = 1
	}
	if req.Count > 500 {
		JSONError(w, http.StatusBadRequest, "Ask for 500 device tokens or fewer at a time.")
		return
	}
	_, lines, err := insertDeviceBatch(h.DB, "official", req.OrderRef, req.Count)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not create device tokens. Try again.")
		return
	}
	JSON(w, http.StatusCreated, map[string]any{
		"filename": "TOKENS",
		"tokens":   lines,
		"count":    len(lines),
		"message":  "One device token per line. Each one stays available in the token list.",
	})
}

func (h OnboardingHandler) Status(w http.ResponseWriter, r *http.Request) {
	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	// With a device_id the status is that Luna's own: its entry's stored
	// progress resolved against its own device state, never another Luna's.
	if deviceID := r.URL.Query().Get("device_id"); deviceID != "" {
		dev, found := loadDeviceForOnboarding(h.DB, acct.ID, deviceID)
		if !found {
			JSONError(w, http.StatusNotFound, "That Luna is not on this account.")
			return
		}
		path, step, entryID, hasEntry := entryOnboardingForDevice(h.DB, acct.ID, deviceID)
		if !hasEntry {
			path, step = acct.OnboardingPath, acct.OnboardingStep
		}
		resolvedPath, resolvedStep := ResolveOnboarding(path, step, dev)
		if hasEntry {
			_ = setLunaEntryOnboardingTx(h.DB, entryID, resolvedPath, resolvedStep, time.Now().Unix())
		}
		out := onboardingStatusFields(resolvedPath, resolvedStep, dev)
		out["device_id"] = deviceID
		out["entry_id"] = entryID
		if dev.Hostname != "" {
			out["hostname"] = dev.Hostname
		}
		JSON(w, http.StatusOK, out)
		return
	}
	dev := loadBoundDevice(h.DB, acct.ID)
	resolvedPath, resolvedStep := ResolveOnboarding(acct.OnboardingPath, acct.OnboardingStep, dev)
	persistOnboardingIfChanged(h.DB, acct.ID, acct.OnboardingPath, acct.OnboardingStep, resolvedPath, resolvedStep)
	out := onboardingStatusFields(resolvedPath, resolvedStep, dev)
	if dev.HasBound {
		_, _, entryID, _ := entryOnboardingForDevice(h.DB, acct.ID, dev.ID)
		out["entry_id"] = entryID
	}
	JSON(w, http.StatusOK, out)
}

func (h OnboardingHandler) SetOnboardingProgress(w http.ResponseWriter, r *http.Request) {
	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	var req struct {
		Path     string `json:"path"`
		Step     string `json:"step"`
		DeviceID string `json:"device_id"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	path := strings.TrimSpace(req.Path)
	step := strings.TrimSpace(req.Step)
	if path != "" && path != "official" && path != "diy" {
		JSONError(w, http.StatusBadRequest, "Unknown setup path.")
		return
	}
	if step == "name" {
		step = "domain"
	}
	if step == "copies" {
		step = "backup"
	}
	storedPath := acct.OnboardingPath
	if path != "" {
		storedPath = path
	}
	dev := loadBoundDevice(h.DB, acct.ID)
	if req.DeviceID != "" {
		specific, found := loadDeviceForOnboarding(h.DB, acct.ID, req.DeviceID)
		if !found {
			JSONError(w, http.StatusNotFound, "That Luna is not on this account.")
			return
		}
		dev = specific
		if entryPath, _, _, hasEntry := entryOnboardingForDevice(h.DB, acct.ID, req.DeviceID); hasEntry && entryPath != "" {
			storedPath = entryPath
			if path != "" {
				storedPath = path
			}
		}
	}
	if dev.HasBound && isOnboardingCodeStep(step) {
		_, step = ResolveOnboarding(storedPath, step, dev)
	}
	// The account-level mirror only moves for progress that names no Luna.
	// A named Luna's progress is that entry's alone, so setting up a second
	// Luna never rewrites the first one's legacy resume fields.
	if req.DeviceID == "" {
		_, _ = h.DB.Exec(`UPDATE accounts SET onboarding_path = COALESCE(NULLIF(?, ''), onboarding_path), onboarding_step = COALESCE(NULLIF(?, ''), onboarding_step) WHERE id = ?`,
			path, step, acct.ID)
	}
	out := map[string]any{"ok": true, "path": storedPath, "step": step}
	if req.DeviceID != "" {
		entryID, err := ensureLunaEntryTx(h.DB, acct.ID, req.DeviceID, time.Now().Unix())
		if err == nil {
			_ = setLunaEntryOnboardingTx(h.DB, entryID, path, step, time.Now().Unix())
			out["entry_id"] = entryID
			out["device_id"] = req.DeviceID
		}
	}
	JSON(w, http.StatusOK, out)
}

package handlers

import (
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/config"
)

// BoundDevice summarizes the Luna linked to an account for onboarding resume.
type BoundDevice struct {
	ID        string
	Subdomain string
	Hostname  string
	HasBound  bool
}

func loadBoundDevice(db *database.DB, accountID string) BoundDevice {
	var id, sub string
	err := db.QueryRow(`SELECT id, COALESCE(subdomain,'') FROM devices WHERE account_id = ? AND state = 'bound' LIMIT 1`, accountID).
		Scan(&id, &sub)
	if err != nil {
		return BoundDevice{}
	}
	out := BoundDevice{ID: id, Subdomain: sub, HasBound: id != ""}
	if sub != "" {
		out.Hostname = sub + "." + config.C.Server.PublicZone
	}
	return out
}

// loadDeviceForOnboarding summarizes one named device on the account, for
// per-Luna setup status. HasBound means the device itself is bound, not that
// some other Luna on the account is.
func loadDeviceForOnboarding(db *database.DB, accountID, deviceID string) (BoundDevice, bool) {
	var sub, state string
	err := db.QueryRow(`SELECT COALESCE(subdomain,''), COALESCE(state,'unbound') FROM devices
WHERE id = ? AND account_id = ?`, deviceID, accountID).Scan(&sub, &state)
	if err != nil {
		return BoundDevice{}, false
	}
	out := BoundDevice{ID: deviceID, Subdomain: sub, HasBound: state == "bound"}
	if sub != "" {
		out.Hostname = sub + "." + config.C.Server.PublicZone
	}
	return out, true
}

// entryOnboardingForDevice reads the setup progress stored on a device's
// entry. found is false when the device has no entry yet; callers then fall
// back to the account mirror. The entry is also found through an existing
// offsite identity, for a Luna paired again after unlinking.
func entryOnboardingForDevice(db *database.DB, accountID, deviceID string) (path, step, entryID string, found bool) {
	entryID, err := lunaEntryIDForDeviceTx(db, accountID, deviceID)
	if err != nil {
		return "", "", "", false
	}
	if entryID == "" {
		err = db.QueryRow(`SELECT entry_id FROM luna_ids
WHERE account_id = ? AND device_id = ? AND entry_id IS NOT NULL AND entry_id <> ''
ORDER BY created_at DESC, luna_id DESC LIMIT 1`, accountID, deviceID).Scan(&entryID)
		if err != nil {
			return "", "", "", false
		}
	}
	path, step, found, err = lunaEntryOnboardingTx(db, entryID)
	if err != nil {
		return "", "", "", false
	}
	return path, step, entryID, found
}

// accountLunaEntries lists the account's Luna entries with the state of the
// device each currently points at. Devices linked before entries existed get
// theirs created here, copied from the device row, so the list is complete
// for accounts that predate the entry table.
func accountLunaEntries(db *database.DB, accountID string) []map[string]any {
	now := time.Now().Unix()
	if rows, err := db.Query(`SELECT id FROM devices WHERE account_id = ?
AND state IN ('bound', 'pairing')`, accountID); err == nil {
		var deviceIDs []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err == nil {
				deviceIDs = append(deviceIDs, id)
			}
		}
		_ = rows.Close()
		for _, id := range deviceIDs {
			_, _ = ensureLunaEntryTx(db, accountID, id, now)
		}
	}
	rows, err := db.Query(`SELECT l.id, COALESCE(l.device_id, ''), COALESCE(l.name, ''),
COALESCE(l.subdomain, ''), COALESCE(d.state, ''), l.onboarding_path, l.onboarding_step,
l.has_card, l.billing_status, COALESCE(l.backup_purge_after, 0), COALESCE(d.device_token_hint, '')
FROM lunas l LEFT JOIN devices d ON d.id = l.device_id
WHERE l.account_id = ?
  AND NOT (l.device_id IS NULL AND COALESCE(l.stripe_subscription_id, '') = ''
    AND NOT EXISTS (SELECT 1 FROM oss_payments o WHERE o.entry_id = l.id AND o.status = 'succeeded')
    AND NOT EXISTS (SELECT 1 FROM luna_ids i WHERE i.entry_id = l.id))
ORDER BY l.created_at, l.id`, accountID)
	if err != nil {
		return []map[string]any{}
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var entryID, deviceID, name, sub, state, path, step, billingStatus, tokenHint string
		var hasCard int
		var purgeAfter int64
		if err := rows.Scan(&entryID, &deviceID, &name, &sub, &state, &path, &step, &hasCard, &billingStatus, &purgeAfter, &tokenHint); err != nil {
			continue
		}
		hostname := ""
		if sub != "" {
			hostname = sub + "." + config.C.Server.PublicZone
		}
		out = append(out, map[string]any{
			"entry_id":           entryID,
			"device_id":          deviceID,
			"name":               name,
			"subdomain":          sub,
			"hostname":           hostname,
			"state":              state,
			"onboarding_path":    path,
			"onboarding_step":    step,
			"has_bound_device":   state == "bound",
			"billing_status":     billingStatus,
			"has_card":           hasCard == 1,
			"backup_purge_after": purgeAfter,
			"device_token_hint":  tokenHint,
		})
	}
	if err := rows.Err(); err != nil {
		return []map[string]any{}
	}
	return out
}

// deviceOnAccount reports whether the device belongs to the account.
func deviceOnAccount(db *database.DB, accountID, deviceID string) bool {
	var one int
	err := db.QueryRow(`SELECT 1 FROM devices WHERE id = ? AND account_id = ?`, deviceID, accountID).Scan(&one)
	return err == nil
}

func isOnboardingCodeStep(step string) bool {
	switch step {
	case "code", "bind", "diy-code", "oss-code":
		return true
	default:
		return false
	}
}

func defaultCodeStep(path string) string {
	if path == "diy" {
		return "diy-code"
	}
	return "code"
}

// ResolveOnboarding derives the step the UI should show from stored progress and device state.
func ResolveOnboarding(path, step string, dev BoundDevice) (resolvedPath, resolvedStep string) {
	resolvedPath = path
	resolvedStep = step
	if resolvedStep == "name" {
		resolvedStep = "domain"
	}
	if resolvedStep == "copies" {
		resolvedStep = "backup"
	}

	if resolvedStep == "done" {
		return resolvedPath, "done"
	}

	if !dev.HasBound {
		switch resolvedStep {
		case "domain", "name", "backup", "copies":
			return resolvedPath, defaultCodeStep(resolvedPath)
		}
		return resolvedPath, resolvedStep
	}

	if isOnboardingCodeStep(resolvedStep) || resolvedStep == "verify" || resolvedStep == "" {
		if dev.Subdomain != "" {
			return resolvedPath, "backup"
		}
		return resolvedPath, "domain"
	}
	if (resolvedStep == "domain" || resolvedStep == "name") && dev.Subdomain != "" {
		return resolvedPath, "backup"
	}
	return resolvedPath, resolvedStep
}

func persistOnboardingIfChanged(db *database.DB, accountID, path, step, resolvedPath, resolvedStep string) {
	if resolvedPath == path && resolvedStep == step {
		return
	}
	_, _ = db.Exec(`UPDATE accounts SET onboarding_path = COALESCE(NULLIF(?, ''), onboarding_path), onboarding_step = ? WHERE id = ?`,
		resolvedPath, resolvedStep, accountID)
}

func onboardingStatusFields(path, step string, dev BoundDevice) map[string]any {
	out := map[string]any{
		"path":             path,
		"step":             step,
		"has_bound_device": dev.HasBound,
		"skip_code_entry":  dev.HasBound,
		"device_id":        "",
		"hostname":         "",
	}
	if dev.HasBound {
		out["device_id"] = dev.ID
		out["hostname"] = dev.Hostname
		if dev.Subdomain != "" {
			out["subdomain"] = dev.Subdomain
		}
	}
	return out
}

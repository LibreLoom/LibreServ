package handlers

import (
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/billing"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/config"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
)

type AdminConsoleHandler struct {
	Deps
}

func (h AdminConsoleHandler) Stats(w http.ResponseWriter, r *http.Request) {
	var accounts, devices, unbound, revoked int64
	var backupBytes int64
	_ = h.DB.QueryRow(`SELECT COUNT(*) FROM accounts`).Scan(&accounts)
	_ = h.DB.QueryRow(`SELECT COUNT(*) FROM devices`).Scan(&devices)
	_ = h.DB.QueryRow(`SELECT COUNT(*) FROM devices WHERE state IN ('unbound','pairing')`).Scan(&unbound)
	_ = h.DB.QueryRow(`SELECT COUNT(*) FROM devices WHERE state = 'revoked'`).Scan(&revoked)
	_ = h.DB.QueryRow(`SELECT COALESCE((SELECT SUM(size) FROM storage_packs), 0) + COALESCE((SELECT SUM(bytes) FROM storage_records), 0)`).Scan(&backupBytes)
	JSON(w, http.StatusOK, map[string]any{
		"accounts":         accounts,
		"devices":          devices,
		"tokens_issued":    devices,
		"tokens_unclaimed": unbound,
		"tokens_revoked":   revoked,
		"backup_bytes":     backupBytes,
		"estimated_month":  estimatedMonthlyRevenue(h.DB),
	})
}

// estimatedMonthlyRevenue is what the current month bills across all Luna
// entries. It must be summed per entry, not computed from total stored
// bytes: the monthly minimum applies to each entry separately, so two
// entries storing 3 GB each bill $6.00, while one entry storing 6 GB bills
// $3.00.
func estimatedMonthlyRevenue(db *database.DB) float64 {
	rows, err := db.Query(`SELECT id FROM lunas`)
	if err != nil {
		return 0
	}
	defer rows.Close()
	var entryIDs []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err == nil {
			entryIDs = append(entryIDs, id)
		}
	}
	_ = rows.Close()
	var totalMills int64
	for _, entryID := range entryIDs {
		avg, egress := billing.EntryPeriodUsage(db, entryID)
		totalMills += billing.MonthMills(avg, egress)
	}
	return float64(totalMills) / float64(billing.MillsPerDollar)
}

func (h AdminConsoleHandler) Devices(w http.ResponseWriter, r *http.Request) {
	limit, offset := parseListPage(r)
	var total int
	_ = h.DB.QueryRow(`SELECT COUNT(*) FROM devices`).Scan(&total)
	totalPtr := total

	rows, err := h.DB.Query(`
SELECT d.id, COALESCE(d.state, 'unbound'), COALESCE(d.name, ''), COALESCE(d.subdomain, ''), d.account_id, COALESCE(a.email, ''), d.created_at,
  COALESCE(d.device_token_hint, ''), COALESCE(d.device_token_sealed, ''), d.kind, COALESCE(d.last_seen_at, 0)
FROM devices d
LEFT JOIN accounts a ON a.id = d.account_id
ORDER BY d.created_at DESC
LIMIT ? OFFSET ?`, limit, offset)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not list devices.")
		return
	}
	defer rows.Close()
	zone := config.C.Server.PublicZone
	now := time.Now().Unix()
	list := make([]map[string]any, 0)
	for rows.Next() {
		var id, state, name, sub, email, hint, sealed, kind string
		var accountID sql.NullString
		var created, lastSeen int64
		if err := rows.Scan(&id, &state, &name, &sub, &accountID, &email, &created, &hint, &sealed, &kind, &lastSeen); err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not list devices.")
			return
		}
		acctID := ""
		if accountID.Valid {
			acctID = accountID.String
		}
		hostname := ""
		if sub != "" {
			hostname = sub + "." + zone
		}
		list = append(list, map[string]any{
			"id":                id,
			"state":             state,
			"name":              name,
			"subdomain":         sub,
			"hostname":          hostname,
			"account_id":        acctID,
			"account_email":     email,
			"device_token_hint": hint,
			"can_reveal":        revealableDeviceToken(sealed),
			"kind":              kind,
			"last_seen_at":      lastSeen,
			"online":            state == "bound" && lastSeen > 0 && now-lastSeen <= OnlineWithinSec,
			"revoked":           state == "revoked",
			"created_at":        created,
		})
	}
	JSON(w, http.StatusOK, map[string]any{
		"devices":    list,
		"pagination": buildListPage(limit, offset, len(list), &totalPtr),
	})
}

func (h AdminConsoleHandler) Accounts(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	limit, offset := parseListPage(r)

	countQuery := `SELECT COUNT(*) FROM accounts a WHERE 1=1`
	query := `
SELECT a.id, a.email, a.email_verified, a.created_at,
  (SELECT COUNT(*) FROM devices d WHERE d.account_id = a.id) AS device_count
FROM accounts a
WHERE 1=1`
	args := []any{}
	if q != "" {
		filter := ` AND (a.email LIKE ? OR a.id LIKE ? OR EXISTS (
			SELECT 1 FROM devices d WHERE d.account_id = a.id AND (d.subdomain LIKE ? OR d.id LIKE ? OR d.device_token_hint LIKE ?)
		))`
		like := "%" + q + "%"
		countQuery += filter
		query += filter
		args = append(args, like, like, like, like, like)
	}
	query += ` ORDER BY a.created_at DESC LIMIT ? OFFSET ?`

	var total int
	_ = h.DB.QueryRow(countQuery, args...).Scan(&total)
	totalPtr := total

	queryArgs := append(args, limit, offset)
	rows, err := h.DB.Query(query, queryArgs...)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not list accounts.")
		return
	}
	defer rows.Close()
	list := make([]map[string]any, 0)
	type accountRow struct {
		id, email                           string
		emailVerified, created, deviceCount int64
	}
	var accountRows []accountRow
	for rows.Next() {
		var r accountRow
		if err := rows.Scan(&r.id, &r.email, &r.emailVerified, &r.created, &r.deviceCount); err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not list accounts.")
			return
		}
		accountRows = append(accountRows, r)
	}
	_ = rows.Close()
	for _, r := range accountRows {
		hasCard, billingStatus := false, "none"
		if entry, found, err := primaryEntryForAccount(h.DB, r.id); err == nil && found {
			hasCard = entry.HasCard && billing.BackupsUnlocked(entry.HasCard, entry.BillingStatus)
			billingStatus = entry.BillingStatus
		}
		list = append(list, map[string]any{
			"id":             r.id,
			"email":          r.email,
			"has_card":       hasCard,
			"billing_status": billingStatus,
			"email_verified": r.emailVerified == 1,
			"device_count":   r.deviceCount,
			"created_at":     r.created,
		})
	}
	JSON(w, http.StatusOK, map[string]any{
		"accounts":   list,
		"pagination": buildListPage(limit, offset, len(list), &totalPtr),
	})
}
func (h AdminConsoleHandler) GetAccount(w http.ResponseWriter, r *http.Request) {
	accountID := strings.TrimSpace(chi.URLParam(r, "accountID"))
	if accountID == "" {
		JSONError(w, http.StatusBadRequest, "Account id is required.")
		return
	}

	var email string
	var emailVerified, created int64
	err := h.DB.QueryRow(`
SELECT email, email_verified, created_at
FROM accounts WHERE id = ?`, accountID).
		Scan(&email, &emailVerified, &created)
	hasCard := int64(0)
	billingStatus := "none"
	customerID := ""
	primaryEntryID := ""
	if entry, found, entryErr := primaryEntryForAccount(h.DB, accountID); entryErr == nil && found {
		if entry.HasCard {
			hasCard = 1
		}
		billingStatus = entry.BillingStatus
		customerID = entry.StripeCustomer
		primaryEntryID = entry.ID
	}
	if err == sql.ErrNoRows {
		JSONError(w, http.StatusNotFound, "That customer account was not found.")
		return
	}
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not load that customer account.")
		return
	}

	devices, err := h.listAccountDevices(accountID)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not load Lunas for this account.")
		return
	}

	// Credit lives in Stripe. If Stripe can't be reached, still show the
	// account and its Lunas, and say the credit couldn't be loaded.
	credits, err := billing.CreditSummary(customerID)
	creditsError := ""
	if err != nil {
		slog.Warn("admin: could not read credit from stripe", "account", accountID, "error", err)
		creditsError = "Could not load this account's credit from Stripe. Reload in a minute."
	}

	// Per-Luna billing beside the primary summary, so credit for one Luna is
	// never read or granted against another Luna's customer by accident.
	lunaSummaries := []map[string]any{}
	if entries, err := entryIDsForAccount(h.DB, accountID); err == nil {
		for _, e := range entries {
			var creditCents int64
			if e.StripeCustomer != "" {
				if cents, err := billing.CreditBalanceCents(e.StripeCustomer); err == nil {
					creditCents = cents
				}
			}
			lunaSummaries = append(lunaSummaries, map[string]any{
				"entry_id":             e.ID,
				"device_id":            e.DeviceID,
				"name":                 e.Name,
				"subdomain":            e.Subdomain,
				"billing_status":       e.BillingStatus,
				"has_card":             e.HasCard,
				"credit_balance_cents": creditCents,
				"is_primary":           e.ID == primaryEntryID,
			})
		}
	}

	JSON(w, http.StatusOK, map[string]any{
		"id":               accountID,
		"email":            email,
		"has_card":         hasCard == 1,
		"billing_status":   billingStatus,
		"primary_entry_id": primaryEntryID,
		"lunas":            lunaSummaries,
		"email_verified":   emailVerified == 1,
		"created_at":       created,
		"devices":          devices,
		"credits":          credits,
		"credits_error":    creditsError,
	})
}

// AddAccountCredit gives a customer offsite backup credit — the remedy when we
// get a bill wrong. It becomes a promotional credit grant in Stripe, which
// comes off their next offsite backup bills before tax. The reason and the staff
// member who gave it are stored on the grant, so a balance can always be
// explained. An account without a Stripe customer gets one, so the credit is
// waiting when offsite backup starts.
func (h AdminConsoleHandler) AddAccountCredit(w http.ResponseWriter, r *http.Request) {
	accountID := strings.TrimSpace(chi.URLParam(r, "accountID"))
	if accountID == "" {
		JSONError(w, http.StatusBadRequest, "Account id is required.")
		return
	}
	var req struct {
		AmountCents int64  `json:"amount_cents"`
		Reason      string `json:"reason"`
		EntryID     string `json:"entry_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		JSONError(w, http.StatusBadRequest, "Could not read that credit.")
		return
	}
	reason := strings.TrimSpace(req.Reason)
	if req.AmountCents <= 0 {
		JSONError(w, http.StatusBadRequest, "Enter an amount greater than zero.")
		return
	}
	if reason == "" {
		JSONError(w, http.StatusBadRequest, "Say why this credit is being added.")
		return
	}
	var email string
	err := h.DB.QueryRow(`SELECT email FROM accounts WHERE id = ?`, accountID).Scan(&email)
	if err == sql.ErrNoRows {
		JSONError(w, http.StatusNotFound, "That customer account was not found.")
		return
	}
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not load that customer account.")
		return
	}
	// Credit belongs to one Luna entry's Stripe customer: the given entry,
	// else the primary entry, else a fresh pending entry to hold it.
	entry, found, err := func() (lunaEntry, bool, error) {
		if strings.TrimSpace(req.EntryID) != "" {
			e, found, err := loadEntryBilling(h.DB, strings.TrimSpace(req.EntryID))
			if err != nil || !found || e.AccountID != accountID {
				return lunaEntry{}, false, err
			}
			return e, true, nil
		}
		return primaryEntryForAccount(h.DB, accountID)
	}()
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not load that Luna. Try again.")
		return
	}
	if strings.TrimSpace(req.EntryID) != "" && !found {
		JSONError(w, http.StatusNotFound, "That Luna is not on this account.")
		return
	}
	if !found {
		newID, err := createPendingEntryTx(h.DB, accountID, time.Now().Unix())
		if err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not add that credit.")
			return
		}
		entry, found, err = loadEntryBilling(h.DB, newID)
		if err != nil || !found {
			JSONError(w, http.StatusInternalServerError, "Could not add that credit.")
			return
		}
	}
	customerID := entry.StripeCustomer
	cust, err := billing.EnsureCustomer(email, customerID)
	if err != nil {
		JSONError(w, providerFailureStatus, "Could not reach Stripe to add that credit. Try again in a minute.")
		return
	}
	if cust != customerID {
		// Compare-and-set like checkout: never overwrite a customer another
		// caller saved first; grant against the stored one instead.
		res, err := h.DB.Exec(`UPDATE lunas SET stripe_customer_id = ?
WHERE id = ? AND (stripe_customer_id IS NULL OR stripe_customer_id = '')`, cust, entry.ID)
		if err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not add that credit.")
			return
		}
		if n, _ := res.RowsAffected(); n == 0 {
			if saved, foundNow, loadErr := loadEntryBilling(h.DB, entry.ID); loadErr == nil && foundNow && saved.StripeCustomer != "" {
				cust = saved.StripeCustomer
			}
		}
	}
	if err := billing.GrantCreditBy(cust, req.AmountCents, billing.CreditPromotional, reason, AdminIDFrom(r.Context()), ""); err != nil {
		switch {
		case errors.Is(err, billing.ErrCreditReasonRequired):
			JSONError(w, http.StatusBadRequest, "Say why this credit is being added.")
		case errors.Is(err, billing.ErrCreditAmountInvalid):
			JSONError(w, http.StatusBadRequest, "Enter an amount greater than zero.")
		default:
			JSONError(w, providerFailureStatus, "Stripe did not accept that credit. Try again in a minute.")
		}
		return
	}
	credits, err := billing.CreditSummary(cust)
	if err != nil {
		JSONError(w, providerFailureStatus, "Credit added, but the new balance could not be read from Stripe.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{"ok": true, "credits": credits, "entry_id": entry.ID})
}

func (h AdminConsoleHandler) listAccountDevices(accountID string) ([]map[string]any, error) {
	rows, err := h.DB.Query(`
SELECT d.id, COALESCE(d.state, 'unbound'), COALESCE(d.name, ''), COALESCE(d.subdomain, ''), COALESCE(d.tunnel_id, ''), COALESCE(d.device_token_hint, ''), COALESCE(d.device_token_sealed, ''), d.kind,
  COALESCE(d.last_seen_at, 0), d.created_at, COALESCE(d.order_ref, ''),
  COALESCE(l.id, ''), COALESCE(l.billing_status, ''), COALESCE(l.has_card, 0)
FROM devices d
LEFT JOIN lunas l ON l.device_id = d.id AND l.account_id = d.account_id
WHERE d.account_id = ?
ORDER BY d.created_at DESC`, accountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	zone := config.C.Server.PublicZone
	now := time.Now().Unix()
	list := make([]map[string]any, 0)
	for rows.Next() {
		var id, state, name, sub, tunnelID, hint, sealed, kind, orderRef, entryID, entryStatus string
		var lastSeen, created, entryHasCard int64
		if err := rows.Scan(&id, &state, &name, &sub, &tunnelID, &hint, &sealed, &kind, &lastSeen, &created, &orderRef, &entryID, &entryStatus, &entryHasCard); err != nil {
			return nil, err
		}
		item := deviceListFields(id, name, sub, tunnelID, hint, kind, orderRef, lastSeen, created, state, zone, now, revealableDeviceToken(sealed))
		item["entry_id"] = entryID
		item["billing_status"] = entryStatus
		item["has_card"] = entryHasCard == 1
		list = append(list, item)
	}
	return list, nil
}

// DeviceTokens lists provisioned device tokens for support and printing.
func (h AdminConsoleHandler) DeviceTokens(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	status := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("status")))
	all := strings.EqualFold(r.URL.Query().Get("all"), "1") ||
		strings.EqualFold(r.URL.Query().Get("all"), "true")
	limit, offset := parseListPage(r)

	query := `
SELECT d.id, d.kind, COALESCE(d.state, 'unbound'),
  COALESCE(d.device_token_hint, ''), COALESCE(d.device_token_sealed, ''), d.account_id, COALESCE(a.email, ''), COALESCE(d.subdomain, ''), COALESCE(d.order_ref, ''), d.created_at
FROM devices d
LEFT JOIN accounts a ON a.id = d.account_id
WHERE 1=1`
	countQuery := `SELECT COUNT(*) FROM devices d LEFT JOIN accounts a ON a.id = d.account_id WHERE 1=1`
	args := []any{}

	if status != "" && status != "all" {
		switch status {
		case "unbound", "pairing", "bound", "revoked":
			filter := ` AND d.state = '` + status + `'`
			query += filter
			countQuery += filter
		}
	}

	if q != "" {
		like := "%" + q + "%"
		filter := ` AND (d.device_token_hint LIKE ? OR d.order_ref LIKE ? OR a.email LIKE ? OR d.id LIKE ? OR d.subdomain LIKE ? OR d.kind LIKE ?)`
		query += filter
		countQuery += filter
		args = append(args, like, like, like, like, like, like)
	}
	query += ` ORDER BY d.created_at DESC`
	var total int
	_ = h.DB.QueryRow(countQuery, args...).Scan(&total)
	totalPtr := total
	if !all {
		query += ` LIMIT ? OFFSET ?`
		args = append(args, limit, offset)
	}
	rows, err := h.DB.Query(query, args...)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not list device identities.")
		return
	}
	defer rows.Close()
	zone := config.C.Server.PublicZone
	list := make([]map[string]any, 0)
	for rows.Next() {
		var id, kind, status, hint, sealed, email, subdomain, orderRef string
		var accountID sql.NullString
		var created int64
		if err := rows.Scan(&id, &kind, &status, &hint, &sealed, &accountID, &email, &subdomain, &orderRef, &created); err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not list device identities.")
			return
		}
		acctID := ""
		if accountID.Valid {
			acctID = accountID.String
		}
		hostname := ""
		if subdomain != "" {
			hostname = subdomain + "." + zone
		}
		item := map[string]any{
			"id":                id,
			"kind":              kind,
			"status":            status,
			"device_token_hint": hint,
			"account_id":        acctID,
			"account_email":     email,
			"device_hostname":   hostname,
			"order_ref":         orderRef,
			"created_at":        created,
			"can_revoke":        status == "unbound",
			// Never ship the token itself in a list. A row that can be revealed
			// needs a staff password step-up for that one device.
			"can_reveal": revealableDeviceToken(sealed),
		}
		list = append(list, item)
	}
	out := map[string]any{
		"tokens": list,
	}
	if all {
		out["limited"] = false
		out["limit"] = len(list)
	} else {
		out["limited"] = true
		out["limit"] = limit
		out["pagination"] = buildListPage(limit, offset, len(list), &totalPtr)
	}
	JSON(w, http.StatusOK, out)
}

// revealWrongPassword is the answer when the staff step-up password is wrong.
const revealWrongPassword = "That password is wrong. The device token was not shown."

// revealableDeviceToken reports whether a sealed value opens into a valid
// device token. A row that fails this (a legacy row, or one sealed with an old
// at-rest key) gets no Show button instead of a dead end.
func revealableDeviceToken(sealed string) bool {
	if sealed == "" {
		return false
	}
	token, err := security.OpenString(sealed)
	if err != nil {
		return false
	}
	return security.IsDeviceTokenShape(security.NormalizeDeviceToken(token))
}

// RevealDeviceToken opens the sealed copy of one device token after a staff
// password step-up. Every read of a full token goes through here; the list and
// detail routes carry only a hint and whether revealing is possible.
func (h AdminConsoleHandler) RevealDeviceToken(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	adminID := AdminIDFrom(r.Context())
	if adminID == "" {
		JSONError(w, http.StatusForbidden, "Sign in with a staff account to see this device token.")
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Password == "" {
		JSONError(w, http.StatusBadRequest, "Enter your staff password to see this device token.")
		return
	}
	if status, message := verifyAdminPassword(h.DB, r, adminID, req.Password, revealWrongPassword); status != 0 {
		JSONError(w, status, message)
		return
	}
	id := strings.TrimSpace(chi.URLParam(r, "tokenID"))
	if id == "" {
		JSONError(w, http.StatusBadRequest, "Device id is required.")
		return
	}
	var hint, sealed string
	err := h.DB.QueryRowContext(r.Context(),
		`SELECT COALESCE(device_token_hint,''), COALESCE(device_token_sealed,'') FROM devices WHERE id = ?`, id).
		Scan(&hint, &sealed)
	if err == sql.ErrNoRows {
		JSONError(w, http.StatusNotFound, "That device identity was not found.")
		return
	}
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not read this device token. Try again.")
		return
	}
	if sealed == "" {
		JSONError(w, http.StatusConflict, "This device token was created before Luna Connect kept a readable copy. Mint a new token for this Luna.")
		return
	}
	token, err := security.OpenString(sealed)
	norm := security.NormalizeDeviceToken(token)
	if err != nil || !security.IsDeviceTokenShape(norm) {
		JSONError(w, http.StatusConflict, "This device token cannot be read. Mint a new token for this Luna.")
		return
	}
	slog.Info("device token revealed by staff", "admin_id", adminID, "device_id", id)
	JSON(w, http.StatusOK, map[string]any{
		"device_token":      security.GroupCrockford(norm),
		"device_token_hint": hint,
	})
}

func (h AdminConsoleHandler) RevokeDeviceToken(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(chi.URLParam(r, "tokenID"))
	if id == "" {
		JSONError(w, http.StatusBadRequest, "Device id is required.")
		return
	}
	tx, err := h.DB.BeginTx(r.Context(), nil)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not revoke that Luna. Try again.")
		return
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()
	if err := database.LockDevice(tx, id); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			JSONError(w, http.StatusNotFound, "That device identity was not found.")
		} else {
			JSONError(w, http.StatusInternalServerError, "Could not revoke that Luna. Try again.")
		}
		return
	}
	var account sql.NullString
	var state string
	err = tx.QueryRow(`SELECT account_id, COALESCE(state,'unbound') FROM devices WHERE id = ?`, id).Scan(&account, &state)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not revoke that Luna. Try again.")
		return
	}
	if state == "revoked" {
		JSONError(w, http.StatusConflict, "That Luna is already revoked.")
		return
	}
	if account.Valid && account.String != "" {
		JSONError(w, http.StatusConflict, "Unlink this Luna from its account before revoking its device token.")
		return
	}
	// Preserve any latest credential hashes as tombstones so DeviceAuth can
	// distinguish this revocation from an unknown token.
	_, err = tx.Exec(`UPDATE devices SET state = 'revoked', revoked = 1,
 subdomain = NULL, tunnel_id = NULL, tunnel_token = NULL, name = NULL, local_port = 8090,
 last_seen_at = NULL, last_public_ip = NULL, last_public_ip_at = NULL,
 auth_token_sealed = NULL, previous_auth_token_valid_until = NULL
 WHERE id = ? AND COALESCE(account_id,'') = ''`, id)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not revoke that Luna. Try again.")
		return
	}
	if _, err := tx.Exec(`DELETE FROM device_pairings WHERE device_id = ?`, id); err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not revoke that Luna. Try again.")
		return
	}
	if err := tx.Commit(); err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not revoke that Luna. Try again.")
		return
	}
	committed = true
	JSON(w, http.StatusOK, map[string]any{"ok": true, "id": id, "status": "revoked"})
}

// UnlinkDeviceToken detaches a Luna from its customer account and stops its remote
// access, but keeps its device token so it can be paired again.
func (h AdminConsoleHandler) UnlinkDeviceToken(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(chi.URLParam(r, "tokenID"))
	if id == "" {
		JSONError(w, http.StatusBadRequest, "Device id is required.")
		return
	}
	var account sql.NullString
	err := h.DB.QueryRow(`SELECT account_id FROM devices WHERE id = ?`, id).Scan(&account)
	if err == sql.ErrNoRows {
		JSONError(w, http.StatusNotFound, "That device identity was not found.")
		return
	}
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not unlink that Luna. Try again.")
		return
	}
	if !account.Valid || account.String == "" {
		JSONError(w, http.StatusConflict, "That Luna is not linked to an account.")
		return
	}
	if err := unlinkDeviceFromAccount(h.Deps, id); err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not unlink that Luna. Try again.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{"ok": true, "id": id, "status": "unbound"})
}

// PurgeDeviceToken removes a device identity and its live Connect state. Backups stay.
func (h AdminConsoleHandler) PurgeDeviceToken(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(chi.URLParam(r, "tokenID"))
	if id == "" {
		JSONError(w, http.StatusBadRequest, "Device id is required.")
		return
	}
	if err := purgeDeviceToken(h.Deps, id); err == sql.ErrNoRows {
		JSONError(w, http.StatusNotFound, "That device identity was not found.")
		return
	} else if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not purge that device identity. Try again.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{"ok": true, "id": id, "purged": true})
}

// DeleteAccount removes a customer account and purges linked Lunas. Backups stay.
func (h AdminConsoleHandler) DeleteAccount(w http.ResponseWriter, r *http.Request) {
	accountID := strings.TrimSpace(chi.URLParam(r, "accountID"))
	if accountID == "" {
		JSONError(w, http.StatusBadRequest, "Account id is required.")
		return
	}
	if err := deleteCustomerAccount(h.Deps, accountID); err == sql.ErrNoRows {
		JSONError(w, http.StatusNotFound, "That customer account was not found.")
		return
	} else if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not delete that customer account. Try again.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{"ok": true, "id": accountID, "deleted": true})
}

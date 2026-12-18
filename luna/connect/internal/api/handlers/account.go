package handlers

import (
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/stripe/stripe-go/v87"
	"golang.org/x/crypto/bcrypt"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/auth"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/billing"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/config"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/providers"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
)

type AccountHandler struct {
	Deps
}

const authAttemptMax = 10
const authAttemptWindow = 15 * 60

// sessionCookieName is the browser's Luna Connect session cookie.
const sessionCookieName = "luna_connect_session"

// SessionTTL is how long a signed-in Luna Connect browser session lasts.
// Matches lunad's 7-day session cap so a stolen cookie does not live a month.
const SessionTTL = 7 * 24 * time.Hour

func (h AccountHandler) CheckEmail(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Email string `json:"email"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	email := strings.ToLower(strings.TrimSpace(req.Email))
	// Separate from register/login — onboarding calls this before create and must not burn that bucket.
	if !allowGuess(h.DB, "email-check:"+ClientIP(r), 60, authAttemptWindow) {
		JSONError(w, http.StatusTooManyRequests, "Too many tries from this network. Wait a few minutes, then try again.")
		return
	}
	if !auth.ValidEmail(email) {
		JSONError(w, http.StatusBadRequest, "Enter a valid email address.")
		return
	}
	var exists int
	err := h.DB.QueryRow(`SELECT 1 FROM accounts WHERE email = ?`, email).Scan(&exists)
	if err == nil {
		JSONError(w, http.StatusConflict, "That email already has an account. Sign in instead.")
		return
	}
	if !errors.Is(err, sql.ErrNoRows) {
		JSONError(w, http.StatusInternalServerError, "Could not check that email. Try again.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{"available": true})
}

// CheckPassword tells a form whether the password just typed is in a known
// breach, so it can say so at the first entry instead of after the confirm
// step. Public (sign-up and admin setup have no session yet) and stateless.
func (h AccountHandler) CheckPassword(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Password == "" {
		JSONError(w, http.StatusBadRequest, "Enter a password to check.")
		return
	}
	// Separate bucket so typing a password never burns register/login tries.
	if !allowGuess(h.DB, "password-check:"+ClientIP(r), 60, authAttemptWindow) {
		JSONError(w, http.StatusTooManyRequests, "Too many checks. Wait a minute, then try again.")
		return
	}
	switch status := auth.CheckPasswordBreach(req.Password); status {
	case auth.BreachBreached:
		JSON(w, http.StatusOK, map[string]string{"status": string(status), "message": auth.BreachedPasswordMessage})
	default:
		JSON(w, http.StatusOK, map[string]string{"status": string(status)})
	}
}

func (h AccountHandler) Register(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	email := strings.ToLower(strings.TrimSpace(req.Email))
	ip := ClientIP(r)
	if authBlocked(h.DB, ip, email, authAttemptMax, authAttemptWindow) {
		JSONError(w, http.StatusTooManyRequests, "Too many tries from this network. Wait a few minutes, then try again.")
		return
	}
	if !auth.ValidEmail(email) {
		_ = allowAuthAttempt(h.DB, ip, email, authAttemptMax, authAttemptWindow)
		JSONError(w, http.StatusBadRequest, "Enter a valid email address.")
		return
	}
	if err := auth.ValidatePassword(req.Password); err != nil {
		_ = allowAuthAttempt(h.DB, ip, email, authAttemptMax, authAttemptWindow)
		switch {
		case errors.Is(err, auth.ErrPasswordTooShort):
			JSONError(w, http.StatusBadRequest, "Passwords need at least 12 characters.")
		case errors.Is(err, auth.ErrPasswordMissingComplexity):
			JSONError(w, http.StatusBadRequest, "Passwords need at least one letter and one number.")
		default:
			JSONError(w, http.StatusBadRequest, "Choose a stronger password and try again.")
		}
		return
	}
	if msg := auth.RejectBreachedPassword(req.Password); msg != "" {
		_ = allowAuthAttempt(h.DB, ip, email, authAttemptMax, authAttemptWindow)
		JSONError(w, http.StatusBadRequest, msg)
		return
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(req.Password), bcrypt.DefaultCost)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not create the account. Try again.")
		return
	}
	// The account row comes first: signup must not depend on Stripe being up.
	// The Stripe customer is created lazily on the first billing call via
	// billing.EnsureCustomer (StartCheckout).
	id := security.NewID("acct")
	_, err = h.DB.Exec(`INSERT INTO accounts (id, email, password_hash, email_verified, created_at)
VALUES (?, ?, ?, 0, ?)`, id, email, string(hash), time.Now().Unix())
	if err != nil {
		_ = allowAuthAttempt(h.DB, ip, email, authAttemptMax, authAttemptWindow)
		var exists int
		if h.DB.QueryRow(`SELECT 1 FROM accounts WHERE email = ?`, email).Scan(&exists) == nil {
			JSONError(w, http.StatusConflict, "That email already has an account. Sign in instead.")
			return
		}
		JSONError(w, http.StatusInternalServerError, "Could not create the account. Try again.")
		return
	}
	h.setSession(w, id)
	// Best-effort verification email — registration still succeeds if mail is
	// down, but a script cannot make this site fill a mailbox. Resend has its
	// own one-minute cooldown once the account exists.
	if registrationMailAllowed(h.DB, id, ip) {
		verificationToken, _ := h.createEmailToken(r.Context(), id, emailPurposeVerify, "")
		if verificationToken != "" {
			runInBackground(func() { h.sendVerificationEmail(email, verificationToken, "") })
		}
	}
	JSON(w, http.StatusCreated, map[string]any{
		"id": id, "email": email, "has_card": false, "email_verified": false,
		"stripe_publishable_key": stripePublishableKey(),
	})
}

func (h AccountHandler) Login(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	email := strings.ToLower(strings.TrimSpace(req.Email))
	ip := ClientIP(r)
	if authBlocked(h.DB, ip, email, authAttemptMax, authAttemptWindow) {
		JSONError(w, http.StatusTooManyRequests, "Too many tries from this network. Wait a few minutes, then try again.")
		return
	}
	// Failures are also counted per account, so rotating client addresses does
	// not reset the budget. A full bucket does not lock the owner out: the
	// password is still checked, and a correct one is let through and clears
	// the bucket. Wrong guesses get the same generic 429 either way, so the
	// answer never says whether the account exists.
	accountKey := signInAccountKey("customer", email)
	accountCapped := guessBlocked(h.DB, accountKey, signInAccountAttemptMax, signInAccountAttemptWindow)
	var id, hash string
	var emailVerified int
	err := h.DB.QueryRow(`SELECT id, password_hash, email_verified FROM accounts WHERE email = ?`, email).
		Scan(&id, &hash, &emailVerified)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		JSONError(w, http.StatusInternalServerError, "Could not sign in. Try again.")
		return
	}
	if err != nil {
		// No account for this address. Verify one password anyway, so the
		// answer takes as long as a wrong password on a real account and the
		// clock cannot be used to test whether an address is registered.
		_ = auth.VerifyDummyPassword(req.Password)
	}
	if err != nil || bcrypt.CompareHashAndPassword([]byte(hash), []byte(req.Password)) != nil {
		if !accountCapped {
			_ = allowAuthAttempt(h.DB, ip, email, authAttemptMax, authAttemptWindow)
			_ = allowGuess(h.DB, accountKey, signInAccountAttemptMax, signInAccountAttemptWindow)
		}
		if accountCapped {
			JSONError(w, http.StatusTooManyRequests, "Too many tries from this network. Wait a few minutes, then try again.")
			return
		}
		JSONError(w, http.StatusUnauthorized, "That email or password did not match.")
		return
	}
	// Correct password while the bucket is full must still sign the owner in;
	// the cap is not a lockout. Start the count over.
	clearSignInAccountAttempts(h.DB, accountKey)
	h.setSession(w, id)
	JSON(w, http.StatusOK, map[string]any{"ok": true, "email_verified": emailVerified == 1, "email": email, "id": id})
}

func (h AccountHandler) Me(w http.ResponseWriter, r *http.Request) {
	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	primary, primaryFound, _ := primaryEntryForAccount(h.DB, acct.ID)
	// "Turn off payment" scheduled each end. If Stripe has ended a subscription
	// but its webhook never arrived, finish it here, or that entry would show
	// "being turned off" forever. Every entry gets the same lazy finish, not
	// only the primary one.
	if entries, err := entryIDsForAccount(h.DB, acct.ID); err == nil {
		for _, entry := range entries {
			if entry.BillingStatus != "canceling" || entry.StripeSub == "" {
				continue
			}
			if status, err := billing.SubscriptionStatus(entry.StripeSub); err == nil && status == "canceled" {
				_ = finishCanceling(h.Deps, entry)
			}
		}
	}
	if primaryFound {
		if reloaded, found, err := loadEntryBilling(h.DB, primary.ID); err == nil && found {
			primary = reloaded
		}
	}
	// Legacy top-level billing fields come from the primary entry, with
	// empty defaults when the account has no Luna entry yet.
	var primaryAvg, primaryEgress, primaryStored int64
	var primaryCredit int64
	payFixURL := ""
	if primaryFound {
		primaryAvg, primaryEgress = billing.EntryPeriodUsage(h.DB, primary.ID)
		primaryStored = storedBytesForEntry(h.DB, primary)
		if primary.HasCard {
			var err error
			if primaryCredit, err = billing.CreditBalanceCents(primary.StripeCustomer); err != nil {
				slog.Warn("could not read credit balance from stripe", "account", acct.ID, "entry", primary.ID, "error", err)
				primaryCredit = 0
			}
		}
		if primary.StripeSub != "" && paymentFailedStatus(primary.BillingStatus) {
			payFixURL = paymentFixURL(acct.ID, primary.StripeSub)
		}
	}
	// human_verified (legacy) is true when any entry passed its card check.
	humanVerifiedAny := false
	var anyVerified int
	if err := h.DB.QueryRow(`SELECT COUNT(*) FROM oss_payments WHERE account_id = ? AND status = 'succeeded'`, acct.ID).Scan(&anyVerified); err == nil && anyVerified > 0 {
		humanVerifiedAny = true
	}
	dev := loadBoundDevice(h.DB, acct.ID)
	resolvedPath, resolvedStep := ResolveOnboarding(acct.OnboardingPath, acct.OnboardingStep, dev)
	persistOnboardingIfChanged(h.DB, acct.ID, acct.OnboardingPath, acct.OnboardingStep, resolvedPath, resolvedStep)
	status := onboardingStatusFields(resolvedPath, resolvedStep, dev)

	primaryHasCard := primaryFound && primary.HasCard && billing.BackupsUnlocked(primary.HasCard, primary.BillingStatus)
	primaryStatus := "none"
	var primaryPurge int64
	if primaryFound {
		primaryStatus = primary.BillingStatus
		primaryPurge = primary.BackupPurgeAfter
	}

	JSON(w, http.StatusOK, map[string]any{
		"payment_fix_url":        payFixURL,
		"id":                     acct.ID,
		"email":                  acct.Email,
		"email_verified":         acct.EmailVerified,
		"has_card":               primaryHasCard,
		"human_verified":         humanVerifiedAny,
		"billing_status":         primaryStatus,
		"stored_bytes":           primaryStored,
		"avg_stored_bytes":       primaryAvg,
		"egress_bytes":           primaryEgress,
		"estimated_month":        billing.EstimateMonthUSD(primaryAvg, primaryEgress),
		"credit_balance_cents":   primaryCredit,
		"price_copy":             PriceCopy(),
		"backup_purge_after":     primaryPurge,
		"onboarding_path":        status["path"],
		"onboarding_step":        status["step"],
		"has_bound_device":       status["has_bound_device"],
		"skip_code_entry":        status["skip_code_entry"],
		"onboarding_device_id":   status["device_id"],
		"onboarding_hostname":    status["hostname"],
		"lunas":                  h.enrichLunaEntries(acct.ID, accountLunaEntries(h.DB, acct.ID)),
		"stripe_publishable_key": stripePublishableKey(),
		"stripe_enabled":         config.Stripe().Enabled,
	})
}

// enrichLunaEntries adds each entry's billing picture to its list row:
// billing status and card state, stored and average bytes, egress, the
// month estimate, Stripe credit (only read when the entry has a card, and a
// failed read shows no credit rather than an error), the payment-fix page,
// and whether the entry passed its card check.
func (h AccountHandler) enrichLunaEntries(accountID string, entries []map[string]any) []map[string]any {
	for _, item := range entries {
		entryID, _ := item["entry_id"].(string)
		e, found, err := loadEntryBilling(h.DB, entryID)
		if err != nil || !found {
			continue
		}
		avgBytes, egressBytes := billing.EntryPeriodUsage(h.DB, e.ID)
		var creditCents int64
		if e.HasCard {
			var err error
			if creditCents, err = billing.CreditBalanceCents(e.StripeCustomer); err != nil {
				slog.Warn("could not read credit balance from stripe", "account", accountID, "entry", e.ID, "error", err)
				creditCents = 0
			}
		}
		fixURL := ""
		if e.StripeSub != "" && paymentFailedStatus(e.BillingStatus) {
			fixURL = paymentFixURL(accountID, e.StripeSub)
		}
		item["billing_status"] = e.BillingStatus
		item["has_card"] = e.HasCard && billing.BackupsUnlocked(e.HasCard, e.BillingStatus)
		item["backup_purge_after"] = e.BackupPurgeAfter
		item["stored_bytes"] = storedBytesForEntry(h.DB, e)
		item["avg_stored_bytes"] = avgBytes
		item["egress_bytes"] = egressBytes
		item["estimated_month"] = billing.EstimateMonthUSD(avgBytes, egressBytes)
		item["credit_balance_cents"] = creditCents
		item["payment_fix_url"] = fixURL
		item["card_checked"] = humanVerified(h.DB, e.ID)
	}
	return entries
}

func stripePublishableKey() string {
	providers.RefreshStripe()
	st := config.Stripe()
	if !st.Enabled {
		return ""
	}
	return strings.TrimSpace(st.PublishableKey)
}

func (h AccountHandler) PublicConfig(w http.ResponseWriter, r *http.Request) {
	st := config.Stripe()
	JSON(w, http.StatusOK, map[string]any{
		"stripe_publishable_key": stripePublishableKey(),
		"stripe_enabled":         st.Enabled,
	})
}

func (h AccountHandler) CancelBilling(w http.ResponseWriter, r *http.Request) {
	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	var req struct {
		EntryID string `json:"entry_id"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	entry, found, err := h.resolveEntryForBilling(acct.ID, strings.TrimSpace(req.EntryID))
	if err != nil {
		slog.Error("cancel billing: could not resolve the Luna entry", "account", acct.ID, "error", err)
		JSONError(w, http.StatusInternalServerError, "Could not turn off payment for this Luna. Nothing was charged or deleted, so try again in a few minutes.")
		return
	}
	if !found {
		JSONError(w, http.StatusNotFound, "That Luna is not on this account.")
		return
	}
	message, ok := h.cancelBillingFor(w, acct, entry)
	if !ok {
		return
	}
	JSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"message":  message,
		"entry_id": entry.ID,
	})
}

// resolveEntryForBilling picks the entry a billing action targets: the given
// entry when it belongs to the account, else the primary entry.
func (h AccountHandler) resolveEntryForBilling(accountID, entryID string) (lunaEntry, bool, error) {
	if entryID != "" {
		e, found, err := loadEntryBilling(h.DB, entryID)
		if err != nil || !found || e.AccountID != accountID {
			return lunaEntry{}, false, err
		}
		return e, true, nil
	}
	return primaryEntryForAccount(h.DB, accountID)
}

// cancelBillingFor turns payment off for one Luna entry and deletes its
// cloud copies. Other Lunas on the account keep their billing and copies.
// On failure it has already written the error response and returns ok=false;
// on success the caller writes the response.
func (h AccountHandler) cancelBillingFor(w http.ResponseWriter, acct Account, entry lunaEntry) (string, bool) {
	// The card only goes with the cloud copies: storage nobody pays for is never kept.
	// Bill this month so far first, then delete. Stored data or a billable month
	// means a final invoice; an entry that never stored anything just stops.
	avgBytes, egressBytes := billing.EntryPeriodUsage(h.DB, entry.ID)
	stored := storedBytesForEntry(h.DB, entry) + queuedBytesForEntry(h.DB, entry)
	owesThisMonth := billing.MonthMills(avgBytes, egressBytes) > 0
	// Reload under no lock exists here: read the entry's current billing
	// fields so a concurrent webhook state is respected.
	current, found, err := loadEntryBilling(h.DB, entry.ID)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not turn off payment for this Luna. Nothing was charged or deleted, so try again in a few minutes.")
		return "", false
	}
	if found {
		entry = current
	}
	if entry.BillingStatus == "canceling" {
		return "Payment is already being turned off.", true
	}
	finalBill := entry.StripeSub != "" && (owesThisMonth || stored > 0)
	if finalBill {
		// Bill the month so far. Stripe needs about a minute to process the
		// usage we report now, so the subscription ends FinalChargeDelay from
		// now and Stripe bills that usage on its final invoice. Until then the
		// entry stays linked as "canceling": backups are off, webhooks for
		// the subscription can't turn them back on or start a countdown, and
		// a new subscription waits (it would bill the same meters).
		if _, err := h.DB.Exec(`UPDATE lunas SET has_card = 0, billing_status = 'canceling' WHERE id = ?`, entry.ID); err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not turn off payment for this Luna. Nothing was charged or deleted, so try again in a few minutes.")
			return "", false
		}
		if _, _, ok := billing.ReportEntryUsage(h.DB, entry.ID); !ok {
			slog.Warn("turn off payment: could not report this month's usage; the final bill uses the last hourly report", "account", acct.ID, "entry", entry.ID)
		}
		if _, err := billing.ScheduleFinalCharge(entry.StripeSub); err != nil {
			_, _ = h.DB.Exec(`UPDATE lunas SET has_card = ?, billing_status = ? WHERE id = ?`, boolToInt(entry.HasCard), entry.BillingStatus, entry.ID)
			writeBillingErr(w, err, "Could not turn off payment for this Luna. Nothing was charged or deleted, so try again in a few minutes.")
			return "", false
		}
		if billing.DevBypass() {
			// Local test setup: no Stripe, so no webhook will ever end it.
			if err := finishCanceling(h.Deps, entry); err != nil {
				slog.Error("turn off payment (dev): could not finish", "account", acct.ID, "entry", entry.ID, "error", err)
			}
		}
	} else {
		// Nothing stored and nothing owed: stop at once. Detach first, so the
		// webhooks for this cancel match no entry.
		if _, err := h.DB.Exec(`UPDATE lunas SET has_card = 0, billing_status = 'canceled', stripe_subscription_id = '' WHERE id = ?`, entry.ID); err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not turn off payment for this Luna. Nothing was charged or deleted, so try again in a few minutes.")
			return "", false
		}
		if err := billing.CancelSubscription(entry.StripeSub); err != nil {
			_, _ = h.DB.Exec(`UPDATE lunas SET has_card = ?, billing_status = ?, stripe_subscription_id = ? WHERE id = ?`,
				boolToInt(entry.HasCard), entry.BillingStatus, entry.StripeSub, entry.ID)
			writeBillingErr(w, err, "Could not turn off payment for this Luna. Nothing was charged or deleted, so try again in a few minutes.")
			return "", false
		}
	}
	message := "Payment is off."
	if finalBill {
		message = "Payment is being turned off."
	}
	if stored > 0 {
		deleteCloudCopiesNowEntry(h.Deps, entry, acct.Email)
		message += " Luna Connect is deleting your cloud backups."
	}
	return message, true
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func writeBillingErr(w http.ResponseWriter, err error, fallback string) {
	if errors.Is(err, billing.ErrNotConfigured) {
		JSONError(w, http.StatusServiceUnavailable, "Card billing is not set up on this Luna Connect site. Contact support.")
		return
	}
	var stripeErr *stripe.Error
	if errors.As(err, &stripeErr) && stripeErr.Type == stripe.ErrorTypeCard {
		JSONError(w, http.StatusPaymentRequired, "Your bank did not accept this card. Try a different card.")
		return
	}
	JSONError(w, http.StatusBadRequest, fallback)
}

func (h AccountHandler) Usage(w http.ResponseWriter, r *http.Request) {
	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	entry, found, err := h.resolveEntryForBilling(acct.ID, strings.TrimSpace(r.URL.Query().Get("entry_id")))
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not load that Luna's usage. Try again.")
		return
	}
	if !found {
		JSONError(w, http.StatusNotFound, "That Luna is not on this account.")
		return
	}
	avgBytes, egressBytes := billing.EntryPeriodUsage(h.DB, entry.ID)
	JSON(w, http.StatusOK, map[string]any{
		"entry_id":            entry.ID,
		"stored_bytes":        storedBytesForEntry(h.DB, entry),
		"avg_stored_bytes":    avgBytes,
		"egress_bytes":        egressBytes,
		"egress_overage_gb":   billing.EgressOverageGB(avgBytes, egressBytes),
		"estimated_month_usd": billing.EstimateMonthUSD(avgBytes, egressBytes),
	})
}

func (h AccountHandler) Logout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(sessionCookieName); err == nil {
		_, _ = h.DB.Exec(`DELETE FROM sessions WHERE token_hash = ?`, security.HashToken(c.Value))
	}
	http.SetCookie(w, &http.Cookie{
		Name: sessionCookieName, Value: "", Path: "/", MaxAge: -1, HttpOnly: true,
		Secure: config.CookieSecure(), SameSite: http.SameSiteLaxMode,
	})
	JSON(w, http.StatusOK, map[string]any{"ok": true})
}

// LogoutAll signs this account out of every browser: all of its sessions
// are deleted and this browser's cookie is cleared.
func (h AccountHandler) LogoutAll(w http.ResponseWriter, r *http.Request) {
	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	if _, err := h.DB.Exec(`DELETE FROM sessions WHERE account_id = ?`, acct.ID); err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not sign you out everywhere. Try again.")
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name: sessionCookieName, Value: "", Path: "/", MaxAge: -1, HttpOnly: true,
		Secure: config.CookieSecure(), SameSite: http.SameSiteLaxMode,
	})
	JSON(w, http.StatusOK, map[string]any{"ok": true})
}

// Devices lists the account's Lunas. A pairing window that lapsed while nobody
// was polling is closed first, so a reopen that was never claimed does not leave
// the dashboard showing "waiting" forever.
func (h AccountHandler) Devices(w http.ResponseWriter, r *http.Request) {
	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	now := time.Now().Unix()
	lapsed, err := lapsedPairingDeviceIDs(h.DB, acct.ID, now)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not load this Luna. Try again.")
		return
	}
	if len(lapsed) > 0 {
		// A window that cannot be closed now must not hide the list. The stale
		// state it leaves behind is readable, shows no open window once expired,
		// and the next poll or list tries the close again.
		if err := closeLapsedPairingWindows(h.DB, acct.ID, lapsed, now); err != nil {
			slog.Warn("account devices: could not close lapsed pairing windows", "account_id", acct.ID, "err", err)
		}
	}
	rows, err := h.DB.Query(`SELECT d.id, COALESCE(d.state,'unbound'), COALESCE(d.name,''),
 COALESCE(d.subdomain,''), COALESCE(d.device_token_hint,''), COALESCE(d.device_token_sealed,''), COALESCE(d.last_seen_at,0), d.kind,
 COALESCE(p.id,''), COALESCE(p.expires_at,0), COALESCE(p.reopen,0),
 COALESCE(d.account_id,''), COALESCE(d.auth_token_hash,''), COALESCE(d.auth_token_sealed,'')
FROM devices d LEFT JOIN device_pairings p ON p.device_id = d.id
WHERE d.account_id = ?`, acct.ID)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not load this Luna. Try again.")
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, state, name, sub, hint, sealed, kind, pairingID string
		var lastSeen, pairingExpires int64
		var pairingReopen int
		var accountID, authHash, authSealed string
		if err := rows.Scan(&id, &state, &name, &sub, &hint, &sealed, &lastSeen, &kind,
			&pairingID, &pairingExpires, &pairingReopen, &accountID, &authHash, &authSealed); err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not load this Luna. Try again.")
			return
		}
		// Only a live window on a device that is still pairing is cancellable.
		openPairingID := ""
		openReopen := false
		if state == "pairing" && pairingID != "" && pairingExpires > now {
			openPairingID = pairingID
			openReopen = pairingReopen == 1
		}
		// A live window on any device, pairing or bound, blocks needs_reconnect.
		liveWindow := pairingID != "" && pairingExpires > now
		// A bound, still-linked Luna with no usable credential and no live
		// pairing window cannot authenticate and cannot claim; say so instead
		// of showing it linked or online. Such a device is never online.
		needsReconnect := state == "bound" && accountID != "" &&
			authHash == "" && authSealed == "" && !liveWindow
		item := map[string]any{
			"id":                      id,
			"state":                   state,
			"name":                    name,
			"kind":                    kind,
			"device_token_hint":       hint,
			"can_reveal_device_token": revealableDeviceToken(sealed),
			"last_seen_at":            lastSeen,
			"online":                  !needsReconnect && state == "bound" && lastSeen > 0 && now-lastSeen <= OnlineWithinSec,
			"subdomain":               sub,
			"pairing_id":              openPairingID,
			"pairing_reopen":          openReopen,
			"needs_reconnect":         needsReconnect,
		}
		if sub != "" {
			item["hostname"] = sub + "." + config.C.Server.PublicZone
		}
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not load this Luna. Try again.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{"devices": out})
}

// lapsedPairingDeviceIDs finds the account's devices that are still marked
// pairing while their window has expired. The read runs before the closing
// transaction so SQLite does not have to upgrade a read snapshot to a writer.
// The ids come in device order, which is the order the close locks them in, so
// two lists cannot deadlock by taking the same rows in different orders.
func lapsedPairingDeviceIDs(db *database.DB, accountID string, now int64) ([]string, error) {
	rows, err := db.Query(`SELECT d.id FROM devices d JOIN device_pairings p ON p.device_id = d.id
WHERE d.account_id = ? AND COALESCE(d.state,'') = 'pairing' AND p.expires_at <= ?
ORDER BY d.id`, accountID, now)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// closeLapsedPairingWindows closes each lapsed window the same way a poll would:
// a reopened window keeps the link and the device's details, a fresh attempt
// clears them and unlinks the device.
func closeLapsedPairingWindows(db *database.DB, accountID string, deviceIDs []string, now int64) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()
	for _, deviceID := range deviceIDs {
		if err := database.LockDevice(tx, deviceID); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			return err
		}
		pairing, found, err := readLockedPairing(tx, deviceID)
		if err != nil {
			return err
		}
		if !found || pairing.accountID != accountID || pairing.state != "pairing" || pairing.expiresAt > now {
			continue
		}
		if pairing.reopen {
			if _, err := closePairingWindow(tx, deviceID, true); err != nil {
				return err
			}
		} else if _, err := removePairingWindow(tx, deviceID, pairing); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	committed = true
	return nil
}

func (h AccountHandler) setSession(w http.ResponseWriter, accountID string) {
	tok := security.RandomHex(24)
	_, _ = h.DB.Exec(`INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)`,
		security.HashToken(tok), accountID, time.Now().Add(SessionTTL).Unix())
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    tok,
		Path:     "/",
		HttpOnly: true,
		Secure:   config.CookieSecure(),
		SameSite: http.SameSiteLaxMode,
		MaxAge:   int(SessionTTL.Seconds()),
	})
}

func (h AccountHandler) AccountAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := r.Cookie(sessionCookieName)
		if err != nil {
			JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
			return
		}
		var id, email, obPath, obStep string
		var emailVerified int
		var steppedUpAt int64
		err = h.DB.QueryRow(`
SELECT a.id, a.email, a.email_verified, COALESCE(a.onboarding_path,''), COALESCE(a.onboarding_step,''), COALESCE(s.stepped_up_at, 0)
FROM sessions s JOIN accounts a ON a.id = s.account_id
WHERE s.token_hash = ? AND s.expires_at > ?`, security.HashToken(c.Value), time.Now().Unix()).
			Scan(&id, &email, &emailVerified, &obPath, &obStep, &steppedUpAt)
		if err != nil {
			JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
			return
		}
		next.ServeHTTP(w, r.WithContext(WithAccount(r.Context(), Account{
			ID: id, Email: email, EmailVerified: emailVerified == 1,
			SteppedUpAt: steppedUpAt, OnboardingPath: obPath, OnboardingStep: obStep,
		})))
	})
}

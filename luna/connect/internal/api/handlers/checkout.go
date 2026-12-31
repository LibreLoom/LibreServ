package handlers

import (
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/billing"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/config"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
)

// Payments go through Stripe Checkout with Managed Payments on: Stripe hosts
// the payment page, adds tax, and sends the person back here with
// ?checkout=<session id>. The page then calls CompleteCheckout, and Stripe's
// checkout.session.* webhook does the same work. Whichever arrives first
// finishes the checkout; fulfillCheckout is safe to run twice.
//
// Every checkout belongs to one Luna entry: the session metadata carries
// luna_entry_id, and fulfillment validates the account, the entry and the
// entry's Stripe customer before recording anything.

// LinkManageURL is where customers update the card for a Managed Payments
// subscription: Stripe sells it through Link, and the API cannot change it.
const LinkManageURL = "https://app.link.com"

// checkoutReturnPages are the pages a checkout may return to, with the
// onboarding step to resume on.
var checkoutReturnPages = map[string]string{
	"onboarding":    "/onboarding",
	"diyonboarding": "/diyonboarding",
	"backups":       "/backups",
}

func checkoutURLs(from, kind string) (success, cancel string) {
	base := strings.TrimRight(strings.TrimSpace(config.C.Server.BaseURL), "/")
	page := base + checkoutReturnPages[from]
	query := ""
	if from != "backups" {
		step := "backup"
		if kind == billing.CheckoutCardCheck {
			step = "card"
		}
		query = "step=" + step
	}
	cancel = page
	if query != "" {
		cancel += "?" + query
		return cancel + "&checkout={CHECKOUT_SESSION_ID}", cancel
	}
	return page + "?checkout={CHECKOUT_SESSION_ID}", cancel
}

// paymentFixURL is where the customer fixes an unpaid offsite backup bill: the
// bill's own Stripe page when Stripe has one, else link.com.
func paymentFixURL(accountID, subID string) string {
	url, err := billing.OpenInvoiceURL(subID)
	if err != nil {
		slog.Warn("could not look up the unpaid bill's page", "account", accountID, "error", err)
	}
	if url == "" {
		return LinkManageURL
	}
	return url
}

// humanVerified reports whether an entry's $1 card check succeeded.
func humanVerified(db interface {
	QueryRow(string, ...any) *sql.Row
}, entryID string) bool {
	if entryID == "" {
		return false
	}
	var status string
	err := db.QueryRow(`SELECT status FROM oss_payments WHERE entry_id = ?`, entryID).Scan(&status)
	return err == nil && status == "succeeded"
}

// resolveCheckoutEntry picks the entry a checkout starts for: the given
// entry when it belongs to the account. A card check with no entry id always
// starts a NEW pending entry (reusing an unpaid pending one from an abandoned
// attempt), never the account's primary Luna: each added Luna pays its own $1
// and gets its own token and credit. A backup checkout with no entry id falls
// back to the primary entry (legacy single-Luna callers), else a fresh
// pending entry with no device yet.
func (h AccountHandler) resolveCheckoutEntry(accountID, entryID, kind string) (lunaEntry, bool, error) {
	if entryID != "" {
		e, found, err := loadEntryBilling(h.DB, entryID)
		if err != nil {
			return lunaEntry{}, false, err
		}
		if !found || e.AccountID != accountID {
			return lunaEntry{}, false, nil
		}
		return e, true, nil
	}
	if kind == billing.CheckoutCardCheck {
		e, err := scanLunaEntry(h.DB.QueryRow(`SELECT `+lunaEntryColumns+` FROM lunas l
WHERE l.account_id = ? AND l.device_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM oss_payments o WHERE o.entry_id = l.id AND o.status = 'succeeded')
ORDER BY l.created_at, l.id LIMIT 1`, accountID))
		if err == nil {
			return e, true, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return lunaEntry{}, false, err
		}
		newID, err := createPendingEntryTx(h.DB, accountID, time.Now().Unix())
		if err != nil {
			return lunaEntry{}, false, err
		}
		return loadEntryBilling(h.DB, newID)
	}
	e, found, err := primaryEntryForAccount(h.DB, accountID)
	if err != nil || found {
		return e, found, err
	}
	newID, err := createPendingEntryTx(h.DB, accountID, time.Now().Unix())
	if err != nil {
		return lunaEntry{}, false, err
	}
	return loadEntryBilling(h.DB, newID)
}

// StartCheckout opens a Stripe payment page: the one-time $1 card check
// ("card_check") or monthly offsite backup ("backup"), for one Luna entry. It
// answers {checkout_url} to send the browser to, or {done: true, entry_id}
// when there is nothing to pay (already done, or local dev without Stripe).
func (h AccountHandler) StartCheckout(w http.ResponseWriter, r *http.Request) {
	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	var req struct {
		Kind     string `json:"kind"`
		ReturnTo string `json:"return_to"`
		EntryID  string `json:"entry_id"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	kind := strings.TrimSpace(req.Kind)
	from := strings.TrimSpace(req.ReturnTo)
	if _, ok := checkoutReturnPages[from]; !ok || (kind != billing.CheckoutCardCheck && kind != billing.CheckoutBackup) {
		JSONError(w, http.StatusBadRequest, "Could not tell what to pay for. Reload the page and try again.")
		return
	}
	entry, found, err := h.resolveCheckoutEntry(acct.ID, strings.TrimSpace(req.EntryID), kind)
	if err != nil {
		slog.Error("checkout: could not resolve the Luna entry", "account", acct.ID, "error", err)
		JSONError(w, http.StatusInternalServerError, "Could not open the payment page. Try again in a few minutes.")
		return
	}
	if !found {
		JSONError(w, http.StatusNotFound, "That Luna is not on this account.")
		return
	}
	failMsg := "Could not open the payment page for " + entryMailLabel(entry) + ". Try again in a few minutes."
	switch kind {
	case billing.CheckoutCardCheck:
		if humanVerified(h.DB, entry.ID) {
			JSON(w, http.StatusOK, map[string]any{"ok": true, "done": true, "entry_id": entry.ID})
			return
		}
		if billing.DevBypass() {
			if err := markCardChecked(h.Deps, acct.ID, entry.ID, "pi_dev_verify_"+entry.ID, ""); err != nil {
				slog.Error("checkout (dev): could not record the card check", "account", acct.ID, "error", err)
				JSONError(w, http.StatusInternalServerError, failMsg)
				return
			}
			JSON(w, http.StatusOK, map[string]any{"ok": true, "done": true, "dev": true, "entry_id": entry.ID})
			return
		}
		failMsg = "Could not open the $1 card check for " + entryMailLabel(entry) + ". Try again in a few minutes."
	case billing.CheckoutBackup:
		if entry.StripeSub != "" && entry.BillingStatus == "canceling" {
			// "Turn off payment" scheduled the old subscription to end. A new
			// one before then would bill the same meters twice. If it has
			// ended and the webhook never came, finish it here.
			status, err := billing.SubscriptionStatus(entry.StripeSub)
			if err != nil {
				writeBillingErr(w, err, "Could not check the last offsite backup payment for "+entryMailLabel(entry)+". Try again in a few minutes.")
				return
			}
			if status != "canceled" {
				JSONError(w, http.StatusConflict, "Payment is still being turned off. Try again in about 10 minutes.")
				return
			}
			if err := finishCanceling(h.Deps, entry); err != nil {
				JSONError(w, http.StatusInternalServerError, failMsg)
				return
			}
			entry.StripeSub = ""
		}
		if entry.StripeSub != "" {
			if billing.BackupsUnlocked(true, entry.BillingStatus) {
				JSON(w, http.StatusOK, map[string]any{"ok": true, "done": true, "already_active": true, "entry_id": entry.ID})
				return
			}
			// A second subscription would bill the same storage twice. The
			// existing one has an unpaid bill; its Stripe page fixes it.
			fix := paymentFixURL(acct.ID, entry.StripeSub)
			msg := "The last offsite backup payment for " + entryMailLabel(entry) + " didn't go through. Pay that bill first: you can confirm it with your bank or use a different card."
			if fix == LinkManageURL {
				msg = "The last offsite backup payment for " + entryMailLabel(entry) + " didn't go through. Update your card at link.com, where Stripe keeps it for offsite backup."
			}
			JSON(w, http.StatusConflict, map[string]any{"error": msg, "manage_url": fix})
			return
		}
		if billing.DevBypass() {
			_, _ = h.DB.Exec(`UPDATE lunas SET has_card = 1, billing_status = 'dev', stripe_subscription_id = 'sub_dev', backup_purge_after = NULL, purge_mail_day = NULL WHERE id = ?`, entry.ID)
			if from != "backups" {
				_, _ = h.DB.Exec(`UPDATE accounts SET onboarding_step = 'done' WHERE id = ?`, acct.ID)
				_ = setLunaEntryOnboardingTx(h.DB, entry.ID, "", "done", time.Now().Unix())
			}
			JSON(w, http.StatusOK, map[string]any{"ok": true, "done": true, "dev": true, "entry_id": entry.ID})
			return
		}
		failMsg = "Could not open offsite backup payment page for " + entryMailLabel(entry) + ". Try again in a few minutes."
	}
	cust, err := billing.EnsureCustomer(acct.Email, entry.StripeCustomer)
	if err != nil {
		writeBillingErr(w, err, failMsg)
		return
	}
	if cust != entry.StripeCustomer {
		// Compare-and-set: two racing checkouts may both mint a customer, but
		// only the first save sticks and every session then uses that stored
		// customer. A lost race re-reads the winner instead of overwriting it,
		// which would orphan the session the person is about to pay.
		res, err := h.DB.Exec(`UPDATE lunas SET stripe_customer_id = ?
WHERE id = ? AND (stripe_customer_id IS NULL OR stripe_customer_id = '')`, cust, entry.ID)
		if err != nil {
			slog.Error("checkout: could not save the stripe customer id", "account", acct.ID, "entry", entry.ID, "error", err)
			JSONError(w, http.StatusInternalServerError, failMsg)
			return
		}
		if n, _ := res.RowsAffected(); n == 1 {
			entry.StripeCustomer = cust
		} else if saved, foundNow, loadErr := loadEntryBilling(h.DB, entry.ID); loadErr == nil && foundNow && saved.StripeCustomer != "" {
			entry = saved
			cust = saved.StripeCustomer
		} else {
			entry.StripeCustomer = cust
		}
	}
	success, cancel := checkoutURLs(from, kind)
	var url string
	if kind == billing.CheckoutCardCheck {
		url, err = billing.StartCardCheck(cust, acct.ID, entry.ID, from, success, cancel)
	} else {
		url, err = billing.StartBackupCheckout(cust, acct.ID, entry.ID, from, success, cancel)
	}
	if err != nil {
		slog.Error("checkout: could not create a stripe checkout session", "account", acct.ID, "entry", entry.ID, "kind", kind, "error", err)
		writeBillingErr(w, err, failMsg)
		return
	}
	JSON(w, http.StatusOK, map[string]any{"ok": true, "checkout_url": url, "entry_id": entry.ID})
}

// fulfillResult is what one fulfillCheckout call did, for the return page:
// the entry it settled, and the activation device token when this call
// minted it.
type fulfillResult struct {
	EntryID     string
	DeviceID    string
	DeviceToken string
}

// CompleteCheckout finishes a checkout when Stripe sends the person back. It
// answers {done: false} while the payment is still processing (some local
// payment methods take a while); the webhook finishes it then.
func (h AccountHandler) CompleteCheckout(w http.ResponseWriter, r *http.Request) {
	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	var req struct {
		SessionID string `json:"session_id"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	id := strings.TrimSpace(req.SessionID)
	if !strings.HasPrefix(id, "cs_") {
		JSONError(w, http.StatusBadRequest, "That payment link is not valid. Start again from this page.")
		return
	}
	if billing.DevBypass() {
		JSON(w, http.StatusOK, map[string]any{"ok": true, "done": true})
		return
	}
	c, err := billing.GetCheckout(id)
	if err != nil {
		slog.Warn("checkout: could not read session", "account", acct.ID, "session", id, "error", err)
		writeBillingErr(w, err, "Could not check that payment with Stripe. Reload the page in a minute.")
		return
	}
	if c.AccountID != acct.ID {
		JSONError(w, http.StatusNotFound, "That payment belongs to a different account.")
		return
	}
	if c.EntryID != "" {
		entry, found, err := loadEntryBilling(h.DB, c.EntryID)
		if err != nil {
			slog.Error("checkout: could not load the session's Luna entry", "account", acct.ID, "session", id, "error", err)
			JSONError(w, http.StatusInternalServerError, "Could not check that payment. Reload the page in a minute.")
			return
		}
		if !found || entry.AccountID != acct.ID {
			JSONError(w, http.StatusNotFound, "That payment is not for a Luna on this account. Start again from this page.")
			return
		}
	}
	if !c.Done {
		out := map[string]any{"ok": true, "done": false, "kind": c.Kind, "entry_id": c.EntryID}
		JSON(w, http.StatusOK, out)
		return
	}
	result, err := fulfillCheckout(h.Deps, c)
	if err != nil {
		slog.Error("checkout: could not finish", "account", acct.ID, "session", id, "error", err)
		JSONError(w, http.StatusInternalServerError, "Your payment went through, but Luna Connect could not record it yet. Reload the page in a minute.")
		return
	}
	out := map[string]any{"ok": true, "done": true, "kind": c.Kind, "entry_id": result.EntryID}
	if result.DeviceID != "" {
		out["device_id"] = result.DeviceID
		out["device_token"] = result.DeviceToken
	}
	JSON(w, http.StatusOK, out)
}

// fulfillCheckout records a finished checkout. Both the return page and the
// webhook call it, in either order and more than once, so every step is
// idempotent. An error means "try again later" (the webhook answers 500 and
// Stripe retries).
func fulfillCheckout(deps Deps, c billing.Checkout) (fulfillResult, error) {
	var result fulfillResult
	if !c.Done || c.AccountID == "" {
		return result, nil
	}
	entry, found, err := resolveFulfillEntry(deps, c)
	if err != nil {
		return result, err
	}
	if !found {
		slog.Warn("checkout finished for an account or Luna that no longer exists", "account", c.AccountID, "entry", c.EntryID, "session", c.ID)
		return result, nil
	}
	result.EntryID = entry.ID
	cust := entry.StripeCustomer
	if c.CustomerID != "" && cust == "" {
		// The entry never saved a customer (a lost save race, or a session from
		// before entries carried billing): adopt the session's customer so the
		// paid checkout is recorded instead of silently dropped.
		_, _ = deps.DB.Exec(`UPDATE lunas SET stripe_customer_id = ?
WHERE id = ? AND (stripe_customer_id IS NULL OR stripe_customer_id = '')`, c.CustomerID, entry.ID)
		cust = c.CustomerID
		entry.StripeCustomer = cust
	}
	if c.CustomerID != "" && c.CustomerID != cust {
		slog.Warn("checkout customer does not match the Luna entry; ignoring", "account", c.AccountID, "entry", entry.ID, "session", c.ID, "customer", c.CustomerID)
		return result, nil
	}
	switch c.Kind {
	case billing.CheckoutCardCheck:
		if humanVerified(deps.DB, entry.ID) {
			// Already recorded (the other caller, or an earlier attempt):
			// the $1 credit and the payment row exist exactly once. An entry
			// whose activation was interrupted still gets its one token here.
			if entry.DeviceID == "" {
				deviceID, token, minted, err := activateEntryDevice(deps, entry.ID)
				if err != nil {
					return result, err
				}
				if minted {
					result.DeviceID = deviceID
					result.DeviceToken = security.GroupCrockford(token)
				}
			}
			return result, nil
		}
		// Grant before recording: a failed grant leaves the check unrecorded,
		// so the retry grants again. The idempotency key keeps that to one $1.
		if err := billing.GrantCredit(cust, billing.CardCheckCents, billing.CreditPaid, "Card check", "luna-card-check-"+c.ID); err != nil {
			return result, err
		}
		if err := markCardChecked(deps, c.AccountID, entry.ID, c.PaymentIntent, c.ID); err != nil {
			return result, err
		}
		if entry.DeviceID == "" {
			deviceID, token, minted, err := activateEntryDevice(deps, entry.ID)
			if err != nil {
				return result, err
			}
			if minted {
				result.DeviceID = deviceID
				result.DeviceToken = security.GroupCrockford(token)
			}
		}
		return result, nil
	case billing.CheckoutBackup:
		if err := claimSubscription(deps, c, entry.ID, entry.StripeSub); err != nil {
			return result, err
		}
		return result, nil
	}
	return result, nil
}

// resolveFulfillEntry loads the entry a finished checkout belongs to. A
// session with no entry id (started before entries carried billing) falls
// back to the account's primary entry, creating a pending one when the
// account has none yet.
func resolveFulfillEntry(deps Deps, c billing.Checkout) (lunaEntry, bool, error) {
	if c.EntryID != "" {
		e, found, err := loadEntryBilling(deps.DB, c.EntryID)
		if err != nil || !found || e.AccountID != c.AccountID {
			return lunaEntry{}, false, err
		}
		return e, true, nil
	}
	e, found, err := primaryEntryForAccount(deps.DB, c.AccountID)
	if err != nil || found {
		return e, found, err
	}
	newID, err := createPendingEntryTx(deps.DB, c.AccountID, time.Now().Unix())
	if err != nil {
		return lunaEntry{}, false, err
	}
	return loadEntryBilling(deps.DB, newID)
}

// activateEntryDevice mints one DIY device token and links it onto a pending
// entry (activation). The link update only lands while the entry has no
// device, so a raced second caller mints nothing that sticks: it reports
// minted=false and its freshly minted row stays unbound and unshown.
func activateEntryDevice(deps Deps, entryID string) (deviceID, token string, minted bool, err error) {
	deviceID, token, err = insertDeviceIdentity(deps.DB, "diy", "")
	if err != nil {
		return "", "", false, err
	}
	res, err := deps.DB.Exec(`UPDATE lunas SET device_id = ?, updated_at = ? WHERE id = ? AND device_id IS NULL`,
		deviceID, time.Now().Unix(), entryID)
	if err != nil {
		return "", "", false, err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return deviceID, "", false, nil
	}
	return deviceID, token, true, nil
}

func markCardChecked(deps Deps, accountID, entryID, paymentIntent, sessionID string) error {
	var sessionArg any
	if sessionID != "" {
		sessionArg = sessionID
	}
	_, err := deps.DB.Exec(`INSERT INTO oss_payments (account_id, entry_id, payment_intent_id, status, checkout_session_id, created_at)
VALUES (?, ?, ?, 'succeeded', ?, ?)
ON CONFLICT(account_id, entry_id) DO UPDATE SET payment_intent_id = excluded.payment_intent_id, status = 'succeeded',
  checkout_session_id = COALESCE(excluded.checkout_session_id, checkout_session_id)`,
		accountID, entryID, paymentIntent, sessionArg, time.Now().Unix())
	return err
}

// cancelExtraSubscription cancels a subscription that lost the claim. A
// variable so tests can see whether it was called.
var cancelExtraSubscription = billing.CancelSubscription

// claimSubscription stores a new offsite backup subscription on the entry.
// Only one subscription per entry may exist: usage is reported per Stripe
// customer of that entry, so a second one would bill the same storage twice.
// A checkout that loses that race (or opens a second page) has its
// subscription cancelled.
func claimSubscription(deps Deps, c billing.Checkout, entryID, stored string) error {
	if c.SubscriptionID == "" || stored == c.SubscriptionID {
		return nil
	}
	status, err := billing.SubscriptionStatus(c.SubscriptionID)
	if err != nil {
		return err
	}
	// An old return link or a late webhook for a subscription that has since
	// ended must not turn backups back on.
	if status == "canceled" || status == "incomplete_expired" {
		return nil
	}
	unlocked := 0
	if status == "active" || status == "trialing" {
		unlocked = 1
	}
	onboarding := ""
	if c.From == "onboarding" || c.From == "diyonboarding" {
		onboarding = ", onboarding_step = 'done'"
	}
	res, err := deps.DB.Exec(`UPDATE lunas SET has_card = ?, billing_status = ?, stripe_subscription_id = ?,
  stripe_customer_id = COALESCE(NULLIF(stripe_customer_id, ''), ?),
  backup_purge_after = NULL, purge_mail_day = NULL`+onboarding+`,
  updated_at = ?
WHERE id = ? AND (stripe_subscription_id IS NULL OR stripe_subscription_id = '' OR stripe_subscription_id = ?)`,
		unlocked, status, c.SubscriptionID, c.CustomerID, time.Now().Unix(), entryID, c.SubscriptionID)
	if err != nil {
		return err
	}
	if c.From == "onboarding" || c.From == "diyonboarding" {
		_, _ = deps.DB.Exec(`UPDATE accounts SET onboarding_step = 'done' WHERE id = ?`, c.AccountID)
	}
	if n, _ := res.RowsAffected(); n == 1 && stored != "" {
		// A new subscription replaces an ended one in the same month: drop this
		// month's samples so pre-purge storage is not reported (and billed)
		// again under the fresh subscription.
		period := time.Now().UTC().Format("2006-01")
		_, _ = deps.DB.Exec(`DELETE FROM billing_storage_samples WHERE entry_id = ? AND period_ym = ?`, entryID, period)
		_, _ = deps.DB.Exec(`DELETE FROM billing_period_egress WHERE entry_id = ? AND period_ym = ?`, entryID, period)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		// The return page and the webhook race for the same checkout: when the
		// other one already stored this very subscription, it is not extra.
		var now string
		if err := deps.DB.QueryRow(`SELECT COALESCE(stripe_subscription_id, '') FROM lunas WHERE id = ?`, entryID).Scan(&now); err != nil {
			return err
		}
		if now == c.SubscriptionID {
			return nil
		}
		slog.Warn("entry already has an offsite backup subscription; cancelling the extra one", "entry", entryID, "kept", now, "cancelled", c.SubscriptionID)
		if err := cancelExtraSubscription(c.SubscriptionID); err != nil {
			slog.Error("could not cancel an extra subscription; cancel it in Stripe or the customer is billed twice", "entry", entryID, "subscription", c.SubscriptionID, "error", err)
		}
	}
	return nil
}

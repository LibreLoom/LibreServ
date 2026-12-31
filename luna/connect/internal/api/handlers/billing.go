package handlers

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	stripego "github.com/stripe/stripe-go/v87"
	"github.com/stripe/stripe-go/v87/webhook"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/accounts"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/billing"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/config"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/providers"
)

func (h AccountHandler) StripeWebhook(w http.ResponseWriter, r *http.Request) {
	providers.RefreshStripe()
	st := config.Stripe()
	if !st.Enabled {
		slog.Warn("stripe webhook rejected: billing disabled")
		JSONError(w, http.StatusServiceUnavailable, "Card billing is not set up on this Luna Connect site.")
		return
	}
	if !st.WebhookReady() {
		// Permanent misconfig — 400 stops Stripe retry storms (503 would retry for days).
		slog.Error("stripe webhook rejected: webhook_secret missing; set whsec_… in Admin -> Connections or stripe.webhook_secret in the config file")
		JSONError(w, http.StatusBadRequest, "Webhook signing secret is not set up on this Luna Connect site.")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, webhookLimit))
	if err != nil {
		JSONError(w, http.StatusBadRequest, "Could not read that billing update.")
		return
	}
	event, err := webhook.ConstructEventWithOptions(body, r.Header.Get("Stripe-Signature"),
		st.WebhookSecret, webhook.ConstructEventOptions{
			Tolerance:                5 * time.Minute,
			IgnoreAPIVersionMismatch: true,
		})
	if err != nil {
		slog.Warn("stripe webhook verification failed", "error", err)
		JSONError(w, http.StatusForbidden, "Could not verify that billing update.")
		return
	}
	var handleErr error
	switch event.Type {
	case "checkout.session.completed", "checkout.session.async_payment_succeeded":
		// The return page usually got here first; fulfillCheckout is idempotent.
		var c billing.Checkout
		if c, handleErr = billing.CheckoutFromEvent(event.Data.Raw); handleErr == nil {
			_, handleErr = fulfillCheckout(h.Deps, c)
		}
	case "customer.subscription.deleted":
		handleErr = h.cancelSubscription(event.Data.Raw)
	case "invoice.payment_failed", "invoice.payment_action_required":
		// action_required: the bank wants the customer to confirm the charge
		// (common for EU cards). Both leave the bill unpaid; the warning mail
		// links the bill's Stripe page, where either is fixed.
		handleErr = h.lockFromInvoiceJSON(event.Data.Raw, "past_due")
	case "invoice.paid", "customer.subscription.updated":
		handleErr = h.unlockFromEvent(string(event.Type), event.Data.Raw)
	}
	if handleErr != nil {
		// A database failure is temporary: 500 makes Stripe retry the event.
		slog.Error("stripe webhook not applied; Stripe will retry", "event", event.ID, "type", event.Type, "error", handleErr)
		JSONError(w, http.StatusInternalServerError, "Could not save that billing update. It will be retried.")
		return
	}
	JSON(w, http.StatusOK, map[string]string{"message": "ok"})
}

// A canceled subscription no longer exists at Stripe. Clear the stored id so
// StartCheckout (which treats any stored id as already-subscribed) can open a
// fresh subscription; billing_status stays for the record.
// A subscription no entry owns (for example one we cancelled ourselves after
// losing a signup race) is not an error.
func (h AccountHandler) cancelSubscription(raw json.RawMessage) error {
	var sub stripego.Subscription
	if err := json.Unmarshal(raw, &sub); err != nil || sub.ID == "" {
		return nil
	}
	entry, found, err := entryForSubscription(h.DB, sub.ID)
	if err != nil {
		return err
	}
	if !found {
		return nil
	}
	if !entryCustomerMatches(entry, subscriptionCustomerID(sub)) {
		slog.Warn("subscription customer does not match the Luna entry; ignoring", "entry", entry.ID, "subscription", sub.ID)
		return nil
	}
	if entry.BillingStatus == "canceling" {
		// The end "Turn off payment" scheduled: copies are already gone.
		return finishCanceling(h.Deps, entry)
	}
	if _, err := h.DB.Exec(`UPDATE lunas SET has_card = 0, billing_status = 'canceled', stripe_subscription_id = '' WHERE stripe_subscription_id = ?`, sub.ID); err != nil {
		return err
	}
	var email string
	_ = h.DB.QueryRow(`SELECT email FROM accounts WHERE id = ?`, entry.AccountID).Scan(&email)
	beginBackupPurgeForEntry(h.Deps, entry, email)
	return nil
}

// subscriptionCustomerID is the Stripe customer an expanded subscription
// event names, or "" when the event does not carry it.
func subscriptionCustomerID(sub stripego.Subscription) string {
	if sub.Customer != nil {
		return sub.Customer.ID
	}
	return ""
}

// entryCustomerMatches validates an event's customer against the entry's
// customer when the event carries one and the entry has one.
func entryCustomerMatches(entry lunaEntry, customerID string) bool {
	if customerID == "" || entry.StripeCustomer == "" {
		return true
	}
	return customerID == entry.StripeCustomer
}

func (h AccountHandler) lockFromSubscriptionJSON(raw json.RawMessage, status string) error {
	var sub stripego.Subscription
	if err := json.Unmarshal(raw, &sub); err != nil || sub.ID == "" {
		return nil
	}
	return h.lockSubscription(sub.ID, status, subscriptionCustomerID(sub))
}

func (h AccountHandler) lockFromInvoiceJSON(raw json.RawMessage, status string) error {
	subID := subscriptionIDFromInvoiceJSON(raw)
	if subID == "" {
		return nil
	}
	return h.lockSubscription(subID, status, customerIDFromInvoiceJSON(raw))
}

// customerIDFromInvoiceJSON reads the customer id from an invoice webhook
// payload (a bare id string or an expanded customer object).
func customerIDFromInvoiceJSON(raw json.RawMessage) string {
	var inv struct {
		Customer json.RawMessage `json:"customer"`
	}
	if err := json.Unmarshal(raw, &inv); err != nil {
		return ""
	}
	return stripeIDFromFlexibleJSON(inv.Customer)
}

// lockSubscription turns backups off after a failed or stalled payment and
// starts the 30-day countdown for that entry. An entry whose payment is
// being turned off ("canceling") is left alone: its copies are already deleted.
func (h AccountHandler) lockSubscription(subID, status, customerID string) error {
	entry, found, err := entryForSubscription(h.DB, subID)
	if err != nil {
		return err
	}
	if !found || !entryCustomerMatches(entry, customerID) {
		if found {
			slog.Warn("subscription customer does not match the Luna entry; ignoring", "entry", entry.ID, "subscription", subID)
		}
		return nil
	}
	res, err := h.DB.Exec(`UPDATE lunas SET has_card = 0, billing_status = ? WHERE stripe_subscription_id = ? AND COALESCE(billing_status, '') != 'canceling'`, status, subID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil
	}
	beginBackupPurgeForSubscription(h.Deps, subID)
	return nil
}

// finishCanceling runs once a subscription that "Turn off payment" scheduled
// to end has ended, for one Luna entry: it reports the entry's usage, charges
// the final invoice now instead of in Stripe's hour, clears this month's
// usage samples (that invoice billed them, so a new subscription starts from
// zero), purges only this entry's storage, and clears only this entry's
// subscription.
func finishCanceling(deps Deps, entry lunaEntry) error {
	subID := entry.StripeSub
	// Claim the finish atomically, and leave a due purge marker in the same
	// write: whoever loses this update (a second caller, or an entry that has
	// since resubscribed under a new subscription) must not bill, clear, or
	// purge anything. If this process dies before the purge below, retention
	// finds the due marker and retries instead of losing the purge forever.
	dueAt := time.Now().Unix()
	res, err := deps.DB.Exec(`UPDATE lunas SET has_card = 0, billing_status = 'canceled', stripe_subscription_id = '', backup_purge_after = ?
WHERE id = ? AND stripe_subscription_id = ? AND billing_status = 'canceling'`, dueAt, entry.ID, subID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return nil
	}
	if _, _, ok := billing.ReportEntryUsage(deps.DB, entry.ID); !ok {
		slog.Warn("finishing a cancelled entry: could not report this month's usage; the final bill uses the last hourly report", "entry", entry.ID)
	}
	period := billing.PeriodKeyUTC(time.Now())
	if _, err := deps.DB.Exec(`DELETE FROM billing_storage_samples WHERE entry_id = ? AND period_ym = ?`, entry.ID, period); err != nil {
		slog.Error("could not clear billed usage samples; a new subscription this month would bill them again", "entry", entry.ID, "error", err)
	}
	if _, err := deps.DB.Exec(`DELETE FROM billing_period_egress WHERE entry_id = ? AND period_ym = ?`, entry.ID, period); err != nil {
		slog.Error("could not clear billed egress; a new subscription this month would bill it again", "entry", entry.ID, "error", err)
	}
	if err := billing.SettleFinalInvoice(subID); err != nil {
		slog.Error("could not charge the final offsite backup invoice; Stripe finalizes it within the hour", "entry", entry.ID, "subscription", subID, "error", err)
	}
	if err := accounts.PurgeEntryStorage(context.Background(), deps.DB, deps.Store, entry.AccountID, entry.ID); err != nil {
		slog.Error("could not purge the cancelled entry's storage; retention retries it", "entry", entry.ID, "error", err)
		return nil
	}
	// Only clear the marker this finish claimed; a later purge deadline set by
	// a payment failure on a newer subscription keeps its own time.
	_, _ = deps.DB.Exec(`UPDATE lunas SET backup_purge_after = NULL WHERE id = ? AND backup_purge_after = ?`, entry.ID, dueAt)
	return nil
}

func (h AccountHandler) unlockFromEvent(kind string, raw json.RawMessage) error {
	subID, status, customerID := "", "active", ""
	switch kind {
	case "customer.subscription.updated":
		var sub stripego.Subscription
		if err := json.Unmarshal(raw, &sub); err != nil || sub.ID == "" {
			return nil
		}
		if sub.Status != stripego.SubscriptionStatusActive && sub.Status != stripego.SubscriptionStatusTrialing {
			return h.lockSubscription(sub.ID, string(sub.Status), subscriptionCustomerID(sub))
		}
		subID = sub.ID
		status = string(sub.Status)
		customerID = subscriptionCustomerID(sub)
	default:
		subID = subscriptionIDFromInvoiceJSON(raw)
		customerID = customerIDFromInvoiceJSON(raw)
	}
	if subID == "" {
		return nil
	}
	entry, found, err := entryForSubscription(h.DB, subID)
	if err != nil {
		return err
	}
	if !found {
		return nil
	}
	if !entryCustomerMatches(entry, customerID) {
		slog.Warn("subscription customer does not match the Luna entry; ignoring", "entry", entry.ID, "subscription", subID)
		return nil
	}
	// "canceling": payment is being turned off. Scheduling the end fires
	// customer.subscription.updated while it is still active, and that must
	// not turn backups back on.
	_, err = h.DB.Exec(`UPDATE lunas SET has_card = 1, billing_status = ?, backup_purge_after = NULL, purge_mail_day = NULL WHERE stripe_subscription_id = ? AND COALESCE(billing_status, '') != 'canceling'`, status, subID)
	return err
}

// subscriptionIDFromInvoiceJSON reads the subscription id from an invoice webhook
// payload. Pre-Basil APIs use top-level "subscription"; API 2025-03-31.basil+
// moved it to parent.subscription_details.subscription (string or expanded object).
// See https://docs.stripe.com/changelog/basil/2025-03-31/adds-new-parent-field-to-invoicing-objects
func subscriptionIDFromInvoiceJSON(raw json.RawMessage) string {
	var inv struct {
		Subscription json.RawMessage `json:"subscription"`
		Parent       *struct {
			Type                string `json:"type"`
			SubscriptionDetails *struct {
				Subscription json.RawMessage `json:"subscription"`
			} `json:"subscription_details"`
		} `json:"parent"`
	}
	if err := json.Unmarshal(raw, &inv); err != nil {
		return ""
	}
	if id := stripeIDFromFlexibleJSON(inv.Subscription); id != "" {
		return id
	}
	if inv.Parent != nil && inv.Parent.SubscriptionDetails != nil &&
		(inv.Parent.Type == "" || inv.Parent.Type == "subscription_details") {
		return stripeIDFromFlexibleJSON(inv.Parent.SubscriptionDetails.Subscription)
	}
	return ""
}

func stripeIDFromFlexibleJSON(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var asString string
	if err := json.Unmarshal(raw, &asString); err == nil {
		return strings.TrimSpace(asString)
	}
	var asObj struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &asObj); err == nil {
		return strings.TrimSpace(asObj.ID)
	}
	return ""
}

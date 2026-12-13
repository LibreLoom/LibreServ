package handlers

import (
	"strings"
	"testing"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/billing"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/config"
)

// devStripe runs billing in local dev mode, so grants and Stripe lookups
// succeed without a network call.
func devStripe(t *testing.T) {
	t.Helper()
	t.Setenv("LUNACONNECT_DEV", "1")
	prev := config.C.Stripe
	t.Cleanup(func() { config.C.Stripe = prev })
	config.C.Stripe.Enabled = false
}

func checkoutAccount(t *testing.T, d Deps, email string) string {
	t.Helper()
	registerAccount(t, AccountHandler{Deps: d}, email)
	var id string
	if err := d.DB.QueryRow(`SELECT id FROM accounts WHERE email = ?`, email).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// testEntryIDForAccount returns the account's primary entry id, creating a
// pending entry when the account has none (billing tests that never paired a
// Luna still need an entry row to hold billing state).
func testEntryIDForAccount(t *testing.T, d Deps, accountID string) string {
	t.Helper()
	entry, found, err := primaryEntryForAccount(d.DB, accountID)
	if err != nil {
		t.Fatal(err)
	}
	if found {
		return entry.ID
	}
	id, err := createPendingEntryTx(d.DB, accountID, time.Now().Unix())
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// updateTestEntryBilling writes billing fields on the account's primary entry.
func updateTestEntryBilling(t *testing.T, d Deps, accountID, set string, args ...any) {
	t.Helper()
	entryID := testEntryIDForAccount(t, d, accountID)
	if _, err := d.DB.Exec(`UPDATE lunas SET `+set+` WHERE id = ?`, append(args, entryID)...); err != nil {
		t.Fatal(err)
	}
}

// testEntryBilling reads (has_card, billing_status, subscription, purge_after)
// from the account's primary entry.
func testEntryBilling(t *testing.T, d Deps, accountID string) (int, string, string, int64) {
	t.Helper()
	entryID := testEntryIDForAccount(t, d, accountID)
	var has int
	var status, sub string
	var purge int64
	if err := d.DB.QueryRow(`SELECT has_card, billing_status, COALESCE(stripe_subscription_id, ''), COALESCE(backup_purge_after, 0) FROM lunas WHERE id = ?`, entryID).Scan(&has, &status, &sub, &purge); err != nil {
		t.Fatal(err)
	}
	return has, status, sub, purge
}

func TestFulfillCardCheckRecordsOnce(t *testing.T) {
	devStripe(t)
	d := testDeps(t)
	id := checkoutAccount(t, d, "check@b.co")
	c := billing.Checkout{ID: "cs_1", Kind: billing.CheckoutCardCheck, AccountID: id, PaymentIntent: "pi_1", Done: true}
	for i := 0; i < 2; i++ { // return page and webhook both arrive
		if _, err := fulfillCheckout(d, c); err != nil {
			t.Fatalf("fulfill %d: %v", i, err)
		}
	}
	if !humanVerified(d.DB, testEntryIDForAccount(t, d, id)) {
		t.Fatal("a paid card check must mark the account verified")
	}
}

func TestFulfillIgnoresUnfinishedAndForeignCheckouts(t *testing.T) {
	devStripe(t)
	d := testDeps(t)
	id := checkoutAccount(t, d, "unpaid@b.co")
	if _, err := fulfillCheckout(d, billing.Checkout{ID: "cs_2", Kind: billing.CheckoutCardCheck, AccountID: id}); err != nil {
		t.Fatal(err)
	}
	if humanVerified(d.DB, testEntryIDForAccount(t, d, id)) {
		t.Fatal("an unpaid checkout must not verify the account")
	}
	updateTestEntryBilling(t, d, id, "stripe_customer_id = 'cus_mine'")
	foreign := billing.Checkout{ID: "cs_3", Kind: billing.CheckoutCardCheck, AccountID: id, CustomerID: "cus_someone_else", Done: true}
	if _, err := fulfillCheckout(d, foreign); err != nil {
		t.Fatal(err)
	}
	if humanVerified(d.DB, testEntryIDForAccount(t, d, id)) {
		t.Fatal("a checkout paid by another Stripe customer must not verify this account")
	}
}

func TestFulfillBackupClaimsSubscriptionAndFinishesOnboarding(t *testing.T) {
	devStripe(t)
	d := testDeps(t)
	id := checkoutAccount(t, d, "sub@b.co")
	_, _ = d.DB.Exec(`UPDATE accounts SET onboarding_step = 'backup' WHERE id = ?`, id)
	updateTestEntryBilling(t, d, id, "backup_purge_after = 123")
	c := billing.Checkout{ID: "cs_4", Kind: billing.CheckoutBackup, AccountID: id, SubscriptionID: "sub_new", From: "onboarding", Done: true}
	if _, err := fulfillCheckout(d, c); err != nil {
		t.Fatal(err)
	}
	has, status, sub, purge := testEntryBilling(t, d, id)
	var step string
	_ = d.DB.QueryRow(`SELECT COALESCE(onboarding_step, '') FROM accounts WHERE id = ?`, id).Scan(&step)
	if has != 1 || status != "active" || sub != "sub_new" || step != "done" || purge != 0 {
		t.Fatalf("after checkout: has=%d status=%s sub=%s step=%s purge=%d", has, status, sub, step, purge)
	}
}

func TestFulfillBackupNeverReplacesAnExistingSubscription(t *testing.T) {
	devStripe(t)
	d := testDeps(t)
	id := checkoutAccount(t, d, "twice@b.co")
	updateTestEntryBilling(t, d, id, "has_card = 1, billing_status = 'active', stripe_subscription_id = 'sub_first'")
	c := billing.Checkout{ID: "cs_5", Kind: billing.CheckoutBackup, AccountID: id, SubscriptionID: "sub_second", From: "backups", Done: true}
	if _, err := fulfillCheckout(d, c); err != nil {
		t.Fatal(err)
	}
	_, _, sub, _ := testEntryBilling(t, d, id)
	if sub != "sub_first" {
		t.Fatalf("a second subscription must never replace the first (double billing): got %s", sub)
	}
}

func stubCancel(t *testing.T) *[]string {
	t.Helper()
	var cancelled []string
	prev := cancelExtraSubscription
	cancelExtraSubscription = func(id string) error { cancelled = append(cancelled, id); return nil }
	t.Cleanup(func() { cancelExtraSubscription = prev })
	return &cancelled
}

func TestClaimCancelsOnlyADifferentSubscription(t *testing.T) {
	devStripe(t)
	d := testDeps(t)
	id := checkoutAccount(t, d, "extra@b.co")
	cancelled := stubCancel(t)
	updateTestEntryBilling(t, d, id, "stripe_subscription_id = 'sub_first'")
	c := billing.Checkout{ID: "cs_6", Kind: billing.CheckoutBackup, AccountID: id, SubscriptionID: "sub_second", Done: true}
	if err := claimSubscription(d, c, testEntryIDForAccount(t, d, id), ""); err != nil {
		t.Fatal(err)
	}
	if len(*cancelled) != 1 || (*cancelled)[0] != "sub_second" {
		t.Fatalf("the extra subscription must be cancelled: %v", *cancelled)
	}
}

func TestClaimRaceForTheSameCheckoutCancelsNothing(t *testing.T) {
	devStripe(t)
	d := testDeps(t)
	id := checkoutAccount(t, d, "race@b.co")
	cancelled := stubCancel(t)
	// The webhook stored the subscription while the return page was asking
	// Stripe for its status; the return page still read an empty account.
	updateTestEntryBilling(t, d, id, "stripe_subscription_id = 'sub_same'")
	c := billing.Checkout{ID: "cs_7", Kind: billing.CheckoutBackup, AccountID: id, SubscriptionID: "sub_same", Done: true}
	if err := claimSubscription(d, c, testEntryIDForAccount(t, d, id), ""); err != nil {
		t.Fatal(err)
	}
	if len(*cancelled) != 0 {
		t.Fatalf("the account's own subscription must never be cancelled: %v", *cancelled)
	}
	_, _, sub, _ := testEntryBilling(t, d, id)
	if sub != "sub_same" {
		t.Fatalf("subscription lost: %q", sub)
	}
}

func TestCheckoutURLs(t *testing.T) {
	prev := config.C.Server.BaseURL
	t.Cleanup(func() { config.C.Server.BaseURL = prev })
	config.C.Server.BaseURL = "https://connect.example/"
	ok, back := checkoutURLs("diyonboarding", billing.CheckoutCardCheck)
	if ok != "https://connect.example/diyonboarding?step=card&checkout={CHECKOUT_SESSION_ID}" || back != "https://connect.example/diyonboarding?step=card" {
		t.Fatalf("card check urls: %s | %s", ok, back)
	}
	ok, back = checkoutURLs("backups", billing.CheckoutBackup)
	if ok != "https://connect.example/backups?checkout={CHECKOUT_SESSION_ID}" || back != "https://connect.example/backups" {
		t.Fatalf("backups urls: %s | %s", ok, back)
	}
	if ok, _ = checkoutURLs("onboarding", billing.CheckoutBackup); !strings.Contains(ok, "/onboarding?step=backup&") {
		t.Fatalf("onboarding backup url: %s", ok)
	}
}

func TestFulfillCardCheckMintsOneDevicePerEntry(t *testing.T) {
	devStripe(t)
	d := testDeps(t)
	id := checkoutAccount(t, d, "entrymint@b.co")
	entry1 := testEntryIDForAccount(t, d, id)
	c1 := billing.Checkout{ID: "cs_e1", Kind: billing.CheckoutCardCheck, AccountID: id, EntryID: entry1, PaymentIntent: "pi_e1", Done: true}
	result1, err := fulfillCheckout(d, c1)
	if err != nil {
		t.Fatal(err)
	}
	if result1.EntryID != entry1 || result1.DeviceID == "" || result1.DeviceToken == "" {
		t.Fatalf("first fulfill: %+v", result1)
	}
	// The return page and the webhook both arrive: no second token is minted.
	result2, err := fulfillCheckout(d, c1)
	if err != nil {
		t.Fatal(err)
	}
	if result2.DeviceID != "" {
		t.Fatalf("second fulfill minted again: %+v", result2)
	}
	var linked string
	if err := d.DB.QueryRow(`SELECT COALESCE(device_id, '') FROM lunas WHERE id = ?`, entry1).Scan(&linked); err != nil {
		t.Fatal(err)
	}
	if linked != result1.DeviceID {
		t.Fatalf("entry device %q, want %q", linked, result1.DeviceID)
	}
	if !humanVerified(d.DB, entry1) {
		t.Fatal("entry1 card check must be recorded")
	}
	// A second entry on the same account mints its own token.
	entry2, err := createPendingEntryTx(d.DB, id, time.Now().Unix())
	if err != nil {
		t.Fatal(err)
	}
	c2 := billing.Checkout{ID: "cs_e2", Kind: billing.CheckoutCardCheck, AccountID: id, EntryID: entry2, PaymentIntent: "pi_e2", Done: true}
	result3, err := fulfillCheckout(d, c2)
	if err != nil {
		t.Fatal(err)
	}
	if result3.DeviceID == "" || result3.DeviceID == result1.DeviceID {
		t.Fatalf("second entry mint: %+v", result3)
	}
	if !humanVerified(d.DB, entry2) {
		t.Fatal("entry2 card check must be recorded")
	}
	// A checkout naming another account's entry is ignored.
	other := checkoutAccount(t, d, "otherentry@b.co")
	foreign := billing.Checkout{ID: "cs_f", Kind: billing.CheckoutCardCheck, AccountID: other, EntryID: entry1, PaymentIntent: "pi_f", Done: true}
	if _, err := fulfillCheckout(d, foreign); err != nil {
		t.Fatal(err)
	}
}

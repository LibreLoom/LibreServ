package handlers

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/mail"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/store"
)

// cancelPayment turns off payment for a fresh account with an active (dev) subscription.
func cancelPayment(t *testing.T, email string, seed func(d Deps, id string)) (AccountHandler, *mail.Recording, string) {
	t.Helper()
	prev := runInBackground
	runInBackground = func(f func()) { f() }
	t.Cleanup(func() { runInBackground = prev })
	_, acct, _ := testOnboarding(t)
	recMail := &mail.Recording{}
	acct.Mail = recMail
	cookie := registerAccount(t, acct, email)
	var id string
	_ = acct.DB.QueryRow(`SELECT id FROM accounts WHERE email = ?`, email).Scan(&id)
	updateTestEntryBilling(t, acct.Deps, id, "has_card = 1, billing_status = 'dev', stripe_subscription_id = 'sub_dev'")
	if seed != nil {
		seed(acct.Deps, id)
	}
	stampSeededLunaEntries(t, acct.Deps, id)
	recMail.Sends = nil

	markSteppedUp(t, acct, cookie)
	req := httptest.NewRequest(http.MethodPost, "/billing/cancel", nil)
	req.AddCookie(cookie)
	rec := withAccount(acct, acct.CancelBilling, req)
	if rec.Code != 200 {
		t.Fatalf("cancel %d %s", rec.Code, rec.Body.String())
	}
	has, status, sub, _ := testEntryBilling(t, acct.Deps, id)
	if has != 0 || status != "canceled" || sub != "" {
		t.Fatalf("has=%d status=%s sub=%q", has, status, sub)
	}
	return acct, recMail, id
}

func TestCancelBillingRequiresStepUp(t *testing.T) {
	prev := runInBackground
	runInBackground = func(f func()) { f() }
	t.Cleanup(func() { runInBackground = prev })
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	acct.Mail = &mail.Recording{}
	cookie := registerAccount(t, acct, "stepup@b.co")
	var id string
	_ = acct.DB.QueryRow(`SELECT id FROM accounts WHERE email = ?`, "stepup@b.co").Scan(&id)
	updateTestEntryBilling(t, acct.Deps, id, "has_card = 1, billing_status = 'dev', stripe_subscription_id = 'sub_dev'")
	packID := strings.Repeat("e", 64)
	seedLunaWithPack(t, d, id, "luna-stepup", "dev_stepup", 0, packID)
	stampSeededLunaEntries(t, acct.Deps, id)

	req := httptest.NewRequest(http.MethodPost, "/billing/cancel", nil)
	req.AddCookie(cookie)
	rec := withAccount(acct, acct.CancelBilling, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), stepUpRequiredMessage) {
		t.Fatalf("cancel without step-up: %d %s", rec.Code, rec.Body.String())
	}
	if n := countRows(t, acct.Deps, `SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = 'luna-stepup'`, id); n != 1 {
		t.Fatalf("packs after refused cancel = %d, want 1", n)
	}
	if has, status, sub, _ := testEntryBilling(t, acct.Deps, id); has != 1 || status != "dev" || sub != "sub_dev" {
		t.Fatalf("billing changed after refused cancel: has=%d status=%s sub=%q", has, status, sub)
	}
}

func TestCancelDeletesStoredCopiesRightAway(t *testing.T) {
	packID := strings.Repeat("d", 64)
	acct, recMail, id := cancelPayment(t, "pay@b.co", func(d Deps, id string) {
		seedLunaWithPack(t, d, id, "luna-p", "dev_pay1", 0, packID)
	})
	if n := countRows(t, acct.Deps, `SELECT COUNT(*) FROM storage_packs WHERE account_id = ?`, id); n != 0 {
		t.Fatalf("packs left %d", n)
	}
	if _, err := acct.Store.Get(id, store.StorageSlot("luna-p"), store.StoragePackPath(packID)); err == nil {
		t.Fatal("store file should be gone")
	}
	_, _, _, purge := testEntryBilling(t, acct.Deps, id)
	if purge != 0 {
		t.Fatalf("finished purge must not stay scheduled: %d", purge)
	}
	if len(recMail.Sends) != 1 || !strings.Contains(recMail.Sends[0][1], "were deleted") || strings.Contains(recMail.Sends[0][2], "30 days") {
		t.Fatalf("want one 'deleted' mail, no 30-day wording: %+v", recMail.Sends)
	}
}

func TestCancelWithNothingStoredDeletesNothingAndSendsNoMail(t *testing.T) {
	acct, recMail, id := cancelPayment(t, "empty@b.co", nil)
	_, _, _, purge := testEntryBilling(t, acct.Deps, id)
	if purge != 0 {
		t.Fatalf("nothing stored, nothing to purge: %d", purge)
	}
	if len(recMail.Sends) != 0 {
		t.Fatalf("no mail expected: %+v", recMail.Sends)
	}
}

func TestRetentionDeletesAfterDeadline(t *testing.T) {
	d := testDeps(t)
	recMail := &mail.Recording{}
	d.Mail = recMail
	_, acct, _ := testOnboarding(t)
	acct.Deps = d
	_ = registerAccount(t, acct, "gone@b.co")
	var id string
	_ = d.DB.QueryRow(`SELECT id FROM accounts WHERE email = 'gone@b.co'`).Scan(&id)
	packID := strings.Repeat("c", 64)
	seedLunaWithPack(t, d, id, "luna-t", "dev_old1", 0, packID)
	now := time.Now().Unix()
	updateTestEntryBilling(t, d, id, "backup_purge_after = ?, purge_mail_day = 27", now-1)
	stampSeededLunaEntries(t, d, id)

	ProcessRetention(d, now)
	if n := countRows(t, d, `SELECT COUNT(*) FROM storage_packs WHERE account_id = ?`, id); n != 0 {
		t.Fatalf("packs left %d", n)
	}
	if _, err := d.Store.Get(id, store.StorageSlot("luna-t"), store.StoragePackPath(packID)); err == nil {
		t.Fatal("store file should be gone")
	}
	if len(recMail.Sends) != 1 || !strings.Contains(recMail.Sends[0][1], "were deleted") {
		t.Fatalf("gone mail %+v", recMail.Sends)
	}
}

func TestRetentionWarningDaysDoNotDoubleSend(t *testing.T) {
	d := testDeps(t)
	recMail := &mail.Recording{}
	d.Mail = recMail
	_, acct, _ := testOnboarding(t)
	acct.Deps = d
	_ = registerAccount(t, acct, "warn@b.co")
	var id string
	_ = d.DB.QueryRow(`SELECT id FROM accounts WHERE email = 'warn@b.co'`).Scan(&id)
	start := time.Now().Unix()
	deadline := start + 30*86400
	updateTestEntryBilling(t, d, id, "backup_purge_after = ?, purge_mail_day = -1", deadline)

	ProcessRetention(d, start)
	ProcessRetention(d, start)
	if len(recMail.Sends) != 1 {
		t.Fatalf("day0 sends %d", len(recMail.Sends))
	}
	ProcessRetention(d, start+3*86400)
	if len(recMail.Sends) != 2 {
		t.Fatalf("day3 sends %d", len(recMail.Sends))
	}
	ProcessRetention(d, start+4*86400)
	if len(recMail.Sends) != 2 {
		t.Fatalf("day4 extra send %d", len(recMail.Sends))
	}
}

// stampSeededLunaEntries points seeded identities at the account's primary
// entry, as a real storage bind would.
func stampSeededLunaEntries(t *testing.T, d Deps, accountID string) {
	t.Helper()
	if _, err := d.DB.Exec(`UPDATE luna_ids SET entry_id = ? WHERE account_id = ? AND (entry_id IS NULL OR entry_id = '')`,
		testEntryIDForAccount(t, d, accountID), accountID); err != nil {
		t.Fatal(err)
	}
}

// seedLunaWithPack gives an account one Luna: its luna_ids row, one storage pack row and the pack's blob.
func seedLunaWithPack(t *testing.T, d Deps, acctID, lunaID, deviceID string, purgeAfter int64, packID string) {
	t.Helper()
	now := time.Now().Unix()
	if _, err := d.DB.Exec(`INSERT INTO luna_ids (account_id, luna_id, device_id, signing_public, purge_after, created_at) VALUES (?, ?, ?, '', ?, ?)`,
		acctID, lunaID, deviceID, purgeAfter, now); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`INSERT INTO storage_packs (account_id, luna_id, id, scope, size, created_at, storage_backend) VALUES (?, ?, ?, '', 5, ?, 'local')`,
		acctID, lunaID, packID, now); err != nil {
		t.Fatal(err)
	}
	if _, _, err := d.Store.Put(acctID, store.StorageSlot(lunaID), store.StoragePackPath(packID), strings.NewReader("bytes")); err != nil {
		t.Fatal(err)
	}
}

// countRows runs a COUNT(*) query and returns the number it finds.
func countRows(t *testing.T, d Deps, query string, args ...any) int {
	t.Helper()
	var n int
	if err := d.DB.QueryRow(query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestRetentionKeepsUnlinkedLuna(t *testing.T) {
	d := testDeps(t)
	_, acct, _ := testOnboarding(t)
	acct.Deps = d
	_ = registerAccount(t, acct, "unlink@b.co")
	var id string
	_ = d.DB.QueryRow(`SELECT id FROM accounts WHERE email = 'unlink@b.co'`).Scan(&id)
	now := time.Now().Unix()
	seedLunaWithPack(t, d, id, "luna-gone", "dev_gone", now-1, strings.Repeat("d", 64))
	seedLunaWithPack(t, d, id, "luna-kept", "dev_kept", 0, strings.Repeat("e", 64))

	ProcessRetention(d, now)

	if n := countRows(t, d, `SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = 'luna-gone'`, id); n != 1 {
		t.Fatalf("unlinked luna packs left %d", n)
	}
	if n := countRows(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ? AND luna_id = 'luna-gone'`, id); n != 1 {
		t.Fatalf("unlinked luna row left %d", n)
	}
	if n := countRows(t, d, `SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = 'luna-kept'`, id); n != 1 {
		t.Fatalf("linked luna packs %d want 1", n)
	}
	if n := countRows(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ? AND luna_id = 'luna-kept'`, id); n != 1 {
		t.Fatalf("linked luna row %d want 1", n)
	}
}

func TestRetentionKeepsLunaWithFuturePurge(t *testing.T) {
	d := testDeps(t)
	_, acct, _ := testOnboarding(t)
	acct.Deps = d
	_ = registerAccount(t, acct, "later@b.co")
	var id string
	_ = d.DB.QueryRow(`SELECT id FROM accounts WHERE email = 'later@b.co'`).Scan(&id)
	now := time.Now().Unix()
	packID := strings.Repeat("f", 64)
	seedLunaWithPack(t, d, id, "luna-later", "dev_later", now+86400, packID)

	ProcessRetention(d, now)

	if n := countRows(t, d, `SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = 'luna-later'`, id); n != 1 {
		t.Fatalf("pending luna packs %d want 1", n)
	}
	if n := countRows(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ? AND luna_id = 'luna-later'`, id); n != 1 {
		t.Fatalf("pending luna row %d want 1", n)
	}
	if _, err := d.Store.Get(id, store.StorageSlot("luna-later"), store.StoragePackPath(packID)); err != nil {
		t.Fatalf("pending luna blob should stay: %v", err)
	}
}

func TestShouldSendWarningSchedule(t *testing.T) {
	if !shouldSendWarning(0, -1) || !shouldSendWarning(3, 0) || shouldSendWarning(4, 3) || shouldSendWarning(3, 3) {
		t.Fatal("schedule")
	}
}

func TestPurgeMailAsksForDataNotACard(t *testing.T) {
	subj, body := purgeMail(0, false, "")
	if !strings.Contains(subj, "have your files") || !strings.Contains(body, "download") || strings.Contains(strings.ToLower(body), "payment card") {
		t.Fatalf("day0 %q %q", subj, body)
	}
	subj, body = purgeMail(27, false, "")
	if !strings.Contains(body, "3 days") || strings.Contains(strings.ToLower(body), "payment card") {
		t.Fatalf("day27 %q %q", subj, body)
	}
	subj, body = purgeMail(30, false, "")
	if !strings.Contains(subj, "were deleted") {
		t.Fatalf("day30 %q %q", subj, body)
	}
}

func TestPurgeMailSaysWhenAPaymentFailed(t *testing.T) {
	subj, body := purgeMail(0, true, "")
	if !strings.Contains(subj, "didn't go through") || strings.Contains(body, "is off") || !strings.Contains(body, "link.com") || !strings.Contains(body, "download") {
		t.Fatalf("failed payment %q %q", subj, body)
	}
	_, body = purgeMail(3, true, "https://invoice.stripe.com/i/x")
	if !strings.Contains(body, "https://invoice.stripe.com/i/x") || !strings.Contains(body, "confirm it with your bank") || strings.Contains(body, "link.com") {
		t.Fatalf("with the bill's page the mail links it: %q", body)
	}
}

func TestKeepLunaOnlyCancelsAPendingPurge(t *testing.T) {
	d := testDeps(t)
	_, acct, _ := testOnboarding(t)
	acct.Deps = d
	_ = registerAccount(t, acct, "keep@b.co")
	var id string
	_ = d.DB.QueryRow(`SELECT id FROM accounts WHERE email = 'keep@b.co'`).Scan(&id)
	now := time.Now().Unix()
	seedLunaWithPack(t, d, id, "luna-pending", "dev_p", now+86400, strings.Repeat("a", 64))
	seedLunaWithPack(t, d, id, "luna-claimed", "dev_c", -1, strings.Repeat("b", 64))

	keepLuna(d, id, "luna-pending")
	keepLuna(d, id, "luna-claimed")

	var pending, claimed int64
	_ = d.DB.QueryRow(`SELECT purge_after FROM luna_ids WHERE account_id = ? AND luna_id = 'luna-pending'`, id).Scan(&pending)
	_ = d.DB.QueryRow(`SELECT purge_after FROM luna_ids WHERE account_id = ? AND luna_id = 'luna-claimed'`, id).Scan(&claimed)
	if pending != 0 {
		t.Fatalf("pending purge %d, want cancelled (0)", pending)
	}
	if claimed != 0 {
		t.Fatalf("claimed purge %d, want cancelled (0)", claimed)
	}
}

func TestKeepLunaStopsRetryOfStuckPurge(t *testing.T) {
	d := testDeps(t)
	_, acct, _ := testOnboarding(t)
	acct.Deps = d
	_ = registerAccount(t, acct, "recall@b.co")
	var id string
	_ = d.DB.QueryRow(`SELECT id FROM accounts WHERE email = 'recall@b.co'`).Scan(&id)
	now := time.Now().Unix()
	packID := strings.Repeat("d", 64)
	seedLunaWithPack(t, d, id, "luna-recalled", "dev_recalled", -1, packID)

	keepLuna(d, id, "luna-recalled")
	ProcessRetention(d, now)

	if n := countRows(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ? AND luna_id = 'luna-recalled' AND purge_after = 0`, id); n != 1 {
		t.Fatalf("recalled luna row with purge_after 0 %d, want kept (1)", n)
	}
	if n := countRows(t, d, `SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = 'luna-recalled'`, id); n != 1 {
		t.Fatalf("recalled luna packs %d after retention, want kept (1)", n)
	}
}

func TestRetentionStopsFormerUnlinkPurge(t *testing.T) {
	d := testDeps(t)
	_, acct, _ := testOnboarding(t)
	acct.Deps = d
	_ = registerAccount(t, acct, "stuck@b.co")
	var id string
	_ = d.DB.QueryRow(`SELECT id FROM accounts WHERE email = 'stuck@b.co'`).Scan(&id)
	now := time.Now().Unix()
	packID := strings.Repeat("c", 64)
	seedLunaWithPack(t, d, id, "luna-stuck", "dev_stuck", -1, packID)

	ProcessRetention(d, now)

	if n := countRows(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ? AND luna_id = 'luna-stuck'`, id); n != 1 {
		t.Fatalf("stuck luna row %d after retention, want retained (1)", n)
	}
	if n := countRows(t, d, `SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = 'luna-stuck'`, id); n != 1 {
		t.Fatalf("stuck luna packs %d after retention, want 1", n)
	}
}

func TestCancelBillingForOneEntryKeepsOtherEntryStorage(t *testing.T) {
	prev := runInBackground
	runInBackground = func(f func()) { f() }
	t.Cleanup(func() { runInBackground = prev })
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	_ = registerAccount(t, acctH, "iso@b.co")
	var id string
	_ = d.DB.QueryRow(`SELECT id FROM accounts WHERE email = 'iso@b.co'`).Scan(&id)
	now := time.Now().Unix()
	entry1, err := createPendingEntryTx(d.DB, id, now)
	if err != nil {
		t.Fatal(err)
	}
	entry2, err := createPendingEntryTx(d.DB, id, now)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = d.DB.Exec(`UPDATE lunas SET has_card = 1, billing_status = 'dev', stripe_subscription_id = 'sub_dev' WHERE id = ?`, entry1)
	_, _ = d.DB.Exec(`UPDATE lunas SET has_card = 1, billing_status = 'active', stripe_subscription_id = 'sub_other' WHERE id = ?`, entry2)
	packA := strings.Repeat("a", 64)
	packB := strings.Repeat("b", 64)
	seedLunaWithPack(t, d, id, "luna-one", "dev_one", 0, packA)
	seedLunaWithPack(t, d, id, "luna-two", "dev_two", 0, packB)
	_, _ = d.DB.Exec(`UPDATE luna_ids SET entry_id = ? WHERE account_id = ? AND luna_id = 'luna-one'`, entry1, id)
	_, _ = d.DB.Exec(`UPDATE luna_ids SET entry_id = ? WHERE account_id = ? AND luna_id = 'luna-two'`, entry2, id)

	entry, found, err := loadEntryBilling(d.DB, entry1)
	if err != nil || !found {
		t.Fatalf("load entry1: found=%v err=%v", found, err)
	}
	rec := httptest.NewRecorder()
	if _, ok := acctH.cancelBillingFor(rec, Account{ID: id, Email: "iso@b.co"}, entry); !ok {
		t.Fatalf("cancel entry1: %d %s", rec.Code, rec.Body.String())
	}
	if n := countRows(t, d, `SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = 'luna-one'`, id); n != 0 {
		t.Fatalf("entry1 packs left %d", n)
	}
	if n := countRows(t, d, `SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = 'luna-two'`, id); n != 1 {
		t.Fatalf("entry2 packs %d, want 1", n)
	}
	if n := countRows(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ? AND luna_id = 'luna-two'`, id); n != 1 {
		t.Fatalf("entry2 identity %d, want 1", n)
	}
	// Entry2 billing below is untouched by entry1's cancel.
	var has2 int
	var status2, sub2 string
	if err := d.DB.QueryRow(`SELECT has_card, billing_status, COALESCE(stripe_subscription_id, '') FROM lunas WHERE id = ?`, entry2).Scan(&has2, &status2, &sub2); err != nil {
		t.Fatal(err)
	}
	if has2 != 1 || status2 != "active" || sub2 != "sub_other" {
		t.Fatalf("entry2 billing changed: has=%d status=%s sub=%q", has2, status2, sub2)
	}
}

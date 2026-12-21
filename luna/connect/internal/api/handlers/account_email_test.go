package handlers

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/mail"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/providers"
)

func seedSMTPProvider(t *testing.T, h AccountHandler) {
	t.Helper()
	_, err := providers.NewService(h.DB).Create("smtp", "Nightmail",
		map[string]string{"api_key": "nm_test"},
		map[string]string{"from_email": "Luna Connect <noreply@mail.libreloom.org>"},
		true)
	if err != nil {
		t.Fatalf("seed smtp: %v", err)
	}
}

func withMockNightmail(t *testing.T, h *AccountHandler) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(`{"id":"email_test","status":"queued"}`))
	}))
	t.Cleanup(srv.Close)
	h.Mail = &mail.Client{DB: h.DB, BaseURL: srv.URL, HTTP: srv.Client()}
	return srv
}

// clearEmailCooldown spends the one-per-minute per-account email budget that
// registration's first verification mail already uses, so an update-email case
// can run in the same second. Its subject is the update route, not the cooldown.
func clearEmailCooldown(t *testing.T, h AccountHandler) {
	t.Helper()
	if _, err := h.DB.Exec(`DELETE FROM guess_attempts WHERE key LIKE 'email-token:%'`); err != nil {
		t.Fatalf("clear email cooldown: %v", err)
	}
}

func TestRegisterCreatesVerificationToken(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	seedSMTPProvider(t, acct)
	withMockNightmail(t, &acct)

	cookie := registerUnverifiedAccount(t, acct, "new@example.com")
	if cookie == nil {
		t.Fatal("expected session cookie")
	}

	var verified int
	if err := acct.DB.QueryRow(`SELECT email_verified FROM accounts WHERE email = ?`, "new@example.com").Scan(&verified); err != nil {
		t.Fatal(err)
	}
	if verified != 0 {
		t.Fatalf("email_verified = %d, want 0", verified)
	}

	var n int
	if err := acct.DB.QueryRow(
		`SELECT count(*) FROM email_tokens WHERE account_id = (SELECT id FROM accounts WHERE email = ?)`,
		"new@example.com",
	).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("tokens = %d, want 1", n)
	}
}

func TestVerifyEmailMarksVerified(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	seedSMTPProvider(t, acct)
	withMockNightmail(t, &acct)
	_ = registerUnverifiedAccount(t, acct, "v@example.com")

	var accountID string
	if err := acct.DB.QueryRow(`SELECT id FROM accounts WHERE email = ?`, "v@example.com").Scan(&accountID); err != nil {
		t.Fatal(err)
	}

	// The raw token is only in the email; mint a known one for the verify call.
	_, _ = acct.DB.Exec(`DELETE FROM email_tokens WHERE account_id = ?`, accountID)
	tok, err := acct.createEmailToken(t.Context(), accountID, emailPurposeVerify, "")
	if err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodPost, "/account/verify-email",
		bytes.NewBufferString(`{"token":"`+tok+`"}`))
	rec := httptest.NewRecorder()
	acct.VerifyEmail(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("verify %d %s", rec.Code, rec.Body.String())
	}

	var verified int
	_ = acct.DB.QueryRow(`SELECT email_verified FROM accounts WHERE id = ?`, accountID).Scan(&verified)
	if verified != 1 {
		t.Fatalf("email_verified = %d, want 1", verified)
	}
}

func TestVerifyEmailRateLimitedPerNetwork(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}

	for i := 0; i < 60; i++ {
		req := httptest.NewRequest(http.MethodPost, "/account/verify-email",
			bytes.NewBufferString(`{"token":"not-a-real-token"}`))
		req.RemoteAddr = "203.0.113.77:1234"
		rec := httptest.NewRecorder()
		acct.VerifyEmail(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("attempt %d: status=%d body=%s", i+1, rec.Code, rec.Body.String())
		}
	}

	req := httptest.NewRequest(http.MethodPost, "/account/verify-email",
		bytes.NewBufferString(`{"token":"not-a-real-token"}`))
	req.RemoteAddr = "203.0.113.77:1234"
	rec := httptest.NewRecorder()
	acct.VerifyEmail(rec, req)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("after cap: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "Too many tries") {
		t.Fatalf("body %q", rec.Body.String())
	}
}

func TestProductRouteForbiddenUntilVerified(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	cookie := registerUnverifiedAccount(t, acct, "gate@example.com")

	req := httptest.NewRequest(http.MethodGet, "/account/devices", nil)
	req.AddCookie(cookie)
	rec := httptest.NewRecorder()
	acct.AccountAuth(acct.RequireVerifiedEmail(http.HandlerFunc(acct.Devices))).ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 (%s)", rec.Code, rec.Body.String())
	}

	_, _ = acct.DB.Exec(`UPDATE accounts SET email_verified = 1 WHERE email = ?`, "gate@example.com")
	req2 := httptest.NewRequest(http.MethodGet, "/account/devices", nil)
	req2.AddCookie(cookie)
	rec2 := httptest.NewRecorder()
	acct.AccountAuth(acct.RequireVerifiedEmail(http.HandlerFunc(acct.Devices))).ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("after verify status = %d %s", rec2.Code, rec2.Body.String())
	}
}

func TestUpdateEmailChangesAddressAndReissuesToken(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	seedSMTPProvider(t, acct)
	withMockNightmail(t, &acct)
	cookie := registerUnverifiedAccount(t, acct, "typo@example.com")
	clearEmailCooldown(t, acct)

	req := httptest.NewRequest(http.MethodPost, "/account/email",
		bytes.NewBufferString(`{"email":"fixed@example.com","source":"onboarding"}`))
	req.AddCookie(cookie)
	rec := withAccount(acct, acct.UpdateEmail, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("update email %d %s", rec.Code, rec.Body.String())
	}

	var email string
	_ = acct.DB.QueryRow(`SELECT email FROM accounts WHERE email = ? OR email = ?`,
		"fixed@example.com", "typo@example.com").Scan(&email)
	if email != "fixed@example.com" {
		t.Fatalf("email = %q, want fixed@example.com", email)
	}

	var n int
	_ = acct.DB.QueryRow(
		`SELECT count(*) FROM email_tokens WHERE account_id = (SELECT id FROM accounts WHERE email = ?)`,
		"fixed@example.com",
	).Scan(&n)
	if n != 1 {
		t.Fatalf("tokens = %d, want 1", n)
	}
}

func TestUpdateEmailRejectsVerifiedAccounts(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	cookie := registerAccount(t, acct, "locked@example.com")
	verifyEmailFor(t, acct, "locked@example.com")

	req := httptest.NewRequest(http.MethodPost, "/account/email",
		bytes.NewBufferString(`{"email":"other@example.com"}`))
	req.AddCookie(cookie)
	rec := withAccount(acct, acct.UpdateEmail, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (%s)", rec.Code, rec.Body.String())
	}
}

func TestUpdateEmailRejectsDuplicate(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	_ = registerUnverifiedAccount(t, acct, "taken@example.com")
	cookie := registerUnverifiedAccount(t, acct, "victim@example.com")
	clearEmailCooldown(t, acct)

	req := httptest.NewRequest(http.MethodPost, "/account/email",
		bytes.NewBufferString(`{"email":"taken@example.com"}`))
	req.AddCookie(cookie)
	rec := withAccount(acct, acct.UpdateEmail, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409 (%s)", rec.Code, rec.Body.String())
	}
}

func TestMeReturnsEmailVerified(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	cookie := registerUnverifiedAccount(t, acct, "me@example.com")

	req := httptest.NewRequest(http.MethodGet, "/account/me", nil)
	req.AddCookie(cookie)
	rec := withAccount(acct, acct.Me, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("me %d %s", rec.Code, rec.Body.String())
	}
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if out["email_verified"] != false {
		t.Fatalf("email_verified = %v, want false", out["email_verified"])
	}

	_, _ = acct.DB.Exec(`UPDATE accounts SET email_verified = 1 WHERE email = ?`, "me@example.com")
	req2 := httptest.NewRequest(http.MethodGet, "/account/me", nil)
	req2.AddCookie(cookie)
	rec2 := withAccount(acct, acct.Me, req2)
	_ = json.Unmarshal(rec2.Body.Bytes(), &out)
	if out["email_verified"] != true {
		t.Fatalf("email_verified = %v, want true", out["email_verified"])
	}
}

func TestVerificationStatusUngated(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	cookie := registerUnverifiedAccount(t, acct, "status@example.com")

	req := httptest.NewRequest(http.MethodGet, "/account/verification-status", nil)
	req.AddCookie(cookie)
	rec := withAccount(acct, acct.GetVerificationStatus, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d %s", rec.Code, rec.Body.String())
	}
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if out["email_verified"] != false {
		t.Fatalf("got %v", out)
	}
}

func TestResendVerificationAlreadyVerifiedIsOK(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	cookie := registerAccount(t, acct, "done@example.com")
	verifyEmailFor(t, acct, "done@example.com")

	req := httptest.NewRequest(http.MethodPost, "/account/resend-verification",
		bytes.NewBufferString(`{"source":"onboarding"}`))
	req.AddCookie(cookie)
	rec := withAccount(acct, acct.ResendVerification, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body.String())
	}
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if out["email_verified"] != true || out["already_verified"] != true {
		t.Fatalf("got %#v, want email_verified+already_verified", out)
	}
}

func TestCheckEmailAvailable(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}

	req := httptest.NewRequest(http.MethodPost, "/account/check-email",
		bytes.NewBufferString(`{"email":"fresh@example.com"}`))
	rec := httptest.NewRecorder()
	acct.CheckEmail(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body.String())
	}
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if out["available"] != true {
		t.Fatalf("got %#v, want available true", out)
	}
}

func TestCheckEmailRejectsDuplicate(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	registerAccount(t, acct, "taken@example.com")

	req := httptest.NewRequest(http.MethodPost, "/account/check-email",
		bytes.NewBufferString(`{"email":"taken@example.com"}`))
	rec := httptest.NewRecorder()
	acct.CheckEmail(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409 (%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "already has an account") {
		t.Fatalf("body %q", rec.Body.String())
	}
}

func TestCheckEmailRejectsInvalid(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}

	req := httptest.NewRequest(http.MethodPost, "/account/check-email",
		bytes.NewBufferString(`{"email":"not-an-email"}`))
	rec := httptest.NewRecorder()
	acct.CheckEmail(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (%s)", rec.Code, rec.Body.String())
	}
}

func TestPasswordResetConfirmInvalidatesSessions(t *testing.T) {
	d := testDeps(t)
	// Registration mail is started through runInBackground; run it inline so
	// the recording mailer is not written from another goroutine.
	prev := runInBackground
	runInBackground = func(f func()) { f() }
	t.Cleanup(func() { runInBackground = prev })
	recMail := &mail.Recording{}
	acct := AccountHandler{Deps: d}
	acct.Mail = recMail
	_ = registerAccount(t, acct, "reset@b.co")
	var id string
	_ = d.DB.QueryRow(`SELECT id FROM accounts WHERE email = 'reset@b.co'`).Scan(&id)
	recMail.HTMLSends = nil
	recMail.Sends = nil
	clearEmailCooldown(t, acct)

	// An unknown address gets the same answer and no mail.
	req := httptest.NewRequest(http.MethodPost, "/account/password-reset/request", strings.NewReader(`{"email":"nobody@b.co"}`))
	rec := httptest.NewRecorder()
	acct.PasswordResetRequest(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("unknown reset request %d %s", rec.Code, rec.Body.String())
	}
	if len(recMail.HTMLSends) != 0 {
		t.Fatalf("unknown address got mail: %+v", recMail.HTMLSends)
	}

	req = httptest.NewRequest(http.MethodPost, "/account/password-reset/request", strings.NewReader(`{"email":"reset@b.co"}`))
	rec = httptest.NewRecorder()
	acct.PasswordResetRequest(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("reset request %d %s", rec.Code, rec.Body.String())
	}
	if len(recMail.HTMLSends) != 1 {
		t.Fatalf("reset mails %d, want 1", len(recMail.HTMLSends))
	}
	html := recMail.HTMLSends[0][2]
	idx := strings.Index(html, "#token=")
	if idx < 0 {
		t.Fatalf("reset mail has no token link: %s", html)
	}
	token := html[idx+len("#token="):]
	if end := strings.IndexAny(token, "\"<> &"); end >= 0 {
		token = token[:end]
	}

	// A second session exists beside the registration one.
	_, _ = d.DB.Exec(`INSERT INTO sessions (token_hash, account_id, expires_at, stepped_up_at) VALUES ('other-session', ?, ?, 123)`, id, timeNowPlusHour())

	req = httptest.NewRequest(http.MethodPost, "/account/password-reset/confirm", strings.NewReader(`{"token":"`+token+`","password":"newpassword99x"}`))
	rec = httptest.NewRecorder()
	acct.PasswordResetConfirm(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("reset confirm %d %s", rec.Code, rec.Body.String())
	}
	var sessions int
	_ = d.DB.QueryRow(`SELECT COUNT(*) FROM sessions WHERE account_id = ?`, id).Scan(&sessions)
	if sessions != 0 {
		t.Fatalf("sessions after reset %d, want 0", sessions)
	}
	// The token is spent.
	req = httptest.NewRequest(http.MethodPost, "/account/password-reset/confirm", strings.NewReader(`{"token":"`+token+`","password":"anotherpass99x"}`))
	rec = httptest.NewRecorder()
	acct.PasswordResetConfirm(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("reused token %d %s", rec.Code, rec.Body.String())
	}
	// The new password signs in.
	req = httptest.NewRequest(http.MethodPost, "/account/login", strings.NewReader(`{"email":"reset@b.co","password":"newpassword99x"}`))
	rec = httptest.NewRecorder()
	acct.Login(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("login with new password %d %s", rec.Code, rec.Body.String())
	}
}

func timeNowPlusHour() int64 { return 9999999999 }

func TestLogoutAllDeletesEverySession(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	cookie := registerAccount(t, acct, "everywhere@b.co")
	var id string
	_ = d.DB.QueryRow(`SELECT id FROM accounts WHERE email = 'everywhere@b.co'`).Scan(&id)
	_, _ = d.DB.Exec(`INSERT INTO sessions (token_hash, account_id, expires_at) VALUES ('second-session', ?, ?)`, id, timeNowPlusHour())

	req := httptest.NewRequest(http.MethodPost, "/account/logout-all", nil)
	req.AddCookie(cookie)
	rec := withAccount(acct, acct.LogoutAll, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("logout-all %d %s", rec.Code, rec.Body.String())
	}
	var sessions int
	_ = d.DB.QueryRow(`SELECT COUNT(*) FROM sessions WHERE account_id = ?`, id).Scan(&sessions)
	if sessions != 0 {
		t.Fatalf("sessions after logout-all %d, want 0", sessions)
	}
}

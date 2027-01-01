package handlers

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/mail"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/providers"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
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
	oldCookie := registerUnverifiedAccount(t, acct, "v@example.com")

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
	// The emailed verification link also signs this browser in, and the
	// session created at registration no longer works.
	var sessionCookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == sessionCookieName && c.Value != "" {
			sessionCookie = c
		}
	}
	if sessionCookie == nil {
		t.Fatal("verify link did not set a session cookie")
	}
	if sessionCookie.MaxAge != int(SessionTTL.Seconds()) || !sessionCookie.HttpOnly {
		t.Fatalf("verify session cookie flags: maxage=%d httponly=%v", sessionCookie.MaxAge, sessionCookie.HttpOnly)
	}
	assertOnlySession(t, acct, accountID, oldCookie, sessionCookie)
}

func assertOnlySession(t *testing.T, acct AccountHandler, accountID string, oldCookie, newCookie *http.Cookie) {
	t.Helper()
	var oldCount, newCount int
	if err := acct.DB.QueryRow(`SELECT COUNT(*) FROM sessions WHERE account_id = ? AND token_hash = ?`,
		accountID, security.HashToken(oldCookie.Value)).Scan(&oldCount); err != nil {
		t.Fatal(err)
	}
	if oldCount != 0 {
		t.Fatal("pre-verification session survived verification")
	}
	if err := acct.DB.QueryRow(`SELECT COUNT(*) FROM sessions WHERE account_id = ? AND token_hash = ?`,
		accountID, security.HashToken(newCookie.Value)).Scan(&newCount); err != nil {
		t.Fatal(err)
	}
	if newCount != 1 {
		t.Fatalf("new verification session rows = %d, want 1", newCount)
	}
	var total int
	if err := acct.DB.QueryRow(`SELECT COUNT(*) FROM sessions WHERE account_id = ?`, accountID).Scan(&total); err != nil {
		t.Fatal(err)
	}
	if total != 1 {
		t.Fatalf("sessions after verification = %d, want 1", total)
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

func TestUpdateEmailRevokesOldSignInLinks(t *testing.T) {
	prev := runInBackground
	runInBackground = func(f func()) { f() }
	t.Cleanup(func() { runInBackground = prev })
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	acct.Mail = &mail.Recording{}
	cookie := registerAccount(t, acct, "old@example.com")
	var id string
	if err := d.DB.QueryRow(`SELECT id FROM accounts WHERE email = 'old@example.com'`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	clearEmailCooldown(t, acct)
	oldSignIn, err := acct.createEmailToken(t.Context(), id, emailPurposeSignIn, "")
	if err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodPost, "/account/email",
		bytes.NewBufferString(`{"email":"new@example.com"}`))
	req.AddCookie(cookie)
	rec := withAccount(acct, acct.UpdateEmail, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("update email %d %s", rec.Code, rec.Body.String())
	}
	var signInTokens int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM email_tokens WHERE account_id = ? AND purpose = ?`,
		id, emailPurposeSignIn).Scan(&signInTokens); err != nil || signInTokens != 0 {
		t.Fatalf("stale sign-in tokens after email change = %d, err %v", signInTokens, err)
	}
	verifyReq := httptest.NewRequest(http.MethodPost, "/account/verify-email",
		strings.NewReader(`{"token":"`+oldSignIn+`"}`))
	verifyRec := httptest.NewRecorder()
	acct.VerifyEmail(verifyRec, verifyReq)
	if verifyRec.Code != http.StatusBadRequest {
		t.Fatalf("old sign-in token after email change %d %s", verifyRec.Code, verifyRec.Body.String())
	}
	var verified int
	_ = d.DB.QueryRow(`SELECT email_verified FROM accounts WHERE id = ?`, id).Scan(&verified)
	if verified != 0 {
		t.Fatal("stale sign-in token verified the account")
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

func TestRegisterIsIndistinguishableForNewAndExistingAddresses(t *testing.T) {
	prev := runInBackground
	runInBackground = func(f func()) { f() }
	t.Cleanup(func() { runInBackground = prev })
	d := testDeps(t)
	recMail := &mail.Recording{}
	acct := AccountHandler{Deps: d}
	acct.Mail = recMail

	call := func(address string) (*httptest.ResponseRecorder, []*http.Cookie) {
		req := httptest.NewRequest(http.MethodPost, "/account/register",
			strings.NewReader(`{"email":"`+address+`"}`))
		rec := httptest.NewRecorder()
		acct.Register(rec, req)
		return rec, rec.Result().Cookies()
	}
	newRec, newCookies := call("fresh@b.co")
	existingRec, existingCookies := call("fresh@b.co")
	if newRec.Code != http.StatusCreated || existingRec.Code != http.StatusCreated {
		t.Fatalf("statuses new=%d existing=%d", newRec.Code, existingRec.Code)
	}
	if newRec.Body.String() != existingRec.Body.String() {
		t.Fatalf("responses differ: new=%s existing=%s", newRec.Body.String(), existingRec.Body.String())
	}
	for _, c := range append(newCookies, existingCookies...) {
		if c.Name == sessionCookieName {
			t.Fatalf("registration set a session cookie: %+v", c)
		}
	}
	if len(recMail.HTMLSends) != 1 || recMail.HTMLSends[0][1] != "Verify your email for Luna Connect" {
		t.Fatalf("first registration mail: %+v", recMail.HTMLSends)
	}
	clearEmailCooldown(t, acct)
	if _, _ = call("fresh@b.co"); len(recMail.HTMLSends) != 2 || recMail.HTMLSends[1][1] != "Sign in to Luna Connect" {
		t.Fatalf("existing-address registration mail: %+v", recMail.HTMLSends)
	}
	var verified int
	_ = d.DB.QueryRow(`SELECT COUNT(*) FROM accounts WHERE email = 'fresh@b.co' AND email_verified = 0`).Scan(&verified)
	if verified != 1 {
		t.Fatal("existing-address registration created or verified another account")
	}
}

func TestSignInRequestEmailsLinkOnlyForExistingAccounts(t *testing.T) {
	d := testDeps(t)
	prev := runInBackground
	runInBackground = func(f func()) { f() }
	t.Cleanup(func() { runInBackground = prev })
	recMail := &mail.Recording{}
	acct := AccountHandler{Deps: d}
	acct.Mail = recMail
	_ = registerAccount(t, acct, "signin@b.co")
	var id string
	_ = d.DB.QueryRow(`SELECT id FROM accounts WHERE email = 'signin@b.co'`).Scan(&id)
	recMail.HTMLSends = nil
	recMail.Sends = nil
	clearEmailCooldown(t, acct)

	// An unknown address gets the same answer and no mail.
	req := httptest.NewRequest(http.MethodPost, "/account/login", strings.NewReader(`{"email":"nobody@b.co"}`))
	rec := httptest.NewRecorder()
	acct.Login(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("unknown sign-in request %d %s", rec.Code, rec.Body.String())
	}
	if len(recMail.HTMLSends) != 0 {
		t.Fatalf("unknown address got mail: %+v", recMail.HTMLSends)
	}

	req = httptest.NewRequest(http.MethodPost, "/account/login", strings.NewReader(`{"email":"signin@b.co","source":"onboarding"}`))
	rec = httptest.NewRecorder()
	acct.Login(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("sign-in request %d %s", rec.Code, rec.Body.String())
	}
	if len(recMail.HTMLSends) != 1 {
		t.Fatalf("sign-in mails %d, want 1", len(recMail.HTMLSends))
	}
	if recMail.HTMLSends[0][1] != "Sign in to Luna Connect" {
		t.Fatalf("sign-in subject %q", recMail.HTMLSends[0][1])
	}
	html := recMail.HTMLSends[0][2]
	if !strings.Contains(html, "/verify-email?from=onboarding#token=") {
		t.Fatalf("sign-in mail link: %s", html)
	}
	var purpose string
	var expiresAt int64
	if err := d.DB.QueryRow(`SELECT purpose, expires_at FROM email_tokens WHERE account_id = ?`, id).
		Scan(&purpose, &expiresAt); err != nil {
		t.Fatal(err)
	}
	if purpose != emailPurposeSignIn {
		t.Fatalf("purpose %q, want sign_in", purpose)
	}
	if remaining := time.Until(time.Unix(expiresAt, 0)); remaining < 13*time.Minute || remaining > 16*time.Minute {
		t.Fatalf("sign-in expiry in %v, want about 15 minutes", remaining)
	}
	// The stated source does not allow arbitrary redirects; only onboarding is carried.
	req = httptest.NewRequest(http.MethodPost, "/account/login", strings.NewReader(`{"email":"signin@b.co","source":"https://evil.example"}`))
	rec = httptest.NewRecorder()
	acct.Login(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("second sign-in request %d %s", rec.Code, rec.Body.String())
	}
	if len(recMail.HTMLSends) != 1 {
		t.Fatalf("per-account cooldown did not hold: %d sends", len(recMail.HTMLSends))
	}
}

func TestLoginFailsClosedWhenMailIsNotConfigured(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	if _, err := d.DB.Exec(`INSERT INTO accounts (id, email, email_verified, created_at) VALUES ('acct_mail', 'known@b.co', 1, ?)`, time.Now().Unix()); err != nil {
		t.Fatal(err)
	}
	for _, address := range []string{"known@b.co", "unknown@b.co"} {
		req := httptest.NewRequest(http.MethodPost, "/account/login", strings.NewReader(`{"email":"`+address+`"}`))
		rec := httptest.NewRecorder()
		acct.Login(rec, req)
		if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "Email is not set up") {
			t.Fatalf("%s without mail: %d %s", address, rec.Code, rec.Body.String())
		}
	}
	var n int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM email_tokens`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("tokens created without mail = %d, err %v", n, err)
	}
}

func TestLoginRejectsInvalidEmail(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	req := httptest.NewRequest(http.MethodPost, "/account/login", strings.NewReader(`{"email":"not-an-email"}`))
	rec := httptest.NewRecorder()
	acct.Login(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid email login %d %s", rec.Code, rec.Body.String())
	}
}

func TestSignInLinkSpendsTokenAndSignsIn(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	acct.Mail = &mail.Recording{}
	cookie := registerAccount(t, acct, "link@b.co")
	verifyEmailFor(t, acct, "link@b.co")
	var id string
	_ = d.DB.QueryRow(`SELECT id FROM accounts WHERE email = 'link@b.co'`).Scan(&id)
	_ = cookie
	clearEmailCooldown(t, acct)

	token, err := acct.createEmailToken(t.Context(), id, emailPurposeSignIn, "")
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/account/verify-email", strings.NewReader(`{"token":"`+token+`"}`))
	rec := httptest.NewRecorder()
	acct.VerifyEmail(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("sign-in confirm %d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Purpose       string `json:"purpose"`
		EmailVerified bool   `json:"email_verified"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.Purpose != emailPurposeSignIn || !out.EmailVerified {
		t.Fatalf("sign-in answer %+v", out)
	}
	var sessionCookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == sessionCookieName && c.Value != "" {
			sessionCookie = c
		}
	}
	if sessionCookie == nil {
		t.Fatal("sign-in link did not set a session cookie")
	}
	var sessions int
	_ = d.DB.QueryRow(`SELECT COUNT(*) FROM sessions WHERE account_id = ? AND token_hash = ?`,
		id, security.HashToken(sessionCookie.Value)).Scan(&sessions)
	if sessions != 1 {
		t.Fatalf("sign-in session rows = %d, want 1", sessions)
	}
	// The token is spent.
	req = httptest.NewRequest(http.MethodPost, "/account/verify-email", strings.NewReader(`{"token":"`+token+`"}`))
	rec = httptest.NewRecorder()
	acct.VerifyEmail(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("reused sign-in token %d %s", rec.Code, rec.Body.String())
	}
}

func TestSignInLinkVerifiesAnUnverifiedAccount(t *testing.T) {
	d := testDeps(t)
	acct := AccountHandler{Deps: d}
	acct.Mail = &mail.Recording{}
	oldCookie := registerAccount(t, acct, "unverified@b.co")
	var id string
	_ = d.DB.QueryRow(`SELECT id FROM accounts WHERE email = 'unverified@b.co'`).Scan(&id)
	clearEmailCooldown(t, acct)
	token, err := acct.createEmailToken(t.Context(), id, emailPurposeSignIn, "")
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/account/verify-email", strings.NewReader(`{"token":"`+token+`"}`))
	rec := httptest.NewRecorder()
	acct.VerifyEmail(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("sign-in confirm %d %s", rec.Code, rec.Body.String())
	}
	var verified int
	_ = d.DB.QueryRow(`SELECT email_verified FROM accounts WHERE id = ?`, id).Scan(&verified)
	if verified != 1 {
		t.Fatalf("email_verified = %d, want 1", verified)
	}
	var sessionCookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == sessionCookieName && c.Value != "" {
			sessionCookie = c
		}
	}
	if sessionCookie == nil {
		t.Fatal("sign-in link did not set a session cookie")
	}
	assertOnlySession(t, acct, id, oldCookie, sessionCookie)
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

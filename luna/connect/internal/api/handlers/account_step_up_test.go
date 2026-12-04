package handlers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/mail"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
)

const stepUpPassword = "hunter22hunter1"

// stepUpAccount creates a verified account and a signed-in session without
// sending the registration email, so the step-up recording has no background writer.
func stepUpAccount(t *testing.T, d Deps, email string) (AccountHandler, string, *http.Cookie) {
	t.Helper()
	h := AccountHandler{Deps: d}
	rec := &mail.Recording{}
	h.Mail = rec
	hash, err := bcrypt.GenerateFromPassword([]byte(stepUpPassword), bcrypt.DefaultCost)
	if err != nil {
		t.Fatal(err)
	}
	id := security.NewID("acct")
	if _, err := d.DB.Exec(`INSERT INTO accounts (id, email, password_hash, email_verified, created_at)
VALUES (?, ?, ?, 1, ?)`, id, email, string(hash), time.Now().Unix()); err != nil {
		t.Fatal(err)
	}
	token := security.RandomHex(24)
	if _, err := d.DB.Exec(`INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)`,
		security.HashToken(token), id, time.Now().Add(time.Hour).Unix()); err != nil {
		t.Fatal(err)
	}
	return h, id, &http.Cookie{Name: sessionCookieName, Value: token}
}

func stepUpStatus(t *testing.T, h AccountHandler, cookie *http.Cookie) map[string]any {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/account/step-up", nil)
	req.AddCookie(cookie)
	rec := withAccount(h, h.StepUpStatus, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestStepUpStartsWithPasswordAndEmailsASessionLink(t *testing.T) {
	d := testDeps(t)
	h, accountID, cookie := stepUpAccount(t, d, "step@example.com")

	if got := stepUpStatus(t, h, cookie); got["stepped_up"] != false {
		t.Fatalf("fresh session stepped_up = %v, want false", got["stepped_up"])
	}

	req := httptest.NewRequest(http.MethodPost, "/account/step-up", strings.NewReader(`{"password":"wrong-password"}`))
	req.AddCookie(cookie)
	rec := withAccount(h, h.StepUpStart, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("wrong password status %d: %s", rec.Code, rec.Body.String())
	}
	var n int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM email_tokens WHERE account_id = ? AND purpose = ?`,
		accountID, emailPurposeStepUp).Scan(&n); err != nil || n != 0 {
		t.Fatalf("step-up tokens after a wrong password = %d, err %v", n, err)
	}
	if sends := h.Mail.(*mail.Recording).HTMLSends; len(sends) != 0 {
		t.Fatalf("a wrong password sent mail: %+v", sends)
	}

	req = httptest.NewRequest(http.MethodPost, "/account/step-up", strings.NewReader(`{"password":"`+stepUpPassword+`"}`))
	req.AddCookie(cookie)
	rec = withAccount(h, h.StepUpStart, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("start status %d: %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Sent  bool   `json:"sent"`
		Email string `json:"email"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if !out.Sent || out.Email != "s***@example.com" {
		t.Fatalf("start answer %+v", out)
	}

	var purpose, sessionHash string
	var expiresAt int64
	if err := d.DB.QueryRow(`SELECT purpose, session_hash, expires_at FROM email_tokens WHERE account_id = ?`,
		accountID).Scan(&purpose, &sessionHash, &expiresAt); err != nil {
		t.Fatal(err)
	}
	if purpose != emailPurposeStepUp {
		t.Fatalf("purpose %q, want step_up", purpose)
	}
	if sessionHash != security.HashToken(cookie.Value) {
		t.Fatal("step-up token is not bound to the session that asked for it")
	}
	if remaining := time.Until(time.Unix(expiresAt, 0)); remaining < 8*time.Minute || remaining > 11*time.Minute {
		t.Fatalf("expiry in %v, want about 10 minutes", remaining)
	}
	sends := h.Mail.(*mail.Recording).HTMLSends
	if len(sends) != 1 || sends[0][1] != "Confirm it's you for Luna Connect" {
		t.Fatalf("mail sends %+v", sends)
	}
	if !strings.Contains(sends[0][2], "/verify-email#token=") {
		t.Fatalf("step-up mail does not put the token in the fragment: %s", sends[0][2])
	}
}

func TestStepUpConfirmIsSingleUseAndBoundToTheBrowser(t *testing.T) {
	d := testDeps(t)
	h, accountID, cookie := stepUpAccount(t, d, "step@example.com")

	other := security.RandomHex(24)
	if _, err := d.DB.Exec(`INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)`,
		security.HashToken(other), accountID, time.Now().Add(time.Hour).Unix()); err != nil {
		t.Fatal(err)
	}
	wrongCookie := &http.Cookie{Name: sessionCookieName, Value: other}

	token, err := h.createEmailToken(t.Context(), accountID, emailPurposeStepUp, security.HashToken(cookie.Value))
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/account/verify-email", strings.NewReader(`{"token":"`+token+`"}`))
	req.AddCookie(wrongCookie)
	rec := httptest.NewRecorder()
	h.VerifyEmail(rec, req)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), stepUpWrongBrowser) {
		t.Fatalf("wrong browser status %d body %s", rec.Code, rec.Body.String())
	}
	if got := stepUpStatus(t, h, cookie); got["stepped_up"] != false {
		t.Fatalf("wrong browser confirmed the original session: %+v", got)
	}
	// The wrong browser did not spend the token; the requesting browser can still use it.
	req = httptest.NewRequest(http.MethodPost, "/account/verify-email", strings.NewReader(`{"token":"`+token+`"}`))
	req.AddCookie(cookie)
	rec = httptest.NewRecorder()
	h.VerifyEmail(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("same browser status %d: %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Purpose string `json:"purpose"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if out.Purpose != emailPurposeStepUp {
		t.Fatalf("purpose = %q, want step_up", out.Purpose)
	}
	if got := stepUpStatus(t, h, cookie); got["stepped_up"] != true {
		t.Fatalf("after confirm stepped_up = %v, want true", got["stepped_up"])
	}

	// The token is single use.
	req = httptest.NewRequest(http.MethodPost, "/account/verify-email", strings.NewReader(`{"token":"`+token+`"}`))
	req.AddCookie(cookie)
	rec = httptest.NewRecorder()
	h.VerifyEmail(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("replayed token status %d, want 400", rec.Code)
	}
}

func TestRequireStepUpBlocksRecordsUntilConfirmed(t *testing.T) {
	d := testDeps(t)
	h, _, cookie := stepUpAccount(t, d, "gate@example.com")
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})

	req := httptest.NewRequest(http.MethodGet, "/cloud/lunas/home/records/keys", nil)
	req.AddCookie(cookie)
	gated := func(w http.ResponseWriter, r *http.Request) { h.RequireStepUp(next).ServeHTTP(w, r) }
	rec := withAccount(h, gated, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), stepUpRequiredMessage) {
		t.Fatalf("before step-up status %d body %s", rec.Code, rec.Body.String())
	}

	if _, err := d.DB.Exec(`UPDATE sessions SET stepped_up_at = ? WHERE token_hash = ?`,
		time.Now().Unix(), security.HashToken(cookie.Value)); err != nil {
		t.Fatal(err)
	}
	req = httptest.NewRequest(http.MethodGet, "/cloud/lunas/home/records/keys", nil)
	req.AddCookie(cookie)
	rec = withAccount(h, gated, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("after step-up status %d: %s", rec.Code, rec.Body.String())
	}

	// The window is thirty minutes; older is refused again.
	if _, err := d.DB.Exec(`UPDATE sessions SET stepped_up_at = ? WHERE token_hash = ?`,
		time.Now().Add(-StepUpTTL-time.Minute).Unix(), security.HashToken(cookie.Value)); err != nil {
		t.Fatal(err)
	}
	req = httptest.NewRequest(http.MethodGet, "/cloud/lunas/home/records/keys", nil)
	req.AddCookie(cookie)
	rec = withAccount(h, gated, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expired step-up status %d, want 403", rec.Code)
	}
}

func TestEmailTokensKeepVerificationAndStepUpSeparate(t *testing.T) {
	d := testDeps(t)
	h, accountID, cookie := stepUpAccount(t, d, "both@example.com")

	verify, err := h.createEmailToken(t.Context(), accountID, emailPurposeVerify, "")
	if err != nil {
		t.Fatal(err)
	}
	step, err := h.createEmailToken(t.Context(), accountID, emailPurposeStepUp, security.HashToken(cookie.Value))
	if err != nil {
		t.Fatal(err)
	}
	if verify == step {
		t.Fatal("purposes reused the same token")
	}
	var n int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM email_tokens WHERE account_id = ?`, accountID).Scan(&n); err != nil || n != 2 {
		t.Fatalf("tokens = %d, err %v; want one per purpose", n, err)
	}
	req := httptest.NewRequest(http.MethodPost, "/account/verify-email", strings.NewReader(`{"token":"`+verify+`"}`))
	rec := httptest.NewRecorder()
	h.VerifyEmail(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("verification token status %d: %s", rec.Code, rec.Body.String())
	}
	req = httptest.NewRequest(http.MethodPost, "/account/verify-email", strings.NewReader(`{"token":"`+step+`"}`))
	req.AddCookie(cookie)
	rec = httptest.NewRecorder()
	h.VerifyEmail(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("step-up token status %d: %s", rec.Code, rec.Body.String())
	}
}

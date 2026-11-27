package auth

import (
	"crypto/sha1" // #nosec G401 -- HIBP range API is SHA-1 based
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"gt.plainskill.net/LibreLoom/Sol/internal/api/handlers/shared"
)

func checkPassword(t *testing.T, body string) (int, map[string]string) {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/password-check", strings.NewReader(body))
	rec := httptest.NewRecorder()
	PasswordCheck(rec, req)
	var out map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func stubBreachService(t *testing.T, listed string) {
	t.Helper()
	sum := sha1.Sum([]byte(listed)) // #nosec G401
	suffix := strings.ToUpper(hex.EncodeToString(sum[:]))[5:]
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(suffix + ":42\r\n0000000000000000000000000000000000A:1\r\n"))
	}))
	t.Cleanup(srv.Close)
	shared.SetHIBPRangeURL(srv.URL + "/range/")
	t.Cleanup(func() { shared.SetHIBPRangeURL(shared.DefaultHIBPRangeURL) })
}

func TestPasswordCheckSaysBreachedForAListedPassword(t *testing.T) {
	stubBreachService(t, "hunter22hunter1")
	code, out := checkPassword(t, `{"password":"hunter22hunter1"}`)
	if code != http.StatusOK || out["status"] != "breached" || out["message"] == "" {
		t.Fatalf("got %d %v, want 200 breached with a message", code, out)
	}
}

func TestPasswordCheckSaysCleanForAnUnlistedPassword(t *testing.T) {
	stubBreachService(t, "hunter22hunter1")
	code, out := checkPassword(t, `{"password":"a-different-pass-9"}`)
	if code != http.StatusOK || out["status"] != "clean" {
		t.Fatalf("got %d %v, want 200 clean", code, out)
	}
}

func TestPasswordCheckSaysUnavailableWhenTheServiceIsDown(t *testing.T) {
	shared.SetHIBPRangeURL("http://127.0.0.1:1/range/")
	t.Cleanup(func() { shared.SetHIBPRangeURL(shared.DefaultHIBPRangeURL) })
	code, out := checkPassword(t, `{"password":"hunter22hunter1"}`)
	if code != http.StatusOK || out["status"] != "unavailable" {
		t.Fatalf("got %d %v, want 200 unavailable", code, out)
	}
}

func TestPasswordCheckRejectsAnEmptyPassword(t *testing.T) {
	code, _ := checkPassword(t, `{"password":""}`)
	if code != http.StatusBadRequest {
		t.Fatalf("got %d, want 400", code)
	}
}

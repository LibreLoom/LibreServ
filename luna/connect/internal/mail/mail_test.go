package mail

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/config"
)

func TestResolveDefaults(t *testing.T) {
	orig := config.C.Mail
	t.Cleanup(func() { config.C.Mail = orig })
	config.C.Mail = config.MailConfig{}

	c := New(nil)
	apiKey, from := c.resolve()
	if apiKey != "" {
		t.Fatalf("apiKey = %q, want empty", apiKey)
	}
	if !strings.Contains(from, "Luna Connect") || !strings.Contains(from, "mail.libreloom.org") {
		t.Fatalf("from = %q", from)
	}
}

func TestSendWithoutProvider(t *testing.T) {
	orig := config.C.Mail
	t.Cleanup(func() { config.C.Mail = orig })
	config.C.Mail = config.MailConfig{}

	var nilClient *Client
	if err := nilClient.Send("a@b.com", "hi", "body"); err != nil {
		t.Fatalf("nil client: %v", err)
	}
	c := New(nil)
	if err := c.Send("", "hi", "body"); err != nil {
		t.Fatalf("empty to: %v", err)
	}
	// Billing notices stay best-effort: no provider means log and skip.
	if err := c.Send("a@b.com", "hi", "body"); err != nil {
		t.Fatalf("text mail should skip without a provider: %v", err)
	}
	// Verification links must not pretend they were sent.
	if err := c.SendHTML("a@b.com", "hi", "<p>hi</p>", ""); !errors.Is(err, ErrNotConfigured) {
		t.Fatalf("SendHTML error = %v, want ErrNotConfigured", err)
	}
}

func TestSendOKAndHTTPError(t *testing.T) {
	var sawAuth, sawPath, sawBody string
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawAuth = r.Header.Get("Authorization")
		sawPath = r.URL.Path
		body, _ := io.ReadAll(r.Body)
		sawBody = string(body)
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(`{"id":"email_test","status":"queued"}`))
	}))
	t.Cleanup(okSrv.Close)

	c := &Client{APIKey: "nm_test", From: "from@x", BaseURL: okSrv.URL, HTTP: okSrv.Client()}
	if err := c.Send("to@x", "subj", "hello"); err != nil {
		t.Fatalf("Send OK: %v", err)
	}
	if sawAuth != "Bearer nm_test" {
		t.Fatalf("auth = %q", sawAuth)
	}
	if sawPath != "/v1/emails/send" {
		t.Fatalf("path = %q, want /v1/emails/send", sawPath)
	}
	for _, want := range []string{`"kind":"transactional"`, `"text":"hello"`, `"from":"from@x"`} {
		if !strings.Contains(sawBody, want) {
			t.Fatalf("body %s missing %s", sawBody, want)
		}
	}

	rejectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(`{"error":{"code":"CONTENT_REJECTED_SPAM","message":"rejected","requestId":"req_1","retryable":false}}`))
	}))
	t.Cleanup(rejectSrv.Close)
	c.BaseURL = rejectSrv.URL
	c.HTTP = rejectSrv.Client()
	err := c.Send("to@x", "subj", "hello")
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("error = %v, want *APIError", err)
	}
	if apiErr.Code != "CONTENT_REJECTED_SPAM" || apiErr.RequestID != "req_1" || apiErr.Retryable {
		t.Fatalf("APIError = %+v", apiErr)
	}

	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"code":"CONTENT_SCREEN_UNAVAILABLE","message":"later","requestId":"req_2","retryable":true}}`))
	}))
	t.Cleanup(failSrv.Close)
	c.BaseURL = failSrv.URL
	c.HTTP = failSrv.Client()
	err = c.Send("to@x", "subj", "hello")
	if !errors.As(err, &apiErr) || !apiErr.Retryable {
		t.Fatalf("503 should be retryable, got %v", err)
	}
}

func TestSendHTMLBody(t *testing.T) {
	var sawBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		sawBody = string(body)
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(`{"id":"email_test","status":"queued"}`))
	}))
	t.Cleanup(srv.Close)

	c := &Client{APIKey: "nm_test", From: "from@x", BaseURL: srv.URL, HTTP: srv.Client()}
	if err := c.SendHTML("to@x", "subj", "<p>hi</p>", ""); err != nil {
		t.Fatalf("SendHTML: %v", err)
	}
	var sent sendRequest
	if err := json.Unmarshal([]byte(sawBody), &sent); err != nil {
		t.Fatalf("decode body %s: %v", sawBody, err)
	}
	if sent.HTML != "<p>hi</p>" {
		t.Fatalf("html = %q, want %q", sent.HTML, "<p>hi</p>")
	}
	if sent.Text != "" || strings.Contains(sawBody, `"text"`) {
		t.Fatalf("body should omit empty text: %s", sawBody)
	}
}

func TestRecordingSend(t *testing.T) {
	r := &Recording{}
	if err := r.Send("a@b.com", "s", "t"); err != nil {
		t.Fatal(err)
	}
	if len(r.Sends) != 1 || r.Sends[0][0] != "a@b.com" {
		t.Fatalf("Sends = %#v", r.Sends)
	}
	if err := r.SendHTML("a@b.com", "s", "<p>t</p>", "t"); err != nil {
		t.Fatal(err)
	}
	if len(r.HTMLSends) != 1 || r.HTMLSends[0][0] != "a@b.com" {
		t.Fatalf("HTMLSends = %#v", r.HTMLSends)
	}
}

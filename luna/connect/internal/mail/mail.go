package mail

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/config"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/providers"
)

// DefaultBaseURL is the hosted Nightmail API. mail.base_url (yaml/env)
// overrides it, so pointing at a self-hosted Nightmail later is a config
// change, not a code change.
const DefaultBaseURL = "https://nightmail.dev"

// DefaultFrom is used when neither Admin -> Connections nor mail.from set a
// From address. mail.libreloom.org is the one sending domain LibreLoom verified
// in Nightmail; keep it in sync with the default in config.setDefaults.
const DefaultFrom = "Luna Connect <noreply@mail.libreloom.org>"

// ErrNotConfigured means no email provider is enabled in Admin -> Connections
// and no API key is set in yaml/env, so a retry cannot help.
var ErrNotConfigured = errors.New("email provider not configured")

// errMailHTTPRedirect refuses HTTP redirects. The mail client carries an API
// key; following a 302 can send credentials or land on an unexpected host.
var errMailHTTPRedirect = fmt.Errorf("mail HTTP client does not follow redirects")

func defaultHTTPClient() *http.Client {
	return &http.Client{
		Timeout: 15 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return errMailHTTPRedirect
		},
	}
}

// Sender is server-only transactional mail: verification links and billing
// notices. The web app never talks to Nightmail.
type Sender interface {
	// Send delivers a plain-text message. When no provider is configured it
	// logs and returns nil: billing warnings are best-effort.
	Send(to, subject, text string) error
	// SendHTML delivers an HTML message (text part optional). When no
	// provider is configured it returns ErrNotConfigured: a verification
	// email must never be reported as sent when it was not.
	SendHTML(to, subject, html, text string) error
}

// Client sends Luna Connect's own mail through Nightmail's
// POST /v1/emails/send. The API key and From address come from the enabled
// smtp provider in Admin -> Connections, falling back to mail.* in yaml/env.
type Client struct {
	// DB is read on every send, so an Admin -> Connections change applies
	// without a restart. Nil: yaml/env only.
	DB *database.DB
	// APIKey and From override the provider row and yaml (tests, forced setups).
	APIKey string
	From   string
	// BaseURL is the Nightmail API origin. Empty falls back to config and
	// then DefaultBaseURL. The client appends /v1/emails/send.
	BaseURL string
	HTTP    *http.Client
}

// New returns the site mail client for this database.
func New(db *database.DB) *Client {
	return &Client{
		DB:      db,
		BaseURL: strings.TrimSpace(config.C.Mail.BaseURL),
		HTTP:    defaultHTTPClient(),
	}
}

// Configured reports whether this client has a sending key, so callers can
// fail closed before accepting a mail-dependent action when mail is not set up.
func (c *Client) Configured() bool {
	if c == nil {
		return false
	}
	apiKey, _ := c.resolve()
	return strings.TrimSpace(apiKey) != ""
}

func (c *Client) Send(to, subject, text string) error {
	return c.deliver(to, subject, "", text, false)
}

func (c *Client) SendHTML(to, subject, html, text string) error {
	return c.deliver(to, subject, html, text, true)
}

// sendRequest is the Nightmail send body. One recipient per request keeps
// recipients private from each other.
type sendRequest struct {
	From    string   `json:"from"`
	To      []string `json:"to"`
	Subject string   `json:"subject"`
	HTML    string   `json:"html,omitempty"`
	Text    string   `json:"text,omitempty"`
	// Kind transactional keeps Nightmail's marketing footer and one-click
	// unsubscribe headers out of our notices.
	Kind string `json:"kind"`
}

// deliver sends one message. required marks paths that must not silently skip
// when no provider is configured.
func (c *Client) deliver(to, subject, html, text string, required bool) error {
	if c == nil {
		return nil
	}
	to = strings.TrimSpace(to)
	if to == "" {
		return nil
	}
	apiKey, from := c.resolve()
	if apiKey == "" {
		if required {
			return ErrNotConfigured
		}
		domain := ""
		if at := strings.LastIndex(to, "@"); at >= 0 {
			domain = to[at+1:]
		}
		slog.Info("luna connect mail skipped: no email provider configured", "to_domain", domain)
		return nil
	}

	base := strings.TrimRight(strings.TrimSpace(c.BaseURL), "/")
	if base == "" {
		base = strings.TrimRight(strings.TrimSpace(config.C.Mail.BaseURL), "/")
	}
	if base == "" {
		base = DefaultBaseURL
	}

	body, err := json.Marshal(sendRequest{
		From:    from,
		To:      []string{to},
		Subject: subject,
		HTML:    html,
		Text:    text,
		Kind:    "transactional",
	})
	if err != nil {
		return fmt.Errorf("nightmail: encode request: %w", err)
	}
	for attempt := 0; attempt < 2; attempt++ {
		req, err := http.NewRequest(http.MethodPost, base+"/v1/emails/send", bytes.NewReader(body))
		if err != nil {
			return fmt.Errorf("nightmail: create request: %w", err)
		}
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		// Nightmail asks direct HTTP callers to identify with an application
		// User-Agent instead of a default script one.
		req.Header.Set("User-Agent", "LibreLoom-LunaConnect/1.0 (+https://connect.luna.libreloom.org)")

		res, err := c.HTTP.Do(req)
		if err != nil {
			return fmt.Errorf("nightmail: request failed: %w", err)
		}
		raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
		res.Body.Close()
		// 202 means queued, not delivered; that is success for our purposes.
		if res.StatusCode < 300 {
			return nil
		}
		apiErr := apiError(res.StatusCode, raw)
		var typed *APIError
		if attempt == 0 && errors.As(apiErr, &typed) && typed.Retryable {
			// One short retry covers a burst 429 or a transient 5xx. A request
			// that already reached Nightmail is still safe: the same recipient
			// and subject make a duplicate harmless.
			time.Sleep(300 * time.Millisecond)
			continue
		}
		return apiErr
	}
	return nil
}

// APIError is a Nightmail error response. Retryable marks failures a caller
// may try again (429, 5xx, or Nightmail's own retryable flag).
type APIError struct {
	StatusCode int
	Code       string
	Message    string
	RequestID  string
	Retryable  bool
}

func (e *APIError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("nightmail: %s: %s (status %d, request %s)", e.Code, e.Message, e.StatusCode, e.RequestID)
	}
	msg := e.Message
	if len(msg) > 200 {
		msg = msg[:200]
	}
	return fmt.Sprintf("nightmail: status %d: %s", e.StatusCode, msg)
}

// apiError turns a failing response body into an APIError. Nightmail errors
// are {"error":{"code","message","requestId","retryable"}}; anything else is
// kept as the raw body.
func apiError(status int, raw []byte) error {
	var body struct {
		Error struct {
			Code      string `json:"code"`
			Message   string `json:"message"`
			RequestID string `json:"requestId"`
			Retryable bool   `json:"retryable"`
		} `json:"error"`
	}
	_ = json.Unmarshal(raw, &body)
	if body.Error.Code == "" && body.Error.Message == "" {
		body.Error.Message = string(raw)
	}
	return &APIError{
		StatusCode: status,
		Code:       body.Error.Code,
		Message:    body.Error.Message,
		RequestID:  body.Error.RequestID,
		Retryable:  body.Error.Retryable || status == http.StatusTooManyRequests || status >= 500,
	}
}

// resolve returns the sending key and From address: explicit fields first,
// then the enabled smtp provider (Admin -> Connections), then mail.* in
// yaml/env, then DefaultFrom.
func (c *Client) resolve() (apiKey, from string) {
	apiKey = strings.TrimSpace(c.APIKey)
	from = strings.TrimSpace(c.From)
	if c.DB != nil {
		if prov, err := providers.NewService(c.DB).FindEnabled("smtp"); err == nil && prov != nil {
			if apiKey == "" {
				apiKey = strings.TrimSpace(prov.Credential("api_key", ""))
			}
			if from == "" {
				from = strings.TrimSpace(prov.Setting("from_email", ""))
			}
		}
	}
	if apiKey == "" {
		apiKey = strings.TrimSpace(config.C.Mail.NightmailAPIKey)
	}
	if from == "" {
		from = strings.TrimSpace(config.C.Mail.From)
	}
	if from == "" {
		from = DefaultFrom
	}
	return apiKey, from
}

// Recording is a test double.
type Recording struct {
	Sends     [][3]string // Send: to, subject, text
	HTMLSends [][4]string // SendHTML: to, subject, html, text
}

func (r *Recording) Send(to, subject, text string) error {
	r.Sends = append(r.Sends, [3]string{to, subject, text})
	return nil
}

func (r *Recording) SendHTML(to, subject, html, text string) error {
	r.HTMLSends = append(r.HTMLSends, [4]string{to, subject, html, text})
	return nil
}

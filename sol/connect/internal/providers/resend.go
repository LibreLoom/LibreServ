package providers

import (
	"fmt"
	"net/http"
)

// ResendSMTP holds the values a device needs to send mail through Resend.
type ResendSMTP struct {
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Username string `json:"username"`
	Password string `json:"password"`
}

// ResendClient talks to the Resend API.
//
// Sol Connect deliberately still sends device mail through Resend. Luna
// Connect's site mail moved to Nightmail on 2026-11-30; Sol's relay carries
// customer-written content, so its migration is planned but deferred. Read
// sol/connect/docs/nightmail-migration.md before replacing this client.
type ResendClient struct {
	httpClient *http.Client
	baseURL    string
}

// NewResendClient creates a Resend client with the given HTTP client or a default 15s timeout client.
func NewResendClient(httpClient *http.Client) *ResendClient {
	if httpClient == nil {
		httpClient = defaultHTTPClient()
	}
	return &ResendClient{httpClient: httpClient}
}

// NewResendClientWithBaseURL creates a Resend client pointed at a custom base URL.
// Tests use this to route requests to an httptest mock instead of api.resend.com.
func NewResendClientWithBaseURL(httpClient *http.Client, baseURL string) *ResendClient {
	c := NewResendClient(httpClient)
	c.baseURL = baseURL
	return c
}

// resendAPIKeyResponse is the body returned by Resend when creating an API key.
type resendAPIKeyResponse struct {
	ID    string `json:"id"`
	Token string `json:"token"`
	Name  string `json:"name"`
}

// CreateAPIKey creates a new Resend API key with sending access only.
func (c *ResendClient) CreateAPIKey(apiKey, name string) (*ResendSMTP, error) {
	if name == "" {
		name = "sol-device"
	}
	url := c.baseURL
	if url == "" {
		url = "https://api.resend.com/api-keys"
	}
	var resp resendAPIKeyResponse
	if _, err := doJSON(c.httpClient, http.MethodPost, url, map[string]string{
		"Authorization": "Bearer " + apiKey,
	}, map[string]string{
		"name":       name,
		"permission": "sending_access",
	}, &resp); err != nil {
		return nil, fmt.Errorf("could not create Resend API key: %w", err)
	}

	return &ResendSMTP{
		Host:     "smtp.resend.com",
		Port:     587,
		Username: "resend",
		Password: resp.Token,
	}, nil
}

// resendSendResponse is the body returned by Resend when sending an email.
type resendSendResponse struct {
	ID string `json:"id"`
}

// SendEmail sends an email through Resend's REST API. Pass htmlBody or
// textBody (or both); empty ones are omitted from the request. The from
// address should be a verified domain in your Resend account.
func (c *ResendClient) SendEmail(apiKey, from, to, subject, htmlBody, textBody string) error {
	url := c.baseURL
	if url == "" {
		url = "https://api.resend.com/emails"
	}
	body := map[string]string{
		"from":    from,
		"to":      to,
		"subject": subject,
	}
	if htmlBody != "" {
		body["html"] = htmlBody
	}
	if textBody != "" {
		body["text"] = textBody
	}
	var resp resendSendResponse
	_, err := doJSON(c.httpClient, http.MethodPost, url, map[string]string{
		"Authorization": "Bearer " + apiKey,
	}, body, &resp)
	if err != nil {
		return fmt.Errorf("could not send email via Resend: %w", err)
	}
	return nil
}

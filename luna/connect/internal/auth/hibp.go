package auth

import (
	"context"
	"crypto/sha1" //nolint:gosec // SHA-1 is required by the HIBP range API; only a 5-char prefix is transmitted
	"encoding/hex"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"
)

// BreachedPasswordMessage refuses a password found in a known data breach.
const BreachedPasswordMessage = "That password is in known data breaches, so it is not safe. Choose a different password."

// errHIBPRedirect refuses HTTP redirects on the HIBP range client. Following a
// 302 would send the password hash prefix to an unexpected host.
var errHIBPRedirect = fmt.Errorf("hibp client does not follow redirects")

// hibpMaxBody caps how much of a range response is read (1 MiB).
const hibpMaxBody = 1 << 20

// errHIBPBodyTooLarge refuses a range response over hibpMaxBody.
var errHIBPBodyTooLarge = fmt.Errorf("hibp range response is larger than %d bytes", hibpMaxBody)

var hibpHTTPClient = &http.Client{
	Timeout: 5 * time.Second,
	CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
		return errHIBPRedirect
	},
}

var (
	hibpMu       sync.Mutex
	hibpRangeURL = "https://api.pwnedpasswords.com/range/"
)

// SetHIBPRangeURL overrides the HIBP range endpoint (tests only).
func SetHIBPRangeURL(url string) {
	hibpMu.Lock()
	defer hibpMu.Unlock()
	hibpRangeURL = url
}

func currentHIBPRangeURL() string {
	hibpMu.Lock()
	defer hibpMu.Unlock()
	return hibpRangeURL
}

// CheckBreachedPassword reports whether pw appears in known data breaches
// (Have I Been Pwned). It sends only the first 5 hex chars of the SHA-1
// hash to the range API and matches the remainder locally — the full
// password never leaves the server. On any API/network error it returns
// (false, err) so callers can fail open.
func CheckBreachedPassword(pw string) (bool, error) {
	sum := sha1.Sum([]byte(pw)) //nolint:gosec // see import comment
	full := strings.ToUpper(hex.EncodeToString(sum[:]))
	prefix, suffix := full[:5], full[5:]

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, currentHIBPRangeURL()+prefix, nil)
	if err != nil {
		return false, err
	}
	req.Header.Set("User-Agent", "LunaConnect")

	resp, err := hibpHTTPClient.Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return false, fmt.Errorf("hibp range api returned %s", resp.Status)
	}

	// A real range response is tens of KB. Read one byte past the cap so an
	// oversized body is refused (and the check fails open) instead of being
	// buffered whole or matched on a truncated list.
	body, err := io.ReadAll(io.LimitReader(resp.Body, hibpMaxBody+1))
	if err != nil {
		return false, err
	}
	if len(body) > hibpMaxBody {
		return false, errHIBPBodyTooLarge
	}

	for _, line := range strings.Split(string(body), "\n") {
		if strings.HasPrefix(line, suffix+":") {
			return true, nil
		}
	}
	return false, nil
}

// RejectBreachedPassword returns BreachedPasswordMessage when pw appears in
// known data breaches. It fails open on any HIBP API/network error (logs, no
// rejection) so password changes are never blocked by an outage. Returns ""
// when the password is allowed.
func RejectBreachedPassword(pw string) string {
	breached, err := CheckBreachedPassword(pw)
	if err != nil {
		slog.Warn("HIBP breach check skipped", "error", err)
		return ""
	}
	if breached {
		return BreachedPasswordMessage
	}
	return ""
}

// BreachStatus is what the breach list says about a password.
type BreachStatus string

const (
	BreachClean       BreachStatus = "clean"
	BreachBreached    BreachStatus = "breached"
	BreachUnavailable BreachStatus = "unavailable"
)

// CheckPasswordBreach is CheckBreachedPassword with the "nobody answered"
// case named instead of failing open, so a form can say the check did not
// happen. The real save still fails open.
func CheckPasswordBreach(pw string) BreachStatus {
	breached, err := CheckBreachedPassword(pw)
	switch {
	case err != nil:
		slog.Warn("HIBP breach check skipped", "error", err)
		return BreachUnavailable
	case breached:
		return BreachBreached
	default:
		return BreachClean
	}
}

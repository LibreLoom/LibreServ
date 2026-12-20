package handlers

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/mail"
	"net/url"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/auth"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/config"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	lunamail "gt.plainskill.net/LibreLoom/LunaConnect/internal/mail"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
)

// Email tokens have one purpose each. A verification token confirms the address;
// a step-up token confirms the signed-in browser for sensitive backup actions.
const (
	emailPurposeVerify        = "verify_email"
	emailPurposeStepUp        = "step_up"
	emailPurposePasswordReset = "password_reset"

	verifyEmailTTL        = 24 * time.Hour
	stepUpTokenTTL        = 10 * time.Minute
	passwordResetTokenTTL = time.Hour

	// StepUpTTL is how long one password plus email confirmation opens backup
	// records and share-link controls in this browser session.
	StepUpTTL = 30 * time.Minute

	stepUpRequiredMessage = "Confirm it's you to see or share your backups."
	stepUpWrongBrowser    = "Open this link in the browser where you asked to confirm it. Request a new link from that page."
	stepUpSessionEnded    = "Your sign-in ended. Sign in again, then request a new confirmation link."
)

// errMailNotConfigured means this site has no email provider or API key, so a retry cannot help.
var errMailNotConfigured = lunamail.ErrNotConfigured

// mailNotSetUpMessage answers a send that failed because this site has no email provider.
const mailNotSetUpMessage = "Email is not set up on this Luna Connect site. Contact support."

// emailRateLimitOK enforces one token email per account per 60s. The resend,
// step-up and update-email routes share the budget so none can be used to
// flood an inbox. Stored in guess_attempts so blue/green instances share it
// and a restart does not reset it.
func emailRateLimitOK(db *database.DB, accountID string) bool {
	return allowGuess(db, "email-token:"+accountID, 1, 60)
}

// registrationMailAllowed also caps how many first verification emails one
// network can cause. A registration gets a fresh account id, so the per-account
// cooldown alone lets a script fill arbitrary mailboxes from one address.
func registrationMailAllowed(db *database.DB, accountID, ip string) bool {
	return allowGuess(db, "signup-mail:"+strings.ToLower(strings.TrimSpace(ip)), 10, 60) &&
		emailRateLimitOK(db, accountID)
}

// RequireVerifiedEmail blocks product routes until the account email is confirmed.
// Mount after AccountAuth; leave me / logout / resend / status / update-email outside.
func (h AccountHandler) RequireVerifiedEmail(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		acct, ok := AccountFrom(r.Context())
		if !ok {
			JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
			return
		}
		if !acct.EmailVerified {
			JSONError(w, http.StatusForbidden,
				"Verify your email address first. Open the link in the verification email, or send a new one.")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// RequireStepUp blocks backup records and share-link controls until this browser
// session passed the password plus emailed-link check recently. Pack downloads
// stay open so a restore already under way is not cut off; pack ids only come
// from records this gate protects, and packs are encrypted.
func (h AccountHandler) RequireStepUp(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		acct, ok := AccountFrom(r.Context())
		if !ok {
			JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
			return
		}
		if stepUpExpiresAt(acct, time.Now()) == 0 {
			JSONError(w, http.StatusForbidden, stepUpRequiredMessage)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// stepUpExpiresAt returns when the session's step-up ends, or 0 when it has not
// happened or has expired.
func stepUpExpiresAt(acct Account, now time.Time) int64 {
	if acct.SteppedUpAt <= 0 {
		return 0
	}
	end := acct.SteppedUpAt + int64(StepUpTTL/time.Second)
	if end <= now.Unix() {
		return 0
	}
	return end
}

// StepUpStatus reports whether this browser session already passed step-up.
func (h AccountHandler) StepUpStatus(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	expiresAt := stepUpExpiresAt(acct, time.Now())
	JSON(w, http.StatusOK, map[string]any{
		"stepped_up": expiresAt > 0,
		"expires_at": expiresAt,
	})
}

// StepUpStart re-checks the account password, then emails a short-lived link
// that confirms this browser session. The token is bound to the session cookie
// and lives in the URL fragment, so it never reaches server logs.
func (h AccountHandler) StepUpStart(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	if !acct.EmailVerified {
		JSONError(w, http.StatusForbidden, "Verify your email address first. Open the link in the verification email, or send a new one.")
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Password == "" {
		JSONError(w, http.StatusBadRequest, "Enter your Luna Connect password to confirm it's you.")
		return
	}
	if status, message := verifyAccountPassword(h.DB, r, acct, req.Password,
		"That password is wrong. No confirmation email was sent."); status != 0 {
		JSONError(w, status, message)
		return
	}
	if expiresAt := stepUpExpiresAt(acct, time.Now()); expiresAt > 0 {
		JSON(w, http.StatusOK, map[string]any{
			"stepped_up": true,
			"expires_at": expiresAt,
			"message":    "You're already confirmed in this browser.",
		})
		return
	}
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil || cookie.Value == "" {
		JSONError(w, http.StatusUnauthorized, "Sign in again to continue.")
		return
	}
	if !emailRateLimitOK(h.DB, acct.ID) {
		JSONError(w, http.StatusTooManyRequests, "Too many emails sent. Wait a minute and try again.")
		return
	}
	token, err := h.createEmailToken(r.Context(), acct.ID, emailPurposeStepUp, security.HashToken(cookie.Value))
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not send the confirmation email. Try again in a few minutes.")
		return
	}
	if err := h.sendEmailTokenSync(acct.Email, token, emailPurposeStepUp, ""); err != nil {
		slog.Error("failed to send step-up email", "error", err, "account", acct.ID)
		if errors.Is(err, errMailNotConfigured) {
			JSONError(w, http.StatusServiceUnavailable, mailNotSetUpMessage)
			return
		}
		JSONError(w, http.StatusInternalServerError, "Could not send the confirmation email. Try again in a few minutes.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{
		"sent":    true,
		"email":   maskEmail(acct.Email),
		"message": "Confirmation email sent to " + maskEmail(acct.Email) + ". Open it in this browser.",
	})
}

// maskEmail keeps the first character of the local part so the page can say
// which mailbox to check without printing the whole address.
func maskEmail(email string) string {
	local, domain, ok := strings.Cut(strings.TrimSpace(email), "@")
	if !ok || domain == "" {
		return "your email address"
	}
	if len(local) <= 1 {
		return "*@" + domain
	}
	return local[:1] + "***@" + domain
}

// VerifyEmail consumes a one-time email token. A verification token marks the
// address confirmed. A step-up token must be opened in the same browser session
// that asked for it, and then opens backup actions there for StepUpTTL.
func (h AccountHandler) VerifyEmail(w http.ResponseWriter, r *http.Request) {
	// Per-network cap on link attempts, stored like the other public limits.
	if !allowGuess(h.DB, "email-confirm:"+ClientIP(r), 60, authAttemptWindow) {
		JSONError(w, http.StatusTooManyRequests, "Too many tries from this network. Wait a few minutes, then try again.")
		return
	}
	var req struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Token) == "" {
		JSONError(w, http.StatusBadRequest, "Open the link from your email again, or request a new one.")
		return
	}
	token := strings.TrimSpace(req.Token)

	accountID, purpose, sessionHash, ok, err := h.readEmailToken(r.Context(), token)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not use this link. Request a new one and try again.")
		return
	}
	if !ok {
		JSONError(w, http.StatusBadRequest, "This link is invalid or has expired. Request a new one.")
		return
	}

	switch purpose {
	case emailPurposeVerify:
		spent, err := h.deleteEmailToken(r.Context(), token)
		if err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not use this link. Request a new one and try again.")
			return
		}
		if !spent {
			JSONError(w, http.StatusBadRequest, "This link is invalid or has expired. Request a new one.")
			return
		}
		if _, err := h.DB.ExecContext(r.Context(),
			`UPDATE accounts SET email_verified = 1 WHERE id = ?`, accountID); err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not verify your email. Request a new link and try again.")
			return
		}
		JSON(w, http.StatusOK, map[string]any{
			"purpose": emailPurposeVerify,
			"message": "Your email is verified.",
		})
	case emailPurposeStepUp:
		cookie, err := r.Cookie(sessionCookieName)
		if err != nil || cookie.Value == "" {
			JSONError(w, http.StatusBadRequest, stepUpWrongBrowser)
			return
		}
		session := security.HashToken(cookie.Value)
		if sessionHash == "" || session == "" || subtle.ConstantTimeCompare([]byte(session), []byte(sessionHash)) != 1 {
			// Leave the token live: opening the email in the wrong browser must not
			// burn the link the requesting browser still needs.
			JSONError(w, http.StatusBadRequest, stepUpWrongBrowser)
			return
		}
		spent, err := h.deleteEmailToken(r.Context(), token)
		if err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not use this link. Request a new one and try again.")
			return
		}
		if !spent {
			JSONError(w, http.StatusBadRequest, "This link is invalid or has expired. Request a new one.")
			return
		}
		res, err := h.DB.ExecContext(r.Context(),
			`UPDATE sessions SET stepped_up_at = ? WHERE token_hash = ? AND account_id = ? AND expires_at > ?`,
			time.Now().Unix(), session, accountID, time.Now().Unix())
		if err != nil {
			JSONError(w, http.StatusInternalServerError, "Could not confirm this browser. Try again.")
			return
		}
		if n, _ := res.RowsAffected(); n != 1 {
			JSONError(w, http.StatusBadRequest, stepUpSessionEnded)
			return
		}
		JSON(w, http.StatusOK, map[string]any{
			"purpose": emailPurposeStepUp,
			"message": "You're confirmed. Go back to the page where you asked to view or share backups.",
		})
	default:
		JSONError(w, http.StatusBadRequest, "This link is not valid any more. Request a new one.")
	}
}

// ResendVerification sends a new verification email (authed, ungated).
func (h AccountHandler) ResendVerification(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Source string `json:"source"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)

	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	if acct.EmailVerified {
		// Client treats this as success-to-advance (onboarding must not dead-end).
		JSON(w, http.StatusOK, map[string]any{
			"email_verified":   true,
			"already_verified": true,
			"message":          "Your email is already verified.",
		})
		return
	}
	if !emailRateLimitOK(h.DB, acct.ID) {
		JSONError(w, http.StatusTooManyRequests, "Too many verification emails sent. Wait a minute and try again.")
		return
	}

	token, err := h.createEmailToken(r.Context(), acct.ID, emailPurposeVerify, "")
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not send the verification email. Try again in a few minutes.")
		return
	}
	if err := h.sendEmailTokenSync(acct.Email, token, emailPurposeVerify, req.Source); err != nil {
		slog.Error("failed to send verification email", "error", err, "account", acct.ID)
		if errors.Is(err, errMailNotConfigured) {
			JSONError(w, http.StatusServiceUnavailable, mailNotSetUpMessage)
			return
		}
		JSONError(w, http.StatusInternalServerError, "Could not send the verification email. Try again in a few minutes.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{
		"message": "Verification email sent. Check your inbox and spam folder.",
	})
}

// GetVerificationStatus reports whether the signed-in account's email is verified.
func (h AccountHandler) GetVerificationStatus(w http.ResponseWriter, r *http.Request) {
	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}
	var verified int
	err := h.DB.QueryRowContext(r.Context(),
		`SELECT email_verified FROM accounts WHERE id = ?`, acct.ID).Scan(&verified)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not load your account. Try again.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{"email_verified": verified == 1})
}

// UpdateEmail changes the address on an unverified account and re-sends the link.
func (h AccountHandler) UpdateEmail(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Email  string `json:"email"`
		Source string `json:"source"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		JSONError(w, http.StatusBadRequest, "That request was incomplete. Try again.")
		return
	}
	req.Email = strings.ToLower(strings.TrimSpace(req.Email))
	addr, err := mail.ParseAddress(req.Email)
	if err != nil || !strings.EqualFold(addr.Address, req.Email) {
		JSONError(w, http.StatusBadRequest, "Enter a valid email address.")
		return
	}

	acct, ok := AccountFrom(r.Context())
	if !ok {
		JSONError(w, http.StatusUnauthorized, "Sign in to continue.")
		return
	}

	var currentEmail string
	var verified int
	err = h.DB.QueryRowContext(r.Context(),
		`SELECT email, email_verified FROM accounts WHERE id = ?`, acct.ID).
		Scan(&currentEmail, &verified)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not load your account. Try again.")
		return
	}
	if verified == 1 {
		JSONError(w, http.StatusBadRequest, "Your email is already verified. Luna Connect cannot change a verified email.")
		return
	}
	if strings.EqualFold(currentEmail, req.Email) {
		JSONError(w, http.StatusBadRequest, "That is already the email on your account. Check your inbox and spam folder, or send the email again.")
		return
	}
	if !emailRateLimitOK(h.DB, acct.ID) {
		JSONError(w, http.StatusTooManyRequests, "Too many emails sent. Wait a minute and try again.")
		return
	}

	var otherID string
	err = h.DB.QueryRowContext(r.Context(),
		`SELECT id FROM accounts WHERE lower(email) = lower(?) AND id != ?`,
		req.Email, acct.ID).Scan(&otherID)
	if err == nil {
		JSONError(w, http.StatusConflict, "That email already has an account. Sign in with it instead.")
		return
	} else if err != sql.ErrNoRows {
		JSONError(w, http.StatusInternalServerError, "Could not update your email address. Try again.")
		return
	}

	if _, err := h.DB.ExecContext(r.Context(),
		`UPDATE accounts SET email = ? WHERE id = ?`, req.Email, acct.ID); err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not update your email address. Try again.")
		return
	}

	token, err := h.createEmailToken(r.Context(), acct.ID, emailPurposeVerify, "")
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not send the verification email. Try again in a few minutes.")
		return
	}
	if err := h.sendEmailTokenSync(req.Email, token, emailPurposeVerify, req.Source); err != nil {
		slog.Error("failed to send verification email", "error", err, "account", acct.ID)
		if errors.Is(err, errMailNotConfigured) {
			JSONError(w, http.StatusServiceUnavailable, "Your new email is saved, but email is not set up on this Luna Connect site. Contact support.")
			return
		}
		JSONError(w, http.StatusInternalServerError, "Your new email is saved, but the verification email did not send. Send it again in a few minutes.")
		return
	}
	JSON(w, http.StatusOK, map[string]any{
		"message": "Verification email sent to your new address.",
		"email":   req.Email,
	})
}

// createEmailToken replaces the account's outstanding token of the same purpose
// and returns the new raw token. Only its hash is stored.
func (h AccountHandler) createEmailToken(ctx context.Context, accountID, purpose, sessionHash string) (string, error) {
	tx, err := h.DB.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM email_tokens WHERE account_id = ? AND purpose = ?`, accountID, purpose); err != nil {
		return "", err
	}
	token := security.RandomHex(32)
	now := time.Now()
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO email_tokens (id, account_id, token_hash, purpose, session_hash, expires_at, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		security.NewID("emt"), accountID, security.HashToken(token), purpose, sessionHash,
		now.Add(emailTokenTTL(purpose)).Unix(), now.Unix()); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return token, nil
}

func emailTokenTTL(purpose string) time.Duration {
	switch purpose {
	case emailPurposeStepUp:
		return stepUpTokenTTL
	case emailPurposePasswordReset:
		return passwordResetTokenTTL
	}
	return verifyEmailTTL
}

// PasswordResetRequest emails a password-reset link when the address has an
// account, and answers the same {ok: true} either way, so the response never
// says whether an account exists. Requests are limited like registration
// attempts, and each account gets at most one reset email a minute.
func (h AccountHandler) PasswordResetRequest(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var req struct {
		Email string `json:"email"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	email := strings.ToLower(strings.TrimSpace(req.Email))
	ip := ClientIP(r)
	if authBlocked(h.DB, ip, email, authAttemptMax, authAttemptWindow) || !allowAuthAttempt(h.DB, ip, email, authAttemptMax, authAttemptWindow) {
		JSONError(w, http.StatusTooManyRequests, "Too many tries from this network. Wait a few minutes, then try again.")
		return
	}
	if auth.ValidEmail(email) {
		var accountID string
		err := h.DB.QueryRowContext(r.Context(), `SELECT id FROM accounts WHERE email = ?`, email).Scan(&accountID)
		if err == nil && accountID != "" && emailRateLimitOK(h.DB, accountID) {
			token, err := h.createEmailToken(r.Context(), accountID, emailPurposePasswordReset, "")
			if err != nil {
				slog.Error("password reset: could not create token", "error", err)
			} else if err := h.sendEmailTokenSync(email, token, emailPurposePasswordReset, ""); err != nil {
				slog.Error("password reset: could not send email", "error", err)
			}
		} else if err != nil && !errors.Is(err, sql.ErrNoRows) {
			slog.Error("password reset: could not look up account", "error", err)
		}
	}
	JSON(w, http.StatusOK, map[string]any{"ok": true})
}

// PasswordResetConfirm spends a reset token, sets the new password, and
// signs the account out everywhere: every session is deleted, step-up state
// goes with them, and the sign-in attempt buckets are cleared.
func (h AccountHandler) PasswordResetConfirm(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var req struct {
		Token    string `json:"token"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Token) == "" {
		JSONError(w, http.StatusBadRequest, "Open the link from your email again, or request a new one.")
		return
	}
	if err := auth.ValidatePassword(req.Password); err != nil {
		switch {
		case errors.Is(err, auth.ErrPasswordTooShort):
			JSONError(w, http.StatusBadRequest, "Passwords need at least 12 characters.")
		case errors.Is(err, auth.ErrPasswordMissingComplexity):
			JSONError(w, http.StatusBadRequest, "Passwords need at least one letter and one number.")
		default:
			JSONError(w, http.StatusBadRequest, "Choose a stronger password and try again.")
		}
		return
	}
	if msg := auth.RejectBreachedPassword(req.Password); msg != "" {
		JSONError(w, http.StatusBadRequest, msg)
		return
	}
	token := strings.TrimSpace(req.Token)
	accountID, purpose, _, ok, err := h.readEmailToken(r.Context(), token)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not use this link. Request a new one and try again.")
		return
	}
	if !ok || purpose != emailPurposePasswordReset {
		JSONError(w, http.StatusBadRequest, "This link is invalid or has expired. Request a new one.")
		return
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(req.Password), bcrypt.DefaultCost)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not reset your password. Try again.")
		return
	}
	spent, err := h.deleteEmailToken(r.Context(), token)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not use this link. Request a new one and try again.")
		return
	}
	if !spent {
		JSONError(w, http.StatusBadRequest, "This link is invalid or has expired. Request a new one.")
		return
	}
	var email string
	_ = h.DB.QueryRowContext(r.Context(), `SELECT email FROM accounts WHERE id = ?`, accountID).Scan(&email)
	// Password change and session invalidation commit together: a crash or a
	// failed delete between them must not leave old sessions (stepped-up
	// included) valid under the new password while reporting success.
	tx, err := h.DB.BeginTx(r.Context(), nil)
	if err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not reset your password. Try again.")
		return
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(r.Context(), `UPDATE accounts SET password_hash = ? WHERE id = ?`, string(hash), accountID); err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not reset your password. Try again.")
		return
	}
	if _, err := tx.ExecContext(r.Context(), `DELETE FROM sessions WHERE account_id = ?`, accountID); err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not reset your password. Try again.")
		return
	}
	if err := tx.Commit(); err != nil {
		JSONError(w, http.StatusInternalServerError, "Could not reset your password. Try again.")
		return
	}
	if email != "" {
		clearSignInAccountAttempts(h.DB, signInAccountKey("customer", email))
	}
	JSON(w, http.StatusOK, map[string]any{"ok": true, "message": "Your password is reset, and you are signed out everywhere. Sign in with your new password."})
}

// sendVerificationEmail sends a verification token in the background and logs a
// delivery failure instead of failing the account action that triggered it.
func (h AccountHandler) sendVerificationEmail(email, token, source string) {
	if err := h.sendEmailTokenSync(email, token, emailPurposeVerify, source); err != nil {
		domain := ""
		if at := strings.LastIndex(email, "@"); at >= 0 {
			domain = email[at+1:]
		}
		slog.Error("failed to send verification email", "error", err, "email_domain", domain)
	}
}

// readEmailToken returns a live token's row without spending it. Callers must
// spend it with deleteEmailToken once they have checked everything they need.
func (h AccountHandler) readEmailToken(ctx context.Context, token string) (accountID, purpose, sessionHash string, ok bool, err error) {
	err = h.DB.QueryRowContext(ctx,
		`SELECT account_id, purpose, session_hash FROM email_tokens
		 WHERE token_hash = ? AND expires_at > ?`,
		security.HashToken(token), time.Now().Unix()).Scan(&accountID, &purpose, &sessionHash)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", "", false, nil
	}
	if err != nil {
		return "", "", "", false, err
	}
	return accountID, purpose, sessionHash, true, nil
}

// deleteEmailToken spends a token. Exactly one caller can win, so a replayed
// link or two racing tabs still produce one confirmation.
func (h AccountHandler) deleteEmailToken(ctx context.Context, token string) (bool, error) {
	res, err := h.DB.ExecContext(ctx, `DELETE FROM email_tokens WHERE token_hash = ?`, security.HashToken(token))
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n == 1, nil
}

// sendEmailTokenSync sends one token email and reports a provider failure to
// the caller. Verification and step-up share the provider lookup, sender and
// delivery call; only the words and the URL differ.
func (h AccountHandler) sendEmailTokenSync(email, token, purpose, source string) error {
	baseURL := strings.TrimRight(strings.TrimSpace(config.C.Server.BaseURL), "/")
	if baseURL == "" {
		baseURL = "https://connect.luna.libreloom.org"
	}

	var (
		subject string
		heading string
		intro   string
		button  string
		footer  string
		linkURL string
	)
	switch purpose {
	case emailPurposePasswordReset:
		subject = "Reset your Luna Connect password"
		heading = "Reset your password"
		intro = "Choose a new password for your Luna Connect account. This link signs you out everywhere."
		button = "Reset my password"
		footer = "This link expires in 1 hour. If you did not ask to reset your password, ignore this email."
		linkURL = baseURL + "/reset-password#token=" + url.QueryEscape(token)
	case emailPurposeStepUp:
		subject = "Confirm it's you for Luna Connect"
		heading = "Confirm it's you"
		intro = "Open this link in the same browser where you asked to view or share backups."
		button = "Confirm it's me"
		footer = "This link expires in 10 minutes. If you did not ask for this, ignore this email."
		linkURL = baseURL + "/verify-email#token=" + url.QueryEscape(token)
	default:
		subject = "Verify your email for Luna Connect"
		heading = "Verify your email address"
		intro = "Welcome to Luna Connect. Click the button to verify your email address."
		button = "Verify my email"
		footer = "This link expires in 24 hours. If you did not make a Luna Connect account, ignore this email."
		linkURL = baseURL + "/verify-email?token=" + url.QueryEscape(token)
		if source == "onboarding" {
			linkURL += "&from=onboarding"
		}
	}

	htmlBody := fmt.Sprintf(`<!DOCTYPE html>
<html>
<body style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 20px;">
  <h2 style="color: #333;">%s</h2>
  <p style="color: #555; line-height: 1.6;">%s</p>
  <p style="text-align: center; margin: 30px 0;">
    <a href="%s" style="background: #000; color: #fff; padding: 12px 32px; border-radius: 9999px; text-decoration: none; font-family: monospace;">
      %s
    </a>
  </p>
  <p style="color: #888; font-size: 13px;">
    If the button does not work, copy this link into your browser:<br>
    <a href="%s" style="color: #666;">%s</a>
  </p>
  <p style="color: #888; font-size: 13px;">%s</p>
</body>
</html>`, heading, intro, linkURL, button, linkURL, linkURL, footer)

	if h.Mail == nil {
		return fmt.Errorf("%w: no email provider configured. Add Nightmail in Admin -> Connections", errMailNotConfigured)
	}
	if err := h.Mail.SendHTML(email, subject, htmlBody, ""); err != nil {
		if errors.Is(err, errMailNotConfigured) {
			return fmt.Errorf("%w: no email provider configured. Add Nightmail in Admin -> Connections", err)
		}
		return err
	}
	return nil
}

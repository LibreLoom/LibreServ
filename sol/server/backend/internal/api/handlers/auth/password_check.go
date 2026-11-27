package auth

import (
	"encoding/json"
	"log/slog"
	"net/http"

	"gt.plainskill.net/LibreLoom/Sol/internal/api/handlers/shared"
)

// maxPasswordCheckBody keeps the public check from reading huge bodies.
const maxPasswordCheckBody = 4 << 10

// PasswordCheck handles POST /api/v1/auth/password-check.
//
// It tells a form whether the password someone just typed appears in known
// data breaches, so the form can say "choose another" at the first entry
// instead of after the confirm step. It is public because setup, invites and
// password reset all need it before there is a session, and it stores
// nothing. Answers: "clean", "breached", or "unavailable" (the breach service
// did not answer; the real save still fails open, so the form lets the
// person continue).
func PasswordCheck(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Password string `json:"password"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxPasswordCheckBody)
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Password == "" {
		JSONError(w, http.StatusBadRequest, "Enter a password to check.")
		return
	}

	breached, err := shared.CheckBreachedPassword(req.Password)
	switch {
	case err != nil:
		slog.Warn("HIBP breach check skipped", "error", err)
		JSON(w, http.StatusOK, map[string]string{"status": "unavailable"})
	case breached:
		JSON(w, http.StatusOK, map[string]string{
			"status":  "breached",
			"message": shared.BreachedPasswordMessage,
		})
	default:
		JSON(w, http.StatusOK, map[string]string{"status": "clean"})
	}
}

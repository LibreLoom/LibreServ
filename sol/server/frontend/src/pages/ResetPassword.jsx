import { useState, useEffect, useMemo } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import FormInput from "../components/common/forms/FormInput";
import Alert from "@libreloom/ui/components/common/Alert.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { useLoreEnabled } from "@libreloom/ui/hooks/useLorePreference.js";
import { passwordreset as resetQuips } from "../assets/greetings";
import api from "../lib/api";
import usePasswordBreachCheck from "@libreloom/ui/hooks/usePasswordBreachCheck.js";
import { checkPasswordBreach } from "../lib/passwordCheck.js";

// This page accepts 8 or more characters, so it asks about anything that long.
const longEnoughToCheck = (pw) => pw.length >= 8;

function getResetQuip() {
  const hoursSinceEpoch = Math.floor(Date.now() / 43200000);
  return resetQuips[hoursSinceEpoch % resetQuips.length];
}

export default function ResetPassword() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { addToast } = useToast();

  const [token, setToken] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  // Only proven local failures (mismatch/length) set this; server, token and
  // network messages in `error` display without shaking the new-password field.
  const [shakeError, setShakeError] = useState(null);
  const [success, setSuccess] = useState(false);
  const [validating, setValidating] = useState(true);
  const [tokenValid, setTokenValid] = useState(false);
  const loreEnabled = useLoreEnabled();
  const resetQuip = useMemo(() => getResetQuip(), []);
  // Asked when the password is first entered (leaving the field), not after the confirm field.
  const breach = usePasswordBreachCheck(checkPasswordBreach, { shouldCheck: longEnoughToCheck });
  const breachMessage = breach.breachMessageFor(password);

  useEffect(() => {
    const t = searchParams.get("token");
    if (!t) {
      setError("Missing reset token");
      setValidating(false);
      return;
    }
    setToken(t);
    validateToken(t);
  }, [searchParams]);

  async function validateToken(t) {
    try {
      const res = await api("/auth/password-reset/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: t }),
      });
      const data = await res.json();

      if (data.valid) {
        setTokenValid(true);
      } else {
        setError("This reset link is invalid or has expired");
      }
    } catch {
      setError("Failed to validate reset link");
    } finally {
      setValidating(false);
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();

    if (password !== confirmPassword) {
      setError("Passwords don't match");
      setShakeError("Passwords don't match");
      return;
    }

    if (password.length < 8) {
      setError("Password must be at least 8 characters");
      setShakeError("Password must be at least 8 characters");
      return;
    }

    setLoading(true);
    setError(null);
    setShakeError(null);

    if ((await breach.run(password)) === "breached") {
      setLoading(false);
      return;
    }

    try {
      const res = await api("/auth/password-reset/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, new_password: password }),
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || "Failed to reset password");
      }

      setSuccess(true);
      addToast({ type: "success", message: "Password reset successfully!" });

      setTimeout(() => {
        navigate("/login");
      }, 3000);
    } catch (err) {
      setError(err.message);
      setShakeError(null);
      addToast({ type: "error", message: err.message });
    } finally {
      setLoading(false);
    }
  }

  if (validating) {
    return (
      <main data-slot="reset-password-page" className="fixed inset-0 grid place-items-center surface-primary px-4">
        <div className="relative w-full max-w-lg overflow-auto surface-secondary rounded-large-element pop-in p-8">
          <span className="text-primary font-mono text-2xl block text-center">
            Sol
          </span>
          <div className="bg-accent p-px rounded-pill mt-6 mb-4"></div>
          <span className="text-primary font-mono text-xl font-normal block text-center">
            Validating reset link...
          </span>
          {loreEnabled && <p className="text-sm text-center mt-2">{resetQuip}</p>}
          <div className="flex justify-center mt-6">
            <div className="inline-block w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin"></div>
          </div>
        </div>
      </main>
    );
  }

  if (!tokenValid && !success) {
    return (
      <main data-slot="reset-password-page" className="fixed inset-0 grid place-items-center surface-primary px-4">
        <div className="relative w-full max-w-lg overflow-auto surface-secondary rounded-large-element pop-in p-8">
          <span className="text-primary font-mono text-2xl block text-center">
            Sol
          </span>
          <div className="bg-accent p-px rounded-pill mt-6 mb-4"></div>
          <span className="text-primary font-mono text-xl font-normal block text-center">
            Reset password
          </span>
          {loreEnabled && <p className="text-sm text-center mt-2">{resetQuip}</p>}
          <div className="mt-6">
            <Alert variant="error" message={error || "Invalid or expired reset link"} />
          </div>
          <Button
            variant="primary"
            onClick={() => navigate("/login")}
            fullWidth
            className="mt-6"
          >
            Back to Login
          </Button>
        </div>
      </main>
    );
  }

  return (
    <main data-slot="reset-password-page" className="fixed inset-0 grid place-items-center surface-primary px-4">
      <div className="relative w-full max-w-lg overflow-auto surface-secondary rounded-large-element pop-in p-8">
        <span className="text-primary font-mono text-2xl block text-center">
          Sol
        </span>
        <div className="bg-accent p-px rounded-pill mt-6 mb-4"></div>
        <span className="text-primary font-mono text-xl font-normal block text-center">
          Reset password
        </span>
        {loreEnabled && <p className="text-sm text-center mt-2">{resetQuip}</p>}

        {success ? (
          <div className="mt-6">
            <Alert variant="success" message="Password reset successfully! Redirecting to login..." />
            <div className="mt-4 text-center">
              <a href="/login" className="underline text-sm">
                Go to login now
              </a>
            </div>
          </div>
        ) : (
          <form
            onSubmit={handleSubmit}
            aria-busy={loading}
            className="flex flex-col mt-6 rounded-large-element p-4 surface-primary"
          >
            <FormInput
              label="New password"
              name="new-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onBlur={() => breach.run(password)}
              placeholder="At least 8 characters"
              required
              minLength={8}
              autoComplete="new-password"
              surface="primary"
              error={error || breachMessage}
              shake={shakeError || breachMessage || undefined}
              shakeEnabled={Boolean(shakeError || breachMessage)}
            />

            <FormInput
              label="Confirm password"
              name="confirm-password"
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="Re-enter password"
              required
              autoComplete="new-password"
              surface="primary"
            />

            {(error || breachMessage) && (
              <Alert variant="error" message={error || breachMessage} className="mb-4" />
            )}

            <Button
              type="submit"
              variant="secondary"
              surface="primary"
              disabled={loading}
              fullWidth
              className="mt-2"
            >
              {loading ? "Resetting..." : "Reset password"}
            </Button>
          </form>
        )}
      </div>
    </main>
  );
}

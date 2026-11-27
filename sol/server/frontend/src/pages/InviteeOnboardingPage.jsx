import { useState, useEffect } from "react";
import { useParams } from "react-router-dom";
import { Loader2, AlertCircle, ShieldCheck } from "lucide-react";
import api from "../lib/api";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ShakeTarget from "@libreloom/ui/components/ui/ShakeTarget.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import Alert from "@libreloom/ui/components/common/Alert.jsx";
import PasswordStrengthChecklist from "@libreloom/ui/components/common/PasswordStrengthChecklist.jsx";
import {
  meetsPasswordPolicy,
  PASSWORD_POLICY_HINT,
} from "@libreloom/ui/lib/passwordPolicy.js";
import usePasswordBreachCheck from "@libreloom/ui/hooks/usePasswordBreachCheck.js";
import { checkPasswordBreach } from "../lib/passwordCheck.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/**
 * Public onboarding page reached via an invitation link (/invite/:token).
 * Validates the invite, then lets the invitee set a username + password. On
 * redeem the session is established — for an admin role, the MfaBlocker then
 * forces MFA enrollment on first UI use.
 */
export default function InviteeOnboardingPage() {
  const { token } = useParams();
  const [invite, setInvite] = useState(/** @type {{email?:string, role?:string, valid?:boolean}|null} */ (null));
  const [loading, setLoading] = useState(true);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  const passwordOk = meetsPasswordPolicy(password);
  // Asked when the password is first entered (leaving the field), not after Finish setup.
  const breach = usePasswordBreachCheck(checkPasswordBreach);
  const breachMessage = breach.breachMessageFor(password);

  useEffect(() => {
    let cancelled = false;
    api(`/auth/invite/${token}`)
      .then((r) => r.json())
      .then((d) => { if (!cancelled) setInvite(d); })
      .catch(() => { if (!cancelled) setError("We couldn't verify this invitation."); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [token]);

  async function handleSubmit(e) {
    e.preventDefault();
    if (!username.trim() || !passwordOk || submitting) return;
    setSubmitting(true);
    setError(null);
    if ((await breach.run(password)) === "breached") {
      setSubmitting(false);
      return;
    }
    try {
      const res = await api(`/auth/invite/${token}/redeem`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: username.trim(), password }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || "We couldn't finish setting up your account.");
      }
      // Session is set — reload so AuthProvider picks up the new session (and the
      // MfaBlocker enforces MFA for admins).
      window.location.href = "/";
    } catch (err) {
      setError(err.message);
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <main className="fixed inset-0 grid place-items-center surface-primary px-4" data-slot="invitee-onboarding">
        <Loader2 className="animate-spin" size={28} />
      </main>
    );
  }

  // Invalid / expired / already-redeemed invite. The backend returns the same
  // shape with valid=false — no leak of which.
  if (!invite || invite.valid === false) {
    return (
      <main className="fixed inset-0 grid place-items-center surface-primary px-4" id="main-content" tabIndex={-1} data-slot="invitee-onboarding">
        <div className="w-full max-w-lg surface-secondary rounded-large-element p-8 text-center">
          <AlertCircle size={32} className="mx-auto mb-3" />
          <h1 className="font-mono text-xl mb-2">This invitation isn't valid</h1>
          <p className="text-sm">
            The link may have expired or already been used. Ask the person who
            invited you to send a new one.
          </p>
        </div>
      </main>
    );
  }

  const isAdmin = invite.role === "admin";
  const usernameShake = error && /username/i.test(error) ? error : null;
  const passwordShake = breachMessage || (error && !usernameShake ? error : null);

  return (
    <main className="fixed inset-0 grid place-items-center surface-primary px-4 overflow-auto" id="main-content" tabIndex={-1} data-slot="invitee-onboarding">
      <div className="relative w-full max-w-lg overflow-auto surface-secondary rounded-large-element pop-in p-8 my-8">
        <span className="text-primary font-mono text-2xl block text-center">Sol</span>
        <div className="bg-accent p-px rounded-pill mt-6 mb-4"></div>
        <h1 className="text-primary font-mono text-xl font-normal block text-center">You're invited to join</h1>
        <p className="text-sm text-center mt-2">
          Invited as <span className="font-medium">{invite.email}</span> ({invite.role}).
          Set your username and password to finish.
        </p>

        {isAdmin && (
          <p className="text-xs flex items-center justify-center gap-2 mt-3">
            <ShieldCheck size={ICON_SIZE.sm} /> Admin accounts need two-factor authentication —
            you'll set it up after this step.
          </p>
        )}

        <form onSubmit={handleSubmit} className="flex flex-col mt-6 rounded-large-element p-4 surface-primary">
          <FieldLabel
            htmlFor="username"
            surface="primary"
            shake={usernameShake}
            loading={submitting}
            className="font-sans mb-1"
          >
            Username
          </FieldLabel>
          <ShakeTarget shake={usernameShake}>
            <input
              id="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Choose a username"
              className=" border-2 border-secondary rounded-pill p-2 mb-4 outline-none focus:border-accent"
              autoComplete="username"
              required
            />
          </ShakeTarget>
          <ShakeTarget shake={passwordShake}>
            <div>
              <FieldLabel
                htmlFor="password"
                surface="primary"
                shake={passwordShake}
                loading={submitting}
                className="font-sans mb-1"
              >
                Password
              </FieldLabel>
              <input
                id="password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onBlur={() => breach.run(password)}
                placeholder={PASSWORD_POLICY_HINT}
                className=" border-2 border-secondary rounded-pill p-2 outline-none focus:border-accent w-full"
                autoComplete="new-password"
                required
              />
              <PasswordStrengthChecklist
                password={password}
                surface="primary"
              />
              {breachMessage && <Alert variant="error" message={breachMessage} className="mt-3" />}
            </div>
          </ShakeTarget>

          <Button
            type="submit"
            variant="secondary"
            surface="primary"
            loading={submitting || breach.checkingFor(password)}
            disabled={submitting || !username.trim() || !passwordOk}
            className="mt-6 p-2"
          >
            {submitting ? "Setting up…" : "Finish setup"}
          </Button>
          {error && <Alert variant="error" message={error} className="mt-4" />}
        </form>
      </div>
    </main>
  );
}

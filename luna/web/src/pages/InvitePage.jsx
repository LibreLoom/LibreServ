import { useCallback, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Eye, EyeOff, Lock, RefreshCw, Shield } from "lucide-react";
import { LunaMark } from "@libreloom/ui/components/common/ProductMark.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import PasswordStrengthChecklist from "@libreloom/ui/components/common/PasswordStrengthChecklist.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { apiErrorMessage, getJson, postJson } from "../lib/api";
import { PASSWORD_FIELD_PLACEHOLDER, meetsPasswordPolicy, passwordPolicyError } from "@libreloom/ui/lib/passwordPolicy.js";
import { USERNAME_POLICY_HINT, displayNamePolicyError, isValidDisplayName, isValidUsername } from "../lib/usernamePolicy";
import usePasswordBreachCheck from "@libreloom/ui/hooks/usePasswordBreachCheck.js";
import { checkPasswordBreach } from "../lib/passwordCheck";
import { useAuth } from "../context/AuthContext";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import usePageTitle from "../hooks/usePageTitle.js";
import SetupCard, { SetupShell, WIZARD_INPUT_CLASS } from "../components/setup/SetupCard.jsx";

function ConnectionError({ message, onRetry }) {
  return (
    <div className="text-center" role="alert">
      <div className="mb-7 mx-auto w-16 h-16 rounded-full border border-primary/20 flex items-center justify-center">
        <RefreshCw className="w-7 h-7 text-primary" strokeWidth={1.5} aria-hidden="true" />
      </div>
      <h1 className="font-mono text-2xl font-normal text-primary mb-3">
        Couldn&rsquo;t check this invitation
      </h1>
      <p className="text-primary text-sm leading-relaxed mb-8">{message}</p>
      <Button variant="primary" onClick={onRetry} className="px-9 py-4 font-mono">
        <RefreshCw className="w-4 h-4" aria-hidden="true" />
        Try again
      </Button>
    </div>
  );
}

function InvalidInvite() {
  return (
    <div className="text-center" role="alert">
      <div className="mb-7 mx-auto w-16 h-16 rounded-full border border-primary/20 flex items-center justify-center">
        <Lock className="w-7 h-7 text-primary" strokeWidth={1.5} aria-hidden="true" />
      </div>
      <h1 className="font-mono text-2xl font-normal text-primary mb-3">
        This invitation isn&rsquo;t valid
      </h1>
      <p className="text-primary text-sm leading-relaxed">
        The link may have expired or already been used. Ask the person who invited you to send a new link.
      </p>
    </div>
  );
}

/**
 * @param {{ role: string, lunaName: string, token: string }} props
 */
function RedeemForm({ role, lunaName, token }) {
  const { refresh } = useAuth();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [form, setForm] = useState({ display_name: "", username: "", password: "" });
  const [errors, setErrors] = useState(/** @type {Record<string, string>} */ ({}));
  const [formError, setFormError] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [tokenInvalid, setTokenInvalid] = useState(false);
  const breach = usePasswordBreachCheck(checkPasswordBreach);

  const setField = useCallback((name, value) => {
    setForm((prev) => ({ ...prev, [name]: value }));
    setErrors((prev) => ({ ...prev, [name]: "" }));
    setFormError("");
  }, []);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submittingRef.current || submitting || breach.checkingFor(form.password)) return;
    const username = form.username.trim();
    const displayName = form.display_name.trim() || username;
    const nextErrors = {};
    if (!username) nextErrors.username = "Enter a username.";
    else if (!isValidUsername(username)) nextErrors.username = USERNAME_POLICY_HINT;
    if (form.display_name.trim() && !isValidDisplayName(form.display_name)) {
      nextErrors.display_name = displayNamePolicyError(form.display_name) || "That name is too long.";
    }
    if (!meetsPasswordPolicy(form.password)) {
      nextErrors.password = passwordPolicyError(form.password) || "Choose a stronger password.";
    }
    if (Object.keys(nextErrors).length > 0) {
      haptic("error");
      setErrors(nextErrors);
      setFormError("");
      return;
    }
    setErrors({});
    setFormError("");
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const verdict = await breach.run(form.password);
      if (verdict === "breached") {
        haptic("error");
        submittingRef.current = false;
        setSubmitting(false);
        return;
      }
      await postJson(`/api/v1/invites/${encodeURIComponent(token)}/redeem`, {
        display_name: displayName,
        username,
        password: form.password,
      });
      // The token is spent now; drop the cached validity so browser Forward
      // cannot show this form again for a redeemed invitation.
      queryClient.removeQueries({ queryKey: ["invite", token] });
      // The redeem response sets the session cookie; refresh auth so RequireAuth
      // sees the new person before navigating to the dashboard.
      await refresh();
      addToast({ type: "success", message: `Welcome to ${lunaName}. Your account is ready.` });
      navigate("/", { replace: true });
    } catch (err) {
      haptic("error");
      submittingRef.current = false;
      setSubmitting(false);
      if (err?.status === 404) {
        setTokenInvalid(true);
        return;
      }
      const message = apiErrorMessage(err, "Luna couldn't create your account. Try again.");
      const lower = message.toLowerCase();
      if (lower.includes("username")) setErrors({ username: message });
      else if (lower.includes("password")) setErrors({ password: message });
      else if (lower.includes("name")) setErrors({ display_name: message });
      else setFormError(message);
    }
  };

  if (tokenInvalid) return <InvalidInvite />;

  const roleLabel = role === "admin" ? "Admin" : "Member";
  const passwordError = errors.password || breach.breachMessageFor(form.password) || null;

  return (
    <>
      <div className="mb-7 text-center">
        <div className="mb-5">
          <LunaMark size={72} />
        </div>
        <h1 className="font-mono text-2xl font-normal text-primary mb-3">
          You&rsquo;re invited to <InlinePill>{lunaName}</InlinePill>
        </h1>
        <p className="text-primary text-sm">
          Invited as{" "}
          <Pill variant={role === "admin" ? "accent" : "default"}>
            <Shield size={12} aria-hidden="true" />
            {roleLabel}
          </Pill>
          <InfoHint
            surface="secondary"
            label={role === "admin" ? "What Admin means" : "What Member means"}
            content={role === "admin"
              ? "An Admin can add users, change settings, manage drives, and open everything on this Luna except other people's private items."
              : "A Member can use what is shared with them, plus their own albums and private folders. They cannot manage users, drives, or Luna settings."}
            className="ml-1"
          />
        </p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-5 text-left" data-slot="invite-form">
        <div>
          <FieldLabel htmlFor="invite-display-name" surface="secondary" error={errors.display_name}>
            Name
          </FieldLabel>
          <input
            id="invite-display-name"
            name="display_name"
            type="text"
            autoComplete="name"
            placeholder="e.g. Alex"
            value={form.display_name}
            onChange={(e) => setField("display_name", e.target.value)}
            disabled={submitting}
            className={WIZARD_INPUT_CLASS}
            aria-invalid={Boolean(errors.display_name)}
            aria-describedby={errors.display_name ? "invite-display-name-error" : "invite-display-name-hint"}
          />
          <p id="invite-display-name-hint" className="text-xs text-primary mt-1.5 pl-5">
            Luna shows this name after you sign in. You can skip it.
          </p>
          {errors.display_name && (
            <InlineError id="invite-display-name-error" surface="secondary" className="mt-2 text-xs">{errors.display_name}</InlineError>
          )}
        </div>

        <div>
          <FieldLabel htmlFor="invite-username" surface="secondary" error={errors.username}>
            Username
          </FieldLabel>
          <input
            id="invite-username"
            name="username"
            type="text"
            autoComplete="username"
            placeholder="alex"
            value={form.username}
            onChange={(e) => setField("username", e.target.value)}
            disabled={submitting}
            className={WIZARD_INPUT_CLASS}
            aria-invalid={Boolean(errors.username)}
            aria-describedby={errors.username ? "invite-username-error" : "invite-username-hint"}
          />
          {errors.username ? (
            <InlineError id="invite-username-error" surface="secondary" className="mt-2 text-xs">{errors.username}</InlineError>
          ) : (
            <p id="invite-username-hint" className="text-xs text-primary mt-1.5 pl-5">{USERNAME_POLICY_HINT}</p>
          )}
        </div>

        <div>
          <FieldLabel htmlFor="invite-password" surface="secondary" error={passwordError}>
            Password
          </FieldLabel>
          <div className="relative">
            <input
              id="invite-password"
              name="password"
              type={showPw ? "text" : "password"}
              autoComplete="new-password"
              placeholder={PASSWORD_FIELD_PLACEHOLDER}
              value={form.password}
              onChange={(e) => setField("password", e.target.value)}
              disabled={submitting}
              readOnly={breach.checkingFor(form.password)}
              className={`${WIZARD_INPUT_CLASS} pr-12`}
              aria-invalid={Boolean(passwordError)}
              aria-describedby={passwordError
                ? "invite-password-error"
                : form.password ? "invite-password-strength" : "invite-password-hint"}
            />
            <button
              type="button"
              onClick={() => {
                haptic("light");
                setShowPw((v) => !v);
              }}
              className="absolute right-4 top-1/2 -translate-y-1/2 text-primary hover:text-primary m-state"
              aria-label={showPw ? "Hide password" : "Show password"}
            >
              {showPw ? <EyeOff className="w-4 h-4" aria-hidden="true" /> : <Eye className="w-4 h-4" aria-hidden="true" />}
            </button>
          </div>
          {form.password && (
            <div id="invite-password-strength">
              <PasswordStrengthChecklist password={form.password} />
            </div>
          )}
          {passwordError && (
            <InlineError id="invite-password-error" surface="secondary" className="mt-2 text-xs">{passwordError}</InlineError>
          )}
          {!passwordError && !form.password && (
            <p id="invite-password-hint" className="text-xs text-primary mt-1.5 pl-5">Use at least 12 characters, with a letter and a number.</p>
          )}
        </div>

        {formError && <InlineError surface="secondary">{formError}</InlineError>}

        <div className="pt-2">
          <Button
            type="submit"
            variant="primary"
            fullWidth
            loading={submitting || breach.checkingFor(form.password)}
            className="group py-4 font-mono"
          >
            {submitting ? "Creating account…" : "Create account"}
            <ArrowRight className="w-4 h-4" aria-hidden="true" />
          </Button>
        </div>
      </form>
    </>
  );
}

export default function InvitePage() {
  const { token } = useParams();
  usePageTitle("You're invited");
  const info = useQuery({
    queryKey: ["invite", token],
    queryFn: () => getJson(`/api/v1/invites/${encodeURIComponent(token)}`),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

  const valid = !info.isLoading && !info.isError && info.data?.valid === true && typeof info.data?.role === "string";
  const lunaName = info.data?.luna_name || "Luna";

  return (
    <SetupShell>
      <SetupCard stepKey="invite" loading={info.isLoading} loadingLabel="Loading invitation">
        {info.isLoading ? (
          <div className="h-64" />
        ) : info.isError ? (
          <ConnectionError
            message={apiErrorMessage(info.error, "Luna didn't answer. Check your connection, then try again.")}
            onRetry={() => info.refetch()}
          />
        ) : valid ? (
          <RedeemForm role={info.data.role} lunaName={lunaName} token={token} />
        ) : (
          <InvalidInvite />
        )}
      </SetupCard>
    </SetupShell>
  );
}

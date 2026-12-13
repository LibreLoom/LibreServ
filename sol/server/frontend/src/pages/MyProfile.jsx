import { useState } from "react";
import { Save, ArrowRight } from "lucide-react";
import { useAuth } from "../hooks/useAuth";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import Page from "@libreloom/ui/components/ui/Page.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import FormInput from "../components/common/forms/FormInput";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import ApiTokensCard from "../components/profile/ApiTokensCard";
import MfaCard from "../components/profile/MfaCard";
import PasswordStrengthChecklist from "@libreloom/ui/components/common/PasswordStrengthChecklist.jsx";
import { passwordPolicyError, PASSWORD_POLICY_HINT } from "@libreloom/ui/lib/passwordPolicy.js";
import usePasswordBreachCheck from "@libreloom/ui/hooks/usePasswordBreachCheck.js";
import { checkPasswordBreach } from "../lib/passwordCheck.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/**
 * Self-service account page for non-admin users. They can view their profile,
 * update their own email, and change their password — the only profile actions
 * the backend permits for a regular user.
 */
export default function MyProfile() {
  const { me, request } = useAuth();
  const { addToast } = useToast();

  const [email, setEmail] = useState(me?.email || "");
  const [emailError, setEmailError] = useState("");
  // Only the proven email-specific branches (409/400) may shake; generic
  // failures display the same message without shaking.
  const [emailShake, setEmailShake] = useState("");
  const [emailSaving, setEmailSaving] = useState(false);

  const [pw, setPw] = useState({ old: "", new: "" });
  const [pwErrors, setPwErrors] = useState(
    /** @type {Record<string, string>} */ ({}),
  );
  const [pwSaving, setPwSaving] = useState(false);

  const emailDirty = (me?.email || "") !== email;

  const handleSaveEmail = async (e) => {
    e.preventDefault();
    setEmailSaving(true);
    setEmailError("");
    setEmailShake("");
    try {
      await request("/auth/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      addToast({ type: "success", message: "Email updated" });
    } catch (err) {
      const status = err.cause?.status;
      if (status === 409) {
        setEmailError("Email is already in use");
        setEmailShake("Email is already in use");
      } else if (status === 400) {
        const msg = err.message || "Please enter a valid email";
        setEmailError(msg);
        setEmailShake(msg);
      } else setEmailError(err.message || "Couldn't update email. Please try again.");
    } finally {
      setEmailSaving(false);
    }
  };

  // Asked when the new password is first entered (leaving the field), not after Change password.
  const breach = usePasswordBreachCheck(checkPasswordBreach);

  const handleChangePassword = async (e) => {
    e.preventDefault();
    /** @type {Record<string, string>} */
    const errs = {};
    if (!pw.old) errs.old = "Current password is required";
    const newPwError = passwordPolicyError(pw.new);
    if (newPwError) errs.new = newPwError;
    if (Object.keys(errs).length) {
      setPwErrors(errs);
      return;
    }

    setPwSaving(true);
    setPwErrors({});
    if ((await breach.run(pw.new)) === "breached") {
      setPwSaving(false);
      return;
    }
    try {
      await request("/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ old_password: pw.old, new_password: pw.new }),
      });
      addToast({ type: "success", message: "Password changed" });
      setPw({ old: "", new: "" });
    } catch (err) {
      const status = err.cause?.status;
      if (status === 401) setPwErrors({ old: "Current password is incorrect" });
      else if (status === 400) {
        const m = (err.message || "").toLowerCase();
        if (m.includes("current") || m.includes("old"))
          setPwErrors({ old: err.message });
        else
          setPwErrors({ new: err.message || "Password does not meet requirements" });
      } else
        setPwErrors({
          form: err.message || "Couldn't change password. Please try again.",
        });
    } finally {
      setPwSaving(false);
    }
  };

  return (
    <Page title="My account" titleId="profile-title" headerClassName="mb-6" data-slot="my-profile">
      {/* One column while the cards still fill the width; two once there is
          room, so a wide screen isn't ~900px of empty margin. */}
      <div className="mx-auto grid max-w-lg grid-cols-1 items-start gap-6 xl:max-w-5xl xl:grid-cols-2">
        <Card title="Profile">
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <span className="text-primary text-sm">Username</span>
              <span className="font-medium text-primary">{me?.username}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-primary text-sm">Role</span>
              <Pill variant={me?.role === "admin" ? "accent" : "default"}>
                {me?.role}
              </Pill>
            </div>

            <form onSubmit={handleSaveEmail} className="space-y-3">
              <FormInput
                label="Email (optional)"
                name="email"
                type="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setEmailError("");
                  setEmailShake("");
                }}
                placeholder="e.g. you@example.com"
                error={emailError}
                shake={emailShake || undefined}
                shakeEnabled={Boolean(emailShake)}
                icon="email"
                disabled={emailSaving}
              />
              <Button
                type="submit"
                variant="primary"
                loading={emailSaving}
                disabled={!emailDirty || emailSaving}
                className="w-full"
              >
                <Save size={ICON_SIZE.md} aria-hidden="true" />
                Save email
              </Button>
            </form>
          </div>
        </Card>

        <Card title="Change password">
          <form onSubmit={handleChangePassword} className="space-y-3">
            <FormInput
              label="Current password"
              name="old_password"
              type="password"
              value={pw.old}
              onChange={(e) => {
                setPw((p) => ({ ...p, old: e.target.value }));
                setPwErrors((x) => ({ ...x, old: "" }));
              }}
              placeholder="Enter current password"
              error={pwErrors.old}
              icon="password"
              required
              disabled={pwSaving}
            />
            <FormInput
              label="New password"
              name="new_password"
              type="password"
              value={pw.new}
              onChange={(e) => {
                setPw((p) => ({ ...p, new: e.target.value }));
                setPwErrors((x) => ({ ...x, new: "" }));
              }}
              onBlur={() => breach.run(pw.new)}
              placeholder={PASSWORD_POLICY_HINT}
              error={pwErrors.new || breach.breachMessageFor(pw.new) || undefined}
              shake={pwErrors.new || breach.breachMessageFor(pw.new) || undefined}
              icon="password"
              required
              disabled={pwSaving}
            />
            <PasswordStrengthChecklist password={pw.new} />
            {pwErrors.form && (
              <div className="bg-error/10 border border-error/30 rounded-pill px-4 py-2 text-error text-sm text-center">
                {pwErrors.form}
              </div>
            )}
            <Button
              type="submit"
              variant="primary"
              loading={pwSaving}
              className="w-full"
            >
              Change password
              <ArrowRight size={ICON_SIZE.md} aria-hidden="true" />
            </Button>
          </form>
        </Card>
        <MfaCard />
        <ApiTokensCard />
      </div>
    </Page>
  );
}

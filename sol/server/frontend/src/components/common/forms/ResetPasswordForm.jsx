import { cn } from "@libreloom/ui/lib/utils.js";
import { useState, useCallback } from "react";
import { useAuth } from "../../../hooks/useAuth";
import { Lock } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ShakeTarget from "@libreloom/ui/components/ui/ShakeTarget.jsx";
import PasswordStrengthChecklist from "@libreloom/ui/components/common/PasswordStrengthChecklist.jsx";
import { passwordPolicyError, PASSWORD_POLICY_HINT } from "@libreloom/ui/lib/passwordPolicy.js";
import usePasswordBreachCheck from "@libreloom/ui/hooks/usePasswordBreachCheck.js";
import { checkPasswordBreach } from "../../../lib/passwordCheck.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/**
 * @param {{ user: any, onSuccess?: any, onCancel?: any }} _
 */
export default function ResetPasswordForm({ user, onSuccess, onCancel }) {
  const { request } = useAuth();
  const [formData, setFormData] = useState({
    oldPassword: "",
    newPassword: "",
  });
  const [loading, setLoading] = useState(false);
  const [errors, setErrors] = useState(/** @type {Record<string, string>} */ ({}));
  // Asked when the new password is first entered (leaving the field), not after Save.
  const breach = usePasswordBreachCheck(checkPasswordBreach);

  const handleChange = useCallback(
    (field) => (e) => {
      setFormData((prev) => ({ ...prev, [field]: e.target.value }));
      setErrors((prev) => ({ ...prev, [field]: "" }));
    },
    [],
  );

  const validateForm = useCallback(() => {
    const newErrors = {};
    if (!formData.oldPassword) {
      newErrors.oldPassword = "Current password is required";
    }
    const passwordError = passwordPolicyError(formData.newPassword);
    if (passwordError) {
      newErrors.newPassword = passwordError;
    }
    return newErrors;
  }, [formData]);

  const handleSubmit = useCallback(
    async (e) => {
      e.preventDefault();
      const validationErrors = validateForm();
      if (Object.keys(validationErrors).length > 0) {
        setErrors(/** @type {any} */ (validationErrors));
        return;
      }

      setLoading(true);
      setErrors({});

      if ((await breach.run(formData.newPassword)) === "breached") {
        setLoading(false);
        return;
      }

      try {
        await request("/auth/change-password", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            old_password: formData.oldPassword,
            new_password: formData.newPassword,
          }),
        });

        onSuccess?.();
      } catch (err) {
        const status = err.cause?.status;
        if (status === 400) {
          const message = err.message || "Invalid input";
          if (
            message.toLowerCase().includes("current") ||
            message.toLowerCase().includes("old")
          ) {
            setErrors({ oldPassword: message });
          } else if (message.toLowerCase().includes("password")) {
            setErrors({ newPassword: message });
          } else {
            setErrors({ form: message });
          }
        } else if (status === 401) {
          setErrors({ oldPassword: "Current password is incorrect" });
        } else {
          setErrors({ form: "Failed to reset password. Please try again." });
        }
      } finally {
        setLoading(false);
      }
    },
    [formData, request, validateForm, onSuccess, breach],
  );

  const newPasswordError =
    errors.newPassword || breach.breachMessageFor(formData.newPassword) || "";

  return (
    <form onSubmit={handleSubmit} className="space-y-4" data-slot="reset-password-form">
      <div className="text-center mb-4">
        <div className="inline-flex items-center justify-center h-12 w-12 rounded-full surface-primary mb-3">
          <Lock size={ICON_SIZE.xxl} aria-hidden="true" />
        </div>
        <p className="text-sm">
          Reset password for <strong>{user.username}</strong>
        </p>
      </div>

      <ShakeTarget shake={errors.oldPassword}>
        <div>
          <label
            htmlFor="oldPassword"
            className="text-secondary font-sans text-sm text-left translate-x-5 motion-safe:transition-all mb-1 block"
          >
            Current password
          </label>
          <div className="relative">
            <Lock
              size={ICON_SIZE.md}
              className="absolute left-4 top-1/2 -translate-y-1/2"
              aria-hidden="true"
            />
            <input
              id="oldPassword"
              type="password"
              value={formData.oldPassword}
              onChange={handleChange("oldPassword")}
              placeholder="Enter current password"
              className={cn(
                "w-full pl-11 pr-4 py-2 border-2 rounded-pill outline-none",
                errors.oldPassword && "border-accent focus:border-accent",
                !errors.oldPassword && "border-primary/30 focus:border-accent",
              )}
              disabled={loading}
              aria-invalid={Boolean(errors.oldPassword)}
              aria-describedby={
                errors.oldPassword ? "old-password-error" : undefined
              }
            />
          </div>
          {errors.oldPassword && (
            <p id="old-password-error" className="text-secondary text-xs mt-1 px-5">
              {errors.oldPassword}
            </p>
          )}
        </div>
      </ShakeTarget>

      <ShakeTarget shake={newPasswordError || errors.form}>
        <div>
          <label
            htmlFor="newPassword"
            className="text-secondary font-sans text-sm text-left translate-x-5 motion-safe:transition-all mb-1 block"
          >
            New password
          </label>
          <div className="relative">
            <Lock
              size={ICON_SIZE.md}
              className="absolute left-4 top-1/2 -translate-y-1/2"
              aria-hidden="true"
            />
            <input
              id="newPassword"
              type="password"
              value={formData.newPassword}
              onChange={handleChange("newPassword")}
            onBlur={() => breach.run(formData.newPassword)}
              placeholder={PASSWORD_POLICY_HINT}
              className={cn(
                "w-full pl-11 pr-4 py-2 border-2 rounded-pill outline-none",
                newPasswordError && "border-accent",
                !newPasswordError && "border-primary/30 focus:border-accent",
              )}
              disabled={loading}
              aria-invalid={Boolean(newPasswordError)}
              aria-describedby={
                newPasswordError ? "new-password-error" : undefined
              }
            />
          </div>
          <PasswordStrengthChecklist password={formData.newPassword} />
          {newPasswordError && (
            <p id="new-password-error" className="text-secondary text-xs mt-1 px-5">
              {newPasswordError}
            </p>
          )}
        </div>
      </ShakeTarget>

      {errors.form && (
        <div className="bg-accent/10 border border-accent/50 rounded-pill px-4 py-2 text-secondary text-sm text-center">
          {errors.form}
        </div>
      )}

      <div className="flex gap-3">
        <Button
          variant="outline"
          surface="secondary"
          onClick={onCancel}
          disabled={loading}
          className="flex-1"
        >
          Cancel
        </Button>
        <Button
          type="submit"
          variant="accent"
          loading={loading}
          className="flex-1"
        >
          {loading ? "Resetting..." : "Reset password"}
        </Button>
      </div>
    </form>
  );
}

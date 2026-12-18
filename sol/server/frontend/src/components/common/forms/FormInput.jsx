import { User, Lock, Mail, Eye, EyeOff } from "lucide-react";
import { useRef, useState } from "react";
import { cn } from "@libreloom/ui/lib/utils.js";
import useShakeOnError from "@libreloom/ui/hooks/useShakeOnError.js";
import { serializeShakeTrigger } from "@libreloom/ui/utils/shake.js";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const ICONS = {
  username: User,
  password: Lock,
  email: Mail,
};

/**
 * @param {{ label?: any, name: any, type?: string, value: any, onChange: any, onBlur?: any, placeholder?: any, error?: any, shake?: unknown, shakeEnabled?: boolean, loading?: boolean, icon?: any, required?: boolean, disabled?: boolean, autoComplete?: any, minLength?: number, surface?: "primary"|"secondary" }} _
 */
export default function FormInput({
  label,
  name,
  type = "text",
  value,
  onChange,
  onBlur,
  placeholder,
  error,
  shake,
  shakeEnabled = true,
  loading = false,
  icon,
  required = false,
  disabled = false,
  autoComplete,
  minLength,
  surface = "secondary",
}) {
  const [showPassword, setShowPassword] = useState(false);
  const fieldRef = useRef(null);
  const Icon = icon ? ICONS[icon] : null;
  const isPassword = type === "password";

  const shakeOptions = loading !== undefined ? { loading } : undefined;

  // One hook for both signals: two on the same field would shake and buzz twice.
  // `shakeEnabled={false}` still shows the error and reddens the label, but
  // never shakes: for errors that are not proven to be this field's fault.
  const shakeTrigger = shakeEnabled
    ? serializeShakeTrigger(error) || serializeShakeTrigger(shake)
    : "";
  useShakeOnError(shakeTrigger, fieldRef, shakeOptions);

  return (
    <div className="mb-4">
      {label && (
        <FieldLabel
          htmlFor={name}
          surface={surface}
          required={required}
          className="mb-1"
          error={error}
          shake={shake}
          loading={loading}
        >
          {label}
        </FieldLabel>
      )}
      {isPassword ? (
        <div ref={fieldRef} className="relative">
          <input
            data-slot="input"
            id={name}
            name={name}
            type={showPassword ? "text" : "password"}
            value={value}
            onChange={onChange}
            onBlur={onBlur}
            placeholder={placeholder}
            disabled={disabled}
            autoComplete={autoComplete}
            minLength={minLength}
            aria-invalid={!!error || !!shake}
            aria-describedby={error ? `${name}-error` : undefined}
            className={cn(
              "w-full py-2 border-2 rounded-pill outline-none",
              "surface-secondary disabled:opacity-50 disabled:cursor-not-allowed",
              Icon ? "pl-11" : "pl-5",
              "pr-11",
              error ? "border-error focus:border-error" : "border-primary/30 focus:border-accent",
            )}
          />
          <button
            type="button"
            onClick={() => setShowPassword(!showPassword)}
            className="absolute right-4 top-1/2 -translate-y-1/2 hover:text-primary focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-secondary no-focus-outline rounded-pill p-1"
            aria-label={showPassword ? "Hide password" : "Show password"}
          >
            {showPassword ? <EyeOff size={ICON_SIZE.md} /> : <Eye size={ICON_SIZE.md} />}
          </button>
        </div>
      ) : (
        <div className="relative">
          {Icon && (
            <Icon
              size={ICON_SIZE.md}
              className="absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none z-10"
            />
          )}
          <input
            ref={fieldRef}
            data-slot="input"
            id={name}
            name={name}
            type={type}
            value={value}
            onChange={onChange}
            onBlur={onBlur}
            placeholder={placeholder}
            disabled={disabled}
            autoComplete={autoComplete}
            minLength={minLength}
            aria-invalid={!!error || !!shake}
            aria-describedby={error ? `${name}-error` : undefined}
            className={cn(
              "w-full py-2 border-2 rounded-pill outline-none",
              "surface-secondary disabled:opacity-50 disabled:cursor-not-allowed",
              Icon ? "pl-11" : "pl-5",
              "pr-11",
              error ? "border-error focus:border-error" : "border-primary/30 focus:border-accent",
            )}
          />
        </div>
      )}
      {error && (
        <p id={`${name}-error`} className="text-error text-xs mt-1 px-5 animate-fade-in-up">
          {error}
        </p>
      )}
    </div>
  );
}

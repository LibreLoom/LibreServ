import PropTypes from "prop-types";
import { useRef } from "react";
import { AlertCircle, AlertTriangle, CheckCircle, Info, X } from "lucide-react";
import { cva } from "class-variance-authority";
import { cn } from "../../lib/utils";
import useShakeOnError from "../../hooks/useShakeOnError";
import { calloutShakeTrigger } from "../../utils/shake";
import { haptic } from "../../utils/haptics";
import { ICON_SIZE } from "../../lib/ui-tokens";
import PathText from "./PathText.jsx";

const calloutTones = cva(
  "m-state m-late border p-3",
  {
    variants: {
      tone: {
        success: "bg-success/20 border-success/30",
        warning: "bg-warning/20 border-warning/30",
        error: "bg-error/20 border-error/30",
        info: "bg-info/20 border-info/30",
        neutral: "bg-primary/10 border-primary/20",
      },
      rounded: {
        "large-element": "rounded-large-element",
        pill: "rounded-pill",
        card: "rounded-card",
      },
    },
    defaultVariants: {
      tone: "info",
      rounded: "large-element",
    },
  }
);

const TONE_ICONS = {
  success: CheckCircle,
  warning: AlertTriangle,
  error: AlertCircle,
  info: Info,
  neutral: Info,
};

const TONE_TEXT = {
  success: "text-success",
  warning: "text-warning",
  error: "text-error",
  info: "text-info",
  neutral: "",
};

/**
 * @typedef {object} CalloutProps
 * @property {"success"|"warning"|"error"|"info"|"neutral"} [tone]
 * @property {import("react").ElementType|null} [icon] Auto from tone; pass null to suppress.
 * @property {import("react").ReactNode} [title] Mono heading (the surface's text color; the icon carries the tone).
 * @property {import("react").ReactNode} [children] Body (the surface's text color, readable on the tint).
 * @property {"primary"|"secondary"} [surface] Surface this sits on. Default "secondary" (a card).
 * @property {import("react").ReactNode} [action] Right-aligned action node.
 * @property {() => void} [onDismiss] Renders a dismiss button.
 * @property {"large-element"|"pill"|"card"} [rounded]
 * @property {string} [className]
 */

/** @param {CalloutProps} props */
export default function Callout({
  tone = "info",
  icon,
  title,
  children,
  action,
  onDismiss,
  rounded = "large-element",
  surface = "secondary",
  className = "",
}) {
  const Icon = icon !== undefined ? icon : TONE_ICONS[tone] || TONE_ICONS.info;
  const textClass = TONE_TEXT[tone] || TONE_TEXT.info;
  // A tint keeps the surrounding surface's text token, so the body names the
  // surface it sits on: cards read in text-primary, the page in text-secondary.
  const bodyText = surface === "primary" ? "text-secondary" : "text-primary";
  const calloutRef = useRef(null);
  const shakeTrigger = calloutShakeTrigger(tone, title, children);

  useShakeOnError(shakeTrigger, calloutRef);

  return (
    <div
      ref={calloutRef}
      data-slot="alert"
      data-tone={tone}
      className={cn(calloutTones({ tone, rounded }), className)}
      role={tone === "error" ? "alert" : "status"}
    >
      <div className="flex items-start gap-3">
        {Icon && <Icon size={ICON_SIZE.xl} className={cn(textClass, "shrink-0 mt-0.5")} aria-hidden="true" />}
        <div className="flex-1 min-w-0">
          {title && <p className={cn("font-mono text-sm mb-1", bodyText)}>{title}</p>}
          {children && (
            <div className={cn("text-sm", bodyText)}>
              {typeof children === "string" ? <PathText text={children} /> : children}
            </div>
          )}
        </div>
        {action && <div className="shrink-0">{action}</div>}
        {onDismiss && (
          <button
            type="button"
            onClick={() => {
              haptic("light");
              onDismiss();
            }}
            className={cn(
              "m-state m-press shrink-0 cursor-pointer hover:bg-primary/20 rounded-pill p-1.5",
              "focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 no-focus-outline",
              textClass
            )}
            aria-label="Dismiss"
          >
            <X size={ICON_SIZE.md} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

Callout.propTypes = {
  tone: PropTypes.oneOf(["success", "warning", "error", "info", "neutral"]),
  icon: PropTypes.elementType,
  title: PropTypes.node,
  children: PropTypes.node,
  action: PropTypes.node,
  onDismiss: PropTypes.func,
  rounded: PropTypes.oneOf(["large-element", "pill", "card"]),
  surface: PropTypes.oneOf(["primary", "secondary"]),
  className: PropTypes.string,
};

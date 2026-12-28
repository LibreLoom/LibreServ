import PropTypes from "prop-types";
import { cva } from "class-variance-authority";
import { cn } from "../../lib/utils";
import { haptic } from "../../utils/haptics";
import { ICON_SIZE } from "../../lib/ui-tokens";

const toggleTrackVariants = cva(
  "m-switch m-state relative inline-flex h-7 w-12 shrink-0 items-center rounded-pill focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2",
  {
    variants: {
      checked: {
        // Checked track color is surface-aware — set in the component.
        true: "",
        false: "bg-current/20",
      },
      disabled: {
        true: "opacity-50 cursor-not-allowed",
        false: "cursor-pointer",
      },
    },
    defaultVariants: {
      checked: false,
      disabled: false,
    },
  }
);

/**
 * @typedef {object} ToggleProps
 * @property {boolean} checked
 * @property {(checked: boolean) => void} onChange
 * @property {string} [label]
 * @property {string} [description]
 * @property {boolean} [disabled]
 * @property {import('react').ElementType} [iconOn]
 * @property {import('react').ElementType} [iconOff]
 * @property {import('react').ReactNode} [badge]
 * @property {"primary"|"secondary"} [surface]
 * @property {string} [className]
 * @property {string} [labelClassName]
 * @property {string} [ariaLabel]
 * @property {string} [describedBy]
 */

/** @param {ToggleProps} props */
export default function Toggle({
  checked,
  onChange,
  label,
  description,
  disabled = false,
  iconOn,
  iconOff,
  badge,
  surface = "secondary",
  className = "",
  labelClassName = "",
  ariaLabel,
  describedBy,
}) {
  const IconOn = iconOn;
  const IconOff = iconOff;
  const descriptionId = label ? `toggle-desc-${label.toLowerCase().replace(/\s+/g, "-")}` : undefined;
  const onPrimary = surface === "primary";
  const labelText = onPrimary ? "text-secondary" : "text-primary";
  // On: solid track in the surface's text color, thumb punched out in the
  // backdrop color. Off: faint track, solid thumb. Icons contrast the thumb.
  const checkedTrack = onPrimary ? "surface-secondary" : "surface-primary";
  const thumbClass = checked
    ? onPrimary ? "surface-primary" : "surface-secondary"
    : onPrimary ? "surface-secondary" : "surface-primary";

  return (
    <div className={cn("flex items-center justify-between", className)}>
      {(label || description) && (
        <div className="flex-1 min-w-0 pr-4">
          {label && (
            <div className="flex items-center gap-2">
              <span className={cn("text-base", labelText, labelClassName)}>{label}</span>
              {badge}
            </div>
          )}
          {description && (
            <div id={descriptionId} className={cn("text-xs mt-0.5", labelText)}>
              {description}
            </div>
          )}
        </div>
      )}
      <button
        type="button"
        data-slot="switch"
        onClick={() => {
          haptic("light");
          onChange(!checked);
        }}
        disabled={disabled}
        className={cn(toggleTrackVariants({ checked, disabled }), checked && checkedTrack)}
        data-no-press-scale=""
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel || label || "Toggle"}
        aria-describedby={describedBy || (description ? descriptionId : undefined)}
      >
        <span
          data-slot="switch-thumb"
          className={cn(
            "m-switch-thumb inline-flex h-5 w-5 items-center justify-center rounded-full",
            thumbClass,
            checked ? "translate-x-6" : "translate-x-1"
          )}
        >
          <span className="flex h-full w-full items-center justify-center">
            {IconOn && checked && <IconOn size={ICON_SIZE.xs} />}
            {IconOff && !checked && <IconOff size={ICON_SIZE.xs} />}
          </span>
        </span>
      </button>
    </div>
  );
}

Toggle.propTypes = {
  checked: PropTypes.bool.isRequired,
  onChange: PropTypes.func.isRequired,
  label: PropTypes.string,
  description: PropTypes.string,
  disabled: PropTypes.bool,
  iconOn: PropTypes.elementType,
  iconOff: PropTypes.elementType,
  badge: PropTypes.node,
  surface: PropTypes.oneOf(["primary", "secondary"]),
  className: PropTypes.string,
  labelClassName: PropTypes.string,
  ariaLabel: PropTypes.string,
  describedBy: PropTypes.string,
};

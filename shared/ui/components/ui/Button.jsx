/**
 * Button — the canonical button primitive, built on shadcn/ui architecture.
 *
 * ═══════════════════════════════════════════════════════════════════════
 * CONVENTION — when to use each variant
 * ═══════════════════════════════════════════════════════════════════════
 *
 * 1. SOLID (color invert on hover) — the default. Use for actions.
 *    primary   — page-bg fill. Hover -> secondary. Use on CARDS only.
 *                The single most important action on a card surface.
 *    secondary — card-bg fill. Hover -> primary. Use on the PAGE only.
 *                The primary action when rendered directly on the page bg.
 *    accent    — CAUTION/DANGER fill. Hover -> surface-aware invert. Use for
 *                actions that are destructive, hard to undo, or have
 *                significant side effects: "Remove", "Revoke",
 *                "Reset Password", "Force Update", "Deactivate", etc.
 *    danger    — error fill. Hover -> primary text. SEVERE destructive
 *                actions ONLY: "Delete", "Uninstall", "Factory Reset", "Erase".
 *
 *    The only scale animation is the press-down to 95% while clicked
 *    (transform-based, no layout shift). Hover changes colors/ring only.
 *    primary/secondary are surface-restricted: their bg is a surface
 *    color, so they only contrast on the OPPOSITE surface. Their hover
 *    inverts and adds a ring, so the button never vanishes.
 *    Accent is reserved for caution/danger and outlines — never use the
 *    accent variant as a generic "highlighted" or "selected" button.
 *
 * 2. OUTLINE (transparent, fills on hover) — medium emphasis.
 *    Use for secondary actions, especially Cancel/Back/Dismiss.
 *    Never use for the primary action on a modal.
 *
 * 3. TINT-ON-HOVER (transparent, subtle bg tint on hover) — use SPARINGLY.
 *    ghost — icon-only toolbar buttons, copy buttons. Tight spaces only.
 *    nav   — sidebar/navigation only.
 *    Never use ghost/nav for labeled action buttons — use outline instead.
 *
 * SURFACE PROP — name the BACKDROP the button sits on:
 *    surface="primary"   the button sits on the page background (bg-primary).
 *    surface="secondary" the button sits on a card/modal (bg-secondary). DEFAULT.
 *    Outline and ghost derive contrasting chrome from it automatically —
 *    a button can never blend into its own backdrop.
 *
 * ═══════════════════════════════════════════════════════════════════════
 */
// @ts-nocheck
import { Children, useRef, useState, cloneElement, isValidElement } from "react";
import PropTypes from "prop-types";
import { cva } from "class-variance-authority";
import { cn } from "../../lib/utils";
import { useSmoothResize } from "../../hooks/useSmoothResize";
import { haptic } from "../../utils/haptics";
import Spinner from "./Spinner.jsx";
import { InfoHint, Tooltip } from "./Tooltip.jsx";

// Minimal Slot implementation — merges props onto the single element child.
// Replaces the radix-ui Slot dependency for the asChild pattern. Tolerates
// `false`/null conditional siblings by picking the first real element.
function Slot({ children, ...props }) {
  const child = Children.toArray(children).find(isValidElement);
  if (!child) return null;
  return cloneElement(child, {
    ...props,
    ...child.props,
    className: cn(props.className, child.props.className),
  });
}

export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 rounded-pill font-medium motion-safe:transition-all active:motion-safe:scale-95 outline-none no-focus-outline focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
  {
    variants: {
      variant: {
        // SOLID — surface-aware inversion on hover
        primary: "surface-primary hover:bg-secondary hover:text-primary hover:ring-2 hover:ring-primary",
        secondary: "surface-secondary hover:bg-primary hover:text-secondary hover:ring-2 hover:ring-secondary",
        accent: "bg-accent text-primary hover:bg-secondary hover:text-primary hover:ring-2 hover:ring-accent",
        danger: "bg-error text-secondary hover:text-primary",
        nav: "bg-transparent text-secondary hover:bg-secondary/10",
        // OUTLINE — transparent, fills on hover (surface-aware via compound variants)
        outline: "bg-transparent border-2",
        // TINT-ON-HOVER (surface-aware via compound variants)
        ghost: "bg-transparent",
      },
      size: {
        sm: "px-3 py-1.5 text-xs",
        md: "px-4 py-2 text-sm",
        lg: "px-6 py-3 text-base",
        icon: "p-2",
        iconSm: "p-1.5",
      },
      surface: {
        primary: "focus-visible:ring-offset-primary",
        secondary: "focus-visible:ring-offset-secondary",
      },
      fullWidth: {
        true: "w-full",
        false: "",
      },
      smoothResize: {
        true: "whitespace-nowrap",
        false: "",
      },
    },
    compoundVariants: [
      // Ghost/outline: `surface` names the BACKDROP the button sits on
      // ("primary" = page bg, "secondary" = card). The chrome is always the
      // contrasting token, so the button can never blend into its backdrop.
      { variant: "ghost", surface: "primary", class: "text-secondary hover:bg-secondary/10" },
      { variant: "ghost", surface: "secondary", class: "text-primary hover:bg-primary/10" },
      // Outline: border/text contrasts with the backdrop; hover inverts.
      { variant: "outline", surface: "primary", class: "border-secondary text-secondary hover:bg-secondary hover:text-primary" },
      { variant: "outline", surface: "secondary", class: "border-primary text-primary hover:bg-primary hover:text-secondary" },
      // Caution/destructive variants share an error focus ring.
      { variant: "accent", surface: "primary", class: "focus-visible:ring-error focus-visible:ring-offset-primary" },
      { variant: "accent", surface: "secondary", class: "focus-visible:ring-error focus-visible:ring-offset-secondary" },
      { variant: "danger", surface: "primary", class: "focus-visible:ring-error focus-visible:ring-offset-primary" },
      { variant: "danger", surface: "secondary", class: "focus-visible:ring-error focus-visible:ring-offset-secondary" },
    ],
    defaultVariants: {
      variant: "primary",
      size: "md",
      surface: "secondary",
      fullWidth: false,
      smoothResize: true,
    },
  }
);

// [resting, hover] label colours of a button, for the info icon laid over it.
function hintColors(variant, surface) {
  const onPage = surface === "primary";
  if (variant === "primary") return ["text-secondary", "peer-hover:text-primary"];
  if (variant === "secondary") return ["text-primary", "peer-hover:text-secondary"];
  if (variant === "accent") return ["text-primary", "peer-hover:text-primary"];
  if (variant === "danger") return ["text-secondary", "peer-hover:text-primary"];
  if (variant === "outline") {
    return onPage ? ["text-secondary", "peer-hover:text-primary"] : ["text-primary", "peer-hover:text-secondary"];
  }
  return onPage ? ["text-secondary", ""] : ["text-primary", ""];
}

/**
 * @param {{
 *   children?: any, variant?: string, size?: string, loading?: boolean,
 *   disabled?: boolean, type?: "button" | "reset" | "submit", className?: string,
 *   smoothResize?: boolean, fullWidth?: boolean, surface?: "primary"|"secondary",
 *   active?: boolean, asChild?: boolean, [key: string]: any
 * }}
 *
 * smoothResize defaults to true — every button animates width changes with M3
 * easing. Pass smoothResize={false} to opt out. It auto-disables when the
 * button's width is layout-determined (fullWidth prop, or a w-full/flex-1/
 * arbitrary-width className) since a pinned px width would fight the layout.
 */
export default function Button({
  children,
  variant = "primary",
  size = "md",
  loading = false,
  disabled = false,
  type = "button",
  smoothResize = true,
  fullWidth = false,
  surface = "secondary",
  active = false,
  asChild = false,
  className = "",
  tooltip,
  hint,
  title,
  onClick,
  haptic: hapticProp,
  autoFocus = false,
  ref: externalRef,
  ...props
}) {
  const internalRef = useRef(null);
  const handleRef = (node) => {
    internalRef.current = node;
    if (typeof externalRef === "function") {
      externalRef(node);
    } else if (externalRef && typeof externalRef === "object") {
      externalRef.current = node;
    }
  };

  // Width is layout-determined (flex/grid stretch or explicit w-*) — a pinned
  // px width from useSmoothResize would override the layout, so skip it.
  const stretchy = /(^|\s)(w-full|flex-1|basis-|grow|w-\[[^\]]+\])(\s|$)/.test(className);
  const resizeX = smoothResize && !fullWidth && !stretchy;

  useSmoothResize(internalRef, { x: resizeX });

  const cvaProps = { variant, size, surface, fullWidth, smoothResize: resizeX };
  const buttonClass = cn(buttonVariants(cvaProps), className);

  // Haptic feedback on every press — destructive actions get a harsh buzz,
  // significant actions (accent submit) get a heavy tap, ghost/outline get light,
  // nav buttons get selection, standard taps get medium.
  const handleClick = (event) => {
    let pattern = hapticProp;
    if (pattern === undefined) {
      if (variant === "danger") pattern = "error";
      else if (variant === "accent") pattern = "heavy";
      else if (variant === "ghost" || variant === "outline") pattern = "light";
      else if (variant === "nav") pattern = "selection";
      else pattern = "medium";
    }
    if (pattern) haptic(pattern);
    onClick?.(event);
  };

  // An icon button's spinner layer (a dozen nodes) mounts the first time it
  // loads and then stays for its exit slide. Lists mount hundreds of icon
  // buttons that never load, and the idle layer was most of their DOM.
  const [spinnerStaged, setSpinnerStaged] = useState(loading);
  if ((size === "icon" || size === "iconSm") && loading && !spinnerStaged) setSpinnerStaged(true);
  // Labeled buttons stage the overlay too, so the label fades back in while
  // the spinner fades out instead of flashing an empty control between.
  const [labelSpinnerStaged, setLabelSpinnerStaged] = useState(loading);
  if (!(size === "icon" || size === "iconSm") && loading && !labelSpinnerStaged) {
    setLabelSpinnerStaged(true);
  }

  // asChild: style the child element (e.g. a router Link or anchor) as a
  // Button. Button-only attributes (type, disabled) don't apply to links.
  const nativeTitle = tooltip ? undefined : title;
  const isIconOnly = size === "icon" || size === "iconSm";
  const sharedProps = {
    ref: handleRef,
    autoFocus: autoFocus || undefined,
    "data-slot": "button",
    "data-surface": surface,
    "data-variant": variant,
    "aria-pressed": active || undefined,
    // Icon-only buttons have no text content, so the tooltip doubles as the
    // accessible name. Callers can still override via an explicit aria-label.
    "aria-label": isIconOnly && typeof tooltip === "string" ? tooltip : undefined,
    className: buttonClass,
    onClick: handleClick,
    title: nativeTitle,
    ...props,
  };

  if (asChild) {
    const linkButton = (
      <Slot
        {...sharedProps}
        aria-disabled={disabled || loading || undefined}
      >
        {children}
      </Slot>
    );
    return tooltip ? (
      <Tooltip content={tooltip} surface={surface}>
        {linkButton}
      </Tooltip>
    ) : (
      linkButton
    );
  }

  const spinnerSize = size === "sm" || size === "iconSm" ? "sm" : size === "lg" ? "lg" : "md";
  const iconOnly = isIconOnly;

  const buttonEl = (
    <button
      {...sharedProps}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
    >
      {iconOnly ? (
        /* Icon buttons swap glyph-for-spinner: the icon lifts up and out
           while the spinner rises into place from below, both clipped by
           the wrapper. Under reduced motion the state flips instantly. */
        // The clip only matters once the spinner exists; idle, it would add
        // a clip to every icon in a long list for nothing.
        <span className={spinnerStaged ? "relative inline-flex overflow-hidden" : "relative inline-flex"}>
          <span
            className={cn(
              "inline-flex motion-safe:transition-all motion-safe:ease-[var(--motion-easing-emphasized)]",
              loading && "-translate-y-full opacity-0 will-change-transform",
            )}
            style={{ transitionDuration: "var(--motion-duration-medium2)" }}
          >
            {children}
          </span>
          {spinnerStaged ? (
            <span
              aria-hidden={!loading}
              className={cn(
                // starting: rises from below the clip on the frame it mounts.
                "absolute inset-0 inline-flex items-center justify-center motion-safe:transition-all motion-safe:ease-[var(--motion-easing-emphasized)] starting:translate-y-full starting:opacity-0",
                loading ? "translate-y-0 opacity-100" : "translate-y-full opacity-0",
                loading && "will-change-transform",
              )}
              style={{ transitionDuration: "var(--motion-duration-medium2)" }}
            >
              <Spinner decorative paused={!loading} size={spinnerSize} className="pointer-events-none" />
            </span>
          ) : null}
          {loading && <span className="sr-only">Loading</span>}
        </span>
      ) : (
        /* Labeled buttons keep their exact size while loading. A spinner
           that sits in the flow widens the button by its own width, which
           shoved the label — and every neighbour in the row — sideways on
           click. Instead the label fades where it is and a centered spinner
           fades in over it, so only the paint changes. */
        <span className="relative inline-flex items-center justify-center">
          <span
            className={cn(
              "inline-flex items-center justify-center gap-2",
              "motion-safe:transition-opacity motion-safe:ease-[var(--motion-easing-emphasized)]",
              loading && "opacity-0",
            )}
            style={{ transitionDuration: "var(--motion-duration-short3)" }}
          >
            {children}
          </span>
          {labelSpinnerStaged ? (
            <span
              aria-hidden={!loading}
              className={cn(
                "pointer-events-none absolute inset-0 inline-flex items-center justify-center",
                "motion-safe:transition-opacity motion-safe:ease-[var(--motion-easing-emphasized)]",
                loading ? "opacity-100" : "opacity-0",
              )}
              style={{ transitionDuration: "var(--motion-duration-short3)" }}
            >
              <Spinner decorative paused={!loading} size={spinnerSize} />
            </span>
          ) : null}
          {loading ? <span className="sr-only">Loading</span> : null}
        </span>
      )}
    </button>
  );

  if (hint) {
    // A button cannot hold another button, so the info icon sits over the
    // pill's right edge as a sibling. It takes the label's colour, hover included.
    const [rest, hover] = hintColors(variant, surface);
    return (
      <span className="relative inline-flex">
        {cloneElement(buttonEl, {
          className: cn(buttonEl.props.className, "peer pr-10"),
        })}
        <span
          className={cn(
            "pointer-events-none absolute inset-y-0 right-2 inline-flex items-center",
            "motion-safe:transition-colors",
            rest,
            hover,
          )}
        >
          <span className="pointer-events-auto inline-flex">
            <InfoHint
              label={hint.label}
              content={hint.content}
              surface={surface}
              triggerClassName="text-inherit"
            />
          </span>
        </span>
      </span>
    );
  }

  if (tooltip) {
    return (
      <Tooltip content={tooltip} surface={surface}>
        {buttonEl}
      </Tooltip>
    );
  }

  return buttonEl;
}

Button.propTypes = {
  children: PropTypes.node,
  variant: PropTypes.oneOf(["primary", "secondary", "accent", "danger", "ghost", "outline", "nav"]),
  size: PropTypes.oneOf(["sm", "md", "lg", "icon", "iconSm"]),
  loading: PropTypes.bool,
  disabled: PropTypes.bool,
  type: PropTypes.oneOf(["button", "submit", "reset"]),
  smoothResize: PropTypes.bool,
  fullWidth: PropTypes.bool,
  surface: PropTypes.oneOf(["primary", "secondary"]),
  active: PropTypes.bool,
  asChild: PropTypes.bool,
  className: PropTypes.string,
  tooltip: PropTypes.node,
  hint: PropTypes.object,
  title: PropTypes.string,
  autoFocus: PropTypes.bool,
  ref: PropTypes.oneOfType([
    PropTypes.func,
    PropTypes.shape({ current: PropTypes.any }),
  ]),
};

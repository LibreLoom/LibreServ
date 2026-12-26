import { cloneElement } from "react";
import PropTypes from "prop-types";
import { cn } from "../../lib/utils";
import { Tooltip } from "./Tooltip.jsx";
import { haptic } from "../../utils/haptics.js";

/**
 * LayeredPill — the dual-layer segmented pill (settled format, do not deviate).
 *
 * Outer primary track (the 404 path pill, inverted: it sits on cards, which are
 * secondary) with a secondary
 * chip inset by the same amount on every side, so its curve is concentric
 * with the track's; then the trailing segment — an action button (when
 * `onAction` is given) or static text (when not). Each
 * segment sizes to its own content; the wrap container keeps them on one line
 * unless there's no space, then the whole pill expands to two lines.
 *
 * The trailing segment is ALWAYS mounted and animates its width in/out
 * (grid-template-columns 0fr -> 1fr + opacity). When `actionLabel` is null the
 * segment collapses to zero width instead of unmounting, so content that
 * arrives later (usage figures, statuses fetched after mount) grows the pill
 * smoothly instead of snapping.
 *
 * Usage (email code verification):
 *   <LayeredPill
 *     icon={<Mail size={12} />}
 *     actionIcon={<RotateCw size={11} />}
 *     actionLabel={cooldown > 0 ? `Resend (${cooldown}s)` : "Resend"}
 *     onAction={onResend}
 *     actionDisabled={cooldown > 0}
 *   >
 *     Code sent to {email}
 *   </LayeredPill>
 *
 * @param {{
 *   icon?: React.ReactElement,
 *   children: React.ReactNode,
 *   actionIcon?: React.ReactElement,
 *   actionLabel?: React.ReactNode,  // null/undefined -> collapsed trailing segment
 *   onAction?: () => void,
 *   actionDisabled?: boolean,
 *   actionAriaLabel?: string,
 *   noWrap?: boolean,  // keep the action beside the text; long text is cut off with … instead of wrapping
 *   actionHaptic?: boolean,  // false when onAction opens something that buzzes itself
 *   actionIconOnly?: boolean,  // icon-only action: a square segment so the icon sits centered in the track's rounded end
 *   actionRef?: React.Ref<HTMLButtonElement>,
 *   surface?: "primary" | "secondary",  // the BACKDROP it sits on; "secondary" (default) = a card, "primary" = the page or a card's panel — the layers invert so the track never melts into it
 *   mono?: boolean,
 *   title?: string,
 *   className?: string,
 * }} props
 */
export default function LayeredPill({
  icon,
  children,
  actionIcon,
  actionLabel,
  onAction,
  actionDisabled = false,
  actionAriaLabel,
  actionHaptic = true,
  actionIconOnly = false,
  noWrap = false,
  actionRef,
  surface = "secondary",
  mono = false,
  title,
  className,
}) {
  const chipIcon = icon
    ? cloneElement(icon, { className: cn("shrink-0", icon.props?.className) })
    : null;
  const btnIcon = actionIcon
    ? cloneElement(actionIcon, { className: cn("shrink-0", actionIcon.props?.className) })
    : null;
  const onPage = surface === "primary";
  const segmentBase = cn(
    "flex items-center gap-1 whitespace-nowrap text-xs py-1 rounded-pill",
    onPage ? "text-primary" : "text-secondary",
    actionIconOnly ? "size-6 justify-center p-0" : "pl-2 pr-4",
    mono && "font-mono",
  );
  const hasAction = actionLabel != null && actionLabel !== "";
  const chipSurface = onPage ? "surface-primary" : "surface-secondary";
  const pill = (
    <div
      className={cn(
        "inline-flex max-w-full items-center rounded-pill text-xs",
        // A single border keeps both curves concentric at fractional zoom.
        hasAction
          ? ["p-1", onPage ? "surface-secondary" : "surface-primary"]
          : ["border-4 border-current", chipSurface],
        noWrap ? "flex-nowrap" : "flex-wrap",
        className,
      )}
    >
      <span
        className={cn(
          "flex items-center gap-1.5 whitespace-nowrap rounded-pill py-1 px-3",
          chipSurface,
          noWrap && "min-w-0",
          mono && "font-mono",
        )}
      >
        {chipIcon} {noWrap ? <span className="truncate">{children}</span> : children}
      </span>
      {/* Trailing segment — always mounted; collapses via the grid-track
          trick (grid-template-columns 0fr -> 1fr) so content arriving later
          grows the pill smoothly instead of snapping. shrink-0 preserves the
          wrap-to-two-lines behavior when the pill has no room. */}
      <span
        aria-hidden={!hasAction}
        data-open={hasAction ? "true" : "false"}
        className={cn(
          "grid shrink-0 min-w-0 overflow-hidden",
          "m-slide",
          hasAction ? "grid-cols-[1fr] opacity-100" : "grid-cols-[0fr] opacity-0",
        )}
      >
        {/* The gap before the segment lives on an inner wrapper: padding on the
            collapsing item itself would stay 4px wide at 0fr. */}
        <span className="min-w-0 overflow-hidden">
          <span className="block pl-1">
            {onAction && hasAction ? (
              <button
                ref={actionRef}
                type="button"
                onClick={() => {
                  if (actionHaptic) haptic("light");
                  onAction();
                }}
                disabled={actionDisabled}
                aria-label={actionAriaLabel}
                className={cn(
                  segmentBase,
                  "m-state m-press cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
                  actionIconOnly
                    ? // An icon alone has no edge of its own, so it keeps a 1px outline,
                      // and fills with the chip's color on hover (dots invert with it).
                      cn(
                        "ring-1 ring-inset ring-current",
                        onPage
                          ? "enabled:hover:bg-primary enabled:hover:text-secondary"
                          : "enabled:hover:bg-secondary enabled:hover:text-primary",
                      )
                    : "enabled:hover:ring-1 enabled:hover:ring-inset enabled:hover:ring-accent enabled:hover:underline underline-offset-2",
                )}
              >
                {btnIcon} {actionLabel}
              </button>
            ) : (
              <span className={segmentBase}>{btnIcon} {actionLabel}</span>
            )}
          </span>
        </span>
      </span>
    </div>
  );
  return title ? (
    <Tooltip content={title} surface="secondary">
      {pill}
    </Tooltip>
  ) : (
    pill
  );
}

LayeredPill.propTypes = {
  icon: PropTypes.element,
  children: PropTypes.node.isRequired,
  actionIcon: PropTypes.element,
  actionLabel: PropTypes.node,
  onAction: PropTypes.func,
  actionDisabled: PropTypes.bool,
  actionAriaLabel: PropTypes.string,
  actionHaptic: PropTypes.bool,
  actionIconOnly: PropTypes.bool,
  noWrap: PropTypes.bool,
  surface: PropTypes.oneOf(["primary", "secondary"]),
  actionRef: PropTypes.oneOfType([
    PropTypes.func,
    PropTypes.shape({ current: PropTypes.elementType }),
  ]),
  mono: PropTypes.bool,
  title: PropTypes.string,
  className: PropTypes.string,
};
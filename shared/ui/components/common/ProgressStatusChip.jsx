import PropTypes from "prop-types";
import { cn } from "../../lib/utils.js";

/**
 * A compact "still working" chip: a pulsing dot, a short state and count.
 * The parent must be a container (`@container`) so the label can collapse to
 * just the dot when space runs out, then to the dot and count, without
 * measuring anything in JavaScript.
 *
 * @param {{
 *   label: string,
 *   detail?: string | null,
 *   ariaLabel?: string,
 *   active?: boolean,
 *   surface?: "primary" | "secondary",
 *   className?: string,
 *   dataSlot?: string,
 * }} props
 */
export default function ProgressStatusChip({
  label,
  detail = null,
  ariaLabel,
  active = true,
  surface = "primary",
  className = "",
  dataSlot = "progress-status-chip",
}) {
  const summary = [label, detail].filter(Boolean).join(" · ");
  return (
    <span
      role="status"
      aria-label={ariaLabel || summary}
      data-slot={dataSlot}
      className={cn(
        "inline-flex min-w-0 items-center gap-1.5 rounded-pill px-2 py-1 text-xs font-mono",
        surface === "primary" ? "surface-primary" : "surface-secondary",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-2 shrink-0 rounded-pill border-2 border-accent",
          active
            ? "motion-safe:animate-pulse"
            : surface === "primary"
              ? "surface-secondary"
              : "surface-primary",
        )}
      />
      <span className="hidden min-w-0 truncate @[34rem]:inline">{label}</span>
      {detail ? (
        <>
          <span aria-hidden="true" className="hidden @[34rem]:inline">·</span>
          <span className="hidden min-w-0 truncate @[22rem]:inline">{detail}</span>
        </>
      ) : null}
    </span>
  );
}

ProgressStatusChip.propTypes = {
  label: PropTypes.string.isRequired,
  detail: PropTypes.string,
  ariaLabel: PropTypes.string,
  active: PropTypes.bool,
  surface: PropTypes.oneOf(["primary", "secondary"]),
  className: PropTypes.string,
  dataSlot: PropTypes.string,
};

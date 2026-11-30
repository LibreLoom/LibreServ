import PropTypes from "prop-types";
import { cn } from "../../lib/utils.js";
import { Tooltip } from "../ui/Tooltip.jsx";

/**
 * A compact "still working" chip: a pulsing dot, a short state and count,
 * and a tooltip with the detail. The parent must be a container
 * (`@container`) so the label can collapse to just the dot when space runs
 * out, then to the dot and count, without measuring anything in JavaScript.
 *
 * @param {{
 *   label: string,
 *   detail?: string | null,
 *   rows: Array<{ label: string, value: import("react").ReactNode }>,
 *   note?: import("react").ReactNode,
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
  rows,
  note = null,
  ariaLabel,
  active = true,
  surface = "primary",
  className = "",
  dataSlot = "progress-status-chip",
}) {
  const summary = [label, detail].filter(Boolean).join(" · ");
  return (
    <Tooltip
      content={(
        <div>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1">
            {rows.map((row, index) => (
              <div key={`${row.label}-${index}`} className="contents">
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>
          {note ? <p className="mt-2">{note}</p> : null}
        </div>
      )}
      className={cn("shrink-0", className)}
      popupClassName="max-w-xs rounded-large-element px-3 py-2 text-xs leading-relaxed"
    >
      <button
        type="button"
        aria-label={ariaLabel || summary}
        data-slot={dataSlot}
        className={cn(
          "inline-flex min-w-0 cursor-help items-center gap-1.5 rounded-pill px-2 py-1 text-xs font-mono no-focus-outline",
          "focus-visible:ring-2 focus-visible:ring-accent",
          surface === "primary" ? "surface-primary" : "surface-secondary",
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
      </button>
    </Tooltip>
  );
}

ProgressStatusChip.propTypes = {
  label: PropTypes.string.isRequired,
  detail: PropTypes.string,
  rows: PropTypes.arrayOf(
    PropTypes.shape({
      label: PropTypes.string.isRequired,
      value: PropTypes.node.isRequired,
    }),
  ).isRequired,
  note: PropTypes.node,
  ariaLabel: PropTypes.string,
  active: PropTypes.bool,
  surface: PropTypes.oneOf(["primary", "secondary"]),
  className: PropTypes.string,
  dataSlot: PropTypes.string,
};

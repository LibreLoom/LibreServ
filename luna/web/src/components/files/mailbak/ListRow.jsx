import { cn } from "@libreloom/ui/lib/utils.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";

// The selected fill from FileRow.jsx: a little of the row's own text colour
// mixed into the card colour. Only theme CSS vars are mixed here.
// color-scan: ignore-next-line mixes theme CSS vars only (no hardcoded hex)
const SELECTED_BG = "bg-[color-mix(in_oklab,currentColor_14%,var(--secondary))]";

/**
 * One selectable row in a list: leading mark, title and subtitle, then meta
 * and trailing actions. Unselected it is a card; selected it keeps its size
 * (the border is always there) and dims the fill the way a file row does.
 * A row staged for deletion keeps its place, with a struck title and the
 * staged sentence instead of its subtitle.
 *
 * @param {{
 *   selected?: boolean,
 *   onClick?: (event: import("react").MouseEvent<HTMLButtonElement>) => void,
 *   leading?: import("react").ReactNode,
 *   title: import("react").ReactNode,
 *   subtitle?: import("react").ReactNode,
 *   meta?: import("react").ReactNode,
 *   trailing?: import("react").ReactNode,
 *   struck?: boolean,
 *   flipKey?: string,
 *   className?: string,
 * }} props
 */
export default function ListRow({
  selected = false,
  onClick,
  leading,
  title,
  subtitle,
  meta,
  trailing,
  struck = false,
  flipKey,
  className = "",
}) {
  return (
    <button
      type="button"
      data-slot="list-row"
      data-flip-key={flipKey}
      aria-current={selected ? "true" : undefined}
      onClick={(event) => {
        haptic("selection");
        onClick?.(event);
      }}
      className={cn(
        "flex w-full items-center gap-3 rounded-large-element border-2 border-transparent px-3 py-2 text-left m-state m-press-row",
        selected ? cn(SELECTED_BG, "text-primary") : "surface-secondary",
        className,
      )}
    >
      {leading ? <span className="shrink-0">{leading}</span> : null}
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate", struck && "line-through")}>{title}</span>
        {struck ? (
          <span className="block truncate text-sm">Deleted from this backup when you save</span>
        ) : subtitle ? (
          <span className="block truncate text-sm">{subtitle}</span>
        ) : null}
      </span>
      {meta ? <span className="shrink-0 text-sm">{meta}</span> : null}
      {trailing ? <span className="shrink-0">{trailing}</span> : null}
    </button>
  );
}

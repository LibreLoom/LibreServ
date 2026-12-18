import { cn } from "../../lib/utils";
import { Link } from "react-router-dom";
import { ICON_SIZE } from "../../lib/ui-tokens";
import { haptic } from "../../utils/haptics.js";

const variants = {
  default:
    "surface-primary hover:bg-secondary hover:text-primary hover:ring-primary mt-5 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2",
  inverted:
    "surface-secondary hover:bg-primary hover:text-secondary hover:ring-secondary mt-0 py-4 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2",
  // Same height as `default`: a destructive row in a sheet must not stand
  // taller than the actions around it. The old `py-4` made "Move to trash"
  // half again the size of every other row in the same list.
  danger:
    "bg-accent text-primary hover:bg-primary hover:text-accent hover:ring-accent mt-0 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2",
  nav: "text-primary hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2",
};

const activeVariants = {
  nav: "surface-primary focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2",
};

const alignments = {
  center: "justify-center",
  between: "justify-between",
  start: "justify-start",
};

// A row reads left to right; a tile stacks its icon over its label so a sheet
// of actions reads as one grid instead of five full-width bars.
const layouts = {
  row: "flex-row rounded-pill p-2",
  tile: "flex-col justify-start rounded-large-element px-2 py-3 text-center",
};

// The disc behind a tile's icon inverts the tile, so the glyph never sits on
// the same color as the sheet behind it. Each tile is its own hover group, so
// the disc flips with the tile instead of disappearing into its hover fill.
const tileDiscs = {
  default: "bg-secondary text-primary group-hover/cardbutton:bg-primary group-hover/cardbutton:text-secondary",
  // The destructive tile runs the pair the other way round: its fill is the
  // accent rather than a surface, so its disc starts as the inverted one and,
  // on hover, becomes the resting one.
  danger: "bg-primary text-secondary group-hover/cardbutton:bg-secondary group-hover/cardbutton:text-primary",
  inverted: "bg-primary text-secondary group-hover/cardbutton:bg-secondary group-hover/cardbutton:text-primary",
  nav: "bg-secondary text-primary",
};

/**
 * Standardized clickable "card" control. Renders as a route Link, an external
 * anchor, or a <button> (when `onClick` is given instead of `action`), so every
 * icon + label clickable can share one card style.
 *
 * @param {{
 *   action?: string,
 *   onClick?: (event: React.MouseEvent) => void,
 *   type?: "button" | "submit" | "reset",
 *   actionLabel?: string,
 *   variant?: "default" | "inverted" | "danger" | "nav",
 *   active?: boolean,
 *   align?: "center" | "between" | "start",
 *   layout?: "row" | "tile",
 *   className?: string,
 *   external?: boolean,
 *   icon?: import('react').ElementType,
 *   trailing?: import('react').ReactNode,
 *   ariaCurrent?: import('react').AriaAttributes["aria-current"],
 *   id?: string,
 *   children?: import('react').ReactNode,
 * }} props
 */
export default function CardButton({
  action,
  onClick,
  type = "button",
  actionLabel = "View all",
  variant = "default",
  active = false,
  align = "center",
  layout = "row",
  className = "",
  external = false,
  icon: Icon,
  trailing = null,
  ariaCurrent,
  id,
  children,
}) {
  const tile = layout === "tile";
  const variantClasses =
    (active && activeVariants[variant]) || variants[variant] || variants.default;
  const alignClass = tile ? "" : alignments[align] || alignments.center;
  const ringClass = variant === "nav" ? "" : "hover:ring-2 hover:ring-solid";
  // It still gets a scale-only transition so the press-down stays smooth.
  const transitionClass =
    "m-state m-press-card";

  const classes = cn(
    "group/cardbutton flex items-center gap-2 cursor-pointer",
    layouts[tile ? "tile" : "row"],
    transitionClass,
    ringClass,
    alignClass,
    variantClasses,
    className,
    "h-full w-full",
  );

  const handleClick = (event) => {
    haptic(variant === "nav" ? "selection" : variant === "danger" ? "error" : "medium");
    onClick?.(event);
  };

  const label = children ?? actionLabel;
  const content = (
    <>
      {Icon &&
        (tile ? (
          <span
            className={cn(
              "grid size-11 shrink-0 place-items-center rounded-pill",
              tileDiscs[variant] || tileDiscs.default,
            )}
          >
            <Icon size={ICON_SIZE.md} />
          </span>
        ) : (
          <Icon size={ICON_SIZE.md} className="shrink-0" />
        ))}
      <span
        className={cn(
          "text-sm font-medium",
          tile ? "leading-snug" : align !== "center" && "flex-1 text-left",
        )}
      >
        {label}
      </span>
      {trailing}
    </>
  );

  if (external) {
    return (
      <a
        data-slot="card-button"
        href={action}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={actionLabel}
        id={id}
        onClick={handleClick}
        className={classes}
      >
        {content}
      </a>
    );
  }

  if (action) {
    return (
      <Link
        data-slot="card-button"
        to={action}
        aria-label={actionLabel}
        aria-current={ariaCurrent}
        id={id}
        onClick={handleClick}
        className={classes}
      >
        {content}
      </Link>
    );
  }

  return (
    <button
      data-slot="card-button"
      type={type}
      onClick={handleClick}
      aria-label={actionLabel}
      aria-current={ariaCurrent}
      id={id}
      className={classes}
    >
      {content}
    </button>
  );
}
import { memo } from "react";
import PropTypes from "prop-types";
import { cn } from "../../lib/utils";
import { useAnimatedHeight } from "../../hooks/useAnimatedHeight";
import { ICON_SIZE } from "../../lib/ui-tokens";

/**
 * @typedef {object} CardProps
 * @property {import('react').ReactNode} [children]
 * @property {string} [className]
 * @property {boolean} [late] Content that arrives after the page is already on screen: fades in quickly. Cards on first paint stay still.
 * @property {boolean} [noHeightAnim]
 * @property {import('react').ElementType} [icon]
 * @property {import('react').ReactNode} [title]
 * @property {import('react').ReactNode} [headerActions]
 * @property {boolean} [padding]
 * @property {"primary"|"secondary"} [surface] Surface this card establishes. "secondary" (default) is the normal card surface (bg-secondary text-primary); "primary" inverts it (bg-primary text-secondary) for panels that should blend with the page.
 * @property {import('react').ElementType} [as] Render as a different element or component (e.g. Link, "button", "a"). Interactive props like `to`, `href`, `onClick`, `type` pass through via rest.
 * @property {(event: React.AnimationEvent) => void} [onAnimationEnd]
 * @property {Record<string, any>} [rest] Additional props spread onto the rendered element (for `as` consumers).
 */

/** @param {CardProps} props */
function Card({
  children,
  className = "",
  late = false,
  noHeightAnim = false,
  icon: Icon,
  title,
  headerActions,
  padding = true,
  surface = "secondary",
  as: As = "div",
  onAnimationEnd,
  ...rest
}) {
  const { outerRef, innerRef } = useAnimatedHeight(!noHeightAnim);

  const animationClass = late ? "pop-in" : "";

  const surfaceClasses =
    surface === "primary"
      ? "surface-primary border-2 border-secondary/30"
      : "surface-secondary";

  const hasHeader = title || Icon;
  const headerBorder = surface === "primary" ? "border-secondary/10" : "border-primary/10";
  // Custom radius (HeaderCard's rounded-pill) must replace the default card
  // curve. Tailwind does not treat rounded-pill as conflicting with
  // rounded-large-element, so skip the default when className sets one.
  const hasCustomRadius = /\brounded-/.test(className);
  // The radius utility itself, for the noHeightAnim clip that carries the
  // shape (see below).
  const customRadiusClass = className.match(/(?:^|\s)(rounded-[^\s]+)/)?.[1];

  const headerNode = hasHeader ? (
    <div className={cn("flex items-center justify-between px-4 py-3 border-b", headerBorder)}>
      <div className="flex items-center gap-2">
        {Icon && <Icon size={ICON_SIZE.lg} />}
        {/* surface-scan: ignore-next-line -- card title, mono is the heading face */}
        {title && <h2 className="font-mono font-normal">{title}</h2>}
      </div>
      {headerActions && <div className="flex items-center gap-2">{headerActions}</div>}
    </div>
  ) : null;

  if (noHeightAnim) {
    const card = (
      <As
        data-slot="card"
        data-surface={surface}
        className={cn(
          !hasCustomRadius && "rounded-large-element",
          surfaceClasses,
          padding && "p-5",
          !hasCustomRadius && animationClass,
          className
        )}
        onAnimationEnd={onAnimationEnd}
        {...rest}
      >
        {headerNode}
        {children}
      </As>
    );
    if (!hasCustomRadius) {
      return card;
    }
    // A custom radius is its own clip, exactly as on the animated path, so the
    // header's pill never falls back to rounded-large-element. This wrapper
    // deliberately keeps the layout className on the surface: without a height
    // animation there is no square-corner flash to clip, and moving padding or
    // flex sizing (HeaderCard consumers pass both) onto a new box would change
    // their layout. No overflow-hidden, so a ring on the surface is not cut
    // off; the surface already carries the same radius.
    return (
      <div
        data-slot="card-clip"
        className={cn(customRadiusClass, surfaceClasses, animationClass)}
      >
        {card}
      </div>
    );
  }

  // Layout (margins, extra radius like HeaderCard's rounded-pill) lives on the
  // overflow clip. The inner surface has no second radius — two matching
  // rounded-large-element curves plus overflow-hidden paint dark crescent
  // bites at the corners, worse when className margins inset the fill.
  //
  // Surface paint MUST live on this clip too. Height animates on the clip while
  // the fill snaps to the new content size; when the clip is taller than the
  // fill, a transparent clip shows the page behind a square fill -> 90° corners
  // until the heights match again. Painting the clip keeps the rounded card
  // continuous through the resize.
  //
  // The late-content fade MUST live on this clip, not the fill. The fill is a square; if it
  // scales inside a rounded overflow box, corners look 90° until the
  // animation ends and the clip radius shows through.
  return (
    <div
      ref={outerRef}
      data-slot="card-clip"
      className={cn(
        "overflow-hidden",
        !hasCustomRadius && "rounded-large-element",
        surfaceClasses,
        animationClass,
        className,
      )}
      onAnimationEnd={onAnimationEnd}
    >
      <As
        ref={innerRef}
        data-slot="card"
        data-surface={surface}
        {...rest}
      >
        {headerNode}
        {padding ? <div className="p-5">{children}</div> : children}
      </As>
    </div>
  );
}

Card.propTypes = {
  children: PropTypes.node,
  className: PropTypes.string,
  noHeightAnim: PropTypes.bool,
  icon: PropTypes.elementType,
  title: PropTypes.node,
  headerActions: PropTypes.node,
  padding: PropTypes.bool,
  surface: PropTypes.oneOf(["primary", "secondary"]),
  as: PropTypes.elementType,
  onAnimationEnd: PropTypes.func,
};

export default memo(Card);

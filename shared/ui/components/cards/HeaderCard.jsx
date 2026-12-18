import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "../../lib/utils";
import { motionIsInstant } from "../../lib/motionPreference.js";
import { M3_EASING, M3_TIME } from "../../motion/index.js";
import SlideCollapse from "../common/SlideCollapse.jsx";
import Card from "./Card";

/** Card `p-5` on each side — content must fit inside the padded area. */
const CARD_PAD_X = 40;
/** `gap-3` between title / side chrome in the combined row. */
const ROW_GAP = 12;
/** How long the title and `data-header-item` elements take to slide to their new place. */
const SHIFT_MS = M3_TIME.page;
const SHIFT_EASING = M3_EASING.spatialDefault;

/** Extra room required before collapsing a split back to one pill (anti-flicker). */
const UNSPLIT_SLACK = 24;

/**
 * HeaderCard — the page title surface with automatic fit-or-split.
 *
 * Tries a single one-line pill first. When left/right chrome cannot fit beside
 * the title without overflowing, splits into stacked cards (title, then left,
 * then right) — the Sol behavior introduced in 4b1df5b0 / e921d81a and
 * removed by a3228d23's "always one line" rewrite.
 *
 * - Header cards never pop in: they stay put while the page content below
 *   enters (see `[data-slot="page"]` in each app's index.css).
 * - Do NOT put navigation here. Use the bottom Navbar.
 * - Do NOT put multi-line taglines here. Put them in Page `bottomContent`.
 * - Optional `leftContent` / `rightContent` are same-row chrome when they fit.
 *
 * @typedef {object} HeaderCardProps
 * @property {any} title
 * @property {string} [id]
 * @property {string} [className]
 * @property {string} [titleClassName]
 * @property {import('react').ReactNode} [leftContent]
 * @property {import('react').ReactNode} [rightContent]
 * @property {string} [rightContentClassName]
 * @property {boolean} [dynamicRounding]
 * @property {import('react').ReactNode} [children]
 */

/** @param {HeaderCardProps} props */
export default function HeaderCard({
  title,
  id,
  className = "",
  titleClassName = "",
  leftContent,
  rightContent,
  rightContentClassName = "",
  dynamicRounding = true,
  children,
}) {
  const hasLeft = Boolean(leftContent);
  const hasRight = Boolean(rightContent) || Boolean(children);
  const hasSides = hasLeft || hasRight;

  const containerRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const probeRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const leftProbeRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const rightProbeRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const titleRef = useRef(/** @type {HTMLHeadingElement | null} */ (null));
  const [measuredSplit, setMeasuredSplit] = useState(false);
  // Keep the split layout once a side has split it, even if that side then
  // goes away: its card can fold out in place instead of the whole header
  // swapping back to the combined branch on the same frame.
  const split = measuredSplit;
  // A side prop is usually an element that may render nothing (a tip chip with
  // no tip). `Boolean(leftContent)` cannot see that, so the slot is measured:
  // an empty slot never becomes its own card in the split view.
  const [leftEmpty, setLeftEmpty] = useState(false);
  const [rightEmpty, setRightEmpty] = useState(false);
  const [isMultiline, setIsMultiline] = useState(false);

  /** Where each moving element sat after the last layout, relative to the card. */
  const shiftRectsRef = useRef(/** @type {Map<Element, { x: number, y: number }>} */ (new Map()));
  const shiftWidthRef = useRef(0);

  // When an item appears or disappears, the title (and any `data-header-item`
  // pill) is already at its new spot by the time this runs. Slide it there
  // from where it was instead of jumping. Skipped when the card itself was
  // resized (window drag), where following the layout live is what you want.
  const slideToNewLayout = useCallback(() => {
    const container = containerRef.current;
    const previous = shiftRectsRef.current;
    const next = new Map();
    if (!container || split) {
      shiftRectsRef.current = next;
      return;
    }
    const origin = container.getBoundingClientRect();
    const resized = Math.abs(origin.width - shiftWidthRef.current) > 0.5;
    shiftWidthRef.current = origin.width;
    const reduceMotion = motionIsInstant();
    const movers = [titleRef.current, ...container.querySelectorAll("[data-header-item]")];
    for (const el of movers) {
      if (!el) continue;
      if (typeof el.getAnimations === "function") el.getAnimations().forEach((a) => a.cancel());
      const rect = el.getBoundingClientRect();
      // Centers, so a title that grows or shrinks beside its neighbours still
      // reads as one smooth slide.
      const at = { x: rect.left - origin.left + rect.width / 2, y: rect.top - origin.top };
      next.set(el, at);
      const before = previous.get(el);
      if (!before || resized || reduceMotion || typeof el.animate !== "function") continue;
      const dx = before.x - at.x;
      const dy = before.y - at.y;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      el.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }],
        { duration: SHIFT_MS, easing: SHIFT_EASING },
      );
    }
    shiftRectsRef.current = next;
  }, [split]);

  const remeasure = useCallback(() => {
    const container = containerRef.current;
    const probe = probeRef.current;
    if (!container || !probe || !hasSides) {
      return;
    }

    const available = container.clientWidth - CARD_PAD_X;
    if (available <= 0) return;

    /** Whether this side slot actually put something on screen. */
    const slotEmpty = (slot) =>
      !slot || (slot.childElementCount === 0 && slot.textContent.trim() === "");
    setLeftEmpty(slotEmpty(leftProbeRef.current));
    setRightEmpty(slotEmpty(rightProbeRef.current));

    const needed = probe.scrollWidth;
    setMeasuredSplit((wasSplit) => {
      if (wasSplit) {
        // Only reunite when there is clear spare room.
        return needed + UNSPLIT_SLACK > available;
      }
      return needed > available;
    });

    const titleEl = titleRef.current;
    if (titleEl && titleEl.offsetHeight > 0) {
      const style = window.getComputedStyle(titleEl);
      const lineHeight = parseFloat(style.lineHeight) || titleEl.offsetHeight;
      setIsMultiline(titleEl.offsetHeight > lineHeight * 1.4);
    }
  }, [hasSides]);

  useEffect(() => {
    if (!hasSides) {
      return;
    }

    const container = containerRef.current;
    const probe = probeRef.current;
    if (!container) return;

    const timeoutId = window.setTimeout(remeasure, 50);
    slideToNewLayout();
    /** @type {ResizeObserver | null} */
    let observer = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        remeasure();
        slideToNewLayout();
      });
      observer.observe(container);
      if (probe) observer.observe(probe);
    }
    window.addEventListener("resize", remeasure);

    return () => {
      window.clearTimeout(timeoutId);
      observer?.disconnect();
      window.removeEventListener("resize", remeasure);
    };
  }, [hasSides, split, remeasure, slideToNewLayout, title, leftContent, rightContent, children]);

  const titleClasses = cn(
    "font-mono text-2xl font-normal tracking-tight text-center min-w-0",
    !split && "truncate",
    titleClassName,
  );

  const baseCardClass = "border border-primary/30";
  const titleCardClass = cn(
    baseCardClass,
    dynamicRounding && !isMultiline && "rounded-pill",
    className,
  );

  // Clip the probe to a 0×0 box. An unconstrained absolute + `w-max` child
  // expands document scrollWidth and shows a stray horizontal scrollbar until
  // a modal locks body overflow. Inner scrollWidth still reports natural size.
  const probe = hasSides ? (
    <div
      className="pointer-events-none absolute left-0 top-0 z-[-1] h-0 w-0 overflow-hidden opacity-0"
      aria-hidden="true"
      data-slot="header-card-probe"
    >
      <div
        ref={probeRef}
        className="flex w-max items-center whitespace-nowrap"
        style={{ gap: ROW_GAP }}
      >
        {hasLeft ? (
          <div ref={leftProbeRef} className="shrink-0">
            {leftContent}
          </div>
        ) : null}
        <div className="font-mono text-2xl font-normal tracking-tight shrink-0">
          {title}
        </div>
        {hasRight ? (
          <div
            ref={rightProbeRef}
            className={cn("shrink-0 flex items-center gap-3", rightContentClassName)}
          >
            {rightContent}
            {children}
          </div>
        ) : null}
      </div>
    </div>
  ) : null;

  if (split) {
    return (
      <div
        ref={containerRef}
        className="relative flex flex-col gap-3 overflow-x-hidden"
        data-slot="header-card-split"
      >
        {probe}
        <Card noHeightAnim={false} className={titleCardClass}>
          <div className="flex items-center justify-center min-h-10">
            <h1 ref={titleRef} id={id} className={titleClasses}>
              {title}
            </h1>
          </div>
        </Card>
        <SlideCollapse show={hasLeft && !leftEmpty} gap="0.75rem" axis="y">
          <Card noHeightAnim={false} className={baseCardClass}>
            <div className="flex items-center justify-center text-center min-h-10">
              {leftContent}
            </div>
          </Card>
        </SlideCollapse>
        <SlideCollapse show={hasRight && !rightEmpty} gap="0.75rem" axis="y">
          <Card noHeightAnim={false} className={baseCardClass}>
            <div
              className={cn(
                "flex items-center justify-center gap-3 text-center min-h-10",
                rightContentClassName,
              )}
            >
              {rightContent}
              {children}
            </div>
          </Card>
        </SlideCollapse>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="relative w-full overflow-x-hidden"
      data-slot="header-card-combined"
    >
      {probe}
      <Card noHeightAnim className={titleCardClass}>
        <div
          className={cn(
            "flex items-center gap-3 min-h-10",
            hasSides && "grid grid-cols-[minmax(0,auto)_minmax(0,1fr)_minmax(0,auto)]",
            !hasSides && "justify-center",
          )}
        >
          {hasSides ? (
            <>
              <div className="flex items-center justify-start min-w-0">
                {hasLeft ? leftContent : <span aria-hidden="true" />}
              </div>
              <h1 ref={titleRef} id={id} className={titleClasses}>
                {title}
              </h1>
              <div
                className={cn(
                  "flex items-center justify-end gap-3 min-w-0",
                  rightContentClassName,
                )}
              >
                {rightContent}
                {children}
              </div>
            </>
          ) : (
            <h1 ref={titleRef} id={id} className={titleClasses}>
              {title}
            </h1>
          )}
        </div>
      </Card>
    </div>
  );
}

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { AnimatePresence, motion as Motion, useIsPresent } from "motion/react";
import { M3_SPRING_CURVE, M3_TIME } from "@libreloom/ui/motion/index.js";
import { useMotionInstant } from "@libreloom/ui/hooks/useMotionPreference.js";
import "../../lib/motionRuntime.js";

// Pages move like a carousel, the way their selector reads: going to a page
// further along pushes the old one out to the left and the new one follows in
// from the right.
//
// The page uses the switch spring: the exact curve and 350ms the segmented
// indicator and the switch thumb use (Expressive fast spatial), so the page
// and the control that moved it travel and land with one physics. The pages
// stay opaque and simply push
// each other: a fade on top of a full-width move only muddies the edge.
//
// `transform` itself is animated, not Motion's `x` shorthand: Motion hands a
// `transform` animation to the browser (WAAPI), which runs it on the
// compositor, so the slide stays smooth while the new page renders on the main
// thread. At rest the page returns to `transform: none`; a held transform would
// make it the containing block for any fixed-position piece inside it.
//
// Motion wants a tuple; it is the same constant the CSS switch spring
// documents, so the page and the control cannot drift apart.
const SPRING_EASE = M3_SPRING_CURVE;
const SLIDE = {
  enter: (/** @type {number} */ dir) => ({ transform: `translateX(${100 * dir}%)` }),
  shown: { transform: "translateX(0%)", transitionEnd: { transform: "none" } },
  leave: (/** @type {number} */ dir) => ({ transform: `translateX(${-100 * dir}%)` }),
};
/** @type {import("motion/react").Transition} */
const SPRING = { duration: M3_TIME.switch / 1000, ease: SPRING_EASE };
const INSTANT = { duration: 0 };

/** @param {import("react").ComponentProps<typeof Motion.div>} props */
function SlideCell(props) {
  const present = useIsPresent();
  return <Motion.div {...props} inert={!present || undefined} aria-hidden={!present || undefined} />;
}

/**
 * Which way a change moves: compare positions element by element; the first
 * difference decides. Equal positions (another page at the same spot) move
 * forward.
 * @param {number|number[]} from
 * @param {number|number[]} to
 */
function slideDirection(from, to) {
  const a = [from].flat();
  const b = [to].flat();
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (b[i] ?? 0) - (a[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 1;
}

/**
 * Slides between pages: one page per `pageKey`, the old one leaving the way
 * the new one's `position` says while the new one comes in.
 *
 * - Both pages share one grid cell, so neither drops out of the flow and the
 *   box keeps the taller page's height until the old one has gone.
 * - The direction is set once per page change and held, so a re-render
 *   mid-slide (data arriving) never turns the leaving page around.
 * - Every page keeps its place on screen through a switch. The new page starts
 *   at the top of the scroller and the leaving page is lifted by the distance
 *   scrolled, so it slides out where it was; a page called back mid-slide
 *   scrolls back to where it was instead. The box clips its top edge while a
 *   page is shifted, so it can't cover what sits above.
 * - Put everything that belongs to a page inside it: anything above the box
 *   that appears or disappears with the page moves both pages mid-slide.
 * - `bleed` is the horizontal room outside the content column that a slide
 *   may travel through before it clips. Pass the host's horizontal padding
 *   (for example a Page's `px-8` gutter) so a rounded card moves through the
 *   gutter and clips at the host edge instead of being cut inside the gutter.
 *   Slides inside a split pane or a clipped scroll column clip at that column
 *   edge and pass 0px; the default 0.25rem only keeps focus rings clear.
 *
 * @param {{
 *   pageKey: string,
 *   position: number|number[],
 *   children: import("react").ReactNode,
 *   scrollRef?: import("react").RefObject<HTMLElement|null>,
 *   bleed?: string,
 *   className?: string,
 *   pageClassName?: string,
 *   innerClassName?: string,
 *   onPageChange?: () => void,
 *   onSettled?: () => void,
 * }} props
 */
export default function SlidePages({
  pageKey,
  position,
  children,
  scrollRef,
  bleed = "0.25rem",
  className = "",
  pageClassName = "",
  innerClassName,
  onPageChange,
  onSettled,
}) {
  const reduceMotion = useMotionInstant();
  const [shown, setShown] = useState({ key: pageKey, position, dir: 1, revision: 0 });
  if (shown.key !== pageKey) {
    setShown({ key: pageKey, position, dir: slideDirection(shown.position, position), revision: shown.revision + 1 });
  }
  const dir = shown.dir;

  const boxRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const scrollAt = useRef(0);
  const lastKey = useRef(pageKey);
  const activeTransition = useRef({ revision: 0, entered: true, notified: true });
  const latest = useRef({ onPageChange, onSettled });
  latest.current = { onPageChange, onSettled };

  // Scroll as of the last scroll event, so a page change still knows where
  // the reader was after the new page's height has clamped it.
  useEffect(() => {
    const el = scrollRef?.current ?? null;
    const target = el ?? window;
    const read = () => {
      scrollAt.current = el ? el.scrollTop : window.scrollY;
    };
    read();
    target.addEventListener("scroll", read, { passive: true });
    return () => target.removeEventListener("scroll", read);
  }, [scrollRef]);

  useLayoutEffect(() => {
    if (lastKey.current === pageKey) return;
    lastKey.current = pageKey;
    activeTransition.current = { revision: shown.revision, entered: !!reduceMotion, notified: false };
    const box = boxRef.current;
    if (!box) return;
    const el = scrollRef?.current ?? null;
    const readY = () => (el ? el.scrollTop : window.scrollY);
    const pages = /** @type {HTMLElement[]} */ ([...box.children]);
    const liftOf = (/** @type {Element|null} */ inner) => Number(/** @type {HTMLElement|null} */ (inner)?.dataset.lift) || 0;
    const coming = pages.find((page) => page.dataset.slidePage === pageKey);
    const target = liftOf(coming?.firstElementChild ?? null);
    const before = scrollAt.current;
    if (before !== target) (el ?? window).scrollTo({ top: target, behavior: "instant" });
    const scrollY = readY();
    const moved = Math.round(before - scrollY);
    scrollAt.current = scrollY;
    let anyShifted = false;
    for (const page of pages) {
      const inner = /** @type {HTMLElement|null} */ (page.firstElementChild);
      if (!inner) continue;
      const oldLift = liftOf(inner);
      const lift = page === coming ? 0 : oldLift + moved;
      if (lift !== 0) {
        anyShifted = true;
      }
      if (lift === oldLift) continue;
      if (lift !== 0) {
        inner.dataset.lift = String(lift);
        inner.style.transform = `translateY(${-lift}px)`;
      } else {
        delete inner.dataset.lift;
        inner.style.transform = "";
      }
    }
    box.style.clipPath = anyShifted ? "inset(0 0 -100000px 0)" : "";
    latest.current.onPageChange?.();
  }, [pageKey, scrollRef, shown.revision, reduceMotion]);

  const settleIfReady = useCallback(() => {
    const box = boxRef.current;
    const transition = activeTransition.current;
    if (!box || !transition.entered || transition.notified || box.children.length !== 1) return;
    transition.notified = true;
    box.style.clipPath = "";
    latest.current.onSettled?.();
  }, []);

  const handleShown = useCallback((/** @type {string} */ _key, /** @type {number} */ revision) => {
    if (activeTransition.current.revision !== revision) return;
    activeTransition.current.entered = true;
    settleIfReady();
  }, [settleIfReady]);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || typeof MutationObserver !== "function") return undefined;
    const observer = new MutationObserver(settleIfReady);
    observer.observe(box, { childList: true });
    return () => observer.disconnect();
  }, [settleIfReady]);

  return (
    <div
      ref={boxRef}
      style={/** @type {any} */ ({ "--slide-bleed": bleed })}
      className={`grid overflow-x-clip [margin-inline:calc(-1*var(--slide-bleed))] ${className}`}
    >
      <AnimatePresence initial={false} custom={dir} onExitComplete={settleIfReady}>
        <SlideCell
          key={pageKey}
          data-slide-page={pageKey}
          custom={dir}
          variants={SLIDE}
          initial={reduceMotion ? false : "enter"}
          animate="shown"
          exit="leave"
          transition={reduceMotion ? INSTANT : SPRING}
          onAnimationComplete={(name) => {
            if (name === "shown") handleShown(pageKey, shown.revision);
          }}
          className={`col-start-1 row-start-1 min-w-0 [padding-inline:var(--slide-bleed)] ${pageClassName}`}
        >
          <div className={innerClassName}>{children}</div>
        </SlideCell>
      </AnimatePresence>
    </div>
  );
}

SlidePages.propTypes = {
  pageKey: PropTypes.string.isRequired,
  position: PropTypes.oneOfType([PropTypes.number, PropTypes.arrayOf(PropTypes.number)]).isRequired,
  children: PropTypes.node,
  scrollRef: PropTypes.shape({ current: PropTypes.any }),
  bleed: PropTypes.string,
  className: PropTypes.string,
  pageClassName: PropTypes.string,
  innerClassName: PropTypes.string,
  onPageChange: PropTypes.func,
  onSettled: PropTypes.func,
};

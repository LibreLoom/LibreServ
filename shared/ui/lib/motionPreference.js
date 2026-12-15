/**
 * The two questions every animation asks before it plays.
 *
 * `prefersReducedMotion` is the person's system setting. `motionDisabled` is
 * the app's own switch: Luna sets `data-motion="off"` on <html> during the
 * still pass, while the M3 Expressive motion system is rebuilt. Keeping both checks here
 * means the hooks and Web Animations agree with the CSS, and neither has to
 * read a media query of its own.
 */

/** @returns {boolean} */
export function prefersReducedMotion() {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** @returns {boolean} */
export function motionDisabled() {
  return typeof document !== "undefined"
    && document.documentElement?.dataset?.motion === "off";
}

/** True when motion must be instant: the person asked, or the app is still. */
export function motionIsInstant() {
  return motionDisabled() || prefersReducedMotion();
}

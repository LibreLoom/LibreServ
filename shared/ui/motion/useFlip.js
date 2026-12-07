import { useLayoutEffect, useRef } from "react";
import { motionIsInstant } from "../lib/motionPreference.js";
import { M3_EASING, M3_TIME } from "./index.js";

/**
 * FLIP for a list whose order or membership changes.
 *
 * The container's direct children that should move must carry a stable
 * `data-flip-key`. On the first render the hook only records positions, so
 * first paint stays still. On a later revision it measures where each child
 * is now, compares it with the previous render, and animates the difference
 * with the Web Animations API on the `translate` property (not `transform`,
 * so a child's own scale or rotate is left alone).
 *
 * Insertions and removals do not glide; give a new row `m-late` when it
 * arrives after first paint, and keep it mounted through the exit with
 * `usePresence` when it leaves.
 *
 * @param {import("react").RefObject<HTMLElement | null>} containerRef
 * @param {unknown} revision Any value that changes when the list changes
 *   (a key string, a length plus sort, a version counter).
 * @param {{ duration?: number, easing?: string }} [options]
 */
export function useFlipList(containerRef, revision, options = {}) {
  const { duration = M3_TIME.resize, easing = M3_EASING.emphasizedDecelerate } = options;
  const positions = useRef(new Map());

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const instant = motionIsInstant();
    const next = new Map();
    /** @type {[HTMLElement, number, number][]} */
    const moves = [];

    // One read pass, then one write pass. Reading a box after calling
    // `animate()` on the previous child invalidates style, so an interleaved
    // measure-and-start makes the browser lay the whole list out again for
    // every row (23 rows cost 7-13ms instead of 1-2ms). Measure everything
    // first; start the animations afterwards, when no read depends on layout.
    for (const child of container.querySelectorAll("[data-flip-key]")) {
      if (!(child instanceof HTMLElement)) continue;
      const key = child.dataset.flipKey;
      if (!key) continue;

      const rect = child.getBoundingClientRect();
      next.set(key, rect);
      if (instant) continue;

      const previous = positions.current.get(key);
      if (!previous) continue;

      const dx = previous.left - rect.left;
      const dy = previous.top - rect.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      moves.push([child, dx, dy]);
    }

    positions.current = next;

    for (const [child, dx, dy] of moves) {
      child.animate(
        [
          { translate: `${dx}px ${dy}px` },
          { translate: "0 0" },
        ],
        { duration, easing, fill: "none" },
      );
    }
  }, [containerRef, revision, duration, easing]);
}

import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { motionIsInstant } from "../lib/motionPreference.js";
import {
  M3_SPRING,
  cancelSpringAnimation,
  currentSpringSnapshot,
  startSpringAnimation,
} from "../motion/index.js";

/** Fractional height of the measured content, falling back to offsetHeight where rects are unavailable (jsdom). */
function contentHeight(/** @type {HTMLElement | null} */ el) {
  if (!el) return 0;
  return el.getBoundingClientRect?.().height || el.offsetHeight || 0;
}

/**
 * useSpringExpand — measured height for a disclosure that opens and closes
 * with the real M3 Expressive spring.
 *
 * CSS grid-row folds (`0fr` -> `1fr`) clamp at the content's max-content
 * height, so their overshoot curve never actually overshoots. This hook owns
 * an explicit pixel height on the clip, observes the inner content, and runs
 * the default spatial spring (about 1.5% overshoot) through Web Animations.
 * Opening keeps that Expressive overshoot; closing and shrinking run the
 * critically damped collapse spring with no rebound, so a section folds shut
 * without bouncing past its edge. An interrupted toggle continues from the
 * current height and velocity.
 *
 * First paint is still: mount pins the initial open/closed height without an
 * animation. Callers provide `overflow-clip` on the outer element and the
 * inner wrapper must hold all of the content so its natural height can be
 * measured while the outer sits collapsed.
 *
 * By default the hook watches the content and springs to later size changes.
 * Pass `trackContent: false` for a panel that has no such changes while open
 * (a timeline of day sections, for instance): it skips the ResizeObserver and
 * lets an open panel settle back to auto height, so many panels do not each
 * keep an observer and a pinned pixel height.
 *
 * @param {boolean} open
 * @param {{
 *   spring?: { dampingRatio: number, stiffness: number, settleMs?: number },
 *   collapseSpring?: { dampingRatio: number, stiffness: number, settleMs?: number },
 *   trackContent?: boolean,
 * }} [options]
 * @returns {{ outerRef: React.RefObject<any>, innerRef: React.RefObject<any> }}
 */
export function useSpringExpand(open, options = {}) {
  const {
    spring = M3_SPRING.spatialDefault,
    collapseSpring = M3_SPRING.collapse,
    trackContent = true,
  } = options;
  const outerRef = useRef(/** @type {any} */ (null));
  const innerRef = useRef(/** @type {any} */ (null));
  const controllerRef = useRef(/** @type {any} */ (null));
  const playRafRef = useRef(/** @type {number | null} */ (null));
  /** Last target height in px (the inline height the element settles at). */
  const heightRef = useRef(/** @type {number | null} */ (null));
  const openRef = useRef(open);
  openRef.current = open;
  const firstRef = useRef(true);

  const stop = useCallback(() => {
    if (playRafRef.current != null) {
      cancelAnimationFrame(playRafRef.current);
      playRafRef.current = null;
    }
    cancelSpringAnimation(controllerRef.current);
    controllerRef.current = null;
  }, []);

  const animateTo = useCallback(
    (/** @type {number} */ target) => {
      const outer = outerRef.current;
      if (!outer) return;
      const snapshot = currentSpringSnapshot(controllerRef.current);
      const inlineHeight = outer.style.height
        ? parseFloat(outer.style.height)
        : Number.NaN;
      const previous =
        heightRef.current
        ?? (Number.isFinite(inlineHeight)
          ? inlineHeight
          : contentHeight(innerRef.current));
      stop();
      const state = snapshot?.height;
      const from = state ? state.value : previous;
      const velocity = state ? state.velocity : 0;
      const to = Math.max(0, target);
      const releaseToAuto = () => {
        if (trackContent || !openRef.current) return;
        outer.style.height = "";
        heightRef.current = null;
      };
      outer.style.height = `${to}px`;
      heightRef.current = to;
      const moving = Math.abs(from - to) > 0.5 || Math.abs(velocity) > 1;
      if (!moving || motionIsInstant()) {
        releaseToAuto();
        return;
      }

      // Closing folds shut on the critically damped curve and never reflects
      // off zero; an open panel whose content shrinks keeps the same no-bounce
      // close. Opening keeps the Expressive spatial overshoot.
      const collapsing = !openRef.current || to < from;
      const controller = startSpringAnimation(
        outer,
        { height: { from, to, velocity } },
        collapsing ? collapseSpring : spring,
        collapsing ? { minValue: 0, bounce: 0 } : { minValue: 0, bounce: 2 },
      );
      if (!controller) {
        releaseToAuto();
        return;
      }
      controllerRef.current = controller;
      const { animation } = controller;
      const done = () => {
        if (controllerRef.current !== controller) return;
        controllerRef.current = null;
        releaseToAuto();
      };
      animation.onfinish = done;
      animation.oncancel = done;
      // Hold the first frame until the next paint so a heavy commit does not
      // show the spring already partway to the target.
      animation.pause();
      playRafRef.current = requestAnimationFrame(() => {
        playRafRef.current = null;
        if (controllerRef.current === controller) animation.play();
      });
    },
    [spring, collapseSpring, stop, trackContent],
  );

  useLayoutEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;
    if (firstRef.current) {
      firstRef.current = false;
      if (open) {
        // Leave an initially open panel at its natural height with no layout
        // read; the first resize or toggle captures it as needed.
        heightRef.current = null;
        outer.style.height = "";
      } else {
        outer.style.height = "0px";
        heightRef.current = 0;
      }
      return;
    }
    animateTo(open ? contentHeight(inner) : 0);
  }, [open, animateTo]);

  // Keep an open panel tracking content changes (async results, rows added).
  useEffect(() => {
    if (!trackContent) return undefined;
    const inner = innerRef.current;
    if (!inner || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      if (!openRef.current) return;
      const entry = entries[0];
      const measured =
        entry?.borderBoxSize?.[0]?.blockSize ?? contentHeight(inner);
      const target = Math.ceil(measured);
      if (heightRef.current == null) {
        // An initially open panel is already at its natural height. Remember
        // the size without pinning an inline height on every observer start.
        heightRef.current = target;
        return;
      }
      if (Math.abs(heightRef.current - target) < 0.5) return;
      animateTo(target);
    });
    observer.observe(inner, { box: "border-box" });
    return () => observer.disconnect();
  }, [animateTo, trackContent]);

  useEffect(
    () => () => {
      stop();
      heightRef.current = null;
    },
    [stop],
  );

  return { outerRef, innerRef };
}

import { useRef, useLayoutEffect, useEffect } from "react";
import { useMotionInstant } from "./useMotionPreference.js";
import {
  M3_SPRING,
  cancelSpringAnimation,
  currentSpringSnapshot,
  startSpringAnimation,
} from "../motion/index.js";

// A page that mounts hundreds of buttons at once (a long form, a big table of
// actions) used to measure each one on its own: write, read, write — and every
// read forces a layout of the whole page, so the cost grew with the square of
// the count (a 300-question form spent tens of seconds in layout). First
// measurements are queued and done together in four passes, which costs two
// layouts however many buttons mount. Even a page switch mounts a handful,
// and measuring those one by one cost two layouts each (W3, W16). A first
// measurement only pins the width the element already has, so deferring it by
// a microtask (still before the frame paints) is invisible.
let deferredProbes = /** @type {Array<{ read: () => void, hide: () => void, measure: () => void, apply: () => void }>} */ ([]);

function flushDeferredProbes() {
  const batch = deferredProbes;
  deferredProbes = [];
  batch.forEach((p) => p.read());
  batch.forEach((p) => p.hide());
  batch.forEach((p) => p.measure());
  batch.forEach((p) => p.apply());
}

function deferFirstProbe(probe) {
  if (deferredProbes.length === 0) queueMicrotask(flushDeferredProbes);
  deferredProbes.push(probe);
}

/**
 * useSmoothResize — springs an element's dimensions when its content changes
 * (e.g. "Copy" -> "Copied", or a dropdown label swap). It measures the natural
 * size via `max-content` / `auto`, then plays the M3 Expressive resize spring
 * with the Web Animations API from the size currently on screen to the new
 * one. An interrupted resize continues from its current size and velocity on
 * the same spring instead of restarting.
 *
 * Fixed dimensions are handled at the call site: pass `{ x: false }` when
 * the element has a fixed width (e.g. `w-full`).
 *
 * The effect only re-measures when the element's own content actually
 * changed. Re-renders for other reasons (parent state churn, unrelated prop
 * updates) are skipped: re-probing would swap the width to `max-content` and
 * back mid-animation, which would restart the motion from the old endpoint.
 *
 * Usage:
 *   const ref = useRef(null);
 *   useSmoothResize(ref);                        // x:on, y:off (default)
 *   useSmoothResize(ref, { x: true, y: true }); // both axes
 *   useSmoothResize(ref, false);                 // disabled (backward compat)
 *
 * @param {React.RefObject<HTMLElement>} ref - the element to resize
 * @param {{ x?: boolean, y?: boolean, spring?: { dampingRatio: number, stiffness: number, settleMs?: number } } | boolean} [options] - x defaults true, y defaults false.
 *   Pass a boolean for backward compat (true = x only, false = disabled).
 */
export function useSmoothResize(ref, options = {}) {
  const { x: animateX = true, y: animateY = false, spring: springOption } =
    typeof options === "boolean" ? { x: options, y: false } : options;
  const spring = springOption ?? M3_SPRING.resize;
  const instant = useMotionInstant();

  const prevW = useRef(null);
  const prevH = useRef(null);
  const init = useRef(false);
  // Signature of the element's last-measured content (class + text). When a
  // re-render leaves it untouched, the element cannot have changed size, so
  // we skip the probe entirely instead of interrupting an in-flight spring.
  const lastContentSig = useRef(null);
  // True when the element's width is controlled by its layout context
  // (grid/flex stretch, e.g. a Button inside a grid-cols-2 cell) rather than
  // its content. Pinning a px width would collapse it, so x is skipped.
  const layoutControlled = useRef(false);
  const active = useRef(/** @type {any} */ (null));
  const playRaf = useRef(/** @type {number | null} */ (null));

  useLayoutEffect(() => {
    if ((!animateX && !animateY) || !ref.current) return;

    const el = ref.current;

    const stopActive = () => {
      if (playRaf.current != null) {
        cancelAnimationFrame(playRaf.current);
        playRaf.current = null;
      }
      cancelSpringAnimation(active.current);
      active.current = null;
    };

    // Turning animations off mid-flight stops the spring, and later size
    // changes still pin their final dimensions — just without a glide. The
    // pinned width cannot be left stale or a chip's check room and label clip.
    if (instant) stopActive();

    const startResize = (
      /** @type {Record<string, { from: number, to: number, velocity: number }>} */ tracks,
    ) => {
      if (instant || Object.keys(tracks).length === 0) return;
      if (typeof el.animate !== "function") return;
      const controller = startSpringAnimation(el, tracks, spring);
      if (!controller) return;
      active.current = controller;
      const { animation } = controller;
      const done = () => {
        if (active.current !== controller) return;
        active.current = null;
      };
      animation.onfinish = done;
      animation.oncancel = done;
      // Hold the start size until the next frame so a delayed first paint
      // does not show the spring already partway to the target.
      animation.pause();
      playRaf.current = requestAnimationFrame(() => {
        playRaf.current = null;
        if (active.current === controller) animation.play();
      });
    };

    const contentSig = `${el.className}\u0000${el.textContent}`;
    if (init.current && contentSig === lastContentSig.current) return;
    lastContentSig.current = contentSig;

    if (!init.current) {
      let renderedW = 0;
      let savedW0 = "";
      let savedH0 = "";
      let nextW0 = 0;
      let nextH0 = 0;
      deferFirstProbe({
        read: () => {
          renderedW = el.offsetWidth;
          savedW0 = el.style.width;
          savedH0 = el.style.height;
        },
        hide: () => {
          el.style.width = "max-content";
          el.style.height = "auto";
        },
        measure: () => {
          nextW0 = el.offsetWidth;
          nextH0 = el.offsetHeight;
        },
        apply: () => {
          el.style.width = savedW0;
          el.style.height = savedH0;
          if (nextW0 === 0 && nextH0 === 0) {
            // Hidden: retry on a later render, like the inline path.
            init.current = false;
            lastContentSig.current = null;
            return;
          }
          // A fresh element has no inline width yet, so a rendered width wider
          // than its natural max-content width means the layout stretches it
          // (grid cells, flex-grow): leave width to the layout, don't animate x.
          layoutControlled.current = animateX && renderedW !== nextW0;
          prevW.current = nextW0;
          prevH.current = nextH0;
          if (animateX && !layoutControlled.current) el.style.width = `${nextW0}px`;
          if (animateY) el.style.height = `${nextH0}px`;
        },
      });
      init.current = true;
      return;
    }
    // Content changed again before the queued first measurement ran: that
    // measurement reads the element as it is then, so there is nothing to add.
    if (prevW.current == null) return;

    // Capture the current spring state before cancelling it for the probe, so
    // a size that changes mid-flight continues from where it is at the speed
    // it is moving.
    const snapshot = currentSpringSnapshot(active.current);
    stopActive();

    const lastW = prevW.current;
    const lastH = prevH.current;
    const savedW = el.style.width;
    const savedH = el.style.height;

    // Measure natural dimensions
    el.style.width = "max-content";
    el.style.height = "auto";
    const nextW = el.offsetWidth;
    const nextH = el.offsetHeight;
    el.style.width = savedW;
    el.style.height = savedH;

    // Element is hidden (e.g. `hidden sm:inline-flex` mounted at the wrong
    // breakpoint): there is no natural width to capture, and pinning 0px
    // would collapse it permanently when it later becomes visible.
    if (nextW === 0 && nextH === 0) return;

    const wChanged = animateX && !layoutControlled.current && lastW !== nextW;
    const hChanged = animateY && lastH !== nextH;

    /** @type {Record<string, { from: number, to: number, velocity: number }>} */
    const tracks = {};
    if (animateX && !layoutControlled.current) {
      const state = snapshot?.width;
      const from = state ? state.value : lastW;
      const velocity = state ? state.velocity : 0;
      if (wChanged || state) {
        if (Math.abs(from - nextW) > 0.001 || Math.abs(velocity) > 0.001) {
          tracks.width = { from, to: nextW, velocity };
        }
      }
    }
    if (animateY) {
      const state = snapshot?.height;
      const from = state ? state.value : lastH;
      const velocity = state ? state.velocity : 0;
      if (hChanged || state) {
        if (Math.abs(from - nextH) > 0.001 || Math.abs(velocity) > 0.001) {
          tracks.height = { from, to: nextH, velocity };
        }
      }
    }

    // Pin the final size on the element immediately. The spring animation is
    // purely visual while it runs, so a cancelled or unsupported one still
    // leaves the element at its target size.
    if (animateX && !layoutControlled.current) el.style.width = `${nextW}px`;
    if (animateY) el.style.height = `${nextH}px`;
    prevW.current = nextW;
    prevH.current = nextH;

    if (Object.keys(tracks).length > 0) startResize(tracks);
  });

  useEffect(
    () => () => {
      if (playRaf.current != null) {
        cancelAnimationFrame(playRaf.current);
        playRaf.current = null;
      }
      cancelSpringAnimation(active.current);
      active.current = null;
    },
    [],
  );
}

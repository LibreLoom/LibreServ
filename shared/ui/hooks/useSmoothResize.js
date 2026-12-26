import { useRef, useLayoutEffect, useEffect } from "react";
import { useMotionInstant } from "./useMotionPreference.js";
import {
  M3_SPRING,
  cancelSpringAnimation,
  currentSpringSnapshot,
  startSpringAnimation,
} from "../motion/index.js";

// A first capture only reads the rendered size the element already has: it
// needs no max-content probe and pins no width. A page that mounts hundreds
// of buttons at once (a long form, a big table of actions, the photo
// timeline's day headers in select mode) would otherwise force two layouts
// and a style/width write on every button just to show it. The natural size
// is measured later, on the first content change that actually resizes the
// element. First captures are queued and done together in two passes (reads,
// then stores), which costs one layout however many buttons mount. A capture
// runs in a microtask, still before the frame paints, so it is invisible.
let deferredProbes = /** @type {Array<{ read: () => void, apply: () => void }>} */ ([]);

function flushDeferredProbes() {
  const batch = deferredProbes;
  deferredProbes = [];
  batch.forEach((p) => p.read());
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
      let renderedH = 0;
      deferFirstProbe({
        read: () => {
          renderedW = el.offsetWidth;
          if (animateY) renderedH = el.offsetHeight;
        },
        apply: () => {
          const hidden =
            (animateX ? renderedW === 0 : true) &&
            (animateY ? renderedH === 0 : true);
          if (hidden) {
            // Hidden: retry on a later render, like the inline path.
            init.current = false;
            lastContentSig.current = null;
            return;
          }
          prevW.current = renderedW;
          prevH.current = renderedH;
        },
      });
      init.current = true;
      return;
    }
    // Content changed again before the queued first capture ran: that
    // capture reads the element as it is then, so there is nothing to add.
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
    // No width has been pinned yet on the first content change. Read the
    // rendered width before probing so a grid/flex-stretched element (wider
    // than its natural content) is left to the layout, not collapsed to a px
    // width. After an animated change the inline width is our own pin.
    const firstXProbe = animateX && !layoutControlled.current && savedW === "";
    const renderedBefore = firstXProbe ? el.offsetWidth : 0;

    // Measure natural dimensions.
    if (animateX && !layoutControlled.current) el.style.width = "max-content";
    if (animateY) el.style.height = "auto";
    const nextW = animateX ? el.offsetWidth : lastW;
    const nextH = animateY ? el.offsetHeight : lastH;
    el.style.width = savedW;
    el.style.height = savedH;

    if (
      firstXProbe &&
      renderedBefore > nextW + 0.5
    ) {
      layoutControlled.current = true;
    }

    // Element is hidden (e.g. `hidden sm:inline-flex` mounted at the wrong
    // breakpoint): there is no natural width to capture, and pinning 0px
    // would collapse it permanently when it later becomes visible.
    const hidden =
      (animateX ? nextW === 0 : true) &&
      (animateY ? nextH === 0 : true);
    if (hidden) return;

    const animateWidth = animateX && !layoutControlled.current;
    const wChanged = animateWidth && lastW !== nextW;
    const hChanged = animateY && lastH !== nextH;

    /** @type {Record<string, { from: number, to: number, velocity: number }>} */
    const tracks = {};
    if (animateWidth) {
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
    if (animateWidth) el.style.width = `${nextW}px`;
    if (animateY) el.style.height = `${nextH}px`;
    prevW.current = animateWidth ? nextW : renderedBefore || lastW;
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

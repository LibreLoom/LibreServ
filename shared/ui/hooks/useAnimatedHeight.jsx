import { useLayoutEffect, useRef, useState } from "react";
import { motionIsInstant } from "../lib/motionPreference.js";
import {
  M3_SPRING,
  cancelSpringAnimation,
  currentSpringSnapshot,
  startSpringAnimation,
} from "../motion/index.js";

/**
 * Rest-to-rest settle duration of the height springs: opening runs the default
 * spatial spring and collapsing the critically damped collapse spring, both at
 * 500ms. A retarget that carries velocity from an interrupted glide can run a
 * little longer until it settles.
 */
export const HEIGHT_MAX_MS = Math.max(
  M3_SPRING.spatialDefault.settleMs,
  M3_SPRING.collapse.settleMs,
);
/** Attribute set on the outer element while a resize is in flight. */
export const HEIGHT_ANIMATING_ATTR = "data-height-animating";
/**
 * Tallest box (either end of the change) that still glides. Beyond a few
 * thousand pixels a glide is a sweep nobody can read as one motion, and
 * animating the height of a box that large re-lays-out the page under it on
 * every frame (the file listing's virtual spacer is 235,658px for a
 * 5,000-file folder). Such changes pin straight to the new height instead:
 * the box is still never wrong, it just does not travel. Short listings
 * (every non-virtual folder, at most ~3,900px) stay under this and glide.
 */
export const HEIGHT_GLIDE_MAX_PX = 4000;

/**
 * Grace window (ms) after a child height transition finishes so its final
 * settle frame pins directly instead of starting a tiny tail glide.
 */
const CHILD_ANIM_SETTLE_MS = 50;

const CHILD_HEIGHT_TRANSITION_PROPS = new Set([
  "grid-template-rows",
  "height",
  "max-height",
]);

/**
 * True while a descendant of `inner` is already animating its own height
 * (for example `CollapsibleSection` / `.m-expand` or `SlideCollapse`
 * transitioning `grid-template-rows`, or a nested `useAnimatedHeight` card).
 * Gliding the outer box on top of a frame-by-frame child resize cancels and
 * re-pauses the outer animation on every frame, freezing the outer box until
 * the child finishes and then playing a second delayed glide.
 *
 * @param {HTMLElement} inner
 * @returns {boolean}
 */
export function hasRunningChildHeightAnimation(inner) {
  // A nested useAnimatedHeight card flags its own outer while it glides (even
  // on the first paused frame before it starts playing), so honour that marker
  // as well as live CSS/WAAPI animations found below.
  if (typeof inner.querySelector === "function") {
    if (inner.querySelector(`[${HEIGHT_ANIMATING_ATTR}]`)) return true;
  }
  if (typeof inner.getAnimations !== "function") return false;
  return inner.getAnimations({ subtree: true }).some((anim) => {
    if (anim.playState !== "running") return false;
    const transitionProp = /** @type {{ transitionProperty?: string }} */ (anim).transitionProperty;
    if (transitionProp) {
      return CHILD_HEIGHT_TRANSITION_PROPS.has(transitionProp);
    }
    const effect = anim.effect;
    if (effect && typeof (/** @type {any} */ (effect)).getKeyframes === "function") {
      return /** @type {KeyframeEffect} */ (effect)
        .getKeyframes()
        .some((frame) => "height" in frame || "maxHeight" in frame || "gridTemplateRows" in frame);
    }
    return false;
  });
}

/** One window resize listener shared by all active height-animated hooks. */
const resizeSubscribers = new Set();
let resizeListenerBound = false;

function onSharedWindowResize() {
  for (const subscriber of resizeSubscribers) subscriber();
}

/** @param {() => void} subscriber */
function subscribeWindowResize(subscriber) {
  resizeSubscribers.add(subscriber);
  if (!resizeListenerBound) {
    window.addEventListener("resize", onSharedWindowResize);
    resizeListenerBound = true;
  }
  return () => {
    resizeSubscribers.delete(subscriber);
    if (resizeSubscribers.size === 0 && resizeListenerBound) {
      window.removeEventListener("resize", onSharedWindowResize);
      resizeListenerBound = false;
    }
  };
}

/**
 * Used CSS max-height in px, or null when missing / unusable.
 * `parseFloat("100%")` is 100 — that falsely capped modals at 100px when
 * `max-h-full` did not resolve. Only trust computed values that end in `px`.
 * @param {HTMLElement} outer
 * @returns {number | null}
 */
export function resolvedMaxHeightPx(outer) {
  const raw = getComputedStyle(outer).maxHeight;
  if (!raw || raw === "none" || !raw.endsWith("px")) return null;
  const n = parseFloat(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.ceil(n);
}

/**
 * useAnimatedHeight - smooth height transitions for cards and modals with changing content.
 *
 * CSS `transition` cannot animate `height: auto`. This hook measures the inner
 * content with ResizeObserver, pins the outer container to the new pixel height,
 * and plays one sampled M3 spring from the height currently on screen to it:
 * growing runs the Expressive default spatial spring, while shrinking runs the
 * critically damped collapse spring with no bounce. The hook owns the whole
 * animation (physics, interruption), so callers add no transition classes of
 * their own: they only need `overflow-hidden`.
 *
 * The first measurement comes from the observer's first delivery, not from a
 * read in the layout effect: measuring the subtree React just mounted would
 * force a full synchronous layout inside the task that opens the surface.
 *
 * An interrupted resize continues from the height and velocity currently on
 * screen, on the same spring physics, with no restart or jump. Nothing in the
 * animation path touches React state, so the modal's children do not re-render
 * while it plays.
 *
 * Each glide is created paused and played on the next frame, so a first frame
 * delayed by a heavy content commit still shows the starting height instead of
 * a box already most of the way to its target (see `play`).
 *
 * While a resize is in flight the outer carries `data-height-animating`; CSS
 * (ModalCard) uses it to keep overflow clipped so scrollbars do not flash.
 *
 * `needsVerticalScroll` is true only when content is taller than the outer's CSS
 * max-height (modal already at its viewport cap). ModalCard enables overflow-y
 * only then — never while the modal can still grow with the content.
 *
 * @param {boolean} [enabled=true] When false, disconnects and clears the outer height.
 */
export function useAnimatedHeight(enabled = true) {
  const outerRef = useRef(null);
  const innerRef = useRef(null);
  const [needsVerticalScroll, setNeedsVerticalScroll] = useState(false);
  const animationRef = useRef(/** @type {any} */ (null));

  useLayoutEffect(() => {
    if (!enabled) {
      if (outerRef.current) outerRef.current.style.height = "";
      // eslint-disable-next-line react-hooks/set-state-in-effect -- sync flag when disabled
      setNeedsVerticalScroll(false);
      return undefined;
    }

    let cancelled = false;
    /** @type {ResizeObserver | null} */
    let ro = null;
    /** @type {number | null} */
    let resizeRaf = null;
    let bindRaf = 0;
    /** Deferred start of a just-created animation (see `play`). */
    /** @type {number | null} */
    let playRaf = null;

    /** @type {HTMLElement | null} */
    let outerAtBind = null;
    /** Timestamp (ms) of the last resize observed while a child height animation was running. */
    let lastChildAnimAt = -Infinity;
    /** @type {(() => void) | null} */
    let unsubscribeResize = null;

    const stopAnimation = () => {
      if (playRaf != null) {
        cancelAnimationFrame(playRaf);
        playRaf = null;
      }
      const running = animationRef.current;
      animationRef.current = null;
      // Detach first: cancel() fires oncancel, which must not clear the flag
      // of a newer animation.
      if (running) cancelSpringAnimation(running);
      outerRef.current?.removeAttribute(HEIGHT_ANIMATING_ATTR);
    };

    /**
     * Glide from `from` to `to` px with initial velocity `velocity` (px/s).
     * The inline height is already `to`, so the animation is purely visual and
     * a cancelled or unsupported one still leaves the box at the right size.
     */
    const play = (
      /** @type {HTMLElement} */ outer,
      /** @type {number} */ from,
      /** @type {number} */ to,
      /** @type {number} */ velocity,
    ) => {
      if (motionIsInstant() || typeof outer.animate !== "function") return;
      const shrinking = to < from;
      const controller = startSpringAnimation(
        outer,
        { height: { from, to, velocity } },
        shrinking ? M3_SPRING.collapse : M3_SPRING.spatialDefault,
        shrinking ? { minValue: 0, bounce: 0 } : { minValue: 0, bounce: 2 },
      );
      if (!controller) return;
      animationRef.current = controller;
      const { animation } = controller;
      outer.setAttribute(HEIGHT_ANIMATING_ATTR, "");
      const done = () => {
        if (animationRef.current !== controller) return;
        animationRef.current = null;
        outer.removeAttribute(HEIGHT_ANIMATING_ATTR);
      };
      animation.onfinish = done;
      animation.oncancel = done;

      // Hold the first keyframe until the next frame. A content change that
      // lands during a heavy commit (a dialog body mounting) delays the first
      // paint, and an animation that started with the commit has already
      // travelled most of its curve by then: measured 83ms into a 275ms glide,
      // so a 324px box painted at 594px of its 635px target. Paused, the first
      // painted frame is the starting height, and the glide runs from there.
      animation.pause();
      playRaf = requestAnimationFrame(() => {
        playRaf = null;
        if (animationRef.current === controller) animation.play();
      });
    };

    const applyHeight = (/** @type {number | undefined} */ measuredHeight = undefined) => {
      const outer = outerRef.current;
      const inner = innerRef.current;
      if (!outer || !inner) return;
      const { marginTop, marginBottom } = getComputedStyle(inner);
      const margins = (parseFloat(marginTop) || 0) + (parseFloat(marginBottom) || 0);
      const contentHeight = measuredHeight === undefined ? inner.offsetHeight : Math.ceil(measuredHeight);
      const uncapped = contentHeight + margins;
      let targetHeight = uncapped;
      let constrained = false;

      // When outer has a resolved CSS max-height in px (e.g. modal calc(95vh - 4rem)),
      // cap the inline height to avoid dead-zone delay when animating down from large
      // content. Content taller than that cap is the only case that needs a vertical
      // scrollbar. Ignore % / keywords — parseFloat("100%") === 100 is not a real cap.
      const maxH = resolvedMaxHeightPx(outer);
      if (maxH != null && uncapped > maxH) {
        constrained = true;
        targetHeight = maxH;
      }

      if (!cancelled) setNeedsVerticalScroll(constrained);

      const prevHeight = outer.style.height ? parseFloat(outer.style.height) : Number.NaN;
      if (prevHeight === targetHeight) return;

      // Capture where the running glide is and how fast it is moving before
      // cancelling it, so an interrupted resize retargets from that state on
      // the same spring instead of restarting from the old endpoint.
      const snapshot = currentSpringSnapshot(animationRef.current);
      stopAnimation();
      outer.style.height = `${targetHeight}px`;

      // First paint (no prior px height) does not glide — the dialog's pop-in
      // covers open. Later px -> px changes do.
      if (Number.isNaN(prevHeight)) return;

      // When a descendant is already animating its own height (e.g. a
      // CollapsibleSection's `.m-expand` grid-row transition), track its height
      // directly instead of starting a competing outer glide.
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      const childAnimating = hasRunningChildHeightAnimation(inner);
      if (childAnimating) {
        lastChildAnimAt = now;
        return;
      }
      if (now - lastChildAnimAt < CHILD_ANIM_SETTLE_MS) {
        return;
      }

      const state = snapshot?.height;
      const from = state ? state.value : prevHeight;
      const velocity = state ? state.velocity : 0;
      // A box taller than HEIGHT_GLIDE_MAX_PX at either end pins instead of
      // gliding (see the constant). The pin above already put it at the new
      // height, so nothing else is owed.
      if (
        (Math.abs(from - targetHeight) > 0.5 || Math.abs(velocity) > 1)
        && from <= HEIGHT_GLIDE_MAX_PX
        && targetHeight <= HEIGHT_GLIDE_MAX_PX
      ) {
        play(outer, from, targetHeight, velocity);
      }
    };

    const onWindowResize = () => {
      if (resizeRaf != null) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = null;
        applyHeight();
      });
    };

    const bind = () => {
      if (cancelled) return;
      const outer = outerRef.current;
      const inner = innerRef.current;
      if (!outer || !inner) {
        bindRaf = requestAnimationFrame(bind);
        return;
      }
      outerAtBind = outer;
      if (typeof ResizeObserver !== "undefined") {
        // No synchronous measurement here. Reading the freshly mounted dialog's
        // height in this layout effect forces a full layout of its just-committed
        // subtree inside the task that mounts it (12.9ms on the Edit user
        // dialog). The observer's first delivery carries the same box in the
        // frame's rendering steps, after layout, so the first pin costs the open
        // path nothing and the CSS height stays natural until that frame.
        ro = new ResizeObserver(([entry]) => {
          applyHeight(entry?.borderBoxSize?.[0]?.blockSize);
        });
        ro.observe(inner, { box: "border-box" });
      } else {
        // No observer to deliver the first box: measure once, after paint.
        bindRaf = requestAnimationFrame(() => {
          bindRaf = 0;
          applyHeight();
        });
      }
      unsubscribeResize = subscribeWindowResize(onWindowResize);
    };

    bind();

    return () => {
      cancelled = true;
      stopAnimation();
      ro?.disconnect();
      unsubscribeResize?.();
      if (resizeRaf != null) cancelAnimationFrame(resizeRaf);
      if (bindRaf) cancelAnimationFrame(bindRaf);
      if (outerAtBind) outerAtBind.style.height = "";
      setNeedsVerticalScroll(false);
    };
  }, [enabled]);

  return { outerRef, innerRef, needsVerticalScroll };
}

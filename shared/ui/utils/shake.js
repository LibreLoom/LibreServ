import { haptic } from "./haptics.js";
import { motionIsInstant } from "../lib/motionPreference.js";
import { M3_EASING } from "../motion/index.js";

export const SHAKE_DURATION_MS = 320;

/** @type {WeakMap<Element, Animation>} */
const running = new WeakMap();

const SHAKE_EASING = M3_EASING.standard;

const SHAKE_KEYFRAMES = [
  // `translate`, not `transform`, for the same reason useFlipList uses it: the
  // question block this usually shakes is a Motion.section whose layout
  // projection writes `transform`, so a shake on `transform` would fight it.
  // `translate` composes with that, and stays on the compositor.
  { translate: "0 0" },
  { translate: "-12px 0", offset: 0.1 },
  { translate: "12px 0", offset: 0.2 },
  { translate: "-10px 0", offset: 0.3 },
  { translate: "10px 0", offset: 0.4 },
  { translate: "-6px 0", offset: 0.55 },
  { translate: "6px 0", offset: 0.7 },
  { translate: "-3px 0", offset: 0.85 },
  { translate: "0 0" },
];

/**
 * Apple-style horizontal shake on a DOM element with synchronous error haptic.
 * @param {Element | null | undefined} el
 * @param {number} [durationMs]
 * @returns {Animation | undefined}
 */
export function shakeElement(el, durationMs = SHAKE_DURATION_MS) {
  if (!el || typeof el.animate !== "function") return undefined;

  haptic("error");
  if (motionIsInstant()) return undefined;
  // Restart only this element's own previous shake. Cancelling every animation
  // on it would also kill entrance animations and colour transitions mid-way.
  running.get(el)?.cancel();

  const animation = el.animate(SHAKE_KEYFRAMES, {
    duration: durationMs,
    easing: SHAKE_EASING,
    fill: "none",
  });
  running.set(el, animation);
  return animation;
}

/**
 * Stable serialization for error triggers (strings, numbers, plain objects).
 * @param {unknown} trigger
 * @returns {string}
 */
export function serializeShakeTrigger(trigger) {
  if (trigger == null || trigger === false || trigger === "") return "";
  if (typeof trigger === "string" || typeof trigger === "number" || typeof trigger === "boolean") {
    return String(trigger);
  }
  if (typeof trigger === "object") {
    try {
      return JSON.stringify(trigger);
    } catch {
      return "[object]";
    }
  }
  return String(trigger);
}

/**
 * Derive a shake key from Callout content without serializing React nodes.
 * @param {"success"|"warning"|"error"|"info"|"neutral"} tone
 * @param {import("react").ReactNode} title
 * @param {import("react").ReactNode} [children]
 * @returns {string}
 */
export function calloutShakeTrigger(tone, title, children) {
  if (tone !== "error") return "";
  if (typeof title === "string" && title) return title;
  if (typeof children === "string" && children) return children;
  if (title != null || children != null) return "__callout_error__";
  return "";
}

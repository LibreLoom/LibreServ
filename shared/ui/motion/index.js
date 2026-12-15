/**
 * The JavaScript half of the M3 Expressive motion system. The CSS recipes in
 * `motion.css` own everything the browser can animate; these values are for
 * the places that must time an unmount, a Web Animation or a drag release.
 *
 * Keep these in step with the custom properties in `motion.css`. The
 * durations are milliseconds, the easings are CSS `cubic-bezier()` strings so
 * they can go straight into `Element.animate`.
 */

export const M3_DURATION = {
  short1: 50,
  short2: 100,
  short3: 150,
  short4: 200,
  medium1: 250,
  medium2: 300,
  medium3: 350,
  medium4: 400,
  long1: 450,
  long2: 500,
  long3: 550,
  long4: 600,
  extraLong1: 700,
  extraLong2: 800,
  extraLong3: 900,
  extraLong4: 1000,
};

export const M3_EASING = {
  linear: "cubic-bezier(0, 0, 1, 1)",
  standard: "cubic-bezier(0.2, 0, 0, 1)",
  standardDecelerate: "cubic-bezier(0, 0, 0, 1)",
  standardAccelerate: "cubic-bezier(0.3, 0, 1, 1)",
  emphasizedDecelerate: "cubic-bezier(0.05, 0.7, 0.1, 1)",
  emphasizedAccelerate: "cubic-bezier(0.3, 0, 0.8, 0.15)",
  /* M3 Expressive springs, Material's published web conversions. Spatial
     curves overshoot; effects curves never do. */
  spatialFast: "cubic-bezier(0.42, 1.67, 0.21, 0.9)",
  spatialDefault: "cubic-bezier(0.38, 1.21, 0.22, 1)",
  spatialSlow: "cubic-bezier(0.39, 1.29, 0.35, 0.98)",
  effectsFast: "cubic-bezier(0.31, 0.94, 0.34, 1)",
  effectsDefault: "cubic-bezier(0.34, 0.8, 0.34, 1)",
  effectsSlow: "cubic-bezier(0.34, 0.88, 0.34, 1)",
};

/** Expressive fast spatial as a tuple, for Motion and Web Animations. */
/** @type {[number, number, number, number]} */
export const M3_SPRING_CURVE = [0.42, 1.67, 0.21, 0.9];

/**
 * Material's Expressive spring physics: damping ratio and stiffness, plus the
 * published rest-to-rest settle duration for the CSS conversion. The six
 * named springs match the cubic-bezier tokens in `motion.css`; `resize` is
 * the same default spatial stiffness critically damped so a layout size
 * (button width, card height) never overshoots the content around it.
 */
export const M3_SPRING = {
  spatialFast: { dampingRatio: 0.6, stiffness: 800, settleMs: 350 },
  spatialDefault: { dampingRatio: 0.8, stiffness: 380, settleMs: 500 },
  spatialSlow: { dampingRatio: 0.8, stiffness: 200, settleMs: 650 },
  effectsFast: { dampingRatio: 1, stiffness: 3800, settleMs: 150 },
  effectsDefault: { dampingRatio: 1, stiffness: 1600, settleMs: 200 },
  effectsSlow: { dampingRatio: 1, stiffness: 800, settleMs: 300 },
  resize: { dampingRatio: 1, stiffness: 380, settleMs: 500 },
};

/** Spring settle durations Material pairs with the conversions above. */
export const M3_SPRING_TIME = {
  spatialFast: M3_SPRING.spatialFast.settleMs,
  spatialDefault: M3_SPRING.spatialDefault.settleMs,
  spatialSlow: M3_SPRING.spatialSlow.settleMs,
  effectsFast: M3_SPRING.effectsFast.settleMs,
  effectsDefault: M3_SPRING.effectsDefault.settleMs,
  effectsSlow: M3_SPRING.effectsSlow.settleMs,
};

export {
  SPRING_SAMPLE_FPS,
  cancelSpringAnimation,
  currentSpringSnapshot,
  springDurationMs,
  springKeyframes,
  springSnapshot,
  springStateAt,
  startSpringAnimation,
} from "./spring.js";

/** Semantic durations, matching the `--m3-duration-*` recipe tokens. */
export const M3_TIME = {
  state: M3_SPRING_TIME.effectsFast,
  press: M3_SPRING_TIME.spatialFast,
  feedback: M3_SPRING_TIME.effectsDefault,
  surfaceEnter: M3_SPRING_TIME.spatialDefault,
  surfaceExit: M3_SPRING_TIME.spatialDefault,
  dialog: M3_SPRING_TIME.spatialDefault,
  sheet: M3_SPRING_TIME.spatialDefault,
  menu: M3_SPRING_TIME.spatialFast,
  toast: M3_SPRING_TIME.spatialFast,
  tooltip: M3_SPRING_TIME.effectsFast,
  resize: M3_SPRING_TIME.spatialDefault,
  page: M3_SPRING_TIME.spatialDefault,
  large: M3_SPRING_TIME.spatialSlow,
  direct: M3_SPRING_TIME.spatialFast,
  switch: M3_SPRING_TIME.spatialFast,
};

/**
 * Exit times per surface, plus a frame of slack: a timer is a fallback for
 * `transitionend`, and unmounting exactly on the last frame can clip it.
 * `usePresence` adds PRESENCE_SLACK_MS to these. A spring runs the same way
 * out as in, so each exit is as long as its entrance.
 */
export const M3_EXIT = {
  dialog: M3_TIME.dialog,
  menu: M3_TIME.menu,
  tooltip: M3_TIME.tooltip,
  toast: M3_TIME.toast,
  sheet: M3_TIME.sheet,
};

export const PRESENCE_SLACK_MS = 40;

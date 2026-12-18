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

/**
 * The same easing curves as cubic-bezier tuples, for Motion and Web
 * Animations. `M3_EASING` holds the CSS `cubic-bezier()` strings built from
 * these so the two cannot drift apart.
 * @type {Record<string, [number, number, number, number]>}
 */
export const M3_CURVE = {
  linear: [0, 0, 1, 1],
  standard: [0.2, 0, 0, 1],
  standardDecelerate: [0, 0, 0, 1],
  standardAccelerate: [0.3, 0, 1, 1],
  emphasizedDecelerate: [0.05, 0.7, 0.1, 1],
  emphasizedAccelerate: [0.3, 0, 0.8, 0.15],
  /* M3 Expressive springs, Material's published web conversions. Spatial
     curves overshoot; effects curves never do. Collapsing geometry uses the
     non-overshooting decelerate curve instead (same shape as
     --m3-easing-collapse in motion.css). */
  spatialFast: [0.42, 1.67, 0.21, 0.9],
  spatialDefault: [0.38, 1.21, 0.22, 1],
  spatialSlow: [0.39, 1.29, 0.35, 0.98],
  effectsFast: [0.31, 0.94, 0.34, 1],
  effectsDefault: [0.34, 0.8, 0.34, 1],
  effectsSlow: [0.34, 0.88, 0.34, 1],
  collapse: [0.05, 0.7, 0.1, 1],
};

/** @param {[number, number, number, number]} points */
const cssCurve = (points) => `cubic-bezier(${points.join(", ")})`;

export const M3_EASING = {
  linear: cssCurve(M3_CURVE.linear),
  standard: cssCurve(M3_CURVE.standard),
  standardDecelerate: cssCurve(M3_CURVE.standardDecelerate),
  standardAccelerate: cssCurve(M3_CURVE.standardAccelerate),
  emphasizedDecelerate: cssCurve(M3_CURVE.emphasizedDecelerate),
  emphasizedAccelerate: cssCurve(M3_CURVE.emphasizedAccelerate),
  spatialFast: cssCurve(M3_CURVE.spatialFast),
  spatialDefault: cssCurve(M3_CURVE.spatialDefault),
  spatialSlow: cssCurve(M3_CURVE.spatialSlow),
  effectsFast: cssCurve(M3_CURVE.effectsFast),
  effectsDefault: cssCurve(M3_CURVE.effectsDefault),
  effectsSlow: cssCurve(M3_CURVE.effectsSlow),
  collapse: cssCurve(M3_CURVE.collapse),
};

/** Expressive fast spatial as a tuple, for Motion and Web Animations. */
/** @type {[number, number, number, number]} */
export const M3_SPRING_CURVE = M3_CURVE.spatialFast;

/**
 * Material's Expressive spring physics: damping ratio and stiffness, plus the
 * published rest-to-rest settle duration for the CSS conversion. The six
 * named springs match the cubic-bezier tokens in `motion.css`; `resize` is
 * the same default spatial stiffness critically damped for button width
 * changes, where an overshoot would shove the surrounding row; `collapse` is
 * the same critically damped curve for a section or panel folding closed,
 * where an overshoot would bounce past its resting edge. Expanding card
 * heights and collapsible panels use `spatialDefault`, whose slight overshoot
 * is the Expressive spring feel.
 */
export const M3_SPRING = {
  spatialFast: { dampingRatio: 0.6, stiffness: 800, settleMs: 350 },
  spatialDefault: { dampingRatio: 0.8, stiffness: 380, settleMs: 500 },
  spatialSlow: { dampingRatio: 0.8, stiffness: 200, settleMs: 650 },
  effectsFast: { dampingRatio: 1, stiffness: 3800, settleMs: 150 },
  effectsDefault: { dampingRatio: 1, stiffness: 1600, settleMs: 200 },
  effectsSlow: { dampingRatio: 1, stiffness: 800, settleMs: 300 },
  resize: { dampingRatio: 1, stiffness: 380, settleMs: 500 },
  collapse: { dampingRatio: 1, stiffness: 380, settleMs: 500 },
};

/** Spring settle durations Material pairs with the conversions above. */
export const M3_SPRING_TIME = {
  spatialFast: M3_SPRING.spatialFast.settleMs,
  spatialDefault: M3_SPRING.spatialDefault.settleMs,
  spatialSlow: M3_SPRING.spatialSlow.settleMs,
  effectsFast: M3_SPRING.effectsFast.settleMs,
  effectsDefault: M3_SPRING.effectsDefault.settleMs,
  effectsSlow: M3_SPRING.effectsSlow.settleMs,
  collapse: M3_SPRING.collapse.settleMs,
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
  collapse: M3_SPRING_TIME.collapse,
  page: M3_SPRING_TIME.spatialDefault,
  large: M3_SPRING_TIME.spatialSlow,
  direct: M3_SPRING_TIME.spatialFast,
  switch: M3_SPRING_TIME.spatialFast,
  swap: M3_SPRING_TIME.spatialFast,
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

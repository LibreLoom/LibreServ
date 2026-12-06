/**
 * The JavaScript half of the M3 motion system. The CSS recipes in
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
  emphasized: "cubic-bezier(0.2, 0, 0, 1)",
  emphasizedDecelerate: "cubic-bezier(0.05, 0.7, 0.1, 1)",
  emphasizedAccelerate: "cubic-bezier(0.3, 0, 0.8, 0.15)",
  expressiveFastSpatial: "cubic-bezier(0.42, 1.67, 0.21, 0.9)",
  expressiveDefaultSpatial: "cubic-bezier(0.38, 1.21, 0.22, 1)",
  expressiveSlowSpatial: "cubic-bezier(0.39, 1.29, 0.35, 0.98)",
  expressiveFastEffects: "cubic-bezier(0.31, 0.94, 0.34, 1)",
  expressiveDefaultEffects: "cubic-bezier(0.34, 0.8, 0.34, 1)",
  expressiveSlowEffects: "cubic-bezier(0.34, 0.88, 0.34, 1)",
  spring: "cubic-bezier(0.34, 1.56, 0.64, 1)",
};

/** The same switch spring as a tuple, for Motion and Web Animations. */
/** @type {[number, number, number, number]} */
export const M3_SPRING_CURVE = [0.34, 1.56, 0.64, 1];

/** M3 emphasized, as a tuple. A whole page uses this, not the switch spring:
 *  a full-width slide at switch speed reads as a jerk, not a transition. */
/** @type {[number, number, number, number]} */
export const M3_PAGE_CURVE = [0.2, 0, 0, 1];

/** Semantic durations, matching the `--m3-duration-*` recipe tokens. */
export const M3_TIME = {
  state: M3_DURATION.short2,
  press: M3_DURATION.short3,
  feedback: M3_DURATION.short3,
  surfaceEnter: M3_DURATION.short4,
  surfaceExit: M3_DURATION.short3,
  resize: M3_DURATION.medium1,
  page: M3_DURATION.medium2,
  large: M3_DURATION.medium4,
  direct: M3_DURATION.medium3,
  switch: 240,
};

/**
 * Exit times per surface, plus a frame of slack: a timer is a fallback for
 * `transitionend`, and unmounting exactly on the last frame can clip it.
 * `usePresence` adds PRESENCE_SLACK_MS to these.
 */
export const M3_EXIT = {
  dialog: M3_TIME.surfaceExit,
  menu: M3_DURATION.short2,
  tooltip: M3_TIME.state,
  toast: M3_TIME.surfaceExit,
  sheet: M3_TIME.resize,
};

export const PRESENCE_SLACK_MS = 40;

import {
  M3_SPRING_TIME,
  springDurationMs,
  springStateAt,
} from "./index.js";

/**
 * M3 Expressive flight model for FavoriteHeart.
 *
 * The heart jumps out through four pose control points joined by a uniform
 * Catmull-Rom spline, driven by underdamped spatial springs rather than
 * linear keyframe segments. On the way out the jump spring overshoots the
 * hold and settles onto it; meanwhile a slow, almost imperceptible hover
 * (vertical float, tilt sway, tiny scale breath, all with different periods)
 * fades in so the heart keeps hanging in motion instead of parking still.
 * Vertical speed adds a little squash-and-stretch.
 *
 * The return starts from whatever the heart is doing at that instant: it
 * carries the jump spring's current progress and velocity into the return
 * spring, fades the hover out, and lets the return spring overshoot past
 * rest into a landing squash before rebounding. That makes a quick result
 * reverse mid-flight without a seam, and a slow one return from the hang.
 *
 * The springs are house-tuned M3E spatial springs: they keep Material's
 * 650ms slow-spatial settle window but use Expressive-family damping
 * (0.64 out, 0.58 home) instead of stock 0.8, so the bounce reads.
 *
 * @typedef {{ dampingRatio: number, stiffness: number, settleMs: number }} FavoriteSpring
 * @typedef {{ x: number, y: number, rotate: number, scale: number }} FavoritePose
 * @typedef {{
 *   progress: number,
 *   velocity: number,
 *   hover: { x: number, y: number, rotate: number, scale: number },
 *   durationMs: number,
 * }} FavoriteReturnState
 */

/** @type {FavoriteSpring} */
export const FAVORITE_JUMP_SPRING = {
  dampingRatio: 0.64,
  stiffness: 300,
  settleMs: M3_SPRING_TIME.spatialSlow,
};

/** @type {FavoriteSpring} */
export const FAVORITE_RETURN_SPRING = {
  dampingRatio: 0.58,
  stiffness: 340,
  settleMs: M3_SPRING_TIME.spatialSlow,
};

export const FAVORITE_JUMP_MS = FAVORITE_JUMP_SPRING.settleMs;
export const FAVORITE_RETURN_MS = FAVORITE_RETURN_SPRING.settleMs;
/**
 * How long a request may stay pending before the heart gives up the hang,
 * returns to its seat and leaves a spinner there (about one slow-spatial
 * beat of hanging after the jump settles).
 */
export const FAVORITE_SLOW_MS = 1000;

/** Share of downward/upward speed turned into vertical stretch; capped at 6.5%. */
const STRETCH_GAIN = 0.0011;
const STRETCH_MAX = 0.065;
/** Horizontal gives way while the heart stretches along its axis. */
const STRETCH_SIDE = 0.65;
/** The hang fades in as the jump spring slows; all periods are prime-ish. */
const HANG_FADE_START_MS = 180;
const HANG_FADE_END_MS = 860;
const TAU = Math.PI * 2;

/**
 * Pose control points at path progress 0, 1/3, 2/3 and 1. X and Y are in
 * heart-size units so the path scales with the icon; scale and rotate are
 * absolute. The peak keeps the currentColor heart inside the action pill.
 */
const CONTROL_POSES = [
  { x: 0, y: 0, scale: 1, rotate: 0 },
  { x: -0.06, y: -0.09, scale: 1.36, rotate: 3 },
  { x: -0.11, y: -0.16, scale: 1.68, rotate: 8 },
  { x: -0.17, y: -0.19, scale: 1.98, rotate: 13 },
];

/**
 * Uniform Catmull-Rom interpolation. Endpoints use a reflected phantom point
 * instead of a duplicate, so progress beyond [0, 1] extends the path for the
 * spring's overshoot and landing squash instead of flattening at the ends.
 *
 * @param {number} p0
 * @param {number} p1
 * @param {number} p2
 * @param {number} p3
 * @param {number} f
 */
function catmullRom(p0, p1, p2, p3, f) {
  const f2 = f * f;
  const f3 = f2 * f;
  return 0.5 * (
    2 * p1
    + (-p0 + p2) * f
    + (2 * p0 - 5 * p1 + 4 * p2 - p3) * f2
    + (-p0 + 3 * p1 - 3 * p2 + p3) * f3
  );
}

/** @param {number} index @param {"x"|"y"|"scale"|"rotate"} prop */
function controlAt(index, prop) {
  if (index < 0) return 2 * CONTROL_POSES[0][prop] - CONTROL_POSES[1][prop];
  if (index > 3) return 2 * CONTROL_POSES[3][prop] - CONTROL_POSES[2][prop];
  return CONTROL_POSES[index][prop];
}

/** @param {"x"|"y"|"scale"|"rotate"} prop @param {number} progress */
function pathValue(prop, progress) {
  const u = progress * 3;
  const segment = Math.max(0, Math.min(2, Math.floor(u)));
  const f = u - segment;
  return catmullRom(
    controlAt(segment - 1, prop),
    controlAt(segment, prop),
    controlAt(segment + 1, prop),
    controlAt(segment + 2, prop),
    f,
  );
}

/**
 * The heart's base pose at a path progress. Values in [0, 1] are the jump;
 * values above 1 extend the expanded hold and values below 0 continue into
 * the landing squash.
 *
 * @param {number} progress
 * @param {number} [size]
 * @returns {FavoritePose}
 */
export function favoritePose(progress, size = 18) {
  return {
    x: pathValue("x", progress) * size,
    y: pathValue("y", progress) * size,
    scale: pathValue("scale", progress),
    rotate: pathValue("rotate", progress),
  };
}

/** @param {number} value */
function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

/** @param {number} value @param {number} edge0 @param {number} edge1 */
function smoothstep(edge0, edge1, value) {
  const x = clamp01((value - edge0) / (edge1 - edge0));
  return x * x * (3 - 2 * x);
}

/** @param {number} value @param {number} min @param {number} max */
function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/**
 * Slow hover offset around the expanded hold. It fades in while the jump
 * spring settles and uses distinct periods for float, sway, tilt and scale
 * so the hanging motion never visibly repeats or parks. X/Y are pixels,
 * rotate is degrees, scale is a relative multiplier delta.
 *
 * @param {number} elapsedMs
 * @param {number} [size]
 */
export function favoriteHangOffset(elapsedMs, size = 18) {
  const t = Math.max(0, elapsedMs) / 1000;
  const life = smoothstep(HANG_FADE_START_MS, HANG_FADE_END_MS, elapsedMs);
  return {
    x: life * size * 0.018 * Math.sin((TAU * t) / 2.7 + 0.4),
    y: life * size * 0.055 * Math.sin((TAU * t) / 1.7),
    rotate: life * 1.1 * Math.sin((TAU * t) / 2.2 + 1.1),
    scale: life * 0.016 * Math.sin((TAU * t) / 1.9 + 2.3),
  };
}

/**
 * Pose at a moment of the pending hang. `startProgress` lets a new pending
 * request continue from where an interrupted return currently sits.
 *
 * @param {number} elapsedMs
 * @param {number} size
 * @param {number} startProgress
 * @returns {FavoritePose}
 */
function pendingPoseAt(elapsedMs, size, startProgress) {
  const state = springStateAt(
    FAVORITE_JUMP_SPRING,
    { from: startProgress, to: 1 },
    Math.max(0, elapsedMs) / 1000,
  );
  const pose = favoritePose(state.value, size);
  const hover = favoriteHangOffset(elapsedMs, size);
  return {
    x: pose.x + hover.x,
    y: pose.y + hover.y,
    rotate: pose.rotate + hover.rotate,
    scale: pose.scale * (1 + hover.scale),
  };
}

/** @param {number} value @param {number} digits */
function round(value, digits) {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** @param {FavoritePose} pose @param {number} verticalSpeed px/s */
function toTransform(pose, verticalSpeed) {
  const stretch = Math.min(STRETCH_MAX, Math.abs(verticalSpeed) * STRETCH_GAIN);
  const scaleX = pose.scale * (1 - stretch * STRETCH_SIDE);
  const scaleY = pose.scale * (1 + stretch);
  return `translate(${round(pose.x, 3)}px, ${round(pose.y, 3)}px) `
    + `rotate(${round(pose.rotate, 3)}deg) `
    + `scale(${round(scaleX, 4)}, ${round(scaleY, 4)})`;
}

/** @param {(elapsedMs: number) => FavoritePose} poseAt @param {number} elapsedMs */
function verticalSpeedAt(poseAt, elapsedMs) {
  const dt = 4;
  const t0 = Math.max(0, elapsedMs - dt);
  const t1 = elapsedMs + dt;
  const before = poseAt(t0);
  const after = poseAt(t1);
  return (after.y - before.y) / ((t1 - t0) / 1000);
}

/**
 * Transform for the pending heart at `elapsedMs` since the launch began.
 *
 * @param {number} elapsedMs
 * @param {number} [size]
 * @param {number} [startProgress]
 */
export function favoritePendingTransform(elapsedMs, size = 18, startProgress = 0) {
  const poseAt = (t) => pendingPoseAt(t, size, startProgress);
  const speed = elapsedMs > 0 ? verticalSpeedAt(poseAt, elapsedMs) : 0;
  return toTransform(poseAt(elapsedMs), speed);
}

/**
 * Capture the live jump state so the return can start without a seam. The
 * return spring keeps the current progress and velocity; the hover offset
 * is carried and faded out over the homeward trip.
 *
 * @param {number} elapsedMs
 * @param {number} [size]
 * @param {number} [startProgress]
 * @returns {FavoriteReturnState}
 */
export function favoriteReturnStart(elapsedMs, size = 18, startProgress = 0) {
  const seconds = Math.max(0, elapsedMs) / 1000;
  const state = springStateAt(FAVORITE_JUMP_SPRING, { from: startProgress, to: 1 }, seconds);
  const hover = favoriteHangOffset(elapsedMs, size);
  return {
    progress: state.value,
    velocity: state.velocity,
    hover,
    durationMs: springDurationMs(
      FAVORITE_RETURN_SPRING,
      { progress: { from: state.value, to: 0, velocity: state.velocity } },
      { baseMs: FAVORITE_RETURN_MS, maxMs: FAVORITE_RETURN_MS * 2 },
    ),
  };
}

/** @param {FavoriteReturnState} ret @param {number} elapsedMs @param {number} size */
function returnPoseAt(ret, elapsedMs, size) {
  const t = Math.max(0, elapsedMs) / 1000;
  const state = springStateAt(
    FAVORITE_RETURN_SPRING,
    { from: ret.progress, to: 0, velocity: ret.velocity },
    t,
  );
  const pose = favoritePose(state.value, size);
  const decay = 1 - smoothstep(0, FAVORITE_RETURN_MS * 0.7, elapsedMs);
  const h = ret.hover;
  return {
    x: pose.x + h.x * decay,
    y: pose.y + h.y * decay,
    rotate: pose.rotate + h.rotate * decay,
    scale: pose.scale * (1 + h.scale * decay),
  };
}

/**
 * Transform for the return at `elapsedMs` after `favoriteReturnStart`.
 *
 * @param {FavoriteReturnState} ret
 * @param {number} elapsedMs
 * @param {number} [size]
 */
export function favoriteReturnTransform(ret, elapsedMs, size = 18) {
  const poseAt = (t) => returnPoseAt(ret, t, size);
  return toTransform(poseAt(elapsedMs), verticalSpeedAt(poseAt, elapsedMs));
}

/**
 * Live path progress along the return, for resuming outward smoothly when a
 * new request starts before the heart has landed.
 *
 * @param {FavoriteReturnState} ret
 * @param {number} elapsedMs
 */
export function favoriteReturnProgress(ret, elapsedMs) {
  const t = Math.max(0, Math.min(elapsedMs, ret.durationMs)) / 1000;
  return springStateAt(
    FAVORITE_RETURN_SPRING,
    { from: ret.progress, to: 0, velocity: ret.velocity },
    t,
  ).value;
}

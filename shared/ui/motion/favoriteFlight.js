import { M3_SPRING_TIME, SPRING_SAMPLE_FPS, springStateAt } from "./index.js";

/**
 * M3 Expressive flight path for FavoriteHeart.
 *
 * Four pose control points (rest, medium lift, large jump, expanded tilt) are
 * joined by a uniform Catmull-Rom spline and driven by real underdamped
 * spatial springs rather than linear keyframe segments. The outbound spring
 * overshoots the hold and settles onto it; the return spring runs the same
 * spline backwards with its own overshoot, landing in a squash below rest
 * before rebounding. Velocity adds a little vertical stretch (and horizontal
 * give) while the heart is moving fast.
 *
 * These are house-tuned M3E spatial springs: they keep the slow-spatial
 * 650ms settle window but drop Material's stock 0.8 damping to 0.64 on the
 * way out and 0.58 on the way home, so the favorite gesture visibly bounces.
 *
 * @typedef {{ dampingRatio: number, stiffness: number, settleMs: number }} FavoriteSpring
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

/** Share of speed turned into vertical stretch; capped at 6.5%. */
const STRETCH_GAIN = 0.008;
const STRETCH_MAX = 0.065;
/** Horizontal gives way while the heart stretches upward. */
const STRETCH_SIDE = 0.65;

/**
 * Pose control points at path progress 0, 1/3, 2/3 and 1. X and Y are in
 * heart-size units so the path scales with the icon; scale and rotate are
 * absolute. The peak stays inside the action pill around an 18px heart.
 */
const CONTROL_POSES = [
  { x: 0, y: 0, scale: 1, rotate: 0 },
  { x: -0.06, y: -0.09, scale: 1.36, rotate: 3 },
  { x: -0.11, y: -0.16, scale: 1.68, rotate: 8 },
  { x: -0.17, y: -0.19, scale: 1.98, rotate: 13 },
];

/**
 * Uniform Catmull-Rom interpolation. The endpoints get a reflected phantom
 * point instead of a duplicated one, so progress beyond [0, 1] genuinely
 * extends the path (the spring's overshoot and landing squash) rather than
 * flattening against an eased endpoint.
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
 * The heart's untransformed pose at a path progress. Progress in [0, 1] is
 * the four-point jump; values slightly above 1 extend the expanded hold and
 * values below 0 continue into the landings squash.
 *
 * @param {number} progress
 * @param {number} [size]
 */
export function favoritePose(progress, size = 18) {
  return {
    x: pathValue("x", progress) * size,
    y: pathValue("y", progress) * size,
    scale: pathValue("scale", progress),
    rotate: pathValue("rotate", progress),
  };
}

/** @param {number} value @param {number} digits */
function round(value, digits) {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** @param {ReturnType<typeof favoritePose>} pose @param {number} velocity */
function toTransform(pose, velocity) {
  const stretch = Math.min(STRETCH_MAX, Math.abs(velocity) * STRETCH_GAIN);
  const scaleX = pose.scale * (1 - stretch * STRETCH_SIDE);
  const scaleY = pose.scale * (1 + stretch);
  return `translate(${round(pose.x, 3)}px, ${round(pose.y, 3)}px) `
    + `rotate(${round(pose.rotate, 3)}deg) `
    + `scale(${round(scaleX, 4)}, ${round(scaleY, 4)})`;
}

/**
 * Sample a spring between two path progresses into WAAPI keyframes.
 *
 * @param {number} size
 * @param {FavoriteSpring} spring
 * @param {number} from
 * @param {number} to
 */
function sampleFrames(size, spring, from, to) {
  const steps = Math.max(1, Math.round((spring.settleMs * SPRING_SAMPLE_FPS) / 1000));
  /** @type {{ offset: number, transform: string }[]} */
  const frames = [];
  for (let i = 0; i <= steps; i += 1) {
    const offset = i / steps;
    let progress = i === 0 ? from : to;
    let velocity = 0;
    if (i > 0 && i < steps) {
      const state = springStateAt(spring, { from, to }, (spring.settleMs * offset) / 1000);
      progress = state.value;
      velocity = state.velocity;
    }
    frames.push({ offset, transform: toTransform(favoritePose(progress, size), velocity) });
  }
  return frames;
}

/**
 * Keyframes for the outward jump. `startProgress` lets an interrupted return
 * continue outward from its current pose instead of snapping to rest.
 *
 * @param {number} [size]
 * @param {number} [startProgress]
 */
export function favoriteJumpFrames(size = 18, startProgress = 0) {
  return sampleFrames(size, FAVORITE_JUMP_SPRING, startProgress, 1);
}

/**
 * Keyframes for the return: the same spline from the expanded hold back to
 * rest, with its own spring under- and overshoot.
 *
 * @param {number} [size]
 */
export function favoriteReturnFrames(size = 18) {
  return sampleFrames(size, FAVORITE_RETURN_SPRING, 1, 0);
}

/**
 * Path progress of the return animation at `elapsedMs`, for resuming a jump
 * when a new request starts while the heart is still on its way back.
 *
 * @param {number} elapsedMs
 */
export function favoriteReturnProgress(elapsedMs) {
  const seconds = Math.max(0, Math.min(elapsedMs, FAVORITE_RETURN_MS)) / 1000;
  return springStateAt(FAVORITE_RETURN_SPRING, { from: 1, to: 0 }, seconds).value;
}

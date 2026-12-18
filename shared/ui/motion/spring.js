/**
 * M3 Expressive springs as real damped harmonic oscillators, for the moves
 * that must be interruptible (size changes on buttons and measured heights).
 *
 * CSS transitions can only run a curve from 0 to 1. A resize that changes
 * target mid-flight needs the position and velocity currently on screen, so
 * the hooks that own it drive a Web Animation built from sampled spring
 * frames. The spring parameters live in `M3_SPRING` in `index.js`; the
 * settle time is the rest-to-rest duration Material publishes for the same
 * spring, and a retarget carrying velocity extends the window only until the
 * motion has actually settled.
 */

/** How often a spring trajectory is sampled into keyframes. */
export const SPRING_SAMPLE_FPS = 120;

/** Residual tolerances used to decide when an interrupted spring has settled. */
const SETTLE_POSITION_PX = 0.25;
const SETTLE_VELOCITY_PX_PER_S = 0.5;
const SETTLE_STEP_MS = 1000 / 240;

/**
 * @typedef {{ dampingRatio: number, stiffness: number, settleMs?: number }} SpringSpec
 * @typedef {{ from: number, to: number, velocity?: number }} SpringTrack
 * @typedef {{ value: number, velocity: number }} SpringState
 * @typedef {{
 *   animation: Animation,
 *   spring: SpringSpec,
 *   tracks: Record<string, SpringTrack>,
 *   durationMs: number,
 * }} SpringController
 */

/**
 * Position and velocity of a spring at `seconds` after release.
 *
 * @param {SpringSpec} spring
 * @param {SpringTrack} track
 * @param {number} seconds
 * @returns {SpringState}
 */
export function springStateAt(spring, track, seconds) {
  const from = track.from;
  const to = track.to;
  const v0 = track.velocity ?? 0;
  const t = seconds > 0 ? seconds : 0;
  if (t === 0) return { value: from, velocity: v0 };

  const omega = Math.sqrt(Math.max(spring.stiffness, 1e-6));
  const zeta = spring.dampingRatio;
  const y0 = from - to;
  let displacement;
  let velocity;

  if (Math.abs(zeta - 1) < 1e-6) {
    // Critically damped: no oscillation and no overshoot.
    const decay = Math.exp(-omega * t);
    const c = v0 + omega * y0;
    displacement = (y0 + c * t) * decay;
    velocity = (c - omega * (y0 + c * t)) * decay;
  } else if (zeta < 1) {
    // Underdamped: the Expressive spatial springs overshoot slightly.
    const alpha = zeta * omega;
    const omegaD = omega * Math.sqrt(1 - zeta * zeta);
    const decay = Math.exp(-alpha * t);
    const cos = Math.cos(omegaD * t);
    const sin = Math.sin(omegaD * t);
    const b = (v0 + alpha * y0) / omegaD;
    displacement = decay * (y0 * cos + b * sin);
    velocity =
      decay *
      ((-alpha * y0 + b * omegaD) * cos + (-alpha * b - y0 * omegaD) * sin);
  } else {
    // Overdamped fallback for any custom spring that asks for it.
    const root = Math.sqrt(zeta * zeta - 1);
    const r1 = -omega * (zeta - root);
    const r2 = -omega * (zeta + root);
    const c1 = (v0 - r2 * y0) / (r1 - r2);
    const c2 = y0 - c1;
    const e1 = Math.exp(r1 * t);
    const e2 = Math.exp(r2 * t);
    displacement = c1 * e1 + c2 * e2;
    velocity = c1 * r1 * e1 + c2 * r2 * e2;
  }

  return { value: to + displacement, velocity };
}

/** @param {SpringSpec} spring @param {SpringTrack} track @param {number} seconds */
function isSettled(spring, track, seconds) {
  const state = springStateAt(spring, track, seconds);
  return (
    Math.abs(state.value - track.to) <= SETTLE_POSITION_PX &&
    Math.abs(state.velocity) <= SETTLE_VELOCITY_PX_PER_S
  );
}

/**
 * Settle time for a set of tracks. Rest-to-rest motion uses the published
 * settle duration of the spring (distance-independent, as a spring's physics
 * are); an interrupted motion with velocity extends until the motion decays.
 *
 * @param {SpringSpec} spring
 * @param {Record<string, SpringTrack>} tracks
 * @param {{ baseMs?: number, maxMs?: number }} [options]
 */
export function springDurationMs(spring, tracks, options = {}) {
  const baseMs = options.baseMs ?? spring.settleMs ?? 500;
  const maxMs = options.maxMs ?? Math.max(baseMs * 3, baseMs + 500);
  const list = Object.values(tracks);
  if (list.length === 0) return baseMs;
  // The published settle duration already covers a spring released from rest
  // over any distance; only a carried velocity changes the trajectory.
  if (list.every((track) => Math.abs(track.velocity ?? 0) < 1e-6)) return baseMs;

  const settledAt = (/** @type {number} */ ms) =>
    list.every((track) => isSettled(spring, track, ms / 1000));

  if (settledAt(baseMs)) return baseMs;
  for (let ms = baseMs + SETTLE_STEP_MS; ms <= maxMs; ms += SETTLE_STEP_MS) {
    if (settledAt(ms)) return Math.round(ms);
  }
  return maxMs;
}

/** @param {number} value */
function formatPx(value) {
  const rounded = Math.round(value * 1000) / 1000;
  return `${Object.is(rounded, -0) ? 0 : rounded}px`;
}

/**
 * Sampled keyframes for one or more pixel properties driven by the same
 * spring. Each track carries its own start, target and initial velocity so an
 * interrupted resize can continue from where it was rather than restart.
 *
 * @param {SpringSpec} spring
 * @param {Record<string, SpringTrack>} tracks
 * @param {{
 *   fps?: number,
 *   baseMs?: number,
 *   maxMs?: number,
 *   minValue?: number,
 *   bounce?: number,
 *   format?: (value: number, property: string) => string,
 * }} [options]
 */
export function springKeyframes(spring, tracks, options = {}) {
  const {
    fps = SPRING_SAMPLE_FPS,
    baseMs,
    maxMs,
    minValue,
    bounce = 0,
    format = (value) => formatPx(value),
  } = options;
  const durationMs = springDurationMs(spring, tracks, { baseMs, maxMs });
  const steps = Math.max(1, Math.ceil((durationMs * fps) / 1000));
  const entries = Object.entries(tracks);
  /** @type {Record<string, { startMs: number, track: SpringTrack }[]>} */
  const bounced = {};
  if (minValue != null && bounce > 0) {
    for (const [property, track] of entries) {
      bounced[property] = buildBounceSegments(
        spring,
        track,
        minValue,
        bounce,
        Math.max(durationMs, maxMs ?? 0) / 1000,
      );
    }
  }
  const frames = [];

  for (let i = 0; i <= steps; i += 1) {
    const offset = i / steps;
    const seconds = (durationMs * offset) / 1000;
    /** @type {Record<string, any>} */
    const frame = { offset };
    for (const [property, track] of entries) {
      const segments = bounced[property];
      const sampled =
        i === 0
          ? track.from
          : i === steps
            ? track.to
            : segments
              ? sampleSegments(spring, segments, seconds)
              : springStateAt(spring, track, seconds).value;
      const value =
        minValue != null ? Math.max(minValue, sampled) : sampled;
      frame[property] = format(value, property);
    }
    frames.push(frame);
  }

  return { frames, durationMs };
}

/** @typedef {{ startMs: number, track: SpringTrack }} SpringSegment */

/**
 * Find the next time a spring reaches `floor` while moving down, after being
 * above it. Returns the collision time and downward velocity.
 *
 * @param {SpringSpec} spring
 * @param {SpringTrack} track
 * @param {number} floor
 * @param {number} maxSeconds
 */
function findFloorHit(spring, track, floor, maxSeconds) {
  const step = 1 / 480;
  let previousTime = 0;
  let above = springStateAt(spring, track, 0).value > floor + 1e-6;
  for (let time = step; time <= maxSeconds; time += step) {
    const value = springStateAt(spring, track, time).value;
    if (value > floor + 1e-6) above = true;
    if (above && value <= floor) {
      let lo = previousTime;
      let hi = time;
      for (let iteration = 0; iteration < 20; iteration += 1) {
        const mid = (lo + hi) / 2;
        if (springStateAt(spring, track, mid).value > floor) lo = mid;
        else hi = mid;
      }
      return { time: hi, velocity: springStateAt(spring, track, hi).velocity };
    }
    previousTime = time;
  }
  return null;
}

/**
 * Split a spring track into segments when it hits a floor. A visible bounce
 * reflects the collision velocity (scaled by restitution) and continues on
 * the same spring toward the target; a bounce too small to see is absorbed
 * and the spring settles from the floor.
 *
 * @param {SpringSpec} spring
 * @param {SpringTrack} track
 * @param {number} floor
 * @param {number} restitution
 * @param {number} maxSeconds
 * @returns {SpringSegment[]}
 */
function buildBounceSegments(spring, track, floor, restitution, maxSeconds) {
  /** @type {SpringSegment[]} */
  const segments = [{ startMs: 0, track }];
  const omega = Math.sqrt(Math.max(spring.stiffness, 1e-6));
  let currentStart = 0;
  let currentTrack = track;

  for (let count = 0; count < 4; count += 1) {
    const remaining = maxSeconds - currentStart;
    if (remaining <= 0) break;
    const hit = findFloorHit(spring, currentTrack, floor, remaining);
    if (!hit) break;
    const hitMs = (currentStart + hit.time) * 1000;
    const reflected = -hit.velocity * restitution;
    if (!(reflected > 0) || reflected / omega < 0.5) {
      segments.push({
        startMs: hitMs,
        track: { from: floor, to: track.to, velocity: 0 },
      });
      break;
    }
    currentStart += hit.time;
    currentTrack = { from: floor, to: track.to, velocity: reflected };
    segments.push({ startMs: hitMs, track: currentTrack });
  }
  return segments;
}

/**
 * @param {SpringSpec} spring
 * @param {SpringSegment[]} segments
 * @param {number} seconds
 */
function sampleSegments(spring, segments, seconds) {
  let segment = segments[0];
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    if (seconds * 1000 >= segments[index].startMs - 1e-6) {
      segment = segments[index];
      break;
    }
  }
  return springStateAt(
    spring,
    segment.track,
    Math.max(0, seconds - segment.startMs / 1000),
  ).value;
}

/**
 * Start a Web Animation from sampled spring frames. Returns null when the
 * browser has no Web Animations API; callers have already put the target size
 * on the element, so the fallback is an instant snap.
 *
 * The caller owns pausing/playing (to hold the first frame) and the finish and
 * cancel handlers, and reads interruption state with `currentSpringSnapshot`
 * before calling `cancelSpringAnimation`.
 *
 * @param {HTMLElement} element
 * @param {Record<string, SpringTrack>} tracks
 * @param {SpringSpec} spring
 * @param {Parameters<typeof springKeyframes>[2]} [options]
 * @returns {SpringController | null}
 */
export function startSpringAnimation(element, tracks, spring, options = {}) {
  if (!element || typeof element.animate !== "function") return null;
  const { frames, durationMs } = springKeyframes(spring, tracks, options);
  const animation = element.animate(frames, {
    duration: durationMs,
    easing: "linear",
  });
  return { animation, spring, tracks, durationMs };
}

/**
 * Position and velocity of every track at `timeMs` into the animation.
 *
 * @param {SpringController} controller
 * @param {number} timeMs
 * @returns {Record<string, SpringState>}
 */
export function springSnapshot(controller, timeMs) {
  const elapsed = Number.isFinite(timeMs)
    ? Math.max(0, Math.min(timeMs, controller.durationMs))
    : 0;
  /** @type {Record<string, SpringState>} */
  const snapshot = {};
  for (const [property, track] of Object.entries(controller.tracks)) {
    snapshot[property] =
      elapsed >= controller.durationMs
        ? { value: track.to, velocity: 0 }
        : springStateAt(controller.spring, track, elapsed / 1000);
  }
  return snapshot;
}

/**
 * Snapshot of an in-flight controller at the animation's current time.
 *
 * @param {SpringController | null} controller
 * @returns {Record<string, SpringState> | null}
 */
export function currentSpringSnapshot(controller) {
  if (!controller) return null;
  const raw = controller.animation.currentTime;
  const timeMs =
    typeof raw === "number" ? raw : raw != null ? Number(raw) : 0;
  return springSnapshot(controller, Number.isFinite(timeMs) ? timeMs : 0);
}

/** @param {SpringController | null} controller */
export function cancelSpringAnimation(controller) {
  if (!controller) return;
  const { animation } = controller;
  animation.onfinish = null;
  animation.oncancel = null;
  if (typeof animation.cancel === "function") animation.cancel();
}

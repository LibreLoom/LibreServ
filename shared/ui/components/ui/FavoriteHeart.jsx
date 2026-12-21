import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Heart } from "lucide-react";
import { cn } from "../../lib/utils";
import { useMotionInstant } from "../../hooks/useMotionPreference.js";
import {
  FAVORITE_SLOW_MS,
  favoritePendingTransform,
  favoriteReturnProgress,
  favoriteReturnStart,
  favoriteReturnTransform,
} from "../../motion/favoriteFlight.js";

/** @typedef {"rest"|"saving"|"removing"|"saved"|"removed"|"save-rejected"|"remove-rejected"} FavoritePhase */

/**
 * Must match the phases documented for FavoriteHeart.
 * @type {FavoritePhase[]}
 */
export const FAVORITE_HEART_PHASES = [
  "rest",
  "saving",
  "removing",
  "saved",
  "removed",
  "save-rejected",
  "remove-rejected",
];

/** @param {string} phase */
function isPendingPhase(phase) {
  return phase === "saving" || phase === "removing";
}

/** @param {string} phase */
function isResultPhase(phase) {
  return (
    phase === "saved" ||
    phase === "removed" ||
    phase === "save-rejected" ||
    phase === "remove-rejected"
  );
}

/**
 * The verified favorite heart.
 *
 * `phase` comes from `useFavoriteVerification` (or from any caller driving the
 * same vocabulary). While `saving` / `removing`, a requestAnimationFrame loop
 * runs the M3E flight from `favoriteFlight.js`: a spring jump out through four
 * spline poses that slows into a continuous hang (float, sway, tilt and scale
 * with different periods) instead of parking still. When a result phase
 * arrives the return starts from the live progress and velocity, so a quick
 * backend reverses seamlessly mid-flight. If the request is still pending
 * after `FAVORITE_SLOW_MS`, the heart returns home on its own and
 * `onSlowChange(true)` tells the surrounding button to show its loading
 * spinner beside the resting heart until the backend answers.
 *
 * Favoriting keeps the spring flight. Unfavoriting never leaves its seat:
 * the filled heart layer fades out on the effects spring, revealing the
 * outline underneath, and rejection fades the fill back in.
 *
 * The heart is decorative; the surrounding button owns the accessible name.
 *
 * @param {{
 *   favorited?: boolean,
 *   phase?: FavoritePhase,
 *   size?: number,
 *   className?: string,
 *   onSlowChange?: (slow: boolean) => void,
 * }} props
 */
export default function FavoriteHeart({
  favorited = false,
  phase = "rest",
  size = 18,
  className = "",
  onSlowChange = undefined,
}) {
  // Pending and confirmed phases show the value being asked of the backend;
  // rest and rejections fall back to what the backend has confirmed.
  const filled =
    phase === "saving" || phase === "saved"
      ? true
      : phase === "removing" || phase === "removed"
        ? false
        : Boolean(favorited);
  const instant = useMotionInstant();
  const [jump, setJumpState] = useState("none");
  const jumpRef = useRef("none");
  const setJump = useCallback((next) => {
    if (jumpRef.current === next) return;
    jumpRef.current = next;
    setJumpState(next);
  }, []);
  const [loading, setLoading] = useState(false);
  const loadingRef = useRef(false);
  const setLoadingHint = useCallback((next) => {
    if (loadingRef.current === next) return;
    loadingRef.current = next;
    setLoading(next);
  }, []);
  const onSlowChangeRef = useRef(onSlowChange);
  onSlowChangeRef.current = onSlowChange;
  useLayoutEffect(() => {
    onSlowChangeRef.current?.(loading);
  }, [loading]);
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const flightRef = useRef(/** @type {HTMLSpanElement|null} */ (null));
  const rafRef = useRef(/** @type {number|null} */ (null));
  const slowTimerRef = useRef(/** @type {ReturnType<typeof setTimeout>|null} */ (null));
  /** @type {import("react").MutableRefObject<"idle"|"pending"|"return">} */
  const modeRef = useRef("idle");
  /** @type {import("react").MutableRefObject<{ startedAt: number, startProgress: number }|null>} */
  const launchRef = useRef(null);
  /** @type {import("react").MutableRefObject<{ state: import("../../motion/favoriteFlight.js").FavoriteReturnState, startedAt: number }|null>} */
  const returnRef = useRef(null);

  const cancelRaf = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const clearSlowTimer = useCallback(() => {
    if (slowTimerRef.current !== null) {
      clearTimeout(slowTimerRef.current);
      slowTimerRef.current = null;
    }
  }, []);

  const finishReturn = useCallback(() => {
    cancelRaf();
    modeRef.current = "idle";
    launchRef.current = null;
    returnRef.current = null;
    if (flightRef.current) flightRef.current.style.transform = "";
    setJump("none");
    // A timeout return lands with the request still open: leave the spinner
    // beside the resting heart. A verified return is done once it lands.
    if (isPendingPhase(phaseRef.current)) setLoadingHint(true);
  }, [cancelRaf, setJump, setLoadingHint]);

  const startReturn = useCallback((elapsedPending) => {
    const launch = launchRef.current;
    const state = favoriteReturnStart(
      elapsedPending,
      sizeRef.current,
      launch ? launch.startProgress : 0,
    );
    returnRef.current = { state, startedAt: performance.now() };
    modeRef.current = "return";
    cancelRaf();
    setJump("back");
    const flight = flightRef.current;
    if (flight) flight.style.transform = favoriteReturnTransform(state, 0, sizeRef.current);
    const tick = () => {
      if (modeRef.current !== "return" || !returnRef.current) return;
      const current = returnRef.current;
      const elapsed = performance.now() - current.startedAt;
      if (elapsed >= current.state.durationMs) {
        finishReturn();
        return;
      }
      if (flightRef.current) {
        flightRef.current.style.transform = favoriteReturnTransform(
          current.state,
          elapsed,
          sizeRef.current,
        );
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [cancelRaf, finishReturn, setJump]);

  const startPending = useCallback(() => {
    cancelRaf();
    clearSlowTimer();
    setLoadingHint(false);
    let startProgress = 0;
    if (modeRef.current === "return" && returnRef.current) {
      const current = returnRef.current;
      startProgress = favoriteReturnProgress(
        current.state,
        performance.now() - current.startedAt,
      );
    }
    returnRef.current = null;
    const startedAt = performance.now();
    launchRef.current = { startedAt, startProgress };
    modeRef.current = "pending";
    setJump("out");
    if (flightRef.current) {
      flightRef.current.style.transform = favoritePendingTransform(0, sizeRef.current, startProgress);
    }
    const tick = () => {
      if (modeRef.current !== "pending" || !launchRef.current) return;
      const launch = launchRef.current;
      const elapsed = performance.now() - launch.startedAt;
      if (elapsed >= FAVORITE_SLOW_MS) {
        startReturn(elapsed);
        return;
      }
      if (flightRef.current) {
        flightRef.current.style.transform = favoritePendingTransform(
          elapsed,
          sizeRef.current,
          launch.startProgress,
        );
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [cancelRaf, clearSlowTimer, setJump, setLoadingHint, startReturn]);

  useEffect(() => {
    const canAnimate =
      !instant &&
      typeof requestAnimationFrame === "function" &&
      typeof cancelAnimationFrame === "function";

    if (instant && modeRef.current !== "idle") {
      cancelRaf();
      modeRef.current = "idle";
      launchRef.current = null;
      returnRef.current = null;
      if (flightRef.current) flightRef.current.style.transform = "";
      setJump("none");
    }

    if (isPendingPhase(phase)) {
      clearSlowTimer();
      setLoadingHint(false);
      // Unfavorite is only a color fade (handled by the fill layer's effects
      // transition). Still motion, or no rAF, also leaves the heart in place.
      if (canAnimate && phase === "saving") {
        startPending();
        return;
      }
      cancelRaf();
      modeRef.current = "idle";
      launchRef.current = null;
      returnRef.current = null;
      if (flightRef.current) flightRef.current.style.transform = "";
      setJump("none");
      slowTimerRef.current = setTimeout(() => {
        slowTimerRef.current = null;
        if (isPendingPhase(phaseRef.current)) setLoadingHint(true);
      }, FAVORITE_SLOW_MS);
      return;
    }

    if (isResultPhase(phase)) {
      clearSlowTimer();
      setLoadingHint(false);
      if (modeRef.current === "pending" && launchRef.current) {
        startReturn(performance.now() - launchRef.current.startedAt);
      } else if (modeRef.current !== "return") {
        // Already at rest (timed out earlier, or motion was skipped).
        cancelRaf();
        modeRef.current = "idle";
        launchRef.current = null;
        returnRef.current = null;
        if (flightRef.current) flightRef.current.style.transform = "";
        setJump("none");
      }
      return;
    }

    // rest: a new subject or an external change starts still again.
    clearSlowTimer();
    cancelRaf();
    modeRef.current = "idle";
    launchRef.current = null;
    returnRef.current = null;
    if (flightRef.current) flightRef.current.style.transform = "";
    setLoadingHint(false);
    setJump("none");
  }, [
    phase,
    instant,
    cancelRaf,
    clearSlowTimer,
    setJump,
    setLoadingHint,
    startPending,
    startReturn,
  ]);

  useEffect(
    () => () => {
      cancelRaf();
      clearSlowTimer();
      if (flightRef.current) flightRef.current.style.transform = "";
    },
    [cancelRaf, clearSlowTimer],
  );

  return (
    <span
      data-slot="favorite-heart"
      data-phase={phase}
      data-filled={filled ? "true" : "false"}
      data-jump={jump}
      data-loading={loading ? "true" : "false"}
      aria-hidden="true"
      className={cn("m-favorite", className)}
      style={/** @type {any} */ ({ "--m-favorite-size": `${size}px` })}
    >
      <span ref={flightRef} className="m-favorite-flight">
        <Heart
          size={size}
          strokeWidth={2.2}
          fill="none"
          className="m-favorite-shape"
        />
        <Heart
          size={size}
          strokeWidth={2.2}
          fill="currentColor"
          className="m-favorite-shape m-favorite-fill"
        />
      </span>
    </span>
  );
}

FavoriteHeart.propTypes = {
  favorited: PropTypes.bool,
  phase: PropTypes.oneOf(FAVORITE_HEART_PHASES),
  size: PropTypes.number,
  className: PropTypes.string,
  onSlowChange: PropTypes.func,
};

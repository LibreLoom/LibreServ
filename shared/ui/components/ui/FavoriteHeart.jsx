import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Heart } from "lucide-react";
import { cn } from "../../lib/utils";
import { useMotionInstant } from "../../hooks/useMotionPreference.js";
import { PRESENCE_SLACK_MS } from "../../motion/index.js";
import {
  FAVORITE_JUMP_MS,
  FAVORITE_RETURN_MS,
  favoriteJumpFrames,
  favoriteReturnFrames,
  favoriteReturnProgress,
} from "../../motion/favoriteFlight.js";

/** Must match the phases documented for FavoriteHeart. */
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

/** @param {Animation|null|undefined} animation */
function stopAnimation(animation) {
  if (!animation) return;
  animation.onfinish = null;
  animation.oncancel = null;
  if (typeof animation.cancel === "function") animation.cancel();
}

/**
 * The verified favorite heart.
 *
 * `phase` comes from `useFavoriteVerification` (or from any caller driving the
 * same vocabulary). While `saving` / `removing`, the heart jumps out on the
 * M3E spring-sampled path from `favoriteFlight.js` (four pose control points
 * on a spline, underdamped spatial spring, velocity-based squash and stretch)
 * and holds the expanded, tilted frame once the spring lands. That hold lasts
 * as long as the backend takes. When a result phase arrives the heart waits
 * only for the outward jump to finish, then takes the same spline back with
 * the return spring, bouncing through a landing squash into rest.
 *
 * The heart is decorative; the surrounding button owns the accessible name.
 *
 * @param {{
 *   favorited?: boolean,
 *   phase?: "rest"|"saving"|"removing"|"saved"|"removed"|"save-rejected"|"remove-rejected",
 *   size?: number,
 *   className?: string,
 * }} props
 */
export default function FavoriteHeart({
  favorited = false,
  phase = "rest",
  size = 18,
  className = "",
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
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const flightRef = useRef(/** @type {HTMLSpanElement|null} */ (null));
  const outAnimRef = useRef(/** @type {Animation|null} */ (null));
  const backAnimRef = useRef(/** @type {Animation|null} */ (null));
  const fallbackRef = useRef(/** @type {ReturnType<typeof setTimeout>|null} */ (null));
  /** Bumped whenever the current flight is abandoned or replaced. */
  const runRef = useRef(0);
  /** True once the outward jump has finished and parked at the hold frame. */
  const outDoneRef = useRef(false);
  /** True when a result arrived while the outward jump was still moving. */
  const waitingRef = useRef(false);

  const clearFallback = useCallback(() => {
    if (fallbackRef.current !== null) {
      clearTimeout(fallbackRef.current);
      fallbackRef.current = null;
    }
  }, []);

  const startBack = useCallback(() => {
    const flight = flightRef.current;
    const run = runRef.current;
    const out = outAnimRef.current;
    clearFallback();
    outDoneRef.current = true;
    waitingRef.current = false;
    setJump("back");

    if (!flight || typeof flight.animate !== "function") {
      fallbackRef.current = setTimeout(() => {
        fallbackRef.current = null;
        if (runRef.current !== run) return;
        outDoneRef.current = false;
        setJump("none");
      }, FAVORITE_RETURN_MS + PRESENCE_SLACK_MS);
      return;
    }

    const back = flight.animate(favoriteReturnFrames(sizeRef.current), {
      duration: FAVORITE_RETURN_MS,
      easing: "linear",
      fill: "both",
    });
    backAnimRef.current = back;
    stopAnimation(out);
    outAnimRef.current = null;
    back.onfinish = () => {
      if (runRef.current !== run) return;
      backAnimRef.current = null;
      outDoneRef.current = false;
      waitingRef.current = false;
      stopAnimation(back);
      setJump("none");
    };
  }, [clearFallback, setJump]);

  const startOutbound = useCallback(() => {
    const flight = flightRef.current;
    clearFallback();
    const run = runRef.current + 1;
    runRef.current = run;
    outDoneRef.current = false;
    waitingRef.current = false;

    // If a new request starts while the heart is still on its way home,
    // continue outward from the pose it currently shows instead of snapping.
    let startProgress = 0;
    const back = backAnimRef.current;
    const backElapsed = back && back.currentTime != null ? Number(back.currentTime) : NaN;
    if (Number.isFinite(backElapsed)) {
      startProgress = favoriteReturnProgress(backElapsed);
    }
    stopAnimation(back);
    backAnimRef.current = null;
    stopAnimation(outAnimRef.current);
    outAnimRef.current = null;
    setJump("out");

    if (!flight || typeof flight.animate !== "function") {
      fallbackRef.current = setTimeout(() => {
        fallbackRef.current = null;
        if (runRef.current !== run) return;
        outDoneRef.current = true;
        if (waitingRef.current) startBack();
      }, FAVORITE_JUMP_MS + PRESENCE_SLACK_MS);
      return;
    }

    const out = flight.animate(favoriteJumpFrames(sizeRef.current, startProgress), {
      duration: FAVORITE_JUMP_MS,
      easing: "linear",
      fill: "both",
    });
    outAnimRef.current = out;
    out.onfinish = () => {
      if (runRef.current !== run) return;
      outDoneRef.current = true;
      if (waitingRef.current) startBack();
    };
  }, [clearFallback, setJump, startBack]);

  useEffect(() => {
    if (instant) {
      runRef.current += 1;
      clearFallback();
      stopAnimation(outAnimRef.current);
      outAnimRef.current = null;
      stopAnimation(backAnimRef.current);
      backAnimRef.current = null;
      outDoneRef.current = false;
      waitingRef.current = false;
      setJump("none");
      return;
    }
    if (isPendingPhase(phase)) {
      startOutbound();
      return;
    }
    if (isResultPhase(phase)) {
      if (jumpRef.current !== "out") return;
      if (outDoneRef.current) startBack();
      else waitingRef.current = true;
      return;
    }
    // rest: a new subject or an external change starts still again.
    runRef.current += 1;
    clearFallback();
    stopAnimation(outAnimRef.current);
    outAnimRef.current = null;
    stopAnimation(backAnimRef.current);
    backAnimRef.current = null;
    outDoneRef.current = false;
    waitingRef.current = false;
    setJump("none");
  }, [phase, instant, clearFallback, setJump, startOutbound, startBack]);

  useEffect(
    () => () => {
      runRef.current += 1;
      clearFallback();
      stopAnimation(outAnimRef.current);
      stopAnimation(backAnimRef.current);
    },
    [clearFallback],
  );

  return (
    <span
      data-slot="favorite-heart"
      data-phase={phase}
      data-filled={filled ? "true" : "false"}
      data-jump={jump}
      aria-hidden="true"
      className={cn("m-favorite", className)}
      style={/** @type {any} */ ({ "--m-favorite-size": `${size}px` })}
    >
      <span ref={flightRef} className="m-favorite-flight">
        <Heart
          size={size}
          strokeWidth={2.2}
          fill={filled ? "currentColor" : "none"}
          className="m-favorite-shape"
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
};

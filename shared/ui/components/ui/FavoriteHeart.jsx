import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Heart } from "lucide-react";
import { cn } from "../../lib/utils";
import { useMotionInstant } from "../../hooks/useMotionPreference.js";
import { M3_SPRING_TIME, PRESENCE_SLACK_MS } from "../../motion/index.js";

/** Must match the `data-phase` selectors in motion.css. */
export const FAVORITE_HEART_PHASES = [
  "rest",
  "saving",
  "removing",
  "saved",
  "removed",
  "save-rejected",
  "remove-rejected",
];

/**
 * Fallback for when `animationend` does not fire (for example with the
 * stylesheet disabled). Matches --m3-duration-spatial-slow plus a frame of
 * slack; in the browser `animationend` drives the return immediately.
 */
const JUMP_FALLBACK_MS = M3_SPRING_TIME.spatialSlow + PRESENCE_SLACK_MS;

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
 * same vocabulary). While `saving` / `removing`, the heart jumps out along the
 * four-point path in `m3-favorite-jump` (rest -> medium lift -> large jump ->
 * expanded tilt) and holds the last frame when the jump finishes. The return
 * path does not start until the phase reaches a result (`saved`, `removed` or
 * either rejection): a slow backend simply keeps the heart parked at the far
 * end, then it retraces the same points in reverse with `m3-favorite-return`.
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
  const flightRef = useRef(/** @type {HTMLSpanElement|null} */ (null));
  const timerRef = useRef(/** @type {ReturnType<typeof setTimeout>|null} */ (null));
  /** True once the outbound animation has landed at its last frame. */
  const outDoneRef = useRef(false);
  /** True when the backend answered before the outbound jump finished. */
  const waitingRef = useRef(false);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    if (instant) {
      clearTimer();
      outDoneRef.current = true;
      waitingRef.current = false;
      setJump("none");
      return;
    }

    if (isPendingPhase(phase)) {
      clearTimer();
      outDoneRef.current = false;
      waitingRef.current = false;
      setJump("out");
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        outDoneRef.current = true;
        if (waitingRef.current) {
          waitingRef.current = false;
          if (jumpRef.current === "out") setJump("back");
        }
      }, JUMP_FALLBACK_MS);
      return;
    }

    if (isResultPhase(phase)) {
      if (jumpRef.current !== "out") return;
      if (outDoneRef.current) setJump("back");
      else waitingRef.current = true;
      return;
    }

    // rest: a new subject or an external change starts still again.
    clearTimer();
    outDoneRef.current = false;
    waitingRef.current = false;
    setJump("none");
  }, [phase, instant, setJump]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  function handleAnimationEnd(event) {
    if (event.target !== flightRef.current) return;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (outDoneRef.current) {
      // The return path reached rest. Drop the fill so no transform lingers.
      outDoneRef.current = false;
      waitingRef.current = false;
      setJump("none");
      return;
    }
    // The jump reached its far end. If the backend already answered while it
    // was travelling, start the path back now; otherwise park on the last
    // frame until the result phase arrives.
    outDoneRef.current = true;
    if (waitingRef.current) {
      waitingRef.current = false;
      if (jumpRef.current === "out") setJump("back");
    }
  }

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
      <span ref={flightRef} className="m-favorite-flight" onAnimationEnd={handleAnimationEnd}>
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

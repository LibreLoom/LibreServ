import { useLayoutEffect, useRef } from "react";
import PropTypes from "prop-types";
import { useMotionInstant } from "@libreloom/ui/hooks/useMotionPreference.js";

/**
 * M3 Expressive reading of the thumbnail ring, without keyframes: one
 * continuous breath per turn. The arc stretches in 42% of the cycle and
 * recoils over the rest, and the turn's spring kick surges through the
 * recoil. Head and tail stay between ~170 and ~595deg/s throughout.
 *
 * The path and stroke weight stay fixed so the inner edge is locked to the
 * thumbnail border; only the dash and its offset move.
 */
const CYCLE_MS = 1200;
/** Share of the turn spent stretching from the short arc to the long one. */
const GROW_SHARE = 0.42;
/** Arc share of the perimeter at the short and long ends of the breath. */
const ARC_MIN = 0.16;
const ARC_MAX = 0.54;
/** Extra angle the turn leads or trails the uniform rate by, in degrees. */
const ROTATION_SURGE_DEG = 33;
/** Second harmonic that sharpens the surge into a spring kick. */
const ROTATION_SHAPE_DEG = 4;

/**
 * Dash geometry at `elapsedMs`: ease out to the long arc, ease back to the
 * short one, and add a smooth rotation surge at the middle of the stretch.
 * The curve is continuous across the cycle, with zero velocity at both ends
 * of the breath.
 *
 * @param {number} elapsedMs
 * @param {number} perimeter
 */
function thumbRingFrame(elapsedMs, perimeter) {
  const time = Math.max(0, elapsedMs);
  const u = (time % CYCLE_MS) / CYCLE_MS;
  let grow;
  if (u < GROW_SHARE) {
    const x = u / GROW_SHARE;
    grow = 0.5 - 0.5 * Math.cos(Math.PI * x);
  } else {
    const x = (u - GROW_SHARE) / (1 - GROW_SHARE);
    grow = 0.5 + 0.5 * Math.cos(Math.PI * x);
  }
  const sweep = ARC_MIN + (ARC_MAX - ARC_MIN) * grow;
  // Peak the surge in the middle of the recoil so the turn keeps the leading
  // edge moving while the arc shrinks. The added sine is balanced so the turn
  // still starts at 0deg and ends at 360deg.
  const surgePeak = GROW_SHARE + (1 - GROW_SHARE) / 2;
  const phase = 2 * Math.PI * (u - surgePeak);
  const restPhase = -2 * Math.PI * surgePeak;
  const rotationDeg =
    360 * u +
    ROTATION_SURGE_DEG * (Math.sin(phase) - Math.sin(restPhase)) +
    ROTATION_SHAPE_DEG * (Math.sin(2 * phase) - Math.sin(2 * restPhase));
  const turn = ((rotationDeg % 360) + 360) % 360;
  const dash = perimeter * sweep;
  return {
    dash,
    gap: Math.max(0, perimeter - dash),
    offset: -(turn / 360) * perimeter,
  };
}

/**
 * The single dark arc around a loading photo thumbnail. It runs a continuous
 * M3 Expressive breath on rAF instead of CSS keyframes; reduced motion leaves
 * the static 24% arc from `m-thumb-ring` in place. Its inner edge stays flush
 * with the thumbnail's rounded border all the way around.
 *
 * @param {{
 *   pad: number,
 *   overlap: number,
 *   width: number,
 *   height: number,
 *   radius: number,
 *   innerPerimeter: number,
 *   strokeWidth: number,
 * }} props
 */
export default function ThumbRingArc({
  pad,
  overlap,
  width,
  height,
  radius,
  innerPerimeter,
  strokeWidth,
}) {
  const ref = useRef(/** @type {SVGRectElement | null} */ (null));
  const instant = useMotionInstant();
  const half = strokeWidth / 2;
  const innerRadius = Math.max(0, radius - overlap);
  const perimeter = innerPerimeter + Math.PI * strokeWidth;
  const perimeterRef = useRef(perimeter);
  perimeterRef.current = perimeter;

  // Layout effect so the first arc frame lands before the ring paints. The
  // perimeter can change while the media frame resizes; read it from the ref
  // so the animation keeps running instead of restarting every frame.
  useLayoutEffect(() => {
    const arc = ref.current;
    if (!arc) return undefined;
    if (instant) {
      arc.style.removeProperty("stroke-dasharray");
      arc.style.removeProperty("stroke-dashoffset");
      return undefined;
    }
    if (typeof requestAnimationFrame !== "function") return undefined;
    const start = performance.now();
    let raf = 0;
    const paint = (/** @type {number} */ now) => {
      const currentPerimeter = perimeterRef.current;
      if (currentPerimeter > 0) {
        const frame = thumbRingFrame(Math.max(0, now - start), currentPerimeter);
        arc.style.strokeDasharray = `${frame.dash}px ${frame.gap}px`;
        arc.style.strokeDashoffset = `${frame.offset}px`;
      }
      raf = requestAnimationFrame(paint);
    };
    paint(start);
    return () => cancelAnimationFrame(raf);
  }, [instant]);

  return (
    <rect
      ref={ref}
      className="thumb-ring-arc"
      x={pad + overlap - half}
      y={pad + overlap - half}
      width={Math.max(0, width - overlap * 2) + strokeWidth}
      height={Math.max(0, height - overlap * 2) + strokeWidth}
      rx={innerRadius + half}
      ry={innerRadius + half}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
  );
}

ThumbRingArc.propTypes = {
  pad: PropTypes.number.isRequired,
  overlap: PropTypes.number.isRequired,
  width: PropTypes.number.isRequired,
  height: PropTypes.number.isRequired,
  radius: PropTypes.number.isRequired,
  innerPerimeter: PropTypes.number.isRequired,
  strokeWidth: PropTypes.number.isRequired,
};

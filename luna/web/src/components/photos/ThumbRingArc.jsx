import { useLayoutEffect, useRef } from "react";
import PropTypes from "prop-types";
import { useMotionInstant } from "@libreloom/ui/hooks/useMotionPreference.js";

/**
 * M3 Expressive reading of the thumbnail ring, without keyframes: one
 * continuous breath per turn. The arc stretches in 42% of the cycle and
 * recoils over the rest, the ring swells slightly and the stroke weight
 * morphs sharply as it stretches, and the turn's spring kick surges through
 * the recoil. Head and tail stay between ~170 and ~595deg/s throughout.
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
/** Stroke weight at the short and long ends, relative to the base width. */
const STROKE_SHORT_SCALE = 1.35;
const STROKE_LONG_SCALE = 0.72;
/** The ring swells outward this much at full stretch. */
const SCALE_SWELL = 0.015;

/**
 * Stroke geometry at `elapsedMs`: ease out to the long arc, ease back to the
 * short one, and add a smooth rotation surge at the middle of the stretch.
 * The curve is continuous across the cycle, with zero velocity at both ends
 * of the breath.
 *
 * @param {number} elapsedMs
 * @param {number} perimeter
 * @param {number} baseStrokeWidth
 */
function thumbRingFrame(elapsedMs, perimeter, baseStrokeWidth) {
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
  const strokeScale =
    STROKE_SHORT_SCALE - (STROKE_SHORT_SCALE - STROKE_LONG_SCALE) * grow;
  return {
    dash,
    gap: Math.max(0, perimeter - dash),
    offset: -(turn / 360) * perimeter,
    strokeWidth: baseStrokeWidth * strokeScale,
    scale: 1 + SCALE_SWELL * grow,
  };
}

/**
 * The single dark arc around a loading photo thumbnail. It runs a continuous
 * M3 Expressive breath on rAF instead of CSS keyframes; reduced motion leaves
 * the static 24% arc from `m-thumb-ring` in place.
 *
 * @param {{
 *   perimeter: number,
 *   x: number,
 *   y: number,
 *   width: number,
 *   height: number,
 *   radius: number,
 *   strokeWidth: number,
 *   layerRef?: { current: SVGGElement | null },
 *   centerX: number,
 *   centerY: number,
 * }} props
 */
export default function ThumbRingArc({
  perimeter,
  x,
  y,
  width,
  height,
  radius,
  strokeWidth,
  layerRef = null,
  centerX,
  centerY,
}) {
  const ref = useRef(/** @type {SVGRectElement | null} */ (null));
  const instant = useMotionInstant();

  // Layout effect so the first arc frame lands before the ring paints.
  useLayoutEffect(() => {
    const arc = ref.current;
    if (!arc || !(perimeter > 0)) return undefined;
    if (instant) {
      arc.style.removeProperty("stroke-dasharray");
      arc.style.removeProperty("stroke-dashoffset");
      arc.style.removeProperty("stroke-width");
      layerRef?.current?.removeAttribute("transform");
      return undefined;
    }
    if (typeof requestAnimationFrame !== "function") return undefined;
    const start = performance.now();
    let raf = 0;
    const paint = (/** @type {number} */ now) => {
      const frame = thumbRingFrame(
        Math.max(0, now - start),
        perimeter,
        strokeWidth,
      );
      arc.style.strokeDasharray = `${frame.dash}px ${frame.gap}px`;
      arc.style.strokeDashoffset = `${frame.offset}px`;
      arc.style.strokeWidth = `${frame.strokeWidth}px`;
      layerRef?.current?.setAttribute(
        "transform",
        `translate(${centerX} ${centerY}) scale(${frame.scale}) translate(${-centerX} ${-centerY})`,
      );
      raf = requestAnimationFrame(paint);
    };
    paint(start);
    return () => cancelAnimationFrame(raf);
  }, [perimeter, instant, strokeWidth, layerRef, centerX, centerY]);

  return (
    <rect
      ref={ref}
      className="thumb-ring-arc"
      x={x}
      y={y}
      width={width}
      height={height}
      rx={radius}
      ry={radius}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
  );
}

ThumbRingArc.propTypes = {
  perimeter: PropTypes.number.isRequired,
  x: PropTypes.number.isRequired,
  y: PropTypes.number.isRequired,
  width: PropTypes.number.isRequired,
  height: PropTypes.number.isRequired,
  radius: PropTypes.number.isRequired,
  strokeWidth: PropTypes.number.isRequired,
  layerRef: PropTypes.shape({ current: PropTypes.any }),
  centerX: PropTypes.number.isRequired,
  centerY: PropTypes.number.isRequired,
};

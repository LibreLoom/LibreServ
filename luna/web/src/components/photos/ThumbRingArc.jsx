import { useLayoutEffect, useRef } from "react";
import PropTypes from "prop-types";
import { useMotionInstant } from "@libreloom/ui/hooks/useMotionPreference.js";

/**
 * M3 Expressive reading of the thumbnail ring, without keyframes: one
 * continuous breath per turn. The arc stretches in 42% of the cycle and
 * recoils over the rest, the stroke weight morphs sharply as it stretches,
 * and the turn's spring kick surges through the recoil. Head and tail stay
 * between ~170 and ~595deg/s throughout.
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

/** Path geometry for a stroke whose inner edge sits flush on the thumbnail
 *  border: the centerline moves out with the half-width as the stroke grows. */
function ringPose(pad, width, height, radius, strokeWidth) {
  const half = strokeWidth / 2;
  return {
    x: pad - half,
    y: pad - half,
    width: width + strokeWidth,
    height: height + strokeWidth,
    rx: radius + half,
    ry: radius + half,
  };
}

/** Write a pose straight to the SVG rect so a moving stroke never needs a
 *  React commit per frame. */
function applyPose(rect, pose) {
  rect.setAttribute("x", String(pose.x));
  rect.setAttribute("y", String(pose.y));
  rect.setAttribute("width", String(pose.width));
  rect.setAttribute("height", String(pose.height));
  rect.setAttribute("rx", String(pose.rx));
  rect.setAttribute("ry", String(pose.ry));
}

/**
 * Stroke geometry at `elapsedMs`: ease out to the long arc, ease back to the
 * short one, and add a smooth rotation surge at the middle of the stretch.
 * The curve is continuous across the cycle, with zero velocity at both ends
 * of the breath.
 *
 * `innerPerimeter` is the thumbnail's own rounded-rect perimeter; the moving
 * stroke centerline adds pi times the current stroke width.
 *
 * @param {number} elapsedMs
 * @param {number} innerPerimeter
 * @param {number} baseStrokeWidth
 */
function thumbRingFrame(elapsedMs, innerPerimeter, baseStrokeWidth) {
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
  const strokeScale =
    STROKE_SHORT_SCALE - (STROKE_SHORT_SCALE - STROKE_LONG_SCALE) * grow;
  const strokeWidth = baseStrokeWidth * strokeScale;
  const perimeter = innerPerimeter + Math.PI * strokeWidth;
  const dash = perimeter * sweep;
  return {
    dash,
    gap: Math.max(0, perimeter - dash),
    offset: -(turn / 360) * perimeter,
    strokeWidth,
  };
}

/**
 * The single dark arc around a loading photo thumbnail. It runs a continuous
 * M3 Expressive breath on rAF instead of CSS keyframes; reduced motion leaves
 * the static 24% arc from `m-thumb-ring` in place. Its inner edge stays flush
 * with the thumbnail's rounded border at every stroke width.
 *
 * @param {{
 *   pad: number,
 *   width: number,
 *   height: number,
 *   radius: number,
 *   innerPerimeter: number,
 *   strokeWidth: number,
 * }} props
 */
export default function ThumbRingArc({
  pad,
  width,
  height,
  radius,
  innerPerimeter,
  strokeWidth,
}) {
  const ref = useRef(/** @type {SVGRectElement | null} */ (null));
  const instant = useMotionInstant();
  const basePose = ringPose(pad, width, height, radius, strokeWidth);

  // Layout effect so the first arc frame lands before the ring paints.
  useLayoutEffect(() => {
    const arc = ref.current;
    if (!arc || !(width > 0) || !(height > 0)) return undefined;
    if (instant) {
      applyPose(arc, ringPose(pad, width, height, radius, strokeWidth));
      arc.style.removeProperty("stroke-dasharray");
      arc.style.removeProperty("stroke-dashoffset");
      arc.style.removeProperty("stroke-width");
      return undefined;
    }
    if (typeof requestAnimationFrame !== "function") return undefined;
    const start = performance.now();
    let raf = 0;
    const paint = (/** @type {number} */ now) => {
      const frame = thumbRingFrame(
        Math.max(0, now - start),
        innerPerimeter,
        strokeWidth,
      );
      applyPose(arc, ringPose(pad, width, height, radius, frame.strokeWidth));
      arc.style.strokeDasharray = `${frame.dash}px ${frame.gap}px`;
      arc.style.strokeDashoffset = `${frame.offset}px`;
      arc.style.strokeWidth = `${frame.strokeWidth}px`;
      raf = requestAnimationFrame(paint);
    };
    paint(start);
    return () => cancelAnimationFrame(raf);
  }, [pad, width, height, radius, innerPerimeter, instant, strokeWidth]);

  return (
    <rect
      ref={ref}
      className="thumb-ring-arc"
      x={basePose.x}
      y={basePose.y}
      width={basePose.width}
      height={basePose.height}
      rx={basePose.rx}
      ry={basePose.ry}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
  );
}

ThumbRingArc.propTypes = {
  pad: PropTypes.number.isRequired,
  width: PropTypes.number.isRequired,
  height: PropTypes.number.isRequired,
  radius: PropTypes.number.isRequired,
  innerPerimeter: PropTypes.number.isRequired,
  strokeWidth: PropTypes.number.isRequired,
};

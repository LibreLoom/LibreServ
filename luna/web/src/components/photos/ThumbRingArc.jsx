import { useLayoutEffect, useRef } from "react";
import PropTypes from "prop-types";
import { useMotionInstant } from "@libreloom/ui/hooks/useMotionPreference.js";
import { springStateAt } from "@libreloom/ui/motion/index.js";

/**
 * M3 Expressive loading-indicator timing (Compose LoadingIndicatorDefaults):
 * one morph every 650ms on a 0.6 / 200 spring, a +90deg spring kick per
 * morph, and a slow 4666ms turn underneath. A perimeter ring has no M3E
 * keyframes, so the arc samples the shared spring directly.
 */
const MORPH_INTERVAL_MS = 650;
const GLOBAL_ROTATION_MS = 4666;
const MORPH_SPRING = { dampingRatio: 0.6, stiffness: 200 };
const ROTATION_KICK_DEG = 90;

/**
 * Arc share of the perimeter for each beat of the seven-shape loading cycle
 * (SoftBurst, Cookie9, Pentagon, Pill, Sunny, Cookie4, Oval): short bursts
 * between fuller stretches, so the arc swells and snaps like the morphing
 * indicator.
 */
const ARC_SWEEPS = [0.12, 0.56, 0.34, 0.64, 0.2, 0.46, 0.72];

/**
 * Stroke geometry at `elapsedMs`: one spring beat drives the dash length and
 * the 90deg kick, on top of the linear turn, around the measured perimeter.
 *
 * @param {number} elapsedMs
 * @param {number} perimeter
 */
function thumbRingFrame(elapsedMs, perimeter) {
  const time = Math.max(0, elapsedMs);
  const tick = Math.floor(time / MORPH_INTERVAL_MS);
  const tickSeconds = (time % MORPH_INTERVAL_MS) / 1000;
  const from = ARC_SWEEPS[tick % ARC_SWEEPS.length];
  const to = ARC_SWEEPS[(tick + 1) % ARC_SWEEPS.length];
  const beat = springStateAt(
    MORPH_SPRING,
    { from: 0, to: 1, velocity: 0 },
    tickSeconds,
  ).value;
  const sweep = Math.min(0.96, Math.max(0.04, from + (to - from) * beat));
  const rotationDeg =
    ((time % GLOBAL_ROTATION_MS) / GLOBAL_ROTATION_MS) * 360 +
    (tick + beat) * ROTATION_KICK_DEG;
  const turn = ((rotationDeg % 360) + 360) % 360;
  const dash = perimeter * sweep;
  return {
    dash,
    gap: Math.max(0, perimeter - dash),
    offset: -(turn / 360) * perimeter,
  };
}

/**
 * The single dark arc around a loading photo thumbnail. It runs the M3
 * Expressive loading-indicator beat on rAF instead of CSS keyframes; reduced
 * motion leaves the static 24% arc from `m-thumb-ring` in place.
 *
 * @param {{
 *   perimeter: number,
 *   x: number,
 *   y: number,
 *   width: number,
 *   height: number,
 *   radius: number,
 *   strokeWidth: number,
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
      return undefined;
    }
    if (typeof requestAnimationFrame !== "function") return undefined;
    const start = performance.now();
    let raf = 0;
    const paint = (/** @type {number} */ now) => {
      const frame = thumbRingFrame(Math.max(0, now - start), perimeter);
      arc.style.strokeDasharray = `${frame.dash}px ${frame.gap}px`;
      arc.style.strokeDashoffset = `${frame.offset}px`;
      raf = requestAnimationFrame(paint);
    };
    paint(start);
    return () => cancelAnimationFrame(raf);
  }, [perimeter, instant]);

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
};

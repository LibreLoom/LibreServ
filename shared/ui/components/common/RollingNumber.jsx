import { useEffect, useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { cn } from "../../lib/utils";
import { useMotionInstant } from "../../hooks/useMotionPreference.js";
import {
  M3_SPRING,
  cancelSpringAnimation,
  currentSpringSnapshot,
  startSpringAnimation,
} from "../../motion/index.js";

const STEP = "1.25em";
const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

/** A lane's visible digit is its wheel position modulo ten. */
const mod10 = (n) => ((n % 10) + 10) % 10;

/**
 * One digit column. `position` is the lane's wheel position (its digit is
 * `position mod 10`), and `fromPosition` is where it started this change.
 * Cells are keyed by absolute wheel position so the ones crossing the clip
 * during a 9 -> 0 carry are already mounted when the transition starts.
 */
function Digit({ position, fromPosition, delay }) {
  const start = fromPosition == null ? position : fromPosition;
  const low = Math.min(start, position) - 1;
  const high = Math.max(start, position) + 1;
  const cells = [];
  for (let cell = low; cell <= high; cell += 1) cells.push(cell);

  return (
    <span
      aria-hidden="true"
      className="inline-block relative w-max overflow-hidden align-bottom"
      style={{ height: STEP, lineHeight: STEP }}
    >
      <span className="invisible flex w-max flex-col">
        {DIGITS.map((d) => (
          <span key={d} className="block text-center" style={{ height: STEP }}>{d}</span>
        ))}
      </span>
      <span
        className="m-indicator absolute inset-0"
        style={{
          translate: `0 calc(${position} * -${STEP})`,
          transitionDelay: delay,
        }}
      >
        {cells.map((cell) => (
          <span
            key={cell}
            className="absolute inset-x-0 block text-center"
            style={{ top: `calc(${cell} * ${STEP})`, height: STEP }}
          >
            {mod10(cell)}
          </span>
        ))}
      </span>
    </span>
  );
}

function initialPositions(wholeDigits, fractionDigits) {
  const positions = {};
  wholeDigits.forEach((d, place) => {
    positions[`w${place}`] = Number(d);
  });
  fractionDigits.forEach((d, place) => {
    positions[`f${place}`] = Number(d);
  });
  return positions;
}

/**
 * Advance each lane in the direction the value moved, wrapping the wheel the
 * short way around: an increment rolls 9 -> 0 forward one step, not backward
 * through the eight digits in between, and a decrement rolls 0 -> 9 back.
 */
function advance(state, value, places, wholeDigits, fractionDigits) {
  const direction = value > state.value ? 1 : value < state.value ? -1 : 0;
  const current = {};
  const previous = {};

  const visit = (key, digit) => {
    const oldPosition = state.current[key];
    if (oldPosition == null) {
      // A newly appearing place (e.g. the hundreds column in 99 -> 100)
      // starts at its digit instead of rolling from zero.
      current[key] = digit;
      previous[key] = digit;
      return;
    }
    const oldDigit = mod10(oldPosition);
    let position = oldPosition;
    if (direction !== 0 && digit !== oldDigit) {
      position = direction > 0
        ? oldPosition + ((digit - oldDigit + 10) % 10)
        : oldPosition - ((oldDigit - digit + 10) % 10);
    }
    current[key] = position;
    previous[key] = oldPosition;
  };

  wholeDigits.forEach((d, place) => visit(`w${place}`, Number(d)));
  fractionDigits.forEach((d, place) => visit(`f${place}`, Number(d)));
  return { value, places, current, previous };
}

/**
 * Springs the frame's width when the number of columns (or its font) changes.
 * The natural content sits in `contentRef` unconstrained and is measured with a
 * ResizeObserver, so value ticks with the same digit count never force a
 * layout just to discover the width did not change.
 */
function useSmoothWidth(frameRef, contentRef, measureKey) {
  const instant = useMotionInstant();
  const prevW = useRef(/** @type {number | null} */ (null));
  const active = useRef(/** @type {any} */ (null));
  const playRaf = useRef(/** @type {number | null} */ (null));
  const measureRef = useRef(/** @type {(() => void) | null} */ (null));

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const content = contentRef.current;
    if (!frame || !content) return undefined;

    const stopActive = () => {
      if (playRaf.current != null) {
        cancelAnimationFrame(playRaf.current);
        playRaf.current = null;
      }
      cancelSpringAnimation(active.current);
      active.current = null;
    };

    // Turning animations off mid-flight snaps to the target width instead of
    // leaving the spring running.
    if (instant && active.current) {
      stopActive();
      if (prevW.current != null) frame.style.width = `${prevW.current}px`;
    }

    measureRef.current = () => {
      const nextW = content.getBoundingClientRect().width || content.offsetWidth;
      if (!(nextW > 0)) return;
      const last = prevW.current;
      if (last == null) {
        // First paint is still: pin the natural width without animating.
        prevW.current = nextW;
        frame.style.width = `${nextW}px`;
        return;
      }
      if (Math.abs(nextW - last) < 0.01) return;

      const snapshot = currentSpringSnapshot(active.current);
      stopActive();
      const state = snapshot?.width;
      const from = state ? state.value : last;
      const velocity = state ? state.velocity : 0;
      prevW.current = nextW;
      frame.style.width = `${nextW}px`;
      if (instant || typeof frame.animate !== "function") return;

      const controller = startSpringAnimation(
        frame,
        { width: { from, to: nextW, velocity } },
        M3_SPRING.resize,
      );
      if (!controller) return;
      active.current = controller;
      const { animation } = controller;
      const done = () => {
        if (active.current === controller) active.current = null;
      };
      animation.onfinish = done;
      animation.oncancel = done;
      // Hold the start width until the next frame so a delayed first paint
      // does not show the spring already partway to the target.
      animation.pause();
      playRaf.current = requestAnimationFrame(() => {
        playRaf.current = null;
        if (active.current === controller) animation.play();
      });
    };
    measureRef.current();
    return undefined;
  }, [instant, measureKey, frameRef, contentRef]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => measureRef.current?.());
    observer.observe(content);
    return () => observer.disconnect();
  }, [contentRef]);

  useEffect(
    () => () => {
      if (playRaf.current != null) {
        cancelAnimationFrame(playRaf.current);
        playRaf.current = null;
      }
      cancelSpringAnimation(active.current);
      active.current = null;
    },
    [],
  );
}

/**
 * RollingNumber — an odometer-style counter. Each digit scrolls to its new
 * value on its own column, so only the digits that change move. Columns are
 * keyed by place (ones, tens, …) so a changing count never remounts them.
 *
 * `decimals` gives it a fixed decimal part, for values like a file size
 * ("96.0 MB"): the point is static text between two runs of columns, so
 * "96.0" -> "96.1" moves the tenths column and nothing else. Without it the
 * counter is a whole number, which is what a count of files wants.
 *
 * @param {{ value: number, decimals?: number, className?: string }} props
 */
export default function RollingNumber({ value, decimals = 0, className = "" }) {
  const places = Math.max(0, Math.trunc(decimals));
  const safe = Number.isFinite(value) ? Math.max(0, value) : 0;
  // toFixed gives the exact digit string to draw, including any leading zero
  // in the decimal part ("96.0", not "96").
  const [whole, fraction = ""] = safe.toFixed(places).split(".");
  const wholeDigits = whole.split("").reverse();
  const fractionDigits = fraction.split("");

  const [track, setTrack] = useState(() => {
    const positions = initialPositions(wholeDigits, fractionDigits);
    return {
      value: safe,
      places,
      current: positions,
      previous: { ...positions },
    };
  });
  const frameRef = useRef(null);
  const contentRef = useRef(null);
  useSmoothWidth(frameRef, contentRef, `${whole.length}:${places}`);

  // Advancing the wheels while rendering keeps the committed frame in step
  // with the value (no one-frame stale digit in between).
  let state = track;
  if (state.value !== safe || state.places !== places) {
    state = advance(state, safe, places, wholeDigits, fractionDigits);
    setTrack(state);
  }

  const wholeLanes = wholeDigits
    .map((_, place) => ({
      key: `w${place}`,
      significance: place,
    }))
    .reverse();
  const fractionLanes = fractionDigits.map((_, place) => ({
    key: `f${place}`,
    significance: -(place + 1),
  }));

  // When several wheels turn at once (a carry, or a multi-digit change), the
  // least significant wheel leads and the carry reaches each higher place a
  // beat later. A single wheel moves with no delay.
  const changed = [...wholeLanes, ...fractionLanes]
    .filter((lane) => state.current[lane.key] !== state.previous[lane.key])
    .sort((a, b) => a.significance - b.significance);
  const delayIndex = new Map(changed.map((lane, index) => [lane.key, index]));

  const renderDigit = (lane) => {
    const index = delayIndex.get(lane.key);
    const delay = index
      ? `calc(var(--m3-duration-short1) * ${index})`
      : undefined;
    return (
      <Digit
        key={lane.key}
        position={state.current[lane.key]}
        fromPosition={state.previous[lane.key]}
        delay={delay}
      />
    );
  };

  return (
    <span className={cn("inline-flex whitespace-nowrap", className)}>
      <span className="sr-only">{safe.toFixed(places)}</span>
      {/* Right-anchored content inside a spring-width frame: when a place is
          added or removed, the existing digits stay attached to the right edge
          while the frame grows or shrinks, and the new leading column is
          revealed by the clip instead of shifting everything at once. */}
      <span
        ref={frameRef}
        className="relative inline-flex shrink-0 justify-end overflow-hidden"
      >
        <span ref={contentRef} className="inline-flex shrink-0 whitespace-nowrap">
          {wholeLanes.map(renderDigit)}
          {places > 0 && (
            <>
              <span aria-hidden="true">.</span>
              {fractionLanes.map(renderDigit)}
            </>
          )}
        </span>
      </span>
    </span>
  );
}

RollingNumber.propTypes = {
  value: PropTypes.number.isRequired,
  decimals: PropTypes.number,
  className: PropTypes.string,
};

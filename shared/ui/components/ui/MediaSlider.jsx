import { useRef, useState } from "react";
import PropTypes from "prop-types";
import { cn } from "../../lib/utils.js";
import { haptic } from "../../utils/haptics.js";

/**
 * Horizontal slider for a surface-secondary media bar. Keep the fill and
 * handle on one moving edge, tracking a captured pointer without easing.
 * @param {{
 *   label: string, slot: string, value: number, max: number, step: number,
 *   pageStep?: number, buffered?: number, valueText: string, className?: string,
 *   onChange: (value: number) => void, onDrag?: (value: number | null) => void,
 *   formatPreview?: (value: number) => string, live?: boolean,
 * }} props
 */
export default function MediaSlider({
  label, slot, value, max, step, pageStep = step * 3, buffered = 0,
  valueText, className, onChange, onDrag, formatPreview, live = false,
}) {
  const pointer = useRef(/** @type {number | null} */ (null));
  const [dragging, setDragging] = useState(false);
  const [preview, setPreview] = useState(/** @type {number | null} */ (null));
  const [keyboardTarget, setKeyboardTarget] = useState(/** @type {number | null} */ (null));
  const clamp = (/** @type {number} */ n) => Math.min(max, Math.max(0, n));
  const fraction = (/** @type {number} */ n) => max > 0 ? clamp(n) / max : 0;

  /** @param {import("react").PointerEvent<HTMLDivElement>} event */
  function update(event) {
    if (pointer.current !== null && pointer.current !== event.pointerId) return;
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (!width || !max) return;
    const next = clamp((event.clientX - left) / width * max);
    if (formatPreview) setPreview(next);
    if (pointer.current === event.pointerId) {
      event.stopPropagation();
      onDrag?.(next);
      onChange(next);
    }
  }

  /** @param {import("react").PointerEvent<HTMLDivElement>} event */
  function finish(event) {
    if (pointer.current !== event.pointerId) return;
    pointer.current = null;
    setDragging(false);
    setPreview(null);
    onDrag?.(null);
    haptic("light");
  }

  /** @param {import("react").KeyboardEvent<HTMLDivElement>} event */
  function keyDown(event) {
    if (!max) return;
    let next;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowLeft": next = value - step; break;
      case "ArrowUp":
      case "ArrowRight": next = value + step; break;
      case "PageDown": next = value - pageStep; break;
      case "PageUp": next = value + pageStep; break;
      case "Home": next = 0; break;
      case "End": next = max; break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    setKeyboardTarget(clamp(next));
    haptic("selection");
    onChange(clamp(next));
  }

  return (
    <div
      role="slider"
      tabIndex={max > 0 ? 0 : -1}
      data-slot={slot}
      aria-label={label}
      aria-disabled={!max}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={clamp(value)}
      aria-valuetext={valueText}
      onKeyDown={keyDown}
      onBlur={() => setKeyboardTarget(null)}
      onPointerDown={(event) => {
        if (!max || event.button !== 0 || pointer.current !== null) return;
        pointer.current = event.pointerId;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        setKeyboardTarget(null);
        setDragging(true);
        haptic("selection");
        update(event);
      }}
      onPointerMove={update}
      onPointerLeave={() => { if (!dragging) setPreview(null); }}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
      className={cn("relative flex h-8 cursor-pointer touch-none select-none items-center rounded-pill", className)}
    >
      {preview !== null && formatPreview && (
        <span
          aria-hidden="true"
          data-slot="video-scrub-preview"
          style={{ left: `clamp(2rem, ${fraction(preview) * 100}%, calc(100% - 2rem))` }}
          className="m-late pointer-events-none absolute bottom-full mb-1 -translate-x-1/2 rounded-pill surface-primary px-2 py-1 text-xs tabular-nums ring-2 ring-secondary"
        >
          {formatPreview(preview)}
        </span>
      )}
      <div aria-hidden="true" className="pointer-events-none relative h-1.5 w-full rounded-pill bg-primary/20">
        {buffered > 0 && (
          <span
            className="m-progress-scale absolute inset-0 origin-left rounded-pill bg-primary/35"
            style={{ transform: `scaleX(${fraction(buffered)})` }}
          />
        )}
        <span
          className={cn("absolute inset-y-0 left-0 max-w-full rounded-pill surface-primary",
            !dragging && (!live || keyboardTarget === value) && "m-indicator-fit")}
          style={{ width: `${fraction(value) * 100}%` }}
          onTransitionEnd={(event) => {
            if (event.propertyName === "width") setKeyboardTarget(null);
          }}
        >
          <span
            className="m-indicator absolute right-0 top-1/2 h-5 w-1.5 translate-x-1/2 -translate-y-1/2 rounded-pill surface-primary ring-2 ring-secondary"
            style={{ scale: dragging ? "0.7 1.2" : "1" }}
          />
        </span>
      </div>
    </div>
  );
}

MediaSlider.propTypes = {
  label: PropTypes.string.isRequired,
  slot: PropTypes.string.isRequired,
  value: PropTypes.number.isRequired,
  max: PropTypes.number.isRequired,
  step: PropTypes.number.isRequired,
  pageStep: PropTypes.number,
  buffered: PropTypes.number,
  valueText: PropTypes.string.isRequired,
  className: PropTypes.string,
  onChange: PropTypes.func.isRequired,
  onDrag: PropTypes.func,
  formatPreview: PropTypes.func,
  live: PropTypes.bool,
};

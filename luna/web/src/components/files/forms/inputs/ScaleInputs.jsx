import { useRef } from "react";
import PropTypes from "prop-types";
import { Star, X } from "lucide-react";
import { cn } from "@libreloom/ui/lib/utils.js";

/** @param {unknown} v @param {number} fallback */
function num(v, fallback) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * True when a stored value is a real number (not '' or undefined).
 * @param {unknown} v
 * @returns {v is number}
 */
function isSet(v) {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Shared radiogroup keyboard handling: Left/Down and Right/Up move the value
 * by one inside [min, max] and move focus to the new option.
 * @param {{ min: number, max: number, value: unknown, onChange: (n: number) => void, groupRef: { current: HTMLElement | null }, disabled?: boolean }} p
 */
function makeKeyHandler({ min, max, value, onChange, groupRef, disabled }) {
  return (e) => {
    if (disabled) return;
    let dir = 0;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") dir = 1;
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") dir = -1;
    if (!dir) return;
    e.preventDefault();
    const next = isSet(value) ? Math.min(max, Math.max(min, value + dir)) : min;
    onChange(next);
    const el = /** @type {HTMLElement | null | undefined} */ (groupRef.current?.querySelector(`[data-option="${next}"]`));
    if (el) el.focus();
  };
}

const INPUT_PROPS = {
  question: PropTypes.object.isRequired,
  value: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
  onChange: PropTypes.func.isRequired,
  disabled: PropTypes.bool,
  id: PropTypes.string,
};

/**
 * Star rating. Value is a number from 1 to config.max, or '' when empty.
 * @param {{ question: { config?: { max?: number } }, value?: unknown, onChange: (v: number | "") => void, disabled?: boolean, id?: string }} props
 */
export function RatingInput({ question, value, onChange, disabled = false, id }) {
  const max = Math.min(20, Math.max(1, Math.round(num(question?.config?.max, 5))));
  const ref = useRef(null);
  const current = isSet(value) ? value : 0;
  const onKeyDown = makeKeyHandler({ min: 1, max, value, onChange, groupRef: ref, disabled });
  const tabStop = current || 1;

  return (
    <div
      id={id}
      ref={ref}
      role="radiogroup"
      aria-label="Rating"
      aria-disabled={disabled || undefined}
      className="flex flex-wrap items-center gap-1"
      onKeyDown={onKeyDown}
    >
      {Array.from({ length: max }, (_, i) => i + 1).map((n) => {
        const checked = n === current;
        return (
          <button
            key={n}
            type="button"
            role="radio"
            data-option={n}
            aria-checked={checked}
            aria-label={`${n} of ${max} stars`}
            disabled={disabled}
            tabIndex={n === tabStop ? 0 : -1}
            onClick={() => onChange(checked ? "" : n)}
            className={cn(
              "rounded-pill p-1 motion-safe:transition-transform active:scale-95",
              "focus-visible:ring-2 focus-visible:ring-accent no-focus-outline",
              "disabled:opacity-60",
            )}
          >
            <Star
              aria-hidden="true"
              className={cn("size-8 motion-safe:transition-colors", n <= current ? "fill-current" : "fill-transparent")}
            />
          </button>
        );
      })}
    </div>
  );
}

RatingInput.propTypes = INPUT_PROPS;

/**
 * Number scale from config.min to config.max with optional end labels.
 * @param {{ question: { config?: { min?: number, max?: number, minLabel?: string, maxLabel?: string } }, value?: unknown, onChange: (v: number | "") => void, disabled?: boolean, id?: string }} props
 */
export function ScaleInput({ question, value, onChange, disabled = false, id }) {
  const cfg = question?.config || {};
  const min = Math.round(num(cfg.min, 1));
  const max = Math.min(min + 20, Math.max(min, Math.round(num(cfg.max, 5))));
  const ref = useRef(null);
  const onKeyDown = makeKeyHandler({ min, max, value, onChange, groupRef: ref, disabled });
  const tabStop = isSet(value) ? value : min;
  const options = Array.from({ length: max - min + 1 }, (_, i) => min + i);

  return (
    <div className="flex flex-col gap-2">
      <div
        id={id}
        ref={ref}
        role="radiogroup"
        aria-label="Scale"
        aria-disabled={disabled || undefined}
        className="flex flex-wrap items-center gap-1 rounded-pill p-1 surface-secondary"
        onKeyDown={onKeyDown}
      >
        {options.map((n) => {
          const checked = n === value;
          return (
            <button
              key={n}
              type="button"
              role="radio"
              data-option={n}
              aria-checked={checked}
              disabled={disabled}
              tabIndex={n === tabStop ? 0 : -1}
              onClick={() => onChange(checked ? "" : n)}
              className={cn(
                "min-w-10 flex-1 rounded-pill px-3 py-2 text-base motion-safe:transition-colors active:scale-95",
                "focus-visible:ring-2 focus-visible:ring-accent no-focus-outline",
                "disabled:opacity-60",
                checked ? "surface-primary" : "surface-secondary",
              )}
            >
              {n}
            </button>
          );
        })}
      </div>
      {(cfg.minLabel || cfg.maxLabel) && (
        <div className="flex justify-between gap-4 text-sm">
          <span>{cfg.minLabel || ""}</span>
          <span className="text-right">{cfg.maxLabel || ""}</span>
        </div>
      )}
    </div>
  );
}

ScaleInput.propTypes = INPUT_PROPS;

/**
 * Slider. Value is undefined until touched; clearing sets ''.
 * @param {{ question: { config?: { min?: number, max?: number, step?: number } }, value?: unknown, onChange: (v: number | "") => void, disabled?: boolean, id?: string }} props
 */
export function SliderInput({ question, value, onChange, disabled = false, id }) {
  const cfg = question?.config || {};
  const min = num(cfg.min, 0);
  const max = Math.max(min, num(cfg.max, 100));
  const step = num(cfg.step, 1) > 0 ? num(cfg.step, 1) : 1;
  const set = isSet(value);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span data-testid="slider-value" className="rounded-pill px-3 py-1 text-sm surface-secondary">
          {set ? String(value) : "Not set"}
        </span>
        {set && !disabled && (
          <button
            type="button"
            onClick={() => onChange("")}
            className={cn(
              "inline-flex items-center gap-1 rounded-pill px-3 py-1 text-sm surface-secondary active:scale-95",
              "focus-visible:ring-2 focus-visible:ring-accent no-focus-outline",
            )}
          >
            <X aria-hidden="true" className="size-4" />
            Clear
          </button>
        )}
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={isSet(value) ? value : min + (max - min) / 2}
        disabled={disabled}
        aria-valuetext={set ? String(value) : "Not set"}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-current disabled:opacity-60"
      />
      <div className="flex justify-between text-sm">
        <span>{min}</span>
        <span>{max}</span>
      </div>
    </div>
  );
}

SliderInput.propTypes = INPUT_PROPS;

import { useId } from "react";
import PropTypes from "prop-types";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import { todayLocal } from "./whenDate.js";

const inputClass =
  "w-full rounded-pill border-2 border-secondary/30 surface-primary px-5 py-2 text-base outline-none no-focus-outline focus:border-accent focus-visible:border-accent";

/** The min and max attributes a question's noPast / noFuture settings ask for. */
function windowFor(config, withTime) {
  const today = todayLocal();
  const edge = (day, time) => (withTime ? `${day}T${time}` : day);
  return {
    min: config?.noPast ? edge(today, "00:00") : undefined,
    max: config?.noFuture ? edge(today, "23:59") : undefined,
  };
}

/**
 * A date answer, or a date and time answer when the question includes time.
 * @param {{ question: any, value: any, onChange: (v: string) => void, disabled?: boolean, id?: string }} props
 */
export function DateAnswer({ question, value, onChange, disabled, id }) {
  const withTime = Boolean(question?.config?.includeTime);
  const { min, max } = windowFor(question?.config, withTime);
  return (
    <input
      id={id}
      type={withTime ? "datetime-local" : "date"}
      className={inputClass}
      value={typeof value === "string" ? value : ""}
      min={min}
      max={max}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

/**
 * A time of day answer, stored as 'HH:MM'.
 * @param {{ question?: any, value: any, onChange: (v: string) => void, disabled?: boolean, id?: string }} props
 */
export function TimeAnswer({ value, onChange, disabled, id }) {
  return (
    <input
      id={id}
      type="time"
      step={60}
      className={inputClass}
      value={typeof value === "string" ? value : ""}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

/**
 * A start and end date, stored as { start, end }.
 * @param {{ question: any, value: any, onChange: (v: { start: string, end: string }) => void, disabled?: boolean, id?: string }} props
 */
export function DateRangeAnswer({ question, value, onChange, disabled, id }) {
  const start = typeof value?.start === "string" ? value.start : "";
  const end = typeof value?.end === "string" ? value.end : "";
  const { min, max } = windowFor(question?.config, false);
  const autoId = useId();
  const base = id || autoId;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div>
        <FieldLabel htmlFor={`${base}-start`} surface="secondary">
          From
        </FieldLabel>
        <input
          id={`${base}-start`}
          type="date"
          className={inputClass}
          value={start}
          min={min}
          max={max}
          disabled={disabled}
          onChange={(e) => onChange({ start: e.target.value, end })}
        />
      </div>
      <div>
        <FieldLabel htmlFor={`${base}-end`} surface="secondary">
          To
        </FieldLabel>
        <input
          id={`${base}-end`}
          type="date"
          className={inputClass}
          value={end}
          min={start || min}
          max={max}
          disabled={disabled}
          onChange={(e) => onChange({ start, end: e.target.value })}
        />
      </div>
    </div>
  );
}

const propTypes = {
  question: PropTypes.object,
  value: PropTypes.any,
  onChange: PropTypes.func.isRequired,
  disabled: PropTypes.bool,
  id: PropTypes.string,
};
DateAnswer.propTypes = propTypes;
TimeAnswer.propTypes = propTypes;
DateRangeAnswer.propTypes = propTypes;

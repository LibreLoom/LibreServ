import PropTypes from "prop-types";
import { ArrowDown, ArrowUp } from "lucide-react";
import AnimatedCheckbox from "@libreloom/ui/components/ui/AnimatedCheckbox.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { answerOptions } from "../questionTypes.js";

/** One checkbox row: the respondent agrees (true) or not. */
export function AgreeInput({ question, value, onChange, disabled = false, id }) {
  return (
    <div id={id} className="rounded-pill border-2 border-secondary/30 surface-primary px-4 py-3">
      <AnimatedCheckbox
        surface="primary"
        checked={value === true}
        disabled={disabled}
        onChange={(next) => onChange(next)}
        aria-label={question?.label || "Agree"}
      >
        <span className="text-base">{question?.label || "Agree"}</span>
      </AnimatedCheckbox>
    </div>
  );
}

/** An On/Off switch. */
export function ToggleInput({ question, value, onChange, disabled = false, id }) {
  const on = value === true;
  return (
    <div id={id} className="flex items-center gap-3 surface-primary">
      <Toggle
        surface="primary"
        checked={on}
        disabled={disabled}
        onChange={(next) => onChange(next)}
        label={question?.label || "Switch"}
        className="gap-0"
      />
      <span className="rounded-pill border-2 border-secondary/30 px-3 py-0.5 text-sm">
        {on ? "On" : "Off"}
      </span>
    </div>
  );
}

const arrowButton =
  "flex size-9 shrink-0 items-center justify-center rounded-pill border-2 border-secondary/30 surface-primary " +
  "hover:border-secondary focus-visible:ring-2 focus-visible:ring-accent no-focus-outline " +
  "motion-safe:transition-colors active:scale-95 disabled:cursor-not-allowed disabled:opacity-50";

/**
 * Put the options in order with Up and Down buttons. The value is the full
 * ordered list; until the respondent moves something or keeps the order, the
 * question counts as unanswered.
 */
export function RankingInput({ question, value, onChange, disabled = false, id }) {
  const base = answerOptions(question);
  const touched = Array.isArray(value);
  const order = touched
    ? [...value.filter((o) => base.includes(o)), ...base.filter((o) => !value.includes(o))]
    : base;

  function move(from, to) {
    if (to < 0 || to >= order.length) return;
    const next = [...order];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    onChange(next);
  }

  return (
    <div id={id} className="space-y-3 surface-primary">
      {!touched && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm">Order these from first to last.</p>
          <Button
            type="button"
            variant="outline"
            surface="primary"
            disabled={disabled}
            onClick={() => onChange([...order])}
          >
            Keep this order
          </Button>
        </div>
      )}
      <ol className="flex flex-col gap-2">
        {order.map((option, i) => (
          <li
            key={option}
            className="flex items-center gap-3 rounded-pill border-2 border-secondary/30 surface-primary py-2 pl-4 pr-2"
          >
            <span className="w-6 shrink-0 text-sm">{i + 1}</span>
            <span className="min-w-0 flex-1 break-words text-base">{option}</span>
            <button
              type="button"
              className={arrowButton}
              aria-label={`Move ${option} up`}
              disabled={disabled || i === 0}
              onClick={() => move(i, i - 1)}
            >
              <ArrowUp size={ICON_SIZE.sm} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={arrowButton}
              aria-label={`Move ${option} down`}
              disabled={disabled || i === order.length - 1}
              onClick={() => move(i, i + 1)}
            >
              <ArrowDown size={ICON_SIZE.sm} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

function cleanList(list) {
  return Array.isArray(list) ? list.filter((s) => typeof s === "string" && s.trim()) : [];
}

/**
 * A grid of one-pick rows by columns. A table on wide screens; each row stacks
 * into its own card below sm. One DOM, so each radio exists once.
 */
export function MatrixInput({ question, value, onChange, disabled = false, id }) {
  const rows = cleanList(question?.config?.rows);
  const columns = cleanList(question?.config?.columns);
  const picks = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const grid =
    "sm:grid sm:grid-cols-[minmax(8rem,1.5fr)_repeat(var(--cols),minmax(0,1fr))] sm:items-center sm:gap-2";

  return (
    <div id={id} className="space-y-2 surface-primary" style={/** @type {import("react").CSSProperties} */ ({ "--cols": columns.length })}>
      <div className={cn("hidden px-4", grid)} aria-hidden="true">
        <span />
        {columns.map((c) => (
          <span key={c} className="break-words text-center text-sm">
            {c}
          </span>
        ))}
      </div>
      {rows.map((row, r) => {
        const labelId = `${id || "matrix"}-row-${r}`;
        return (
          <div
            key={row}
            role="radiogroup"
            aria-labelledby={labelId}
            className={cn(
              "space-y-2 rounded-large-element border-2 border-secondary/30 surface-primary p-4 sm:space-y-0 sm:py-3",
              grid,
            )}
          >
            <span id={labelId} className="block break-words text-base">
              {row}
            </span>
            {columns.map((col) => {
              const checked = picks[row] === col;
              return (
                <label
                  key={col}
                  className={cn(
                    "flex cursor-pointer items-center gap-3 sm:justify-center",
                    disabled && "cursor-not-allowed opacity-50",
                  )}
                >
                  <input
                    type="radio"
                    className="peer sr-only"
                    name={`${id || "matrix"}-${r}`}
                    aria-label={col}
                    checked={checked}
                    disabled={disabled}
                    onChange={() => onChange({ ...picks, [row]: col })}
                  />
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex size-5 shrink-0 items-center justify-center rounded-full border-2 motion-safe:transition-colors",
                      "peer-focus-visible:ring-2 peer-focus-visible:ring-accent",
                      checked ? "border-secondary surface-secondary" : "border-secondary/50",
                    )}
                  >
                    <span
                      className={cn(
                        "size-2 rounded-full surface-primary motion-safe:transition-transform",
                        checked ? "scale-100" : "scale-0",
                      )}
                    />
                  </span>
                  <span className="break-words text-sm sm:sr-only">{col}</span>
                </label>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

const inputProps = {
  question: PropTypes.object.isRequired,
  value: PropTypes.any,
  onChange: PropTypes.func.isRequired,
  disabled: PropTypes.bool,
  id: PropTypes.string,
};
AgreeInput.propTypes = inputProps;
ToggleInput.propTypes = inputProps;
RankingInput.propTypes = inputProps;
MatrixInput.propTypes = inputProps;

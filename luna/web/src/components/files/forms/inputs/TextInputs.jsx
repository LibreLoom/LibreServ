import { useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";
import { applyMask } from "../../../../lib/formAnswerShape.js";

import { Eye, EyeOff } from "lucide-react";

import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const inputClass =
  "w-full rounded-pill border-2 border-secondary/30 surface-primary px-4 py-2 text-base outline-none no-focus-outline focus:border-accent focus-visible:border-accent";

const KIND = {
  short_text: { type: "text", placeholder: "Type your answer" },
  phone: { type: "tel", placeholder: "Type your answer", autoComplete: "tel" },
  url: { type: "url", placeholder: "https://", autoComplete: "url" },
  email: { type: "email", placeholder: "name@example.com", autoComplete: "email" },
  password: { type: "password", placeholder: "Type your answer", autoComplete: "off" },
};

/** @param {unknown} v @returns {number | undefined} */
function limitOf(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

/** Live "12 / 80" count on a card-colored badge. */
function Counter({ length, max }) {
  return (
    <div className="flex justify-end">
      <span className="surface-secondary rounded-pill border border-secondary/30 px-2 py-0.5 text-xs">
        {length} / {max}
      </span>
    </div>
  );
}
Counter.propTypes = { length: PropTypes.number.isRequired, max: PropTypes.number.isRequired };

/** Mask first, then trim to the length limit. */
function shape(raw, mask, max) {
  let next = typeof mask === "string" && mask !== "" ? applyMask(raw, mask) : raw;
  // A UTF-16 length above the limit is the only case that can need trimming;
  // skipping the code-point split keeps ordinary typing allocation-free.
  if (max !== undefined && next.length > max) next = Array.from(next).slice(0, max).join("");
  return next;
}

/**
 * One-line text answer: short text, phone, link, email or password.
 * @param {{ question: { type?: string, config?: Record<string, any> }, value: unknown, onChange: (v: string) => void, disabled?: boolean, error?: string, id?: string, labelledBy?: string }} props
 */
export function TextAnswer({ question, value, onChange, disabled, error, id, labelledBy }) {
  const cfg = question?.config || {};
  const kind = KIND[question?.type] || KIND.short_text;
  const max = limitOf(cfg.maxLength);
  const text = typeof value === "string" ? value : "";
  const [shown, setShown] = useState(false);
  const isPassword = kind.type === "password";
  const placeholder = typeof cfg.placeholder === "string" && cfg.placeholder ? cfg.placeholder : kind.placeholder;
  const common = {
    id,
    value: text,
    disabled,
    placeholder,
    "aria-invalid": error ? true : undefined,
    "aria-labelledby": labelledBy,
    "aria-disabled": disabled || undefined,
    onChange: (e) => onChange(shape(e.target.value, cfg.mask, max)),
  };

  return (
    <div className="space-y-1">
      {cfg.multiline === true && question?.type === "short_text" ? (
        <textarea {...common} rows={3} className={cn(inputClass, "rounded-large-element min-h-24 resize-y")} />
      ) : (
        <div className="relative">
          <input
            {...common}
            type={isPassword && shown ? "text" : kind.type}
            autoComplete={kind.autoComplete}
            className={cn(inputClass, isPassword && "pr-20")}
          />
          {isPassword ? (
            <div className="absolute inset-y-1 right-1 flex items-center rounded-pill surface-primary">
              <Button
                type="button"
                variant="ghost"
                surface="primary"
                size="sm"
                disabled={disabled}
                aria-pressed={shown}
                onClick={() => setShown((s) => !s)}
              >
                {shown
                  ? <EyeOff size={ICON_SIZE.sm} aria-hidden="true" />
                  : <Eye size={ICON_SIZE.sm} aria-hidden="true" />}
                {shown ? "Hide" : "Show"}
              </Button>
            </div>
          ) : null}
        </div>
      )}
      {max !== undefined ? <Counter length={Array.from(text).length} max={max} /> : null}
      {error ? <InlineError>{error}</InlineError> : null}
    </div>
  );
}

/**
 * Multi-line answer that grows as the person types.
 * @param {{ question: { config?: Record<string, any> }, value: unknown, onChange: (v: string) => void, disabled?: boolean, error?: string, id?: string, labelledBy?: string }} props
 */
export function LongTextAnswer({ question, value, onChange, disabled, error, id, labelledBy }) {
  const cfg = question?.config || {};
  const max = limitOf(cfg.maxLength);
  const text = typeof value === "string" ? value : "";
  const ref = useRef(/** @type {HTMLTextAreaElement | null} */ (null));

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    if (el.scrollHeight) el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  return (
    <div className="space-y-1">
      <textarea
        ref={ref}
        id={id}
        value={text}
        disabled={disabled}
        placeholder={typeof cfg.placeholder === "string" && cfg.placeholder ? cfg.placeholder : "Type your answer"}
        aria-invalid={error ? true : undefined}
        aria-labelledby={labelledBy}
        aria-disabled={disabled || undefined}
        className={cn(inputClass, "rounded-large-element min-h-32 resize-none overflow-hidden")}
        onChange={(e) => onChange(shape(e.target.value, undefined, max))}
      />
      {max !== undefined ? <Counter length={Array.from(text).length} max={max} /> : null}
      {error ? <InlineError>{error}</InlineError> : null}
    </div>
  );
}

const props = {
  question: PropTypes.object.isRequired,
  value: PropTypes.any,
  onChange: PropTypes.func.isRequired,
  disabled: PropTypes.bool,
  error: PropTypes.string,
  id: PropTypes.string,
  labelledBy: PropTypes.string,
};
TextAnswer.propTypes = props;
LongTextAnswer.propTypes = props;

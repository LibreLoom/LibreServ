import { useState } from "react";
import PropTypes from "prop-types";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import FormInput from "../../../common/forms/FormInput.jsx";

const RANGE_ERROR = "The lowest value has to be smaller than the highest.";

/** @param {{ label: string, htmlFor?: string, children?: any }} props */
function Row({ label, htmlFor, children }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <label htmlFor={htmlFor} className="text-sm text-primary">
        {label}
      </label>
      {children}
    </div>
  );
}
Row.propTypes = {
  label: PropTypes.string.isRequired,
  htmlFor: PropTypes.string,
  children: PropTypes.node,
};

function ErrorLine() {
  return (
    <p role="alert" className="text-sm text-primary">
      {RANGE_ERROR}
    </p>
  );
}

function num(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function parse(raw) {
  if (raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Options for rating, scale and slider questions. Ranges that run backwards are
 * shown as an inline error and never sent to onPatch.
 * @param {{ question: any, canWrite?: boolean, onPatch: (patch: { config: object }) => void }} props
 */
export default function ScaleOptions({ question, canWrite = false, onPatch }) {
  const config = question?.config || {};
  const type = question?.type;
  const id = question?.id || "question";
  // What the person has typed, kept so half-typed or invalid numbers stay visible.
  const [drafts, setDrafts] = useState(/** @type {Record<string, string>} */ ({}));

  /** @type {{ min: number, max: number }} */
  const defaults = type === "slider" ? { min: 0, max: 100 } : { min: 1, max: 5 };
  const min = num(config.min, defaults.min);
  const max = num(config.max, defaults.max);
  const step = num(config.step, 1);

  const draftMin = drafts.min !== undefined ? parse(drafts.min) : null;
  const draftMax = drafts.max !== undefined ? parse(drafts.max) : null;
  const shownMin = draftMin ?? min;
  const shownMax = draftMax ?? max;
  const rangeInvalid = (type === "scale" || type === "slider") && shownMin >= shownMax;

  function setDraft(key, raw) {
    setDrafts((d) => ({ ...d, [key]: raw }));
  }

  function clearDraft(key) {
    setDrafts((d) => {
      const next = { ...d };
      delete next[key];
      return next;
    });
  }

  /** Number field props: keeps the typed text and patches only when `accept` says the number is valid. */
  function numberField(key, saved, accept) {
    return {
      value: drafts[key] !== undefined ? drafts[key] : saved,
      onChange: (e) => {
        const raw = e.target.value;
        setDraft(key, raw);
        const n = parse(raw);
        if (n === null || !accept(n)) return;
        onPatch({ config: { [key]: n } });
      },
      onBlur: () => clearDraft(key),
    };
  }

  const common = /** @type {const} */ ({ surface: "primary", type: "number", disabled: !canWrite, className: "mb-0 w-28" });

  if (type === "rating") {
    return (
      <div className="space-y-3" data-slot="scale-options">
        <Row label="Number of stars" htmlFor={`${id}-max`}>
          <FormInput
            name={`${id}-max`}
            min="3"
            step="1"
            inputMode="numeric"
            {...common}
            {...numberField("max", max, (n) => Number.isInteger(n) && n >= 3 && n <= 10)}
          />
        </Row>
      </div>
    );
  }

  if (type === "scale") {
    return (
      <div className="space-y-3" data-slot="scale-options">
        <Row label="Lowest number">
          <SegmentedControl
            surface="primary"
            aria-label="Lowest number"
            options={[
              { value: "0", label: "0" },
              { value: "1", label: "1" },
            ]}
            value={String(min)}
            onChange={(v) => {
              if (!canWrite) return;
              const n = Number(v);
              if (n < max) onPatch({ config: { min: n } });
            }}
          />
        </Row>
        <Row label="Highest number" htmlFor={`${id}-max`}>
          <FormInput
            name={`${id}-max`}
            min="2"
            step="1"
            inputMode="numeric"
            {...common}
            {...numberField("max", max, (n) => Number.isInteger(n) && n >= 2 && n <= 10 && n > min)}
          />
        </Row>
        <Row label="Label for lowest" htmlFor={`${id}-min-label`}>
          <FormInput
            name={`${id}-min-label`}
            surface="primary"
            value={typeof config.minLabel === "string" ? config.minLabel : ""}
            onChange={(e) => onPatch({ config: { minLabel: e.target.value === "" ? null : e.target.value } })}
            disabled={!canWrite}
            className="mb-0 w-64"
          />
        </Row>
        <Row label="Label for highest" htmlFor={`${id}-max-label`}>
          <FormInput
            name={`${id}-max-label`}
            surface="primary"
            value={typeof config.maxLabel === "string" ? config.maxLabel : ""}
            onChange={(e) => onPatch({ config: { maxLabel: e.target.value === "" ? null : e.target.value } })}
            disabled={!canWrite}
            className="mb-0 w-64"
          />
        </Row>
        {rangeInvalid ? <ErrorLine /> : null}
      </div>
    );
  }

  if (type === "slider") {
    return (
      <div className="space-y-3" data-slot="scale-options">
        <Row label="Minimum" htmlFor={`${id}-min`}>
          <FormInput name={`${id}-min`} step="any" {...common} {...numberField("min", min, (n) => n < shownMax)} />
        </Row>
        <Row label="Maximum" htmlFor={`${id}-max`}>
          <FormInput name={`${id}-max`} step="any" {...common} {...numberField("max", max, (n) => n > shownMin)} />
        </Row>
        <Row label="Step" htmlFor={`${id}-step`}>
          <FormInput name={`${id}-step`} min="0" step="any" {...common} {...numberField("step", step, (n) => n > 0)} />
        </Row>
        {rangeInvalid ? <ErrorLine /> : null}
      </div>
    );
  }

  return null;
}

ScaleOptions.propTypes = {
  question: PropTypes.object.isRequired,
  canWrite: PropTypes.bool,
  onPatch: PropTypes.func.isRequired,
};

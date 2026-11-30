import { useState } from "react";
import PropTypes from "prop-types";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import FormInput from "../../../common/forms/FormInput.jsx";

const CUSTOM = "__custom__";

const FORMAT_OPTIONS = [
  { value: "", label: "None" },
  { value: "(999) 999-9999", label: "Phone number (999) 999-9999" },
  { value: "99999", label: "ZIP code 99999" },
  { value: "99/99/9999", label: "Date 99/99/9999" },
  { value: CUSTOM, label: "Custom" },
];

const PRESET_MASKS = new Set(FORMAT_OPTIONS.map((o) => o.value).filter((v) => v && v !== CUSTOM));

/** @param {{ label: string, htmlFor?: string, hint?: any, children?: any }} props */
function Row({ label, htmlFor, hint, children }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-1">
        <label htmlFor={htmlFor} className="text-sm text-primary">
          {label}
        </label>
        {hint}
      </div>
      {children}
    </div>
  );
}
Row.propTypes = {
  label: PropTypes.string.isRequired,
  htmlFor: PropTypes.string,
  hint: PropTypes.node,
  children: PropTypes.node,
};

/**
 * Options for the text-like question types: placeholder, length limit, several
 * lines and an input format.
 * @param {{ question: any, canWrite?: boolean, onPatch: (patch: { config: object }) => void }} props
 */
export default function TextOptions({ question, canWrite = false, onPatch }) {
  const config = question?.config || {};
  const type = question?.type;
  const id = question?.id || "question";
  const mask = typeof config.mask === "string" ? config.mask : "";
  const [customPicked, setCustomPicked] = useState(false);
  const isCustom = customPicked || (mask !== "" && !PRESET_MASKS.has(mask));
  const formatValue = isCustom ? CUSTOM : mask;
  const maxLength = Number.isFinite(config.maxLength) ? config.maxLength : "";

  function pickFormat(value) {
    if (value === CUSTOM) {
      setCustomPicked(true);
      return;
    }
    setCustomPicked(false);
    onPatch({ config: { mask: value === "" ? null : value } });
  }

  return (
    <div className="space-y-3" data-slot="text-options">
      <Row label="Placeholder" htmlFor={`${id}-placeholder`}>
        <FormInput
          name={`${id}-placeholder`}
          surface="primary"
          value={typeof config.placeholder === "string" ? config.placeholder : ""}
          onChange={(e) => onPatch({ config: { placeholder: e.target.value === "" ? null : e.target.value } })}
          disabled={!canWrite}
          className="mb-0 w-64"
        />
      </Row>
      <Row label="Maximum characters" htmlFor={`${id}-max-length`}>
        <FormInput
          name={`${id}-max-length`}
          type="number"
          min="1"
          step="1"
          inputMode="numeric"
          surface="primary"
          placeholder="No limit"
          value={maxLength}
          onChange={(e) => {
            const raw = e.target.value;
            if (raw === "") {
              onPatch({ config: { maxLength: null } });
              return;
            }
            const n = Number(raw);
            if (!Number.isFinite(n) || n < 1) return;
            onPatch({ config: { maxLength: Math.floor(n) } });
          }}
          disabled={!canWrite}
          className="mb-0 w-36"
        />
      </Row>
      {type === "short_text" ? (
        <>
          <Toggle
            surface="primary"
            label="Several lines"
            checked={config.multiline === true}
            disabled={!canWrite}
            onChange={(checked) => onPatch({ config: { multiline: checked } })}
          />
          <Row label="Input format">
            <Dropdown
              options={FORMAT_OPTIONS}
              value={formatValue}
              disabled={!canWrite}
              bg="primary"
              aria-label="Input format"
              onChange={pickFormat}
            />
          </Row>
          {isCustom ? (
            <Row
              label="Custom format"
              htmlFor={`${id}-mask`}
              hint={
                <InfoHint
                  surface="primary"
                  content={
                    <>
                      <InlinePill>9</InlinePill> is a digit, <InlinePill>a</InlinePill> is a letter,{" "}
                      <InlinePill>*</InlinePill> is either. Everything else is typed as shown.
                    </>
                  }
                />
              }
            >
              <FormInput
                name={`${id}-mask`}
                surface="primary"
                value={mask}
                onChange={(e) => onPatch({ config: { mask: e.target.value === "" ? null : e.target.value } })}
                disabled={!canWrite}
                className="mb-0 w-64"
              />
            </Row>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

TextOptions.propTypes = {
  question: PropTypes.object.isRequired,
  canWrite: PropTypes.bool,
  onPatch: PropTypes.func.isRequired,
};

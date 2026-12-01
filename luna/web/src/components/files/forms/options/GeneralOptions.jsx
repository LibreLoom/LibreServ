import PropTypes from "prop-types";
import CollapsibleSection from "@libreloom/ui/components/common/CollapsibleSection.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import FormInput from "../../../common/forms/FormInput.jsx";
import { answerOptions } from "../questionTypes.js";

const NO_PREFILL = new Set(["file", "multi_file", "signature", "uuid", "auto_id", "matrix", "ranking"]);
const CHOICE_PREFILL = new Set(["choice", "multi_choice", "dropdown", "yes_no"]);
const SHUFFLE = new Set(["choice", "multi_choice", "dropdown", "ranking"]);
const DATE = new Set(["date", "date_range"]);

const POSITIONS = [
  { value: "below", label: "Below" },
  { value: "above", label: "Above" },
];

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

/**
 * Options every question shares: label, help text and starting answer, plus
 * shuffling and date rules for the types that use them.
 * @param {{ question: any, canWrite?: boolean, onPatch: (patch: object) => void }} props
 */
export default function GeneralOptions({ question, canWrite = false, onPatch }) {
  const config = question?.config || {};
  const type = question?.type;
  const id = question?.id || "question";
  const prefill = typeof question?.prefill === "string" ? question.prefill : "";
  const showPrefill = !NO_PREFILL.has(type);
  const prefillOptions = CHOICE_PREFILL.has(type)
    ? [{ value: "", label: "None" }, ...answerOptions(question).map((o) => ({ value: o, label: o }))]
    : null;
  const positions = POSITIONS.map((p) => ({ ...p, disabled: !canWrite }));

  return (
    <CollapsibleSection title="More options" surface="primary" size="sm">
      <div className="space-y-3 pt-2" data-slot="general-options">
        <Toggle
          surface="primary"
          label="Hide the label"
          checked={question?.hideLabel === true}
          disabled={!canWrite}
          onChange={(checked) => onPatch({ hideLabel: checked })}
        />
        <Row label="Help text position">
          <SegmentedControl
            surface="primary"
            aria-label="Help text position"
            options={positions}
            value={question?.helpPosition === "above" ? "above" : "below"}
            onChange={(value) => onPatch({ helpPosition: value })}
          />
        </Row>
        {showPrefill ? (
          <Row label="Starting answer" htmlFor={`${id}-prefill`}>
            {prefillOptions ? (
              <Dropdown
                options={prefillOptions}
                value={prefill}
                disabled={!canWrite}
                bg="primary"
                aria-label="Starting answer"
                onChange={(value) => onPatch({ prefill: value === "" ? null : value })}
              />
            ) : (
              <FormInput
                name={`${id}-prefill`}
                surface="primary"
                value={prefill}
                onChange={(e) => onPatch({ prefill: e.target.value === "" ? null : e.target.value })}
                disabled={!canWrite}
                className="mb-0 w-64"
              />
            )}
          </Row>
        ) : null}
        {SHUFFLE.has(type) ? (
          <Toggle
            surface="primary"
            label="Shuffle options"
            checked={config.shuffle === true}
            disabled={!canWrite}
            onChange={(checked) => onPatch({ config: { shuffle: checked } })}
          />
        ) : null}
        {DATE.has(type) ? (
          <>
            {type === "date" ? (
              <Toggle
                surface="primary"
                label="Include the time"
                checked={config.includeTime === true}
                disabled={!canWrite}
                onChange={(checked) => onPatch({ config: { includeTime: checked } })}
              />
            ) : null}
            <Toggle
              surface="primary"
              label="Block past dates"
              checked={config.noPast === true}
              disabled={!canWrite}
              onChange={(checked) => onPatch({ config: { noPast: checked } })}
            />
            <Toggle
              surface="primary"
              label="Block future dates"
              checked={config.noFuture === true}
              disabled={!canWrite}
              onChange={(checked) => onPatch({ config: { noFuture: checked } })}
            />
            <Toggle
              surface="primary"
              label="Start with today's date"
              checked={config.prefillToday === true}
              disabled={!canWrite}
              onChange={(checked) => onPatch({ config: { prefillToday: checked } })}
            />
          </>
        ) : null}
      </div>
    </CollapsibleSection>
  );
}

GeneralOptions.propTypes = {
  question: PropTypes.object.isRequired,
  canWrite: PropTypes.bool,
  onPatch: PropTypes.func.isRequired,
};

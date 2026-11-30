import { useState } from "react";
import PropTypes from "prop-types";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import FormInput from "../../../common/forms/FormInput.jsx";

const MAX_FILE_MB = 10;
const MAX_FILES = 20;

const ALLOWED = [
  { value: "both", label: "Photos and PDFs" },
  { value: "images", label: "Photos only" },
  { value: "pdf", label: "PDFs only" },
];

/** @param {{ label: string, htmlFor?: string, hint?: string, children?: any }} props */
function Row({ label, htmlFor, hint, children }) {
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={htmlFor} className="text-sm text-primary">
          {label}
        </label>
        {children}
      </div>
      {hint ? <p className="text-sm text-primary">{hint}</p> : null}
    </div>
  );
}
Row.propTypes = {
  label: PropTypes.string.isRequired,
  htmlFor: PropTypes.string,
  hint: PropTypes.string,
  children: PropTypes.node,
};

function parse(raw) {
  if (raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Options for file and multi_file questions. Out-of-range numbers stay visible
 * as typed but are never sent to onPatch.
 * @param {{ question: any, canWrite?: boolean, onPatch: (patch: { config: object }) => void }} props
 */
export default function FileOptions({ question, canWrite = false, onPatch }) {
  const config = question?.config || {};
  const id = question?.id || "question";
  const [drafts, setDrafts] = useState({});

  const allowed = ALLOWED.some((o) => o.value === config.allowedFiles) ? config.allowedFiles : "both";
  const maxFileMb = Number.isFinite(config.maxFileMb) ? config.maxFileMb : MAX_FILE_MB;
  const maxFiles = Number.isFinite(config.maxFiles) ? config.maxFiles : 1;

  function numberField(key, saved, limit) {
    return {
      value: drafts[key] !== undefined ? drafts[key] : saved,
      onChange: (e) => {
        const raw = e.target.value;
        setDrafts((d) => ({ ...d, [key]: raw }));
        const n = parse(raw);
        if (n === null || !Number.isInteger(n) || n < 1 || n > limit) return;
        onPatch({ config: { [key]: n } });
      },
      onBlur: () =>
        setDrafts((d) => {
          const next = { ...d };
          delete next[key];
          return next;
        }),
    };
  }

  const common = /** @type {const} */ ({
    surface: "primary",
    type: "number",
    inputMode: "numeric",
    step: "1",
    min: "1",
    disabled: !canWrite,
    className: "mb-0 w-28",
  });

  return (
    <div className="space-y-3" data-slot="file-options">
      <Row label="Allowed files">
        <SegmentedControl
          surface="primary"
          aria-label="Allowed files"
          options={ALLOWED}
          value={allowed}
          onChange={(v) => {
            if (canWrite) onPatch({ config: { allowedFiles: v } });
          }}
        />
      </Row>
      <Row label="Largest file (MB)" htmlFor={`${id}-max-file-mb`} hint="Each file can be up to 10 MB.">
        <FormInput
          name={`${id}-max-file-mb`}
          {...common}
          {...numberField("maxFileMb", maxFileMb, MAX_FILE_MB)}
        />
      </Row>
      {question?.type === "multi_file" ? (
        <Row label="Most files" htmlFor={`${id}-max-files`} hint="People can add up to 20 files.">
          <FormInput
            name={`${id}-max-files`}
            {...common}
            {...numberField("maxFiles", maxFiles, MAX_FILES)}
          />
        </Row>
      ) : null}
    </div>
  );
}

FileOptions.propTypes = {
  question: PropTypes.object.isRequired,
  canWrite: PropTypes.bool,
  onPatch: PropTypes.func.isRequired,
};

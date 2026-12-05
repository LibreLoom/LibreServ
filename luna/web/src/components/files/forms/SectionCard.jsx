import { useMemo } from "react";
import PropTypes from "prop-types";
import { Trash2 } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";

const FIELD_CLASS =
  "w-full bg-transparent text-primary outline-none no-focus-outline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

/** Plain stand-in for the builder's auto-growing textarea. Same API: onChange gets the text. */
function PlainTextarea({ onChange, ...rest }) {
  return <textarea rows={2} onChange={(e) => onChange(e.target.value)} {...rest} />;
}

PlainTextarea.propTypes = { onChange: PropTypes.func.isRequired };

/**
 * One section (page) of a form: its title, description, where it goes next,
 * and a way to remove it.
 *
 * @param {{
 *   section: { id: string, label?: string, help?: string, afterSection?: string },
 *   pageNumber: number,
 *   sections: Array<{ id: string, label?: string }>,
 *   canWrite: boolean,
 *   onPatch: (patch: { label?: string, help?: string, afterSection?: string }) => void,
 *   onRemove: () => void,
 *   Textarea?: import("react").ComponentType<any>,
 * }} props
 */
export default function SectionCard({
  section,
  pageNumber,
  sections,
  canWrite,
  onPatch,
  onRemove,
  Textarea = PlainTextarea,
}) {
  const options = useMemo(
    () => [
      { value: "continue", label: "Continue to the next section" },
      { value: "submit", label: "Submit the form" },
      ...sections
        .filter((s) => s.id !== section.id)
        .map((s) => ({ value: s.id, label: `Go to ${s.label?.trim() || "Untitled section"}` })),
    ],
    [sections, section.id],
  );
  const after = section.afterSection || "continue";
  const value = options.some((o) => o.value === after) ? after : "continue";
  const current = options.find((o) => o.value === value);

  return (
    <section
      className="surface-secondary flex flex-col gap-3 rounded-large-element p-4"
      aria-label={`Page ${pageNumber}`}
    >
      <h3 className="font-mono text-sm font-normal text-primary">Page {pageNumber}</h3>
      <input
        className={`${FIELD_CLASS} font-mono text-xl font-normal`}
        value={section.label || ""}
        onChange={(e) => onPatch({ label: e.target.value })}
        placeholder="Section title"
        aria-label="Section title"
        disabled={!canWrite}
      />
      <Textarea
        className={`${FIELD_CLASS} resize-none text-sm`}
        value={section.help || ""}
        onChange={(text) => onPatch({ help: text })}
        placeholder="Say what this section is about (optional)"
        aria-label="Section description"
        disabled={!canWrite}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-primary">After this section</span>
        {canWrite ? (
          <Dropdown
            options={options}
            value={value}
            onChange={(v) => onPatch({ afterSection: v })}
            bg="primary"
            aria-label="After this section"
          />
        ) : (
          <span className="rounded-pill surface-primary px-3 py-1 text-sm">{current?.label}</span>
        )}
      </div>
      {canWrite && (
        <div className="flex items-center gap-1">
          <Button variant="ghost" surface="secondary" size="sm" onClick={onRemove}>
            <Trash2 size={16} aria-hidden="true" />
            Remove section
          </Button>
          <InfoHint content="Questions in this section move up to the previous page." />
        </div>
      )}
    </section>
  );
}

SectionCard.propTypes = {
  section: PropTypes.shape({
    id: PropTypes.string.isRequired,
    label: PropTypes.string,
    help: PropTypes.string,
    afterSection: PropTypes.string,
  }).isRequired,
  pageNumber: PropTypes.number.isRequired,
  sections: PropTypes.arrayOf(PropTypes.shape({ id: PropTypes.string.isRequired, label: PropTypes.string })).isRequired,
  canWrite: PropTypes.bool.isRequired,
  onPatch: PropTypes.func.isRequired,
  onRemove: PropTypes.func.isRequired,
  Textarea: PropTypes.elementType,
};

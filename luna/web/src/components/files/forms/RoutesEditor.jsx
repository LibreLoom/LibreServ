import { useMemo } from "react";
import PropTypes from "prop-types";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";

const USUAL = "";
const SUBMIT = "submit";

/**
 * Sends people to a chosen section depending on the answer they pick.
 * Presentational: the builder owns the question and stores the object
 * from `onChange` as its `routes` (null removes the key).
 *
 * @param {{
 *   options: string[],
 *   routes?: Record<string, string> | null,
 *   sections: { id: string, label: string }[],
 *   canWrite: boolean,
 *   onChange: (routes: Record<string, string> | null) => void,
 * }} props
 */
export default function RoutesEditor({ options, routes, sections, canWrite, onChange }) {
  const current = routes || {};
  const choices = useMemo(
    () => [
      { value: USUAL, label: "Next section as usual" },
      { value: SUBMIT, label: "Submit the form" },
      ...sections.map((s) => ({ value: s.id, label: s.label })),
    ],
    [sections],
  );

  if (!sections.length) return null;

  const pick = (option, value) => {
    const next = { ...current };
    if (value === USUAL) delete next[option];
    else next[option] = value;
    onChange(Object.keys(next).length ? next : null);
  };

  return (
    <Card
      padding={false}
      noHeightAnim={false}
      title={(
        <span className="inline-flex items-center gap-2">
          Go to a section by answer
          <InfoHint content="Overrides the usual next section when someone picks this answer." />
        </span>
      )}
    >
      <ul className="divide-y divide-primary/10">
        {options.map((option) => {
          const value = current[option] ?? USUAL;
          return (
            <li key={option} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <span className="min-w-0 break-words text-sm text-primary">
                <InlinePill>{option}</InlinePill>
              </span>
              <Dropdown
                options={choices}
                value={choices.some((c) => c.value === value) ? value : USUAL}
                disabled={!canWrite}
                bg="primary"
                aria-label={`Where ${option} goes`}
                onChange={(v) => pick(option, v)}
              />
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

RoutesEditor.propTypes = {
  options: PropTypes.arrayOf(PropTypes.string).isRequired,
  routes: PropTypes.objectOf(PropTypes.string),
  sections: PropTypes.arrayOf(
    PropTypes.shape({ id: PropTypes.string.isRequired, label: PropTypes.string.isRequired }),
  ).isRequired,
  canWrite: PropTypes.bool.isRequired,
  onChange: PropTypes.func.isRequired,
};

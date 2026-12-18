import PropTypes from "prop-types";
import { AlertCircle, Plus, Trash2 } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { findCycle, parseFormula } from "../../../lib/formFormula.js";

const FIELD_CLASS =
  "w-full rounded-pill border-2 border-secondary/30 surface-primary px-4 py-1.5 text-sm outline-none no-focus-outline focus:border-accent focus-visible:border-accent";

const FUNCTIONS_HELP =
  "Functions: sum, min, max, round, floor, ceil, abs, if, concat, len, number, text, today. Example: round(sum({q_price}, {q_tax}))";

/** Appends a reference to the end of a formula, with a space when needed. */
function append(expression, ref) {
  const base = expression || "";
  return base && !/\s$/.test(base) ? `${base} ${ref}` : `${base}${ref}`;
}

/**
 * Card for named values worked out from answers, like a total.
 * Presentational: the builder owns the variables.
 *
 * @param {{
 *   variables: { id: string, name?: string, expression: string }[],
 *   questions: { id: string, label: string, type: string }[],
 *   canWrite: boolean,
 *   onAdd: () => void,
 *   onPatch: (id: string, patch: { name?: string, expression?: string }) => void,
 *   onRemove: (id: string) => void,
 * }} props
 */
export default function VariablesEditor({ variables, questions, canWrite, onAdd, onPatch, onRemove }) {
  const cyclic = new Set(findCycle(variables) ?? []);
  const answerItems = questions.map((q) => ({ value: q.id, label: q.label || "Untitled question" }));

  return (
    <Card
      padding={false}
      noHeightAnim={false}
      title={(
        <span className="inline-flex items-center gap-2">
          Calculated values
          <InfoHint content="A value worked out from answers, like a total. Use it in rules and text blocks." />
        </span>
      )}
    >
      {variables.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <p className="text-sm text-primary">No calculated values yet.</p>
          {canWrite ? (
            <Button type="button" variant="outline" size="sm" onClick={onAdd}>
              <Plus size={ICON_SIZE.sm} aria-hidden="true" />
              Add a calculated value
            </Button>
          ) : null}
        </div>
      ) : (
        <>
          <ul className="divide-y divide-primary/10">
            {variables.map((v) => {
              const parsed = parseFormula(v.expression || "");
              const error = parsed.ok === false && v.expression ? parsed.error : "";
              const valueItems = variables
                .filter((o) => o.id !== v.id)
                .map((o) => ({ value: o.id, label: o.name || "Unnamed value" }));
              const label = v.name || "this value";
              return (
                <li key={v.id} data-variable={v.id} className="space-y-3 px-4 py-3">
                  <div className="flex items-center gap-2">
                    <input
                      className={FIELD_CLASS}
                      value={v.name || ""}
                      onChange={(e) => onPatch(v.id, { name: e.target.value })}
                      placeholder="Name, like Total"
                      aria-label="Value name"
                      disabled={!canWrite}
                    />
                    {canWrite ? (
                      <Button
                        type="button"
                        variant="ghost"
                        surface="secondary"
                        size="iconSm"
                        aria-label={`Remove ${label}`}
                        onClick={() => onRemove(v.id)}
                      >
                        <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                      </Button>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      className={`${FIELD_CLASS} font-mono`}
                      value={v.expression || ""}
                      onChange={(e) => onPatch(v.id, { expression: e.target.value })}
                      placeholder="Formula, like {q_price} * 2"
                      aria-label="Formula"
                      aria-invalid={error ? "true" : undefined}
                      disabled={!canWrite}
                    />
                    <InfoHint content={FUNCTIONS_HELP} label="Formula functions" />
                  </div>
                  {error ? (
                    <p role="alert" className="flex items-start gap-2 text-sm text-primary">
                      <AlertCircle size={ICON_SIZE.sm} className="mt-0.5 shrink-0 text-error" aria-hidden="true" />
                      {error}
                    </p>
                  ) : null}
                  {cyclic.has(v.id) ? (
                    <p role="status" className="rounded-large-element border border-error/30 bg-error/20 px-3 py-2 text-sm text-primary">
                      This value depends on itself.
                    </p>
                  ) : null}
                  {canWrite ? (
                    <div className="flex flex-wrap gap-2">
                      <Dropdown
                        menu
                        options={answerItems}
                        value=""
                        placeholder="Insert answer"
                        bg="primary"
                        disabled={answerItems.length === 0}
                        aria-label={`Insert answer into ${label}`}
                        onChange={(id) => onPatch(v.id, { expression: append(v.expression, `{${id}}`) })}
                      />
                      <Dropdown
                        menu
                        options={valueItems}
                        value=""
                        placeholder="Insert value"
                        bg="primary"
                        disabled={valueItems.length === 0}
                        aria-label={`Insert value into ${label}`}
                        onChange={(id) => onPatch(v.id, { expression: append(v.expression, `{${id}}`) })}
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {canWrite ? (
            <div className="px-4 py-3">
              <Button type="button" variant="outline" size="sm" onClick={onAdd}>
                <Plus size={ICON_SIZE.sm} aria-hidden="true" />
                Add a calculated value
              </Button>
            </div>
          ) : null}
        </>
      )}
    </Card>
  );
}

VariablesEditor.propTypes = {
  variables: PropTypes.arrayOf(
    PropTypes.shape({ id: PropTypes.string.isRequired, name: PropTypes.string, expression: PropTypes.string }),
  ).isRequired,
  questions: PropTypes.arrayOf(
    PropTypes.shape({ id: PropTypes.string.isRequired, label: PropTypes.string, type: PropTypes.string }),
  ).isRequired,
  canWrite: PropTypes.bool.isRequired,
  onAdd: PropTypes.func.isRequired,
  onPatch: PropTypes.func.isRequired,
  onRemove: PropTypes.func.isRequired,
};

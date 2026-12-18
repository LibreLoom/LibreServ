import PropTypes from "prop-types";
import { Plus, Trash2 } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { OPERATORS, operatorsForType } from "../../../lib/formConditions.js";
import { ACTIONS, emptyLogic, newCondition, newGroup } from "../../../lib/formLogic.js";
import { answerOptions } from "./questionTypes.js";

const FIELD_CLASS =
  "min-w-0 rounded-pill border-2 border-secondary/30 surface-primary px-4 py-1.5 text-sm outline-none no-focus-outline focus:border-accent focus-visible:border-accent";

const MATCH_OPTIONS = [
  { value: "and", label: "All of these" },
  { value: "or", label: "Any of these" },
];

/** Actions that cannot apply together: turning one on turns its partner off. */
const OPPOSITE = {
  show: "hide",
  hide: "show",
  require: "optional",
  optional: "require",
  enable: "disable",
  disable: "enable",
};

/** Operators offered when a condition reads a calculated value. */
const VARIABLE_OPERATORS = [
  "equals",
  "not_equals",
  "greater_than",
  "less_than",
  "greater_equal",
  "less_equal",
  "is_empty",
  "is_not_empty",
];

/** The input type a value field uses for a question type. */
function valueInputType(type) {
  if (["number", "rating", "scale", "slider"].includes(type)) return "number";
  if (type === "date") return "date";
  return "text";
}

/** Replace the child at `index`, or remove it when `next` is null. */
function replaceAt(list, index, next) {
  if (next === null) return list.filter((_, i) => i !== index);
  return list.map((child, i) => (i === index ? next : child));
}

/** A condition without its value or compared question. */
function withoutValue(condition) {
  const { value: _value, valueQuestionId: _other, ...rest } = condition;
  return rest;
}

/**
 * One comparison: question, operator, then a value or another question.
 * Presentational; `onChange(next | null)` where null removes the row.
 */
function ConditionRow({ condition, earlier, variables = [], selfId, canWrite, onChange }) {
  const trigger = earlier.find((q) => q.id === condition.questionId) || null;
  const isVariable = !trigger && variables.some((v) => v.id === condition.questionId);
  const operatorIds = isVariable ? [...VARIABLE_OPERATORS] : operatorsForType(trigger?.type);
  // A stored operator the question type no longer offers stays pickable.
  if (condition.op && !operatorIds.includes(condition.op)) operatorIds.unshift(condition.op);
  const operator = OPERATORS[condition.op];
  const needsValue = operator ? operator.needsValue : true;
  const comparing = condition.valueQuestionId !== undefined;
  const choices = trigger ? answerOptions(trigger) : [];
  const others = earlier.filter((q) => q.id !== condition.questionId && q.id !== selfId);

  const nameOf = (q) => q.label || `Question ${earlier.indexOf(q) + 1}`;
  const questionOptions = earlier.map((q) => ({
    value: q.id,
    label: nameOf(q),
    ...(variables.length > 0 ? { group: "Questions" } : {}),
  }));
  const variableOptions = variables.map((v) => ({
    value: v.id,
    label: v.name || "Calculated value",
    group: "Calculated values",
  }));
  const otherOptions = others.map((q) => ({ value: q.id, label: nameOf(q) }));

  const patch = (changes) => onChange({ ...condition, ...changes });

  function pickQuestion(id) {
    const next = earlier.find((q) => q.id === id);
    const ops = next ? operatorsForType(next.type) : VARIABLE_OPERATORS;
    const op = ops.includes(condition.op) ? condition.op : ops[0];
    onChange({ ...withoutValue(condition), questionId: id, op });
  }

  function pickOperator(op) {
    if (OPERATORS[op]?.needsValue === false) onChange({ ...withoutValue(condition), op });
    else patch({ op });
  }

  function setComparing(on) {
    const base = withoutValue(condition);
    onChange(on ? { ...base, valueQuestionId: others[0]?.id ?? "" } : base);
  }

  let valueControl = null;
  if (needsValue && comparing) {
    valueControl = (
      <Dropdown
        options={otherOptions}
        value={condition.valueQuestionId || ""}
        placeholder="Pick a question"
        disabled={!canWrite}
        bg="primary"
        aria-label="Compare to this question"
        onChange={(id) => patch({ valueQuestionId: id })}
      />
    );
  } else if (needsValue && choices.length > 0) {
    valueControl = (
      <Dropdown
        options={choices.map((c) => ({ value: c, label: c }))}
        value={typeof condition.value === "string" ? condition.value : ""}
        placeholder="Pick an answer"
        disabled={!canWrite}
        bg="primary"
        aria-label="Answer to compare"
        onChange={(value) => patch({ value })}
      />
    );
  } else if (needsValue) {
    valueControl = (
      <input
        className={`${FIELD_CLASS} w-40`}
        type={valueInputType(trigger?.type)}
        value={condition.value == null ? "" : String(condition.value)}
        placeholder="Value"
        disabled={!canWrite}
        aria-label="Value to compare"
        onChange={(e) => patch({ value: e.target.value })}
      />
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Dropdown
        options={[...questionOptions, ...variableOptions]}
        menu={variables.length > 0}
        value={condition.questionId || ""}
        placeholder="Pick a question"
        disabled={!canWrite}
        bg="primary"
        aria-label="Question to check"
        onChange={pickQuestion}
      />
      <Dropdown
        options={operatorIds.map((id) => ({ value: id, label: OPERATORS[id]?.label ?? id }))}
        value={condition.op || ""}
        disabled={!canWrite}
        bg="primary"
        aria-label="How to compare"
        onChange={pickOperator}
      />
      {valueControl}
      {needsValue && others.length > 0 ? (
        <Toggle
          checked={comparing}
          disabled={!canWrite}
          label="Compare to another question"
          surface="secondary"
          className="text-sm"
          onChange={setComparing}
        />
      ) : null}
      {canWrite ? (
        <Button
          type="button"
          variant="ghost"
          surface="secondary"
          size="iconSm"
          aria-label="Remove condition"
          onClick={() => onChange(null)}
        >
          <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  );
}

ConditionRow.propTypes = {
  condition: PropTypes.object.isRequired,
  earlier: PropTypes.array.isRequired,
  variables: PropTypes.array,
  selfId: PropTypes.string,
  canWrite: PropTypes.bool,
  onChange: PropTypes.func.isRequired,
};

/**
 * The match choice, rows and add buttons of one group. A group nested in
 * another cannot hold groups of its own, so there is one visible level.
 * `onChange(next | null)` where null removes a nested group.
 */
function GroupBlock({ group, earlier, variables = [], selfId, canWrite, nested = false, onChange }) {
  const items = Array.isArray(group.items) ? group.items : [];
  const setItems = (next) => onChange({ ...group, items: next });
  const addCondition = () => setItems([...items, newCondition(earlier[0]?.id)]);

  return (
    <div
      className={
        nested
          ? "space-y-3 rounded-large-element border-l-4 border-secondary/30 surface-secondary p-3"
          : "space-y-3"
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-primary">{nested ? "Group where" : "When"}</span>
        <Dropdown
          options={MATCH_OPTIONS}
          value={group.operator === "or" ? "or" : "and"}
          disabled={!canWrite}
          bg="primary"
          aria-label={nested ? "Match for this group" : "Match for this rule"}
          onChange={(operator) => onChange({ ...group, operator })}
        />
        <span className="text-sm text-primary">match</span>
        {nested && canWrite ? (
          <Button
            type="button"
            variant="ghost"
            surface="secondary"
            size="iconSm"
            aria-label="Remove group"
            onClick={() => onChange(null)}
          >
            <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
          </Button>
        ) : null}
      </div>
      {items.map((child, index) => {
        const update = (next) => setItems(replaceAt(items, index, next));
        if (child?.type === "group") {
          return nested ? null : (
            <GroupBlock
              key={index}
              group={child}
              earlier={earlier}
              variables={variables}
              selfId={selfId}
              canWrite={canWrite}
              nested
              onChange={update}
            />
          );
        }
        return (
          <ConditionRow
            key={index}
            condition={child}
            earlier={earlier}
            variables={variables}
            selfId={selfId}
            canWrite={canWrite}
            onChange={update}
          />
        );
      })}
      {canWrite ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={addCondition}>
            <Plus size={ICON_SIZE.sm} aria-hidden="true" />
            Add condition
          </Button>
          {nested ? null : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setItems([...items, newGroup()])}
            >
              <Plus size={ICON_SIZE.sm} aria-hidden="true" />
              Add group
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}

GroupBlock.propTypes = {
  group: PropTypes.object.isRequired,
  earlier: PropTypes.array.isRequired,
  variables: PropTypes.array,
  selfId: PropTypes.string,
  canWrite: PropTypes.bool,
  nested: PropTypes.bool,
  onChange: PropTypes.func.isRequired,
};

const NO_EARLIER = "Add a question above this one to use it in a rule.";

/**
 * Card for the rule that decides when an item shows, hides, is required or
 * is enabled. Presentational: the builder stores what `onChange` returns as
 * the item's `logic` (null removes the rule).
 *
 * @param {{
 *   item: { id?: string, logic?: { conditions: any, actions: string[] } | null },
 *   earlier: { id: string, label: string, type: string }[],
 *   variables?: { id: string, name: string }[],
 *   canWrite: boolean,
 *   onChange: (logic: { conditions: any, actions: string[] } | null) => void,
 * }} props
 */
export default function LogicEditor({ item, earlier, variables = [], canWrite, onChange }) {
  const logic = item?.logic && item.logic.conditions ? item.logic : null;
  const actions = Array.isArray(logic?.actions) ? logic.actions : [];

  function toggleAction(action) {
    const next = actions.includes(action)
      ? actions.filter((a) => a !== action)
      : [...actions.filter((a) => a !== OPPOSITE[action]), action];
    onChange({ ...logic, actions: next });
  }

  return (
    <Card
      noHeightAnim={false}
      title={(
        <span className="inline-flex items-center gap-2">
          Logic
          <InfoHint content="Show, hide, require or turn off this item depending on earlier answers." />
        </span>
      )}
    >
      {!logic ? (
        <div className="space-y-2">
          {earlier.length === 0 ? <p className="text-sm text-primary">{NO_EARLIER}</p> : null}
          {canWrite && earlier.length > 0 ? (
            <Button type="button" variant="outline" size="sm" onClick={() => onChange(emptyLogic())}>
              <Plus size={ICON_SIZE.sm} aria-hidden="true" />
              Add logic
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="space-y-4">
          {earlier.length === 0 ? <p className="text-sm text-primary">{NO_EARLIER}</p> : null}
          <GroupBlock
            group={logic.conditions}
            earlier={earlier}
            variables={variables}
            selfId={item?.id}
            canWrite={canWrite}
            onChange={(conditions) => onChange({ ...logic, conditions })}
          />
          <div className="space-y-2">
            <span className="text-sm text-primary">Then</span>
            <div className="flex flex-wrap gap-2" role="group" aria-label="What happens">
              {Object.entries(ACTIONS).map(([id, label]) => (
                <Button
                  key={id}
                  type="button"
                  size="sm"
                  variant={actions.includes(id) ? "primary" : "outline"}
                  aria-pressed={actions.includes(id)}
                  disabled={!canWrite}
                  onClick={() => toggleAction(id)}
                >
                  {label}
                </Button>
              ))}
            </div>
          </div>
          {canWrite ? (
            <Button type="button" variant="outline" size="sm" onClick={() => onChange(null)}>
              <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
              Remove logic
            </Button>
          ) : null}
        </div>
      )}
    </Card>
  );
}

LogicEditor.propTypes = {
  item: PropTypes.object.isRequired,
  earlier: PropTypes.array.isRequired,
  variables: PropTypes.arrayOf(PropTypes.shape({ id: PropTypes.string, name: PropTypes.string })),
  canWrite: PropTypes.bool,
  onChange: PropTypes.func.isRequired,
};

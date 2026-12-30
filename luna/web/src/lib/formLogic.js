/**
 * Logic groups, actions and per-item state for Luna Forms. Pure functions with
 * no React or DOM, so the builder, the responder and the tests share one
 * definition. lunad's `forms.rs` mirrors these rules and must stay in step.
 *
 * Every item in `doc.questions[]` (a question, a section or a layout block)
 * may carry `logic = { conditions: Group, actions: Action[] }`. A Group is
 * `{ type: "group", operator: "and" | "or", items: (Condition | Group)[] }`,
 * and a Condition is defined in `formConditions.js`.
 *
 * A Condition's `questionId` (and `valueQuestionId`) may also be a variable id
 * (`v_...`). Its value is the variable's evaluated value from `formFormula.js`,
 * computed once from all answers. Variables are not items, so the earlier-input
 * rule does not apply to them.
 */
import { evaluateCondition } from "./formConditions.js";
import { evaluateVariables } from "./formFormula.js";

/**
 * Item types that take no answer, so a condition can never read them. Kept
 * as a local copy so this module does not depend on `questionTypes.js`,
 * which imports from the form libraries.
 */
const NON_INPUT = new Set([
  "section",
  "text",
  "heading",
  "divider",
  "image",
  "video",
  "rich_text",
]);

/**
 * Every action a rule can apply, with the label the person reads.
 * @type {Record<string, string>}
 */
export const ACTIONS = {
  show: "Show",
  hide: "Hide",
  require: "Make required",
  optional: "Make optional",
  enable: "Enable",
  disable: "Disable",
};

/** Groups nested deeper than this evaluate false, as in `formConditions.js`. */
const MAX_GROUP_DEPTH = 8;

/**
 * A new, empty AND group. An empty group is true.
 * @returns {{ type: "group", operator: "and", items: any[] }}
 */
export function newGroup() {
  return { type: "group", operator: "and", items: [] };
}

/**
 * A new condition on a question. Starts as "is not empty" because that
 * operator needs no value for any question type.
 * @param {string} [questionId]
 * @returns {{ type: "condition", questionId: string, op: string }}
 */
export function newCondition(questionId) {
  return { type: "condition", questionId: questionId ?? "", op: "is_not_empty" };
}

/**
 * The logic a new rule starts with: an empty AND group and the Show action.
 * @returns {{ conditions: { type: "group", operator: "and", items: any[] }, actions: string[] }}
 */
export function emptyLogic() {
  return { conditions: newGroup(), actions: ["show"] };
}

/**
 * Can a condition read this question's answer? `getQuestion(questionId)`
 * returns the question when its answer may be read, and undefined when not.
 * @param {any} questionId
 * @param {((questionId: string) => unknown) | undefined} getQuestion
 */
function canRead(questionId, getQuestion) {
  return typeof getQuestion === "function" && Boolean(getQuestion(questionId));
}

/**
 * Is a group true for these answers? A group with items uses AND or OR over
 * its children. A group with no items is true. Anything malformed, or nested
 * deeper than eight levels, is false.
 *
 * A condition is only evaluated when `getQuestion` lets it read its trigger
 * (and `valueQuestionId`, when set). When it does not, the condition is
 * false. `itemStates` builds `getQuestion` so that only earlier, visible
 * input items can be read.
 *
 * @param {any} group
 * @param {Record<string, any>} answers
 * @param {(questionId: string) => unknown} getQuestion
 * @param {Date | number | string} [now] the moment "today" means for `within_days`
 * @param {number} [depth]
 * @returns {boolean}
 */
export function evaluateGroup(group, answers, getQuestion, now = new Date(), depth = 0) {
  if (!group || typeof group !== "object" || depth > MAX_GROUP_DEPTH) return false;
  if (group.type === "group") {
    const children = Array.isArray(group.items) ? group.items : [];
    if (children.length === 0) return true;
    const test = (child) => evaluateGroup(child, answers, getQuestion, now, depth + 1);
    return group.operator === "or" ? children.some(test) : children.every(test);
  }
  if (group.type !== "condition") return false;
  if (!canRead(group.questionId, getQuestion)) return false;
  if (group.valueQuestionId && !canRead(group.valueQuestionId, getQuestion)) return false;
  const other = group.valueQuestionId ? answers[group.valueQuestionId] : undefined;
  return evaluateCondition(group, answers[group.questionId], other, now);
}

/**
 * Is this item one that holds an answer?
 * @param {any} item
 */
function isInput(item) {
  return Boolean(item) && typeof item === "object" && !NON_INPUT.has(item.type);
}

/** @param {Record<string, any>} obj @param {string} key */
const hasOwnKey = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/**
 * The day "today" means for formulas, as YYYY-MM-DD in local time. An
 * unreadable moment gives an empty string.
 * @param {Date | number | string} now
 * @returns {string}
 */
function localDay(now) {
  if (typeof now === "string" && /^\d{4}-\d{2}-\d{2}/.test(now)) return now.slice(0, 10);
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * The values of every variable for these answers. Empty when there are none.
 * @param {any} variables
 * @param {Record<string, any>} answers
 * @param {Date | number | string} now
 * @returns {Record<string, number | string | boolean>}
 */
function variableValuesFor(variables, answers, now) {
  const list = Array.isArray(variables)
    ? variables.filter((v) => v && typeof v === "object" && typeof v.id === "string")
    : [];
  if (list.length === 0) return {};
  return evaluateVariables(list, answers, localDay(now));
}

/**
 * Work out the state of every item in display order. Each item sees only the
 * earlier input items that are visible at that point. A section that is
 * hidden hides every item after it, up to the next section.
 *
 * `variableValues` holds the evaluated value of each variable, keyed by `v_` id.
 * A condition may read a variable from it, and it is never blocked by order.
 *
 * @param {any[]} items
 * @param {Record<string, any>} answers
 * @param {Date | number | string} now
 * @param {Record<string, number | string | boolean>} variableValues
 * @returns {Array<{ visible: boolean, required: boolean, enabled: boolean }>}
 */
function computeStates(items, answers, now, variableValues) {
  /** @type {Map<string, number> | null} */
  let indexById = null;
  const ensureIndex = () => {
    if (indexById) return indexById;
    /** @type {Map<string, number>} */
    const map = new Map();
    items.forEach((item, index) => {
      if (item && item.id != null && !map.has(item.id)) map.set(item.id, index);
    });
    indexById = map;
    return map;
  };

  // Variable ids (`v_`) and question ids (`q_`) never collide, so one scope holds both.
  const hasVariables = Object.keys(variableValues).length > 0;
  const scope = hasVariables ? { ...answers, ...variableValues } : answers;

  /** @type {boolean[]} */
  const visible = [];
  const states = [];
  let sectionHidden = false;

  items.forEach((item, index) => {
    const state = { visible: true, required: item?.required === true, enabled: true };
    const logic = item?.logic;

    if (logic && typeof logic === "object" && Array.isArray(logic.actions)) {
      // Only an earlier input that is still visible can fire a condition. A
      // variable is always readable, because it is computed from all answers.
      const byId = ensureIndex();
      const getQuestion = (questionId) => {
        if (typeof questionId === "string" && hasOwnKey(variableValues, questionId)) {
          return { id: questionId, variable: true };
        }
        const earlier = byId.get(questionId);
        if (earlier === undefined || earlier >= index) return undefined;
        const trigger = items[earlier];
        if (!isInput(trigger) || !visible[earlier]) return undefined;
        return trigger;
      };
      const matched = evaluateGroup(logic.conditions, scope, getQuestion, now);
      for (const action of logic.actions) {
        if (action === "show") state.visible = matched;
        else if (action === "hide" && matched) state.visible = false;
        else if (action === "require" && matched) state.required = true;
        else if (action === "optional" && matched) state.required = false;
        else if (action === "enable") state.enabled = matched;
        else if (action === "disable" && matched) state.enabled = false;
      }
    }

    if (item?.type === "section") {
      // A section is not hidden by the section before it, only by its own rules.
      sectionHidden = !state.visible;
    } else if (sectionHidden) {
      state.visible = false;
    }

    visible[index] = state.visible;
    states[index] = state;
  });

  return states;
}

/**
 * The state of every item, keyed by item id. Items are processed in display
 * order, so `answers` must be the stored answers for this form.
 *
 * @param {any[]} items
 * @param {Record<string, any>} answers
 * @param {Date | number | string} [now]
 * @param {Array<{ id: string, expression: string }>} [variables] the form's variables, evaluated once per call
 * @param {Record<string, number | string | boolean>} [precomputedValues] already-evaluated variables for these answers
 * @returns {Map<string, { visible: boolean, required: boolean, enabled: boolean }>}
 */
export function itemStates(items, answers, now = new Date(), variables = [], precomputedValues = undefined) {
  const list = Array.isArray(items) ? items : [];
  const safeAnswers = answers ?? {};
  const values = precomputedValues ?? variableValuesFor(variables, safeAnswers, now);
  const states = computeStates(list, safeAnswers, now, values);
  const map = new Map();
  list.forEach((item, index) => {
    if (item && item.id != null) map.set(item.id, states[index]);
  });
  return map;
}

/**
 * The items that are visible for these answers, in display order.
 *
 * @param {any[]} items
 * @param {Record<string, any>} answers
 * @param {Array<{ id: string, expression: string }>} [variables]
 * @returns {any[]}
 */
export function visibleItems(items, answers, variables = []) {
  const list = Array.isArray(items) ? items : [];
  const safeAnswers = answers ?? {};
  const values = variableValuesFor(variables, safeAnswers, new Date());
  const states = computeStates(list, safeAnswers, new Date(), values);
  return list.filter((item, index) => item && states[index].visible);
}

/**
 * A function from answers to the item-state Map. It remembers the last
 * answers object it saw and returns the same Map for that same object.
 *
 * @param {any[]} items
 * @param {Array<{ id: string, expression: string }>} [variables]
 * @returns {(answers: Record<string, unknown>) => Map<string, { visible: boolean, required: boolean, enabled: boolean }>}
 */
export function buildItemStates(items, variables = []) {
  const list = Array.isArray(items) ? items : [];
  let lastAnswers;
  /** @type {Map<string, { visible: boolean, required: boolean, enabled: boolean }> | null} */
  let lastResult = null;
  return (answers) => {
    if (lastResult && answers === lastAnswers) return lastResult;
    lastAnswers = answers;
    lastResult = itemStates(list, answers, undefined, variables);
    return lastResult;
  };
}

/**
 * Remove a condition when its question fails `isValid`. Groups left with no
 * children are removed too. A group that was empty to begin with is kept,
 * because an empty group means "always".
 *
 * @param {any} node
 * @param {(questionId: unknown) => boolean} isValid
 * @returns {any}
 */
function pruneGroup(node, isValid) {
  if (!node || typeof node !== "object") return null;
  if (node.type === "group") {
    const children = Array.isArray(node.items) ? node.items : [];
    if (children.length === 0) return node;
    const kept = children.map((child) => pruneGroup(child, isValid)).filter(Boolean);
    return kept.length ? { ...node, items: kept } : null;
  }
  if (node.type !== "condition") return null;
  if (!isValid(node.questionId)) return null;
  if (node.valueQuestionId && !isValid(node.valueQuestionId)) return null;
  return node;
}

/**
 * Clean stored logic for the item at `index`. Drops every condition whose
 * trigger (or `valueQuestionId`) is missing, is a section or layout block, or
 * comes at or after this item. A known variable id is always kept. Drops
 * unknown actions. Returns null when every condition or every action was
 * dropped. A rule with an empty group or an empty action list is half built,
 * not broken, so it is kept.
 *
 * @param {{ conditions?: any, actions?: any[] } | null | undefined} logic
 * @param {any[]} items
 * @param {number} index
 * @param {Array<{ id: string, expression: string }>} [variables]
 * @returns {{ conditions: any, actions: string[] } | null}
 */
export function sanitizeLogic(logic, items, index, variables = []) {
  if (!logic || typeof logic !== "object") return null;
  const list = Array.isArray(items) ? items : [];
  const variableIds = new Set(
    (Array.isArray(variables) ? variables : [])
      .map((v) => v?.id)
      .filter((id) => typeof id === "string"),
  );
  /** @type {Map<string, number>} */
  const firstIndex = new Map();
  list.forEach((item, index) => {
    if (item && item.id != null && !firstIndex.has(item.id)) firstIndex.set(item.id, index);
  });
  const isValid = (questionId) => {
    if (typeof questionId !== "string" || questionId === "") return false;
    if (variableIds.has(questionId)) return true;
    const earlier = firstIndex.get(questionId);
    return earlier !== undefined && earlier < index && isInput(list[earlier]);
  };

  const conditions = pruneGroup(logic.conditions, isValid);
  if (!conditions || conditions.type !== "group") return null;

  // A rule the editor has only started (no conditions yet, or every action
  // switched off) is kept as it is: an empty group means "always" and no
  // actions means "does nothing", the same as lunad reads them.
  const given = Array.isArray(logic.actions) ? logic.actions : [];
  const actions = given.filter((action) => typeof action === "string" && Object.hasOwn(ACTIONS, action));
  if (actions.length === 0 && given.length > 0) return null;

  return { conditions, actions };
}

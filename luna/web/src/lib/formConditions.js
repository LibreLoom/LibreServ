/**
 * Condition operators for Luna Forms logic. Pure functions with no React or
 * DOM, so the builder, the responder and the tests share one definition.
 * lunad's `forms.rs` mirrors these rules and must stay in step.
 */

/** @typedef {string | number | boolean} ConditionValue */

/**
 * One comparison. When `valueQuestionId` is set, the comparison value is the
 * answer to that question (`otherAnswer`) instead of `value`.
 *
 * @typedef {{
 *   type: "condition",
 *   questionId: string,
 *   op: string,
 *   value?: ConditionValue,
 *   valueQuestionId?: string,
 * }} Condition
 */

/**
 * A stored answer. Multiple choice and ranking answers are string arrays.
 * @typedef {string | number | boolean | string[] | null | undefined} Answer
 */

/**
 * Every operator the builder can offer, with the label the person reads and
 * whether it compares against a value.
 *
 * @type {Record<string, { label: string, needsValue: boolean }>}
 */
export const OPERATORS = {
  equals: { label: "is", needsValue: true },
  not_equals: { label: "is not", needsValue: true },
  contains: { label: "contains", needsValue: true },
  not_contains: { label: "does not contain", needsValue: true },
  starts_with: { label: "starts with", needsValue: true },
  ends_with: { label: "ends with", needsValue: true },
  is_empty: { label: "is empty", needsValue: false },
  is_not_empty: { label: "is not empty", needsValue: false },
  length_equals: { label: "length is", needsValue: true },
  length_greater: { label: "length is more than", needsValue: true },
  length_less: { label: "length is less than", needsValue: true },
  greater_than: { label: "is greater than", needsValue: true },
  less_than: { label: "is less than", needsValue: true },
  greater_equal: { label: "is at least", needsValue: true },
  less_equal: { label: "is at most", needsValue: true },
  is_checked: { label: "is checked", needsValue: false },
  is_not_checked: { label: "is not checked", needsValue: false },
  before: { label: "is before", needsValue: true },
  after: { label: "is after", needsValue: true },
  on_or_before: { label: "is on or before", needsValue: true },
  on_or_after: { label: "is on or after", needsValue: true },
  within_days: { label: "is within N days of today", needsValue: true },
};

const TEXT_OPS = [
  "equals",
  "not_equals",
  "contains",
  "not_contains",
  "starts_with",
  "ends_with",
  "is_empty",
  "is_not_empty",
  "length_equals",
  "length_greater",
  "length_less",
];
const NUMBER_OPS = [
  "equals",
  "not_equals",
  "greater_than",
  "less_than",
  "greater_equal",
  "less_equal",
  "is_empty",
  "is_not_empty",
];
const CHOICE_OPS = ["equals", "not_equals", "is_empty", "is_not_empty"];
const LIST_OPS = ["contains", "not_contains", "is_empty", "is_not_empty"];
const CHECK_OPS = ["is_checked", "is_not_checked"];
const DATE_OPS = [
  "equals",
  "not_equals",
  "before",
  "after",
  "on_or_before",
  "on_or_after",
  "within_days",
  "is_empty",
  "is_not_empty",
];
const FALLBACK_OPS = ["equals", "not_equals", "is_empty", "is_not_empty"];

/** @type {Map<string, string[]>} */
const OPERATORS_BY_TYPE = new Map();
for (const [types, ops] of [
  [["short_text", "long_text", "email", "phone", "url", "password"], TEXT_OPS],
  [["number", "rating", "scale", "slider"], NUMBER_OPS],
  [["choice", "dropdown", "yes_no"], CHOICE_OPS],
  [["multi_choice", "ranking"], LIST_OPS],
  [["agree", "toggle"], CHECK_OPS],
  [["date", "time", "date_range"], DATE_OPS],
]) {
  for (const type of types) OPERATORS_BY_TYPE.set(type, ops);
}

/**
 * Operator ids that make sense for a question type, in the order the builder
 * lists them. Unknown types get the basic empty and equality checks.
 *
 * @param {string | undefined} type
 * @returns {string[]}
 */
export function operatorsForType(type) {
  const list = (typeof type === "string" && OPERATORS_BY_TYPE.get(type)) || FALLBACK_OPS;
  return [...list];
}

const DAY_MS = 86400000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * An answer counts as empty when it is missing, blank or an empty list.
 * @param {unknown} value
 */
function isEmptyAnswer(value) {
  if (value == null) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "string") return value.trim() === "";
  return false;
}

/**
 * Lowercased, trimmed text for comparing a value. Text compares ignore case
 * (see the note on `evaluateCondition`).
 * @param {unknown} value
 */
function textOf(value) {
  return value == null ? "" : String(value).trim().toLowerCase();
}

/**
 * Text of a single answer, or null when the answer is empty or a list.
 * @param {Answer} answer
 * @returns {string | null}
 */
function singleText(answer) {
  if (isEmptyAnswer(answer) || Array.isArray(answer)) return null;
  return textOf(answer);
}

/**
 * Number from a stored answer or a condition value. Blank text, booleans and
 * lists give NaN so every numeric comparison returns false.
 * @param {unknown} value
 */
function toNumber(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return Number.NaN;
}

/**
 * Whole days since 1970-01-01 for a local calendar day. Takes a
 * 'YYYY-MM-DD' string or a Date. Anything that is not a real day gives NaN.
 * @param {unknown} value
 */
function dayNumber(value) {
  if (value instanceof Date) {
    return Math.round(Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()) / DAY_MS);
  }
  if (typeof value !== "string" || !DATE_PATTERN.test(value)) return Number.NaN;
  const [year, month, day] = value.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) return Number.NaN;
  return Math.round(utc.getTime() / DAY_MS);
}

/**
 * Compare two 'YYYY-MM-DD' strings (or any other text stored in a date
 * question, such as a time). Blank or non-text values never match.
 * @param {unknown} answer
 * @param {unknown} expected
 * @param {(a: string, b: string) => boolean} test
 */
function compareDates(answer, expected, test) {
  const a = typeof answer === "string" ? answer.trim() : "";
  const b = typeof expected === "string" ? expected.trim() : "";
  if (!a || !b) return false;
  return test(a, b);
}

/** @param {Answer} answer @param {unknown} expected */
function answerEquals(answer, expected) {
  const text = singleText(answer);
  return text !== null && text === textOf(expected);
}

/** @param {Answer} answer @param {unknown} expected */
function answerContains(answer, expected) {
  const needle = textOf(expected);
  if (Array.isArray(answer)) return answer.some((item) => textOf(item) === needle);
  const text = singleText(answer);
  return text !== null && text.includes(needle);
}

/** @param {Answer} answer */
function answerLength(answer) {
  if (isEmptyAnswer(answer)) return 0;
  if (Array.isArray(answer)) return answer.length;
  return [...String(answer).trim()].length;
}

/** @param {Answer} answer */
function isChecked(answer) {
  if (Array.isArray(answer)) return false;
  return answer === true || ["yes", "true"].includes(textOf(answer));
}

/**
 * Is a condition true for an answer? Works out the comparison value first,
 * then runs the operator. An unknown operator, or a malformed condition, is
 * false and never throws.
 *
 * Text comparisons (is, contains, starts with, ends with) ignore case and
 * surrounding spaces. The evaluator is not given the question type, so choice
 * answers are compared the same way; the builder keeps option labels distinct.
 *
 * `not_*` operators are the exact opposite of their partner: an empty answer
 * is not equal to anything, so `is not` and `does not contain` are true for it.
 *
 * @param {Condition} condition
 * @param {Answer} answer the answer to the condition's question
 * @param {Answer} [otherAnswer] the answer to `valueQuestionId`, when set
 * @param {Date | number | string} [now] the moment "today" means for `within_days`
 * @returns {boolean}
 */
export function evaluateCondition(condition, answer, otherAnswer, now = new Date()) {
  if (!condition || typeof condition !== "object") return false;
  const expected = condition.valueQuestionId ? otherAnswer : condition.value;

  switch (condition.op) {
    case "equals":
      return answerEquals(answer, expected);
    case "not_equals":
      return !answerEquals(answer, expected);
    case "contains":
      return answerContains(answer, expected);
    case "not_contains":
      return !answerContains(answer, expected);
    case "starts_with": {
      const text = singleText(answer);
      return text !== null && text.startsWith(textOf(expected));
    }
    case "ends_with": {
      const text = singleText(answer);
      return text !== null && text.endsWith(textOf(expected));
    }
    case "is_empty":
      return isEmptyAnswer(answer);
    case "is_not_empty":
      return !isEmptyAnswer(answer);
    case "length_equals": {
      const size = toNumber(expected);
      return !Number.isNaN(size) && answerLength(answer) === size;
    }
    case "length_greater": {
      const size = toNumber(expected);
      return !Number.isNaN(size) && answerLength(answer) > size;
    }
    case "length_less": {
      const size = toNumber(expected);
      return !Number.isNaN(size) && answerLength(answer) < size;
    }
    case "greater_than": {
      const size = toNumber(expected);
      const number = toNumber(answer);
      return !Number.isNaN(number) && !Number.isNaN(size) && number > size;
    }
    case "less_than": {
      const size = toNumber(expected);
      const number = toNumber(answer);
      return !Number.isNaN(number) && !Number.isNaN(size) && number < size;
    }
    case "greater_equal": {
      const size = toNumber(expected);
      const number = toNumber(answer);
      return !Number.isNaN(number) && !Number.isNaN(size) && number >= size;
    }
    case "less_equal": {
      const size = toNumber(expected);
      const number = toNumber(answer);
      return !Number.isNaN(number) && !Number.isNaN(size) && number <= size;
    }
    case "is_checked":
      return isChecked(answer);
    case "is_not_checked":
      return !isChecked(answer);
    case "before":
      return compareDates(answer, expected, (a, b) => a < b);
    case "after":
      return compareDates(answer, expected, (a, b) => a > b);
    case "on_or_before":
      return compareDates(answer, expected, (a, b) => a <= b);
    case "on_or_after":
      return compareDates(answer, expected, (a, b) => a >= b);
    case "within_days": {
      const size = toNumber(expected);
      const day = dayNumber(answer);
      const today = dayNumber(new Date(now));
      if (Number.isNaN(day) || Number.isNaN(today) || Number.isNaN(size)) return false;
      return Math.abs(day - today) <= size;
    }
    default:
      return false;
  }
}

/**
 * A group of conditions joined with AND or OR. Children are conditions or
 * nested groups. An empty group is true.
 *
 * @typedef {{ type: "group", operator: "and" | "or", items: Array<Condition | ConditionGroup> }} ConditionGroup
 */

/** What a matching rule can do to a question or section. */
export const LOGIC_ACTIONS = ["show", "hide", "require", "optional", "enable", "disable"];

const MAX_GROUP_DEPTH = 8;

/**
 * Is a condition or group true for these answers? `answers` maps question ids
 * to stored answers. A node nested deeper than eight levels is false.
 *
 * @param {Condition | ConditionGroup | null | undefined} node
 * @param {Record<string, Answer>} answers
 * @param {Date | number | string} [now]
 * @param {number} [depth]
 * @returns {boolean}
 */
export function evaluateGroup(node, answers, now = new Date(), depth = 0) {
  if (!node || typeof node !== "object" || depth > MAX_GROUP_DEPTH) return false;
  if (node.type === "group") {
    const items = Array.isArray(node.items) ? node.items : [];
    if (items.length === 0) return true;
    const test = (child) => evaluateGroup(child, answers, now, depth + 1);
    return node.operator === "or" ? items.some(test) : items.every(test);
  }
  if (node.type !== "condition") return false;
  const other = node.valueQuestionId ? answers[node.valueQuestionId] : undefined;
  return evaluateCondition(node, answers[node.questionId], other, now);
}

/**
 * Remove every condition whose question fails `isValid` (a deleted question,
 * or one that no longer comes before the owner). Groups left empty are
 * removed too. Returns null when nothing is left.
 *
 * @param {Condition | ConditionGroup | null | undefined} node
 * @param {(questionId: string) => boolean} isValid
 * @returns {Condition | ConditionGroup | null}
 */
export function pruneGroup(node, isValid) {
  if (!node || typeof node !== "object") return null;
  if (node.type === "group") {
    const items = (Array.isArray(node.items) ? node.items : [])
      .map((child) => pruneGroup(child, isValid))
      .filter(Boolean);
    return items.length ? { ...node, items } : null;
  }
  if (node.type !== "condition") return null;
  if (!isValid(node.questionId)) return null;
  if (node.valueQuestionId && !isValid(node.valueQuestionId)) return null;
  return node;
}

/**
 * What a question's logic says right now: whether it shows, whether it is
 * required and whether it can be filled in. Without logic, the question
 * shows, keeps its own `required` and is enabled. Actions apply in list
 * order, so a later one wins over an earlier one.
 *
 * @param {{ required?: boolean, logic?: { conditions?: ConditionGroup, actions?: string[] } | null }} question
 * @param {Record<string, Answer>} answers
 * @param {Date | number | string} [now]
 * @returns {{ visible: boolean, required: boolean, enabled: boolean }}
 */
export function resolveLogic(question, answers, now = new Date()) {
  const state = { visible: true, required: question?.required === true, enabled: true };
  const logic = question?.logic;
  if (!logic || typeof logic !== "object" || !Array.isArray(logic.actions)) return state;
  const matched = evaluateGroup(logic.conditions, answers, now);
  for (const action of logic.actions) {
    if (action === "show") state.visible = matched;
    else if (action === "hide" && matched) state.visible = false;
    else if (action === "require" && matched) state.required = true;
    else if (action === "optional" && matched) state.required = false;
    else if (action === "enable") state.enabled = matched;
    else if (action === "disable" && matched) state.enabled = false;
  }
  return state;
}

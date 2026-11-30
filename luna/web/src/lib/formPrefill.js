/**
 * Prefill answers from the page address. A link like `?q_ab12=Mia` fills the
 * question whose id is `q_ab12`. Each value is coerced to the question's type
 * and checked with `checkAnswer`; anything that fails is dropped without a
 * message, so the respondent simply sees an empty field.
 *
 * Secret and machine-made types are never prefilled, even when the address
 * names them.
 */
import { checkAnswer } from "./formAnswerShape.js";
import { answerOptions, isEmailAddress } from "../components/files/forms/questionTypes.js";

/** Longest prefilled text, counted in characters as people count them. */
export const PREFILL_TEXT_MAX = 2000;

/** Types a link must never fill. */
export const NEVER_PREFILL = new Set([
  "password",
  "file",
  "multi_file",
  "signature",
  "payment",
  "uuid",
  "auto_id",
]);

const TEXT_TYPES = new Set(["short_text", "long_text", "phone", "url", "barcode", "email"]);
const NUMBER_TYPES = new Set(["number", "rating", "scale", "slider"]);
const OPTION_TYPES = new Set(["choice", "dropdown", "yes_no"]);
const BOOL_TRUE = new Set(["true", "1", "yes"]);
const BOOL_FALSE = new Set(["false", "0", "no"]);
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * @param {{ type?: string, config?: Record<string, unknown> }} question
 * @param {string} raw the text the link carries for this question
 * @returns {unknown} the coerced value, or null when the text does not fit
 */
function coerce(question, raw) {
  const type = question.type;
  const text = raw.trim();
  if (text === "") return null;

  if (TEXT_TYPES.has(type)) {
    const capped = Array.from(text).slice(0, PREFILL_TEXT_MAX).join("");
    if (type === "email" && !isEmailAddress(capped)) return null;
    return capped;
  }
  if (NUMBER_TYPES.has(type)) {
    const number = Number(text);
    return Number.isFinite(number) ? number : null;
  }
  if (OPTION_TYPES.has(type)) {
    return answerOptions(question).includes(text) ? text : null;
  }
  if (type === "multi_choice") {
    const options = answerOptions(question);
    const picked = [];
    for (const part of text.split(",")) {
      const item = part.trim();
      if (item !== "" && options.includes(item) && !picked.includes(item)) picked.push(item);
    }
    return picked.length > 0 ? picked : null;
  }
  if (type === "agree" || type === "toggle") {
    const lower = text.toLowerCase();
    if (BOOL_TRUE.has(lower)) return true;
    if (BOOL_FALSE.has(lower)) return false;
    return null;
  }
  if (type === "date") {
    return DATE_PATTERN.test(text) ? text : null;
  }
  if (type === "time") {
    return text;
  }
  return null;
}

/**
 * Read the answers a page address prefills. Only input questions with an id
 * are read; anything that fails coercion or `checkAnswer` is left out.
 *
 * @param {string} search the address query, with or without its leading "?"
 * @param {Array<{ id?: string, type?: string, config?: Record<string, unknown> }>} questions
 * @returns {Record<string, unknown>}
 */
export function prefillFromSearch(search, questions) {
  /** @type {Record<string, unknown>} */
  const answers = {};
  if (typeof search !== "string" || !Array.isArray(questions)) return answers;
  let params;
  try {
    params = new URLSearchParams(search);
  } catch {
    return answers;
  }
  for (const question of questions) {
    if (!question || typeof question !== "object") continue;
    const id = question.id;
    const type = question.type;
    if (typeof id !== "string" || id === "") continue;
    if (typeof type !== "string" || NEVER_PREFILL.has(type)) continue;
    const raw = params.get(id);
    if (raw === null) continue;
    const value = coerce(question, raw);
    if (value === null || value === undefined) continue;
    if (checkAnswer(question, value) !== null) continue;
    answers[id] = value;
  }
  return answers;
}

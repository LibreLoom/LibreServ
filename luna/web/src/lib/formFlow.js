/**
 * Which questions a respondent actually sees, given their answers: logic
 * rules plus section routing. Pure functions with no React or DOM. lunad's
 * `forms/logic.rs` mirrors these rules and must stay in step.
 */

import { resolveLogic } from "./formConditions.js";

/** Blocks that show something but never take an answer. */
const LAYOUT_TYPES = new Set(["section", "text", "heading", "divider", "image", "video", "rich_text"]);

/** Types that carry no answer, so they are never required. @param {unknown} type */
export function isLayoutType(type) {
  return typeof type === "string" && LAYOUT_TYPES.has(type);
}

/**
 * @typedef {{ visible: boolean, required: boolean, enabled: boolean }} QuestionState
 */

/**
 * Split a flat question list into pages. Everything before the first section
 * block is the first page; each section block starts the next.
 * @param {any[]} questions
 */
function splitPages(questions) {
  /** @type {{ section: any | null, items: any[] }[]} */
  const pages = [{ section: null, items: [] }];
  for (const question of questions) {
    if (question?.type === "section") pages.push({ section: question, items: [] });
    else pages[pages.length - 1].items.push(question);
  }
  // An implicit first page with nothing on it only exists when a section opens the form.
  if (pages.length > 1 && pages[0].items.length === 0) pages.shift();
  return pages;
}

/**
 * Where the respondent goes after a page: a section id, "submit", or null for
 * the next page in order. A choice answer with a route wins over the
 * section's own `afterSection`.
 * @param {{ section: any | null, items: any[] }} page
 * @param {Record<string, any>} answers
 * @param {Map<string, QuestionState>} states
 * @returns {string | null}
 */
function nextTarget(page, answers, states) {
  for (const item of page.items) {
    if (!states.get(item.id)?.visible) continue;
    if (item.type !== "choice" && item.type !== "dropdown") continue;
    const routes = item.routes;
    const answer = answers[item.id];
    if (!routes || typeof routes !== "object" || typeof answer !== "string") continue;
    if (Object.hasOwn(routes, answer) && typeof routes[answer] === "string" && routes[answer]) {
      return routes[answer];
    }
  }
  const after = page.section?.afterSection;
  return typeof after === "string" && after !== "continue" && after !== "" ? after : null;
}

/**
 * The state of every block for these answers. A block on a page the
 * respondent never reaches (a skipped section, or a page routing jumped
 * over) is hidden and not required. Routing cannot loop: a page is visited
 * at most once.
 *
 * @param {any[]} questions
 * @param {Record<string, any>} answers
 * @param {Date | number | string} [now]
 * @returns {Map<string, QuestionState>}
 */
export function computeFlow(questions, answers, now = new Date()) {
  const list = Array.isArray(questions) ? questions.filter((q) => q && typeof q === "object") : [];
  const pages = splitPages(list);
  /** @type {Map<string, QuestionState>} */
  const states = new Map();
  const unreached = { visible: false, required: false, enabled: false };
  for (const question of list) states.set(question.id, { ...unreached });

  // A question that is hidden gives no answer to later rules, even when the
  // respondent typed one before it was hidden.
  const effective = { ...answers };
  const visited = new Set();
  let index = 0;
  while (index >= 0 && index < pages.length && !visited.has(index)) {
    visited.add(index);
    const page = pages[index];
    const sectionState = page.section ? resolveLogic(page.section, effective, now) : null;
    if (sectionState && !sectionState.visible) {
      // A hidden section is passed over; routing on it never fires.
      index += 1;
      continue;
    }
    if (page.section) states.set(page.section.id, { ...sectionState });
    for (const item of page.items) {
      const state = resolveLogic(item, effective, now);
      if (isLayoutType(item.type)) state.required = false;
      if (sectionState && !sectionState.enabled) state.enabled = false;
      states.set(item.id, state);
      if (!state.visible) delete effective[item.id];
    }
    const target = nextTarget(page, effective, states);
    if (target === "submit") break;
    if (target === null) {
      index += 1;
      continue;
    }
    const jump = pages.findIndex((p) => p.section?.id === target);
    index = jump >= 0 ? jump : index + 1;
  }
  return states;
}

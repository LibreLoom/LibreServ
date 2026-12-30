/**
 * Which blocks a respondent actually sees, given their answers: logic rules
 * (`itemStates` in formLogic.js) plus section routing (formRouting.js). Pure
 * functions with no React or DOM. lunad's `forms/logic.rs` mirrors these
 * rules and must stay in step; `formFlow.vectors.json` is run by both.
 */

import { itemStates } from "./formLogic.js";
import { buildPages, reachablePages } from "./formRouting.js";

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
 * The flow map plus the intermediate item states, pages and reachable set, so
 * a caller that also needs those (the responder) does not compute them twice.
 * `variableValues` and `pages` may be passed when already worked out.
 *
 * @param {any[]} questions
 * @param {Record<string, any>} answers
 * @param {Date | number | string} [now]
 * @param {Array<{ id: string, expression: string }>} [variables] the form's variables, so a rule can read one
 * @param {Record<string, number | string | boolean>} [variableValues]
 * @param {any[]} [pages]
 * @returns {{ flow: Map<string, QuestionState>, states: Map<string, QuestionState>, pages: any[], reachable: Set<number> }}
 */
export function computeFlowState(questions, answers, now = new Date(), variables = [], variableValues = undefined, pages = undefined) {
  const list = Array.isArray(questions) ? questions.filter((q) => q && typeof q === "object") : [];
  const safeAnswers = answers ?? {};
  const states = itemStates(list, safeAnswers, now, variables, variableValues);
  const pageList = pages ?? buildPages(list);
  const reachable = reachablePages(pageList, safeAnswers, states);
  /** @type {Map<string, QuestionState>} */
  const flow = new Map();
  pageList.forEach((page, index) => {
    const blocks = page.section ? [page.section, ...page.items] : page.items;
    for (const block of blocks) {
      if (block.id == null) continue;
      const state = states.get(block.id);
      if (!reachable.has(index) || !state) {
        flow.set(block.id, { visible: false, required: false, enabled: false });
      } else {
        flow.set(block.id, { ...state, required: isLayoutType(block.type) ? false : state.required });
      }
    }
  });
  return { flow, states, pages: pageList, reachable };
}

/**
 * The state of every block for these answers. A block on a page the
 * respondent never reaches (a hidden section, or a page routing jumped over)
 * is hidden, not required and disabled. A layout block is never required.
 * Routing cannot loop: a page is visited at most once.
 *
 * @param {any[]} questions
 * @param {Record<string, any>} answers
 * @param {Date | number | string} [now]
 * @param {Array<{ id: string, expression: string }>} [variables] the form's variables, so a rule can read one
 * @returns {Map<string, QuestionState>}
 */
export function computeFlow(questions, answers, now = new Date(), variables = []) {
  return computeFlowState(questions, answers, now, variables).flow;
}

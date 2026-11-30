/**
 * Pages and routing for Luna Forms. A form's items are split into pages at
 * each section. Each page says where the person goes next: a section's
 * `afterSection` setting says it for the whole page, and a choice or dropdown
 * question may override it with `routes` (answer -> section id or
 * "submit"). Pure functions with no React or DOM, so the responder, the
 * builder and the tests share one definition. lunad's `forms/logic.rs`
 * mirrors them (see `formFlow.vectors.json`).
 *
 * Data model:
 * - A section is an item of type "section" inside `doc.questions[]`. Its
 *   `label` is the title, its `help` is the description, and its
 *   `afterSection` is "continue" (default), "submit", or another section's id.
 * - Items before the first section form an implicit page 0 with no section.
 * - A choice or dropdown question may carry `routes`, a map from an answer
 *   (the option label) to a section id or "submit". The first visible routed
 *   question on a page with a matching answer decides.
 *
 * Pages are numbered by their position in the array returned by `buildPages`.
 * The states come from `itemStates` in `formLogic.js`.
 */

/**
 * @typedef {{ visible: boolean, required: boolean, enabled: boolean }} ItemState
 * @typedef {{ sectionId: string | null, section: any | null, items: any[] }} Page
 */

/** Item types that can carry `routes`. */
const ROUTABLE = new Set(["choice", "dropdown"]);

/**
 * Split items into pages, one per section, in order. The implicit page 0
 * holds the items before the first section. It is always present, so a form
 * with no sections has exactly one page. Section items are not listed in
 * `items`; they are on `section`.
 *
 * @param {any[]} items
 * @returns {Page[]}
 */
export function buildPages(items) {
  const list = Array.isArray(items) ? items : [];
  /** @type {Page[]} */
  const pages = [{ sectionId: null, section: null, items: [] }];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "section") {
      pages.push({ sectionId: item.id ?? null, section: item, items: [] });
    } else {
      pages[pages.length - 1].items.push(item);
    }
  }
  return pages;
}

/**
 * Is this item visible per the states? An item with no state entry counts as
 * visible.
 *
 * @param {Map<string, ItemState> | null | undefined} states
 * @param {any} item
 * @returns {boolean}
 */
function isVisible(states, item) {
  const state = item?.id != null ? states?.get?.(item.id) : undefined;
  return state ? state.visible !== false : true;
}

/**
 * Does a page take part in the walk? Its section must be visible, and it
 * must have at least one visible item.
 *
 * @param {Page} page
 * @param {Map<string, ItemState> | null | undefined} states
 * @returns {boolean}
 */
function isActive(page, states) {
  if (page.section && !isVisible(states, page.section)) return false;
  return page.items.some((item) => isVisible(states, item));
}

/**
 * The target of the first visible routed question on a page that has an
 * answer matching one of its routes. Returns undefined when no question
 * routes the person.
 *
 * @param {Page} page
 * @param {Record<string, any>} answers
 * @param {Map<string, ItemState> | null | undefined} states
 * @returns {any}
 */
function findRoute(page, answers, states) {
  for (const item of page.items) {
    if (!ROUTABLE.has(item.type)) continue;
    const routes = item.config?.routes;
    if (!routes || typeof routes !== "object") continue;
    if (!isVisible(states, item)) continue;
    const answer = answers?.[item.id];
    if (typeof answer !== "string" || answer === "") continue;
    if (!Object.hasOwn(routes, answer)) continue;
    return routes[answer];
  }
  return undefined;
}

/**
 * Turn a target value into a page index, "submit", or "continue". A missing
 * target, or one that names no page, counts as "continue".
 *
 * @param {Page[]} pages
 * @param {any} value
 * @returns {number | "submit" | "continue"}
 */
function toTarget(pages, value) {
  if (value === "submit") return "submit";
  if (typeof value !== "string" || value === "continue") return "continue";
  const index = pages.findIndex((page) => page.sectionId === value);
  return index >= 0 ? index : "continue";
}

/**
 * Where a page sends the person before any skipping: a visible routed
 * question first, then the section's `afterSection`.
 *
 * @param {Page[]} pages
 * @param {number} index
 * @param {Record<string, any>} answers
 * @param {Map<string, ItemState> | null | undefined} states
 * @returns {number | "submit" | "continue"}
 */
function resolvePage(pages, index, answers, states) {
  const page = pages[index];
  const routed = findRoute(page, answers, states);
  if (routed !== undefined) return toTarget(pages, routed);
  if (!page.section) return "continue";
  return toTarget(pages, page.section.afterSection ?? "continue");
}

/**
 * The page the person sees after `fromIndex`, or "submit". Pages with a
 * hidden section or no visible items are skipped, and each skipped page is
 * resolved with the same rule. A target past the last page is "submit". A
 * walk that keeps cycling through skipped pages ends with "submit".
 *
 * @param {Page[]} pages
 * @param {number} fromIndex
 * @param {Record<string, any>} answers
 * @param {Map<string, ItemState> | null | undefined} states
 * @returns {number | "submit"}
 */
export function nextPageIndex(pages, fromIndex, answers, states) {
  const list = Array.isArray(pages) ? pages : [];
  let index = fromIndex;
  for (let steps = 0; steps <= list.length; steps++) {
    if (!Number.isInteger(index) || index < 0 || index >= list.length) return "submit";
    const target = resolvePage(list, index, answers ?? {}, states);
    if (target === "submit") return "submit";
    index = target === "continue" ? index + 1 : target;
    if (index >= list.length) return "submit";
    if (isActive(list[index], states)) return index;
  }
  return "submit";
}

/**
 * The page indexes the person can reach, walking from page 0. Only pages
 * that are shown are included. The walk ends at "submit", or when a jump
 * lands on a page already visited (a loop), and it never takes more steps
 * than there are pages.
 *
 * @param {Page[]} pages
 * @param {Record<string, any>} answers
 * @param {Map<string, ItemState> | null | undefined} states
 * @returns {Set<number>}
 */
export function reachablePages(pages, answers, states) {
  const list = Array.isArray(pages) ? pages : [];
  /** @type {Set<number>} */
  const reachable = new Set();
  if (list.length === 0) return reachable;
  /** @type {Set<number>} */
  const visited = new Set();
  let current = 0;
  for (let steps = 0; steps <= list.length; steps++) {
    if (visited.has(current)) break;
    visited.add(current);
    if (isActive(list[current], states)) reachable.add(current);
    const next = nextPageIndex(list, current, answers, states);
    if (next === "submit" || visited.has(next)) break;
    current = next;
  }
  return reachable;
}

/**
 * Does moving from one page to another go back (or stay on the same page)?
 * Returns false when either index is out of range or `to` is "submit".
 *
 * @param {Page[]} pages
 * @param {number} from
 * @param {number | "submit"} to
 * @returns {boolean}
 */
export function isBackwardJump(pages, from, to) {
  const count = Array.isArray(pages) ? pages.length : 0;
  if (typeof from !== "number" || typeof to !== "number") return false;
  if (!Number.isInteger(from) || from < 0 || from >= count) return false;
  if (!Number.isInteger(to) || to < 0 || to >= count) return false;
  return to <= from;
}

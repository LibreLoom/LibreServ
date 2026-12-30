// Settings search without a hand-kept list. Every setting is already drawn with
// SettingsCard / SettingsRow, which mark themselves with data-settings-* attributes.
// We render each category to static markup, read those marks back into an index,
// and later find the same marks in the live page to scroll to a hit. Add a card or
// row the normal way and it is searchable; nothing else to update.
//
// Categories, cards, and rows can also carry everyday search words through
// `keywords` (or category metadata). Those words never show on the page; they
// let a search for "night" find Appearance -> Color scheme, or "password" find
// Security and its settings.

/**
 * @typedef {object} SettingsHit
 * @property {"category" | "card" | "row"} kind
 * @property {string} categoryId
 * @property {string} categoryLabel
 * @property {string} title Card title, row label, or category name.
 * @property {string} cardTitle The card a row sits in ("" for cards and categories).
 * @property {string} text Everything else said there, for matching.
 * @property {string} [keywords] Search words for this category, card, or row.
 * @property {string} [cardKeywords] Search words of the card a row sits in.
 * @property {string} [categoryKeywords] Search words for the whole category.
 * @property {any} [categoryIcon] Category icon component, when one was passed in.
 */

/** Lowercase, no accents, single spaces. @param {string} value */
export function normalize(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Trim a word to a simple shared root so "updates" meets "update" and
 * "settings" meets "setting". Deliberately small: it only handles common
 * English suffixes and never changes short words.
 * @param {string} word
 */
export function stem(word) {
  let w = normalize(word);
  if (w.length > 4 && w.endsWith("ies")) {
    w = `${w.slice(0, -3)}y`;
  } else if (/(ches|shes|xes|zes|sses)$/.test(w)) {
    w = w.slice(0, -2);
  } else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) {
    w = w.slice(0, -1);
  }
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  if (w.length > 4 && w.at(-1) === w.at(-2)) w = w.slice(0, -1);
  return w;
}

/** @param {string | string[] | undefined} value */
function joinKeywords(value) {
  if (Array.isArray(value)) return value.map(String).join(" ").replace(/\s+/g, " ").trim();
  return String(value || "").replace(/\s+/g, " ").trim();
}

/**
 * Read text directly from the DOM. Element boundaries contribute whitespace
 * and excluded subtrees are skipped without cloning cards or their controls.
 * @param {Element | null | undefined} el
 * @param {string} [exclude]
 */
function textOf(el, exclude) {
  if (!el) return "";
  const parts = [];
  /** @param {Node} node */
  function visit(node) {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
        parts.push(child.nodeValue || "");
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        if (exclude && /** @type {Element} */ (child).matches(exclude)) continue;
        visit(child);
        parts.push(" ");
      }
    }
  }
  visit(el);
  return parts.join("").replace(/\s+/g, " ").trim();
}

/** @param {Element | null | undefined} el */
function keywordsOf(el) {
  if (!el) return "";
  return joinKeywords(el.getAttribute?.("data-settings-keywords") || "");
}

const CARD = '[data-settings-item="card"]';
const ROW = '[data-settings-item="row"]';

/**
 * Cards and rows inside one rendered category.
 * @param {ParentNode} root
 * @returns {{ kind: "card" | "row", title: string, cardTitle: string, text: string, keywords?: string, cardKeywords?: string }[]}
 */
export function extractSettingsItems(root) {
  /** @type {{ kind: "card" | "row", title: string, cardTitle: string, text: string, keywords?: string, cardKeywords?: string }[]} */
  const items = [];
  /** @type {Map<Element, string>} */
  const cardTitles = new Map();
  /** @type {Map<Element, string>} */
  const cardKeywords = new Map();
  for (const el of root.querySelectorAll(`${CARD}, ${ROW}`)) {
    if (el.matches(CARD)) {
      const title = textOf(el.querySelector("h2"));
      const keywords = keywordsOf(el);
      cardTitles.set(el, title);
      cardKeywords.set(el, keywords);
      if (title) {
        /** @type {{ kind: "card" | "row", title: string, cardTitle: string, text: string, keywords?: string, cardKeywords?: string }} */
        const item = { kind: "card", title, cardTitle: "", text: textOf(el, `${ROW}, h2`) };
        if (keywords) item.keywords = keywords;
        items.push(item);
      }
    } else {
      const title = textOf(el.querySelector("[data-settings-label]"));
      const card = el.closest(CARD);
      const cardTitle = cardTitles.get(card) ?? textOf(card?.querySelector("h2"));
      const description = textOf(el.querySelector("[data-settings-description]"));
      const keywords = keywordsOf(el);
      const inherited = card ? cardKeywords.get(card) || "" : "";
      if (title) {
        /** @type {{ kind: "card" | "row", title: string, cardTitle: string, text: string, keywords?: string, cardKeywords?: string }} */
        const item = { kind: "row", title, cardTitle, text: description };
        if (keywords) item.keywords = keywords;
        if (inherited) item.cardKeywords = inherited;
        items.push(item);
      }
    }
  }
  return items;
}

/** Let the browser handle input and paint before the next chunk of work. */
function yieldToMain() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Render every category and collect what it says. A category that cannot render
 * on its own (needs live data first) still gets its own entry.
 *
 * A category entry may carry `keywords` (everyday search words for that whole
 * category) and `icon` (shown in grouped search results).
 *
 * @param {{ id: string, label: string, keywords?: string | string[], icon?: any, Component: import("react").ComponentType, loadComponent?: () => Promise<import("react").ComponentType> }[]} categories
 * @param {(node: import("react").ReactNode) => import("react").ReactNode} wrap Adds the providers the categories need.
 * @param {{ onError?: (id: string, error: unknown) => void, signal?: AbortSignal }} [options]
 * @returns {Promise<SettingsHit[]>}
 */
export async function buildSettingsIndex(categories, wrap, { onError, signal } = {}) {
  const [{ createElement }, { renderToStaticMarkup }] = await Promise.all([
    import("react"),
    import("react-dom/server"),
  ]);
  /** @type {SettingsHit[]} */
  const hits = [];
  let first = true;
  for (const { id, label, keywords, icon, Component, loadComponent } of categories) {
    // Rendering every category is one long run of work, usually started by the
    // first key press. Hand the main thread back between categories so typing
    // keeps up; the order of hits stays the same.
    if (!first) await yieldToMain();
    if (signal?.aborted) return hits;
    first = false;
    const categoryKeywords = joinKeywords(keywords);
    /** @type {SettingsHit} */
    const categoryHit = {
      kind: "category",
      categoryId: id,
      categoryLabel: label,
      title: label,
      cardTitle: "",
      text: "",
    };
    if (categoryKeywords) categoryHit.keywords = categoryKeywords;
    if (icon) categoryHit.categoryIcon = icon;
    hits.push(categoryHit);
    try {
      const Category = loadComponent ? await loadComponent() : Component;
      if (signal?.aborted) return hits;
      const html = renderToStaticMarkup(/** @type {any} */ (wrap(createElement(Category))));
      const doc = new DOMParser().parseFromString(html, "text/html");
      for (const item of extractSettingsItems(doc.body)) {
        /** @type {SettingsHit} */
        const hit = { ...item, categoryId: id, categoryLabel: label };
        if (categoryKeywords) hit.categoryKeywords = categoryKeywords;
        if (icon) hit.categoryIcon = icon;
        hits.push(hit);
      }
    } catch (error) {
      if (!signal?.aborted) onError?.(id, error);
    }
  }
  return hits;
}

// The index is fixed once built, but searching runs on every keystroke:
// normalize each hit's text once, not once per key press.
const normalizedCache = new WeakMap();
/** @param {string} value */
function wordsOf(value) {
  return value.split(" ").filter(Boolean);
}
/** @param {SettingsHit} hit */
function normalizedHit(hit) {
  let n = normalizedCache.get(hit);
  if (!n) {
    const title = normalize(hit.title);
    const keywords = normalize(hit.keywords);
    const card = normalize(hit.cardTitle);
    const cardKeywords = normalize(hit.cardKeywords);
    const category = normalize(hit.categoryLabel);
    const categoryKeywords = normalize(hit.categoryKeywords);
    const text = normalize(hit.text);
    n = {
      title,
      titleWords: wordsOf(title),
      keywords,
      keywordWords: wordsOf(keywords),
      card,
      cardWords: wordsOf(card),
      cardKeywords,
      cardKeywordWords: wordsOf(cardKeywords),
      category,
      categoryWords: wordsOf(category),
      categoryKeywords,
      categoryKeywordWords: wordsOf(categoryKeywords),
      text,
      textWords: wordsOf(text),
    };
    normalizedCache.set(hit, n);
  }
  return n;
}

/** @param {string} queryWord @param {string} queryStem @param {string} word */
function tokenMatch(queryWord, queryStem, word) {
  if (word === queryWord || word.startsWith(queryWord)) return 2;
  const wordStem = stem(word);
  if (wordStem === queryStem) return 2;
  if (queryStem.length >= 3 && wordStem.startsWith(queryStem)) return 1;
  return 0;
}

/** @param {string[]} words @param {string} queryWord @param {string} queryStem */
function wordsMatch(words, queryWord, queryStem) {
  for (const word of words) {
    if (tokenMatch(queryWord, queryStem, word) > 0) return true;
  }
  return false;
}

/**
 * @param {string} field
 * @param {string[]} words
 * @param {string} queryWord
 * @param {string} queryStem
 * @param {number} wordScore
 * @param {number} includesScore
 */
function fieldScore(field, words, queryWord, queryStem, wordScore, includesScore) {
  if (!field) return 0;
  if (wordsMatch(words, queryWord, queryStem)) return wordScore;
  if (field.includes(queryWord)) return includesScore;
  return 0;
}

/**
 * Best score for one query word on one hit. Names and aliases rank above
 * category context, which ranks above the small print.
 * @param {SettingsHit} hit
 * @param {ReturnType<typeof normalizedHit>} n
 * @param {string} queryWord
 * @param {string} queryStem
 */
function scoreWord(hit, n, queryWord, queryStem) {
  let best = fieldScore(n.title, n.titleWords, queryWord, queryStem, 10, 7);
  best = Math.max(
    best,
    fieldScore(
      n.keywords,
      n.keywordWords,
      queryWord,
      queryStem,
      hit.kind === "category" ? 10 : 8,
      hit.kind === "category" ? 6 : 5,
    ),
  );
  if (hit.kind === "category") return best;
  best = Math.max(best, fieldScore(n.card, n.cardWords, queryWord, queryStem, 6, 4));
  best = Math.max(best, fieldScore(n.cardKeywords, n.cardKeywordWords, queryWord, queryStem, 5, 3));
  best = Math.max(best, fieldScore(n.category, n.categoryWords, queryWord, queryStem, 4, 2));
  best = Math.max(
    best,
    fieldScore(n.categoryKeywords, n.categoryKeywordWords, queryWord, queryStem, 3, 1),
  );
  best = Math.max(best, fieldScore(n.text, n.textWords, queryWord, queryStem, 1, 1));
  return best;
}

/**
 * Hits for what the person typed, best first. Every word has to appear in the
 * hit or its category metadata; names and aliases count for more than the small
 * print, and category hits come first when the category itself matches.
 *
 * @param {SettingsHit[]} index
 * @param {string} query
 * @param {number} [limit]
 */
export function searchSettings(index, query, limit = 30) {
  const words = normalize(query).split(" ").filter(Boolean);
  if (words.length === 0) return [];
  const queries = words.map((word) => ({ word, stem: stem(word) }));
  /** @type {{ hit: SettingsHit, score: number, order: number }[]} */
  const scored = [];
  index.forEach((hit, order) => {
    const n = normalizedHit(hit);
    let score = 0;
    for (const { word, stem: queryStem } of queries) {
      const best = scoreWord(hit, n, word, queryStem);
      if (best === 0) return;
      score += best;
    }
    scored.push({ hit, score, order });
  });
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored.slice(0, limit).map((s) => s.hit);
}

/**
 * The element for a hit in the live page, or null while it has not rendered yet.
 * @param {ParentNode} root
 * @param {SettingsHit} hit
 */
export function findSettingsTarget(root, hit) {
  if (hit.kind === "category") return null;
  const title = normalize(hit.title);
  const cardTitle = normalize(hit.cardTitle);
  for (const el of root.querySelectorAll(hit.kind === "card" ? CARD : ROW)) {
    if (hit.kind === "card") {
      if (normalize(textOf(el.querySelector("h2"))) === title) return el;
    } else if (
      normalize(textOf(el.querySelector("[data-settings-label]"))) === title
      && normalize(textOf(el.closest(CARD)?.querySelector("h2"))) === cardTitle
    ) {
      return el;
    }
  }
  return null;
}

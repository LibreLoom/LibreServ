/**
 * Local drafts for a form a respondent is filling in. A draft lives in this
 * browser's localStorage only: it is never sent to lunad, and it never holds
 * password, file, multi_file, signature or payment answers.
 *
 * Every storage call is wrapped, because private windows, blocked site data
 * and some embedded frames throw on access. When storage is unavailable the
 * helpers quietly do nothing, and the form still works without a draft.
 */

/** Drafts older than this are dropped on load. */
export const DRAFT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

const KEY_PREFIX = "luna.formDraft.v1:";

/** Question types whose answers a draft must never keep. */
export const NEVER_STORE = new Set(["password", "file", "multi_file", "signature", "payment"]);

/** @returns {Storage | null} */
function storage() {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} token the form's share token
 * @param {string} formFingerprint from `formFingerprint`
 * @returns {string}
 */
export function draftKey(token, formFingerprint) {
  return `${KEY_PREFIX}${String(token)}:${String(formFingerprint)}`;
}

/**
 * A short, stable hash of each question's id and type. Labels and layout are
 * left out on purpose: retitling a question keeps the draft, while adding,
 * removing or retyping one discards it.
 *
 * @param {Array<{ id?: string, type?: string, [key: string]: unknown }>} questions
 * @returns {string} eight hex characters
 */
export function formFingerprint(questions) {
  const list = Array.isArray(questions) ? questions : [];
  const text = list.map((q) => `${q?.id ?? ""}:${q?.type ?? ""}`).join("\n");
  // FNV-1a, 32 bit. Collisions are harmless here: the worst case keeps a draft
  // that a changed form would have discarded.
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Read a draft. Returns null when there is none, when it is unreadable, or
 * when it is older than 14 days (in which case it is removed).
 *
 * @param {string} key from `draftKey`
 * @returns {{ answers: Record<string, unknown>, pageIndex: number } | null}
 */
export function loadDraft(key) {
  const store = storage();
  if (!store) return null;
  let raw;
  try {
    raw = store.getItem(key);
  } catch {
    return null;
  }
  if (typeof raw !== "string") return null;

  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    clearDraft(key);
    return null;
  }
  const savedAt = record?.savedAt;
  const valid =
    record &&
    typeof record === "object" &&
    typeof savedAt === "number" &&
    Number.isFinite(savedAt) &&
    record.answers !== null &&
    typeof record.answers === "object" &&
    !Array.isArray(record.answers) &&
    Number.isInteger(record.pageIndex) &&
    record.pageIndex >= 0;
  if (!valid) {
    clearDraft(key);
    return null;
  }
  if (Date.now() - savedAt > DRAFT_MAX_AGE_MS) {
    clearDraft(key);
    return null;
  }
  return { answers: record.answers, pageIndex: record.pageIndex };
}

/**
 * Keep only the answers a draft may hold: a question id that exists on the
 * form, with a type that is not secret or a file.
 *
 * @param {Record<string, unknown>} answers
 * @param {Array<{ id?: string, type?: string }>} questions
 * @returns {Record<string, unknown>}
 */
function storableAnswers(answers, questions) {
  /** @type {Record<string, unknown>} */
  const kept = {};
  const types = new Map();
  for (const q of questions) {
    if (q && typeof q.id === "string") types.set(q.id, q.type ?? "");
  }
  for (const [id, value] of Object.entries(answers)) {
    if (!types.has(id)) continue;
    if (NEVER_STORE.has(types.get(id))) continue;
    kept[id] = value;
  }
  return kept;
}

/**
 * Save a draft. The caller debounces. Answers for secret or file questions
 * are dropped before anything is written, and when `state.questions` is not
 * given nothing is saved, because the types cannot be checked.
 *
 * @param {string} key from `draftKey`
 * @param {{ answers?: Record<string, unknown>, pageIndex?: number, questions?: Array<{ id?: string, type?: string, [key: string]: unknown }> }} state
 * @returns {boolean} true when the draft was written
 */
export function saveDraft(key, state) {
  const store = storage();
  if (!store || !state || !Array.isArray(state.questions)) return false;
  const answers = state.answers && typeof state.answers === "object" && !Array.isArray(state.answers) ? state.answers : {};
  const pageIndex = Number.isInteger(state.pageIndex) && state.pageIndex >= 0 ? state.pageIndex : 0;
  let json;
  try {
    json = JSON.stringify({
      savedAt: Date.now(),
      pageIndex,
      answers: storableAnswers(answers, state.questions),
    });
  } catch {
    return false;
  }
  try {
    store.setItem(key, json);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove a draft. Safe to call when there is none.
 *
 * @param {string} key from `draftKey`
 */
export function clearDraft(key) {
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(key);
  } catch {
    // Nothing else to do: the draft stays until the 14 day limit drops it.
  }
}

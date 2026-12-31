// The all-files search lives in one place (AppShell). Anything can open it —
// the header button, a keyboard shortcut — by sending this event.
export const OPEN_FILE_SEARCH_EVENT = "luna:open-file-search";

/**
 * Open the universal search overlay, optionally prefilled with a query.
 * @param {{ initialQuery?: string }} [options]
 */
export function openFileSearch(options) {
  const initialQuery = typeof options?.initialQuery === "string" ? options.initialQuery : undefined;
  const detail = initialQuery === undefined ? undefined : { initialQuery };
  window.dispatchEvent(new CustomEvent(OPEN_FILE_SEARCH_EVENT, { detail }));
}

/** Shortest text Luna will search for. */
export const MIN_SEARCH_LENGTH = 2;

/**
 * Where a scoped search asks: the current folder's immediate rows, or the
 * Shared page's active tab. `null` is universal search.
 * @typedef {{ kind: "folder", driveId: string, path?: string } | { kind: "shared", tab: "with_me" | "manage" }} SearchScope
 */

/**
 * @param {string} q
 * @param {"all" | "dir" | "file"} [kind]
 * @param {{ quick?: boolean, scope?: SearchScope | null }} [options]
 */
export function searchUrl(q, kind = "all", { quick = false, scope = null } = {}) {
  let url;
  if (scope?.kind === "folder") {
    url = `/api/v1/search/folder?q=${encodeURIComponent(q)}&drive_id=${encodeURIComponent(scope.driveId)}&path=${encodeURIComponent(scope.path || "")}`;
  } else if (scope?.kind === "shared") {
    url = `/api/v1/access/search?q=${encodeURIComponent(q)}&tab=${encodeURIComponent(scope.tab)}`;
  } else {
    url = `/api/v1/search?q=${encodeURIComponent(q)}`;
    if (kind !== "all") url += `&kind=${kind}`;
  }
  // Names and text only: the neural passes cost about a second per new query.
  if (quick) url += "&quick=1";
  return url;
}

/**
 * Stable key for one share row or scoped share hit, so search can map its
 * server matches back to the loaded rows.
 * @param {{ kind?: string, drive_id?: string, path?: string, album_id?: string }} row
 */
export function sharedSubjectKey(row) {
  return `${row.kind || ""}\u0000${row.drive_id || ""}\u0000${row.path || ""}\u0000${row.album_id || ""}`;
}

/**
 * How a hit matched: its name, a near miss of its name, words inside the
 * file, a passage about the same thing, or what a photo shows.
 * @typedef {"name" | "close" | "content" | "meaning" | "photo"} SearchMatch
 * @typedef {{
 *   drive_id: string, path: string, parent: string, name: string,
 *   kind: string, size: number, modified: number,
 *   container?: string | null, message_id?: number | null, subject?: string | null,
 *   match: SearchMatch, match_detail?: "subject" | "person" | null, private?: boolean,
 *   snippet?: { text: string, hit: boolean }[] | null,
 * }} SearchHit
 * @typedef {{
 *   scanning: boolean, drives_total: number, drives_done: number,
 *   drives_failed?: number,
 *   failed_drives?: Array<{ drive_id: string, drive_label: string }>,
 *   dirs_indexed: number | null,
 *   contents_reading?: boolean, contents_left?: number | null,
 * }} ScanStatus
 */

/**
 * The `/api/v1/search` answer in a predictable shape.
 * @param {any} data
 * @returns {{ hits: SearchHit[], closeOnly: boolean, truncated: boolean, incomplete: boolean, scan: ScanStatus | null }}
 */
export function parseSearchResponse(data) {
  return {
    hits: Array.isArray(data?.hits) ? data.hits : [],
    closeOnly: Boolean(data?.close_only),
    truncated: Boolean(data?.truncated),
    incomplete: Boolean(data?.incomplete),
    scan: data?.scan ?? null,
  };
}

/** Why a search with only near misses still showed names. */
export const CLOSE_ONLY_NOTE = "Nothing matched exactly. These names are close.";

const SECTION_DEFS = [
  ["name", "Names"],
  ["close", "Similar names"],
  ["content", "Found in the text"],
  ["meaning", "Close in meaning"],
  ["photo", "Seen in photos"],
];
const MATCH_SECTION = {
  name: "name",
  close: "close",
  content: "content",
  meaning: "meaning",
  photo: "photo",
};

/**
 * Group hits by how they matched, with the one best hit pinned first and
 * mail last so a mailbox never buries files.
 * @param {SearchHit[]} hits
 * @param {boolean} [closeOnly]
 * @returns {{ key: string, label: string, hits: SearchHit[], note?: string }[]}
 */
export function groupSearchHits(hits, closeOnly = false) {
  if (!Array.isArray(hits) || hits.length === 0) return [];
  /** @type {{ key: string, label: string, hits: SearchHit[], note?: string }} */
  const best = { key: "best", label: "Best match", hits: [hits[0]] };
  /** @type {Map<string, { key: string, label: string, hits: SearchHit[], note?: string }>} */
  const sections = new Map(SECTION_DEFS.map(([key, label]) => [key, { key, label, hits: [] }]));
  /** @type {{ key: string, label: string, hits: SearchHit[], note?: string }} */
  const emails = { key: "emails", label: "Emails", hits: [] };
  for (let i = 1; i < hits.length; i += 1) {
    const hit = hits[i];
    if (hit.kind === "message") {
      emails.hits.push(hit);
      continue;
    }
    const key = MATCH_SECTION[hit.match] || "name";
    sections.get(key)?.hits.push(hit);
  }
  const groups = [best, ...sections.values(), emails].filter((group) => group.hits.length > 0);
  if (closeOnly) {
    const similar = groups.find((group) => group.key === "close");
    if (similar) similar.note = CLOSE_ONLY_NOTE;
    else if (best.hits[0]?.match === "close") best.note = CLOSE_ONLY_NOTE;
  }
  return groups;
}

/**
 * Plain words for why an email hit matched, shown in its row.
 * @param {{ match?: SearchHit["match"], match_detail?: SearchHit["match_detail"] }} item
 * @returns {string}
 */
export function emailMatchReason(item) {
  switch (item.match) {
    case "close":
      return "Similar name";
    case "content":
      return "Found in the text";
    case "meaning":
      return "Close in meaning";
    case "photo":
      return "Seen in photos";
    case "name":
    case undefined:
    default:
      if (item.match_detail === "person") return "Matched sender or recipient";
      if (item.match_detail === "subject") return "Matched subject";
      return "Matched subject or sender";
  }
}

/**
 * Split a name into runs, flagging the ones that match what was typed so the
 * row can underline them. Matching ignores case; each word is looked up
 * separately.
 * @param {string} name
 * @param {string} query
 * @returns {{ text: string, hit: boolean }[]}
 */
export function highlightParts(name, query) {
  const words = queryWords(query);
  if (!words.length) return [{ text: name, hit: false }];
  const lower = name.toLowerCase();
  // Same length as `name` only when lowercasing didn't change any letter's
  // width; otherwise skip highlighting rather than underline the wrong letters.
  if (lower.length !== name.length) return [{ text: name, hit: false }];
  /** @type {Uint8Array} */
  const marked = new Uint8Array(name.length);
  for (const word of words) {
    let from = 0;
    for (;;) {
      const at = lower.indexOf(word, from);
      if (at < 0) break;
      marked.fill(1, at, at + word.length);
      from = at + word.length;
    }
  }
  /** @type {{ text: string, hit: boolean }[]} */
  const parts = [];
  let start = 0;
  for (let i = 1; i <= name.length; i += 1) {
    if (i < name.length && marked[i] === marked[start]) continue;
    parts.push({ text: name.slice(start, i), hit: marked[start] === 1 });
    start = i;
  }
  return parts;
}

// Every result row of one answer splits its name by the same query.
let lastQuery = "";
/** @type {string[]} */
let lastWords = [];
/** @param {string} query */
function queryWords(query) {
  if (query !== lastQuery) {
    lastQuery = query;
    lastWords = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2))];
  }
  return lastWords;
}

const KINDS = ["all", "dir", "file"];
const KIND_KEY = "luna.fileSearch.kind";

/** The Folders / Files choice from last time ("all" when none or unreadable). */
export function loadSearchKind() {
  try {
    const saved = window.localStorage.getItem(KIND_KEY);
    return KINDS.includes(saved) ? /** @type {"all" | "dir" | "file"} */ (saved) : "all";
  } catch {
    return "all";
  }
}

/** @param {"all" | "dir" | "file"} kind */
export function saveSearchKind(kind) {
  try {
    window.localStorage.setItem(KIND_KEY, kind);
  } catch {
    // Remembering is a convenience; private windows may refuse.
  }
}

/**
 * Where a hit lives, ending on the folder it is in: `Drive / … / 2024 / Spain`.
 * Long paths drop their middle so the part that tells folders apart stays.
 * @param {string} driveLabel
 * @param {string} folder drive-relative folder path ("" for the top)
 */
export function locationParts(driveLabel, folder) {
  const parts = folder ? folder.split("/").filter(Boolean) : [];
  const shown = parts.length > 2 ? ["…", ...parts.slice(-2)] : parts;
  return [driveLabel, ...shown];
}

const SHORT_DATE = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const DATED_YEAR = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

/**
 * When the hit last changed, e.g. "3 h ago", "Mar 4", or "Mar 4, 2023" once
 * it is a year old. `modified` is Unix seconds, as the index stores it.
 * @param {number} modified
 * @param {number} [now] milliseconds
 * @returns {string} "" when unknown
 */
export function searchWhen(modified, now = Date.now()) {
  const seconds = Number(modified) || 0;
  if (seconds <= 0) return "";
  const at = seconds * 1000;
  const diff = Math.max(0, now - at);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} day${days === 1 ? "" : "s"} ago`;
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return (sameYear ? SHORT_DATE : DATED_YEAR).format(date);
}

/**
 * How often each New item kind was created on this device in the last week.
 *
 * The counts are per device, not per account: they live in this browser's
 * localStorage so they never leave the device or follow someone to another
 * one. Only the last seven days count, so an old habit fades out on its own.
 */

const STORAGE_KEY = "luna.files.createUsage";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** A busy week cannot realistically create more; the cap keeps the record small. */
const MAX_PER_KIND = 500;

const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function readRaw() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Keep only this week's timestamps, oldest first. `includeFuture` lets a
 * recorded event keep entries that carry a later clock time (a test recording
 * an older event, or a device clock that moved back).
 *
 * @param {unknown} entries
 * @param {number} now
 * @param {boolean} [includeFuture]
 * @returns {number[]}
 */
function liveEntries(entries, now, includeFuture = false) {
  if (!Array.isArray(entries)) return [];
  return entries
    .filter(
      (at) => Number.isFinite(at) && at > now - WEEK_MS && (includeFuture || at <= now),
    )
    .sort((a, b) => a - b)
    .slice(-MAX_PER_KIND);
}

/**
 * Use counts for the last seven days, keyed by create-kind id.
 *
 * @param {number} [now]
 * @returns {Record<string, number>}
 */
export function createUseCounts(now = Date.now()) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const [id, entries] of Object.entries(readRaw())) {
    const live = liveEntries(entries, now);
    if (live.length > 0) counts[id] = live.length;
  }
  return counts;
}

/**
 * Remember that one item of `kindId` was created just now.
 *
 * @param {string} kindId
 * @param {number} [now]
 */
export function recordCreateUse(kindId, now = Date.now()) {
  if (!kindId) return;
  const raw = readRaw();
  raw[kindId] = liveEntries(
    [...(Array.isArray(raw[kindId]) ? raw[kindId] : []), now],
    now,
    true,
  );
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(raw));
  } catch {
    // Storage blocked or full: the menu simply keeps its last order.
  }
}

/** Forget this device's counts (tests, and a clean slate). */
export function clearCreateUses() {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}

/**
 * Most used first, then alphabetical. Kinds never used this week keep the
 * plain alphabetical order they had before.
 *
 * @template {{ id: string, label: string }} T
 * @param {T[]} kinds
 * @param {Record<string, number>} [counts]
 * @returns {T[]}
 */
export function orderCreateKinds(kinds, counts = {}) {
  return [...kinds].sort((a, b) => {
    const byUse = (counts[b.id] || 0) - (counts[a.id] || 0);
    if (byUse !== 0) return byUse;
    return COLLATOR.compare(a.label, b.label) || a.id.localeCompare(b.id);
  });
}

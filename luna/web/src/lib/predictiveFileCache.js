/**
 * Predictive root caching for /files: keeps the top-level listing of the top
 * drives warm so opening a drive renders straight away.
 *
 * - Stops at the drive root (or a Member's granted folder root).
 * - Uses a 10 second staleness window.
 * - Caps speculative transfers to 100 entries (`?limit=100`): folders with
 *   <= 100 entries populate the real listing cache; larger folders populate
 *   a 100-entry preview placeholder while the full listing loads on open.
 * - Ranks ready drives by recent usage (opened drives + recent items), then
 *   fills the remaining slots up to 3 from display order.
 */

import { apiFetch } from "./api.js";
import { isPresentDrive, isUnopenable } from "./drives.js";
import { preloadFilePage } from "./filePageLazy.js";
import { driveSource, fileListKey, fileListPreviewKey } from "./fileSource.jsx";
import { readRecentItems } from "./recentItems.js";

export const PREDICTIVE_CACHE_STALE_MS = 10_000;
export const PREDICTIVE_LIST_LIMIT = 100;
export const PREDICTIVE_TOP_DRIVES = 3;

const RECENT_DRIVES_LIMIT = 20;
const RECENT_DRIVES_PREFIX = "luna.recentDrives.";

/** @type {Map<string, Promise<void>>} */
const inflightPrefetches = new Map();

/** @param {string | undefined} username */
function recentDrivesKey(username) {
  return `${RECENT_DRIVES_PREFIX}${username || "guest"}`;
}

/**
 * @typedef {{ driveId: string, at: number }} RecentDrive
 */

/**
 * @param {string | undefined} username
 * @returns {RecentDrive[]}
 */
export function readRecentDrives(username) {
  try {
    const raw = window.localStorage.getItem(recentDrivesKey(username));
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item) =>
          item != null
          && typeof item === "object"
          && typeof item.driveId === "string"
          && item.driveId.length > 0
          && Number.isFinite(item.at),
      )
      .slice(0, RECENT_DRIVES_LIMIT);
  } catch {
    return [];
  }
}

/**
 * Record that a signed-in person opened a drive so predictive caching on
 * /files prioritizes it on the next visit.
 * @param {string | undefined} username
 * @param {string | undefined} driveId
 * @param {number} [now]
 * @returns {RecentDrive[]}
 */
export function recordRecentDrive(username, driveId, now = Date.now()) {
  if (!driveId) return readRecentDrives(username);
  const next = [
    { driveId, at: now },
    ...readRecentDrives(username).filter((entry) => entry.driveId !== driveId),
  ].slice(0, RECENT_DRIVES_LIMIT);
  try {
    window.localStorage.setItem(recentDrivesKey(username), JSON.stringify(next));
  } catch {
    // Storage blocked or full — predictive ranking falls back cleanly.
  }
  return next;
}

/**
 * Whether a drive card on /files is ready to open.
 * @param {any} drive
 */
export function isReadyDrive(drive) {
  return Boolean(
    drive
    && (drive.state === "as_is" || drive.state === "readonly")
    && !isUnopenable(drive)
    && drive.formatting !== true,
  );
}

/**
 * Build a map of driveId -> latest interaction timestamp from opened drives,
 * local recent items, and server recents.
 * @param {{ username?: string, serverRecents?: any[] }} [options]
 * @returns {Map<string, number>}
 */
function buildDriveRecencyMap({ username, serverRecents } = {}) {
  /** @type {Map<string, number>} */
  const map = new Map();
  const record = (driveId, at) => {
    if (typeof driveId !== "string" || !driveId) return;
    const ts = Number(at);
    if (!Number.isFinite(ts)) return;
    const prev = map.get(driveId);
    if (prev === undefined || ts > prev) map.set(driveId, ts);
  };
  for (const entry of readRecentDrives(username)) {
    record(entry.driveId, entry.at);
  }
  for (const item of readRecentItems(username)) {
    record(item.driveId, item.at);
  }
  if (Array.isArray(serverRecents)) {
    for (const item of serverRecents) {
      if (!item || typeof item !== "object") continue;
      record(item.driveId || item.drive_id, item.at);
    }
  }
  return map;
}

/**
 * Pick the top ready drives to prefetch on /files: recently used drives first
 * (most recent first), then remaining ready drives in display order.
 * @template {{ id: string, state?: string, formatting?: boolean }} T
 * @param {T[] | undefined} drives
 * @param {{ username?: string, serverRecents?: any[], limit?: number }} [options]
 * @returns {T[]}
 */
export function rankDrivesForPrefetch(
  drives,
  { username, serverRecents, limit = PREDICTIVE_TOP_DRIVES } = {},
) {
  if (!Array.isArray(drives) || drives.length === 0 || limit <= 0) return [];
  const ready = drives.filter(isReadyDrive);
  if (ready.length <= 1) return ready.slice(0, limit);

  const recency = buildDriveRecencyMap({ username, serverRecents });
  return ready
    .map((drive, index) => ({ drive, index, at: recency.get(drive.id) ?? -1 }))
    .sort((a, b) => {
      if (a.at !== b.at) return b.at - a.at;
      return a.index - b.index;
    })
    .slice(0, limit)
    .map((row) => row.drive);
}

/**
 * Pick the top Member grants to prefetch on /files: present non-file grants,
 * ranked by recency of the grant path or its drive, then display order.
 * @template {{ drive_id: string, path?: string, is_file?: boolean }} T
 * @param {T[] | undefined} grants
 * @param {Map<string, any>} driveById
 * @param {{ username?: string, serverRecents?: any[], limit?: number }} [options]
 * @returns {T[]}
 */
export function rankGrantsForPrefetch(
  grants,
  driveById,
  { username, serverRecents, limit = PREDICTIVE_TOP_DRIVES } = {},
) {
  if (!Array.isArray(grants) || grants.length === 0 || limit <= 0) return [];
  const browsable = grants.filter((grant) => {
    if (!grant || grant.is_file === true) return false;
    const drive = driveById.get(grant.drive_id);
    return drive != null && isPresentDrive(drive);
  });
  if (browsable.length <= 1) return browsable.slice(0, limit);

  const driveRecency = buildDriveRecencyMap({ username, serverRecents });
  /** @type {Map<string, number>} */
  const pathRecency = new Map();
  const notePath = (driveId, path, at) => {
    if (!driveId || typeof path !== "string") return;
    const ts = Number(at);
    if (!Number.isFinite(ts)) return;
    const key = `${driveId}|${path}`;
    const prev = pathRecency.get(key);
    if (prev === undefined || ts > prev) pathRecency.set(key, ts);
  };
  for (const item of readRecentItems(username)) {
    notePath(item.driveId, item.path, item.at);
  }
  if (Array.isArray(serverRecents)) {
    for (const item of serverRecents) {
      if (!item || typeof item !== "object") continue;
      notePath(item.driveId || item.drive_id, item.path, item.at);
    }
  }

  return browsable
    .map((grant, index) => {
      const grantPath = grant.path || "";
      const exactAt = pathRecency.get(`${grant.drive_id}|${grantPath}`);
      const driveAt = driveRecency.get(grant.drive_id);
      const at = Math.max(exactAt ?? -1, driveAt ?? -1);
      return { grant, index, at };
    })
    .sort((a, b) => {
      if (a.at !== b.at) return b.at - a.at;
      return a.index - b.index;
    })
    .slice(0, limit)
    .map((row) => row.grant);
}

/** @returns {boolean} */
export function savesData() {
  return Boolean(/** @type {any} */ (navigator).connection?.saveData);
}

/**
 * Prefetch a drive's root (or a Member's granted folder root) with a 100-entry
 * cap and a 10 second freshness window.
 *
 * Folders at or under the limit populate the real listing cache directly so
 * opening the drive needs no extra request. Larger folders populate the
 * preview cache so FileBrowser renders the first 100 items straight away while
 * loading the full listing.
 *
 * @param {import("@tanstack/react-query").QueryClient} queryClient
 * @param {string} driveId
 * @param {string} [path]
 * @param {{ signal?: AbortSignal, now?: number }} [options]
 */
export async function prefetchDriveRoot(
  queryClient,
  driveId,
  path = "",
  { signal, now = Date.now() } = {},
) {
  if (!driveId || signal?.aborted) return;

  const listKey = fileListKey(driveSource, driveId, path);
  const listState = queryClient.getQueryState(listKey);
  if (listState) {
    const fresh = listState.data !== undefined && now - listState.dataUpdatedAt < PREDICTIVE_CACHE_STALE_MS;
    if (fresh || listState.fetchStatus === "fetching") return;
  }

  const previewKey = fileListPreviewKey(driveSource, driveId, path);
  const previewState = queryClient.getQueryState(previewKey);
  if (
    previewState
    && previewState.data !== undefined
    && now - previewState.dataUpdatedAt < PREDICTIVE_CACHE_STALE_MS
  ) {
    return;
  }

  const dedupeKey = `${driveId}|${path}`;
  const existing = inflightPrefetches.get(dedupeKey);
  if (existing) {
    await existing;
    return;
  }

  const url = `/api/v1/drives/${encodeURIComponent(driveId)}/files?path=${encodeURIComponent(path)}&limit=${PREDICTIVE_LIST_LIMIT}`;
  const run = (async () => {
    try {
      const res = await apiFetch(url, { signal });
      if (!res.ok || signal?.aborted) return;
      const entries = await res.json();
      if (!Array.isArray(entries) || signal?.aborted) return;
      const truncated = res.headers.get("X-Luna-Truncated") === "1";
      if (truncated) {
        queryClient.setQueryData(previewKey, entries);
      } else {
        queryClient.setQueryData(listKey, entries);
        queryClient.removeQueries({ queryKey: previewKey, exact: true });
      }
    } catch {
      // Speculative prefetches stay quiet on abort, offline, or transient errors.
    } finally {
      inflightPrefetches.delete(dedupeKey);
    }
  })();

  inflightPrefetches.set(dedupeKey, run);
  await run;
}

/**
 * Read a cached truncated preview only while it is still inside the 10 second
 * staleness window.
 * @param {import("@tanstack/react-query").QueryClient} queryClient
 * @param {readonly unknown[]} previewKey
 * @param {number} [now]
 */
export function readFreshPreview(queryClient, previewKey, now = Date.now()) {
  const state = queryClient.getQueryState(previewKey);
  if (!state || state.data === undefined) return undefined;
  if (now - state.dataUpdatedAt >= PREDICTIVE_CACHE_STALE_MS) return undefined;
  return state.data;
}

/**
 * Warm FilePage's bundle and prefetch each target one at a time so speculative
 * traffic does not crowd visible /files requests.
 * @param {import("@tanstack/react-query").QueryClient} queryClient
 * @param {Array<{ driveId: string, path?: string }>} targets
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function prefetchTargetsSequentially(queryClient, targets, { signal } = {}) {
  if (signal?.aborted) return;
  preloadFilePage();
  for (const target of targets) {
    if (signal?.aborted) return;
    await prefetchDriveRoot(queryClient, target.driveId, target.path || "", { signal });
  }
}

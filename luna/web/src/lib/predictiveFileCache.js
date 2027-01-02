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
 * - Scopes in-flight tracking per QueryClient with session-epoch cancellation
 *   and ref-counted aborts so sign-out never leaks data and unmounting /files
 *   never cancels an intent prefetch on click.
 */

import { apiFetch } from "./api.js";
import { isPresentDrive, isUnopenable } from "./drives.js";
import { preloadFilePage } from "./filePageLazy.js";
import { driveSource, fileListKey, fileListPreviewKey } from "./fileSource.jsx";
import { readRecentItems } from "./recentItems.js";
import { pathContains, pathKey } from "./shareTree.js";

export const PREDICTIVE_CACHE_STALE_MS = 10_000;
export const PREDICTIVE_LIST_LIMIT = 100;
export const PREDICTIVE_TOP_DRIVES = 3;

const RECENT_DRIVES_LIMIT = 20;
const RECENT_DRIVES_PREFIX = "luna.recentDrives.";

/**
 * @typedef {{ status: "full", entries: object[] }
 *   | { status: "truncated", entries: object[] }
 *   | { status: "stale" | "failed" }} PrefetchResult
 *
 * @typedef {{
 *   controller: AbortController,
 *   epoch: number,
 *   unabortable: boolean,
 *   abortableCount: number,
 *   cleanups: Set<() => void>,
 *   promise: Promise<PrefetchResult>,
 * }} InflightEntry
 *
 * @typedef {{
 *   epoch: number,
 *   inflight: Map<string, InflightEntry>,
 *   predictiveKeys: Set<string>,
 * }} ClientCacheState
 */

/** @type {WeakMap<import("@tanstack/react-query").QueryClient, ClientCacheState>} */
const clientStates = new WeakMap();

let globalEpoch = 0;
let sentinelSeq = 0;

/**
 * Get (or initialize) per-QueryClient predictive cache state.
 * @param {import("@tanstack/react-query").QueryClient} queryClient
 * @returns {ClientCacheState}
 */
function getClientState(queryClient) {
  let state = clientStates.get(queryClient);
  if (!state) {
    state = {
      epoch: globalEpoch,
      inflight: new Map(),
      predictiveKeys: new Set(),
    };
    clientStates.set(queryClient, state);
  }
  return state;
}

/**
 * Cancel all in-flight predictive prefetches and advance the session epoch so
 * no response from a prior signed-in user can ever land in the cache.
 * @param {import("@tanstack/react-query").QueryClient | null | undefined} [queryClient]
 */
export function resetPredictiveCache(queryClient) {
  globalEpoch += 1;
  if (!queryClient) return;
  const state = clientStates.get(queryClient);
  if (!state) return;
  state.epoch = globalEpoch;
  state.predictiveKeys.clear();
  for (const entry of state.inflight.values()) {
    for (const cleanup of entry.cleanups) cleanup();
    entry.cleanups.clear();
    entry.controller.abort();
  }
  state.inflight.clear();
}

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
  if (!driveId || !username) return readRecentDrives(username);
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
 * Collect normalized recent item rows (local + server) for grant path matching.
 * @param {{ username?: string, serverRecents?: any[] }} [options]
 * @returns {Array<{ driveId: string, path: string, at: number }>}
 */
function collectRecentItems({ username, serverRecents } = {}) {
  /** @type {Array<{ driveId: string, path: string, at: number }>} */
  const out = [];
  const push = (driveId, path, at) => {
    if (typeof driveId !== "string" || !driveId) return;
    const ts = Number(at);
    if (!Number.isFinite(ts)) return;
    out.push({ driveId, path: pathKey(path), at: ts });
  };
  for (const item of readRecentItems(username)) {
    push(item.driveId, item.path, item.at);
  }
  if (Array.isArray(serverRecents)) {
    for (const item of serverRecents) {
      if (!item || typeof item !== "object") continue;
      push(item.driveId || item.drive_id, item.path, item.at);
    }
  }
  return out;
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
 * Pick the top Member grants to prefetch on /files: present, non-formatting,
 * non-file grants ranked by grant-specific recency (matching the grant path or
 * any descendant inside it), then whole-drive recency, then display order.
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
    return drive != null && isPresentDrive(drive) && drive.formatting !== true;
  });
  if (browsable.length <= 1) return browsable.slice(0, limit);

  const driveRecency = buildDriveRecencyMap({ username, serverRecents });
  const recentItems = collectRecentItems({ username, serverRecents });

  return browsable
    .map((grant, index) => {
      const grantPath = pathKey(grant.path);
      let grantAt = -1;
      for (const item of recentItems) {
        if (item.driveId !== grant.drive_id) continue;
        if (pathContains(grantPath, item.path) && item.at > grantAt) {
          grantAt = item.at;
        }
      }
      const driveAt = driveRecency.get(grant.drive_id) ?? -1;
      // Whole-drive grants inherit drive opens directly; folder grants use
      // driveAt only as a secondary tie-breaker so a recently visited sibling
      // grant on the same drive still wins.
      const primaryAt = grantPath === "" ? Math.max(grantAt, driveAt) : grantAt;
      return { grant, index, primaryAt, driveAt };
    })
    .sort((a, b) => {
      if (a.primaryAt !== b.primaryAt) return b.primaryAt - a.primaryAt;
      if (a.driveAt !== b.driveAt) return b.driveAt - a.driveAt;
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
 * Attach a caller's optional AbortSignal to a shared in-flight prefetch entry.
 * If any caller passes no signal, the entry stays unabortable (survives
 * navigation away from /files). Otherwise it aborts only once every attached
 * caller has aborted.
 * @param {InflightEntry} entry
 * @param {AbortSignal | undefined} signal
 */
function attachCallerSignal(entry, signal) {
  if (!signal) {
    entry.unabortable = true;
    return;
  }
  if (signal.aborted) return;
  entry.abortableCount += 1;
  const onAbort = () => {
    entry.cleanups.delete(cleanup);
    entry.abortableCount = Math.max(0, entry.abortableCount - 1);
    if (!entry.unabortable && entry.abortableCount === 0) {
      entry.controller.abort();
    }
  };
  const cleanup = () => {
    signal.removeEventListener("abort", onAbort);
  };
  entry.cleanups.add(cleanup);
  signal.addEventListener("abort", onAbort, { once: true });
}

/**
 * Whether `(driveId, path)` is a root the predictive cache was asked to warm.
 * FileBrowser uses this to keep its 10 second staleTime scoped to those roots;
 * ordinary folders and hover prefetches stay at the default staleTime.
 * @param {import("@tanstack/react-query").QueryClient} queryClient
 * @param {string | null | undefined} driveId
 * @param {string} [path]
 */
export function isPredictiveRoot(queryClient, driveId, path = "") {
  if (!driveId) return false;
  const state = clientStates.get(queryClient);
  return Boolean(state && state.predictiveKeys.has(`${driveId}|${path}`));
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

  const state = getClientState(queryClient);
  const dedupeKey = `${driveId}|${path}`;
  state.predictiveKeys.add(dedupeKey);
  const listKey = fileListKey(driveSource, driveId, path);
  const listState = queryClient.getQueryState(listKey);
  if (listState) {
    const fresh =
      listState.data !== undefined
      && !listState.isInvalidated
      && now - listState.dataUpdatedAt < PREDICTIVE_CACHE_STALE_MS;
    if (fresh || listState.fetchStatus === "fetching") return;
  }

  const previewKey = fileListPreviewKey(driveSource, driveId, path);
  const previewState = queryClient.getQueryState(previewKey);
  if (
    previewState
    && previewState.data !== undefined
    && !previewState.isInvalidated
    && now - previewState.dataUpdatedAt < PREDICTIVE_CACHE_STALE_MS
  ) {
    return;
  }

  const existing = state.inflight.get(dedupeKey);
  if (existing && existing.epoch === state.epoch) {
    attachCallerSignal(existing, signal);
    await existing.promise;
    return;
  }

  const controller = new AbortController();
  const epoch = state.epoch;
  const prevDataUpdatedAt = listState?.dataUpdatedAt ?? 0;
  const prevData = listState?.data;
  const cache = typeof queryClient.getQueryCache === "function" ? queryClient.getQueryCache() : null;
  // Temporary per-request sentinel under ["files", driveId, path, ...]: any
  // invalidateQueries on ["files"], ["files", driveId], or ["files", driveId, path]
  // while this request is in flight marks the sentinel invalidated (even for
  // cold or already-invalidated roots, and without wall-clock races).
  const sentinelKey = [...listKey, "prefetch-guard", ++sentinelSeq];
  const sentinel = cache && typeof cache.build === "function"
    ? cache.build(queryClient, { queryKey: sentinelKey, gcTime: Infinity })
    : null;
  const url = `/api/v1/drives/${encodeURIComponent(driveId)}/files?path=${encodeURIComponent(path)}&limit=${PREDICTIVE_LIST_LIMIT}`;

  /** @type {InflightEntry} */
  const entry = {
    controller,
    epoch,
    unabortable: false,
    abortableCount: 0,
    cleanups: new Set(),
    promise: Promise.resolve({ status: "failed" }),
  };
  attachCallerSignal(entry, signal);

  entry.promise = (async () => {
    try {
      const res = await apiFetch(url, { signal: controller.signal });
      if (!res.ok || controller.signal.aborted || state.epoch !== epoch) {
        return { status: "failed" };
      }
      const entries = await res.json();
      if (!Array.isArray(entries) || controller.signal.aborted || state.epoch !== epoch) {
        return { status: "failed" };
      }

      // Guard against concurrent invalidations or a fresher full listing that
      // landed while this speculative request was in flight.
      const current = queryClient.getQueryState(listKey);
      const invalidatedDuringFetch = Boolean(
        sentinel
        && cache
        && (sentinel.state.isInvalidated || cache.get(sentinel.queryHash) !== sentinel),
      );
      const newerListingLanded = Boolean(
        current
        && (current.dataUpdatedAt > prevDataUpdatedAt
          || (current.data !== undefined && current.data !== prevData)),
      );
      if (invalidatedDuringFetch || newerListingLanded) {
        return { status: "stale" };
      }

      const truncated = res.headers.get("X-Luna-Truncated") === "1";
      if (truncated) {
        queryClient.setQueryData(previewKey, entries);
        return { status: "truncated", entries };
      }

      // If FileBrowser is already fetching listKey itself, avoid clobbering it
      // directly; if it is awaiting this prefetch via awaitInflightPrefetch, it
      // receives `entries` from this return value.
      if (current?.fetchStatus !== "fetching") {
        queryClient.setQueryData(listKey, entries);
        queryClient.removeQueries({ queryKey: previewKey, exact: true });
      }
      return { status: "full", entries };
    } catch {
      // Speculative prefetches stay quiet on abort, offline, or transient errors.
      return { status: "failed" };
    } finally {
      if (sentinel && cache) {
        cache.remove(sentinel);
      }
      for (const cleanup of entry.cleanups) cleanup();
      entry.cleanups.clear();
      if (state.inflight.get(dedupeKey) === entry) {
        state.inflight.delete(dedupeKey);
      }
    }
  })();

  state.inflight.set(dedupeKey, entry);
  await entry.promise;
}

/**
 * If a speculative `?limit=100` prefetch is already in flight for `(driveId, path)`,
 * await it instead of firing a duplicate concurrent HTTP request when FileBrowser
 * mounts right after a click. Returns the entries when the prefetch succeeded
 * without truncation; returns `null` when FileBrowser should issue the full fetch.
 *
 * @param {import("@tanstack/react-query").QueryClient} queryClient
 * @param {string} driveId
 * @param {string} path
 * @param {AbortSignal} [signal]
 * @returns {Promise<object[] | null>}
 */
export async function awaitInflightPrefetch(queryClient, driveId, path, signal) {
  if (!driveId) return null;
  const state = clientStates.get(queryClient);
  if (!state) return null;
  const entry = state.inflight.get(`${driveId}|${path}`);
  if (!entry || entry.epoch !== state.epoch) return null;

  // Keep the network call alive if the caller is still active.
  attachCallerSignal(entry, signal);

  const result = await new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal?.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (res) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });

  if (result?.status === "full" && state.epoch === entry.epoch) {
    return result.entries;
  }
  return null;
}

/**
 * Read a cached truncated preview only while it is still inside the 10 second
 * staleness window and has not been invalidated by a mutation.
 * @param {import("@tanstack/react-query").QueryClient} queryClient
 * @param {readonly unknown[]} previewKey
 * @param {number} [now]
 */
export function readFreshPreview(queryClient, previewKey, now = Date.now()) {
  const state = queryClient.getQueryState(previewKey);
  if (!state || state.data === undefined || state.isInvalidated) return undefined;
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

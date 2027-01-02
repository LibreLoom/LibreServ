import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  PREDICTIVE_CACHE_STALE_MS,
  PREDICTIVE_LIST_LIMIT,
  awaitInflightPrefetch,
  isPredictiveRoot,
  prefetchDriveRoot,
  rankDrivesForPrefetch,
  rankGrantsForPrefetch,
  readFreshPreview,
  readRecentDrives,
  recordRecentDrive,
  resetPredictiveCache,
} from "./predictiveFileCache.js";
import { driveSource, fileListKey, fileListPreviewKey } from "./fileSource.jsx";
import { recordRecentItem } from "./recentItems.js";

afterEach(() => {
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

const drive = (id, overrides = {}) => ({
  id,
  label: `Drive ${id}`,
  state: "as_is",
  mounted: true,
  ...overrides,
});

function deferred() {
  /** @type {(value: any) => void} */
  let resolve = () => {};
  /** @type {(reason?: any) => void} */
  let reject = () => {};
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("rankDrivesForPrefetch", () => {
  it("puts recently opened drives and recent-item drives ahead of display order and caps at 3", () => {
    recordRecentDrive("alice", "d4", 200);
    recordRecentItem("alice", { kind: "folder", driveId: "d2", path: "Photos" }, 300);

    const drives = [drive("d1"), drive("d2"), drive("d3"), drive("d4"), drive("d5")];
    const ranked = rankDrivesForPrefetch(drives, {
      username: "alice",
      serverRecents: [{ kind: "file", driveId: "d5", path: "notes.txt", at: 150 }],
    });

    expect(ranked.map((d) => d.id)).toEqual(["d2", "d4", "d5"]);
  });

  it("fills remaining slots from display order and skips non-ready drives", () => {
    recordRecentDrive("alice", "d4", 500);
    const drives = [
      drive("d1", { state: "missing" }),
      drive("d2"),
      drive("d3", { formatting: true }),
      drive("d4"),
      drive("d5", { state: "readonly" }),
      drive("d6"),
    ];
    const ranked = rankDrivesForPrefetch(drives, { username: "alice" });
    expect(ranked.map((d) => d.id)).toEqual(["d4", "d2", "d5"]);
  });

  it("persists deduplicated recent drives per user and skips anonymous calls", () => {
    recordRecentDrive(undefined, "d9", 5);
    expect(readRecentDrives(undefined)).toEqual([]);

    recordRecentDrive("alice", "d1", 10);
    recordRecentDrive("alice", "d2", 20);
    recordRecentDrive("alice", "d1", 30);
    expect(readRecentDrives("alice")).toEqual([
      { driveId: "d1", at: 30 },
      { driveId: "d2", at: 20 },
    ]);
  });
});

describe("rankGrantsForPrefetch", () => {
  it("ranks present non-file non-formatting grants by recency", () => {
    recordRecentDrive("bob", "d3", 400);
    const driveById = new Map([
      ["d1", drive("d1")],
      ["d2", drive("d2", { state: "missing" })],
      ["d3", drive("d3")],
      ["d4", drive("d4")],
      ["d5", drive("d5", { formatting: true })],
    ]);
    const grants = [
      { id: "g1", drive_id: "d1", path: "Docs", is_file: false },
      { id: "g2", drive_id: "d1", path: "Single.pdf", is_file: true },
      { id: "g3", drive_id: "d2", path: "Offline", is_file: false },
      { id: "g4", drive_id: "d3", path: "", is_file: false },
      { id: "g5", drive_id: "d4", path: "", is_file: false },
      { id: "g6", drive_id: "d5", path: "Erasing", is_file: false },
    ];
    const ranked = rankGrantsForPrefetch(grants, driveById, { username: "bob" });
    expect(ranked.map((g) => g.id)).toEqual(["g4", "g1", "g5"]);
  });

  it("ranks sibling grants on the same drive by grant and descendant recency", () => {
    recordRecentItem("bob", { kind: "file", driveId: "d1", path: "Trips/2026/map.pdf" }, 900);
    const driveById = new Map([["d1", drive("d1")]]);
    const grants = [
      { id: "g1", drive_id: "d1", path: "Alpha", is_file: false },
      { id: "g2", drive_id: "d1", path: "Beta", is_file: false },
      { id: "g3", drive_id: "d1", path: "Gamma", is_file: false },
      { id: "g4", drive_id: "d1", path: "Trips", is_file: false },
    ];
    const ranked = rankGrantsForPrefetch(grants, driveById, { username: "bob" });
    expect(ranked.map((g) => g.id)).toEqual(["g4", "g1", "g2"]);
  });
});

describe("prefetchDriveRoot", () => {
  it("caches full root listings when not truncated and skips while fresh within 10s", async () => {
    const entries = [{ name: "Photos", kind: "dir" }, { name: "readme.txt", kind: "file" }];
    const fetchMock = vi.fn(async (/** @type {any} */ _url) => new Response(JSON.stringify(entries), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    const qc = new QueryClient();
    await prefetchDriveRoot(qc, "d1", "", { now: 1000 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      `/api/v1/drives/d1/files?path=&limit=${PREDICTIVE_LIST_LIMIT}`,
    );
    expect(qc.getQueryData(fileListKey(driveSource, "d1", ""))).toEqual(entries);
    expect(qc.getQueryData(fileListPreviewKey(driveSource, "d1", ""))).toBeUndefined();

    expect(isPredictiveRoot(qc, "d1", "")).toBe(true);
    expect(isPredictiveRoot(qc, "d1", "Docs")).toBe(false);

    const updatedAt = qc.getQueryState(fileListKey(driveSource, "d1", ""))?.dataUpdatedAt || 0;
    await prefetchDriveRoot(qc, "d1", "", { now: updatedAt + PREDICTIVE_CACHE_STALE_MS - 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await prefetchDriveRoot(qc, "d1", "", { now: updatedAt + PREDICTIVE_CACHE_STALE_MS + 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stores truncated responses under the files preview key and respects invalidation", async () => {
    const preview = Array.from({ length: 100 }, (_, i) => ({ name: `file-${i}.txt`, kind: "file" }));
    const fetchMock = vi.fn(async (/** @type {any} */ _url) => new Response(JSON.stringify(preview), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "X-Luna-Truncated": "1",
      },
    }));
    vi.stubGlobal("fetch", fetchMock);

    const qc = new QueryClient();
    const previewKey = fileListPreviewKey(driveSource, "d1", "");
    await prefetchDriveRoot(qc, "d1", "");

    expect(qc.getQueryData(fileListKey(driveSource, "d1", ""))).toBeUndefined();
    expect(readFreshPreview(qc, previewKey)).toEqual(preview);

    // Invalidating ["files", "d1"] invalidates the preview key too.
    await qc.invalidateQueries({ queryKey: fileListKey(driveSource, "d1") });
    expect(readFreshPreview(qc, previewKey)).toBeUndefined();

    // Subsequent prefetch immediately after invalidation (same millisecond)
    // re-fetches and repopulates a fresh preview.
    await prefetchDriveRoot(qc, "d1", "");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readFreshPreview(qc, previewKey)).toEqual(preview);
  });

  it("drops a cold-root prefetch if invalidateQueries fires while it is in flight", async () => {
    const gate = deferred();
    const fetchMock = vi.fn(() => gate.promise);
    vi.stubGlobal("fetch", fetchMock);

    const qc = new QueryClient();
    const run = prefetchDriveRoot(qc, "d1", "");
    await qc.invalidateQueries({ queryKey: fileListKey(driveSource, "d1") });

    gate.resolve(new Response(JSON.stringify([{ name: "stale.txt", kind: "file" }]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await run;

    expect(qc.getQueryData(fileListKey(driveSource, "d1", ""))).toBeUndefined();
  });

  it("drops a prefetch on an already-invalidated root if invalidated again while in flight", async () => {
    const gate = deferred();
    const fetchMock = vi.fn(() => gate.promise);
    vi.stubGlobal("fetch", fetchMock);

    const qc = new QueryClient();
    const listKey = fileListKey(driveSource, "d1", "");
    const original = [{ name: "v1.txt", kind: "file" }];
    qc.setQueryData(listKey, original);
    await qc.invalidateQueries({ queryKey: fileListKey(driveSource, "d1") });

    const run = prefetchDriveRoot(qc, "d1", "");
    // Second invalidation while the refetch is in flight must discard v2.
    await qc.invalidateQueries({ queryKey: fileListKey(driveSource, "d1") });

    gate.resolve(new Response(JSON.stringify([{ name: "v2-stale.txt", kind: "file" }]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await run;

    expect(qc.getQueryData(listKey)).toEqual(original);
    expect(qc.getQueryState(listKey)?.isInvalidated).toBe(true);
  });

  it("repopulates a full listing immediately after same-millisecond invalidation", async () => {
    const updated = [{ name: "after-mutation.txt", kind: "file" }];
    const fetchMock = vi.fn(async (/** @type {any} */ _url) => new Response(JSON.stringify(updated), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    const qc = new QueryClient();
    const listKey = fileListKey(driveSource, "d1", "");
    qc.setQueryData(listKey, [{ name: "before.txt", kind: "file" }]);
    await qc.invalidateQueries({ queryKey: fileListKey(driveSource, "d1") });

    await prefetchDriveRoot(qc, "d1", "");

    expect(qc.getQueryData(listKey)).toEqual(updated);
    expect(qc.getQueryState(listKey)?.isInvalidated).toBe(false);
  });

  it("keeps a coalesced intent prefetch alive when an idle caller aborts", async () => {
    const gate = deferred();
    const entries = [{ name: "Docs", kind: "dir" }];
    let observedSignal = null;
    const fetchMock = vi.fn((/** @type {any} */ _url, /** @type {any} */ init) => {
      observedSignal = init?.signal ?? null;
      return gate.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const qc = new QueryClient();
    const idleController = new AbortController();

    const idleRun = prefetchDriveRoot(qc, "d1", "", { signal: idleController.signal });
    // Intent prefetch (no signal) coalesces onto the same in-flight fetch.
    const intentRun = prefetchDriveRoot(qc, "d1", "");

    // Unmounting /files aborts the idle controller; the shared fetch must survive.
    idleController.abort();
    expect(observedSignal?.aborted).toBe(false);

    gate.resolve(new Response(JSON.stringify(entries), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await Promise.all([idleRun, intentRun]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(qc.getQueryData(fileListKey(driveSource, "d1", ""))).toEqual(entries);
  });

  it("does not overwrite a fresher listing that landed while prefetch was in flight", async () => {
    const gate = deferred();
    const fetchMock = vi.fn(() => gate.promise);
    vi.stubGlobal("fetch", fetchMock);

    const qc = new QueryClient();
    const listKey = fileListKey(driveSource, "d1", "");
    const startedAt = Date.now() - 500;
    const run = prefetchDriveRoot(qc, "d1", "", { now: startedAt });

    const freshEntries = [{ name: "fresh.txt", kind: "file" }];
    qc.setQueryData(listKey, freshEntries);

    gate.resolve(new Response(JSON.stringify([{ name: "stale.txt", kind: "file" }]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await run;

    expect(qc.getQueryData(listKey)).toEqual(freshEntries);
  });

  it("drops in-flight prefetches on resetPredictiveCache so prior sessions never populate cache", async () => {
    const gate = deferred();
    let observedSignal = null;
    const fetchMock = vi.fn((/** @type {any} */ _url, /** @type {any} */ init) => {
      observedSignal = init?.signal ?? null;
      return gate.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const qc = new QueryClient();
    const run = prefetchDriveRoot(qc, "d1", "");
    expect(isPredictiveRoot(qc, "d1", "")).toBe(true);
    resetPredictiveCache(qc);
    expect(isPredictiveRoot(qc, "d1", "")).toBe(false);
    expect(observedSignal?.aborted).toBe(true);

    gate.resolve(new Response(JSON.stringify([{ name: "secret.txt", kind: "file" }]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await run;

    expect(qc.getQueryData(fileListKey(driveSource, "d1", ""))).toBeUndefined();
  });

  it("lets FileBrowser reuse an in-flight non-truncated prefetch without duplicating the request", async () => {
    const gate = deferred();
    const entries = [{ name: "Notes", kind: "dir" }];
    const fetchMock = vi.fn(() => gate.promise);
    vi.stubGlobal("fetch", fetchMock);

    const qc = new QueryClient();
    const prefetchRun = prefetchDriveRoot(qc, "d1", "");
    const browserWait = awaitInflightPrefetch(qc, "d1", "");

    gate.resolve(new Response(JSON.stringify(entries), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));

    const [reused] = await Promise.all([browserWait, prefetchRun]);
    expect(reused).toEqual(entries);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

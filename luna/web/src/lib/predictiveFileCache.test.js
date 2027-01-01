import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  PREDICTIVE_CACHE_STALE_MS,
  PREDICTIVE_LIST_LIMIT,
  prefetchDriveRoot,
  rankDrivesForPrefetch,
  rankGrantsForPrefetch,
  readRecentDrives,
  recordRecentDrive,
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

  it("persists deduplicated recent drives per user", () => {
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
  it("ranks present non-file grants by recency and skips single-file or unplugged grants", () => {
    recordRecentDrive("bob", "d3", 400);
    const driveById = new Map([
      ["d1", drive("d1")],
      ["d2", drive("d2", { state: "missing" })],
      ["d3", drive("d3")],
      ["d4", drive("d4")],
    ]);
    const grants = [
      { id: "g1", drive_id: "d1", path: "Docs", is_file: false },
      { id: "g2", drive_id: "d1", path: "Single.pdf", is_file: true },
      { id: "g3", drive_id: "d2", path: "Offline", is_file: false },
      { id: "g4", drive_id: "d3", path: "Media", is_file: false },
      { id: "g5", drive_id: "d4", path: "", is_file: false },
    ];
    const ranked = rankGrantsForPrefetch(grants, driveById, { username: "bob" });
    expect(ranked.map((g) => g.id)).toEqual(["g4", "g1", "g5"]);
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

    const updatedAt = qc.getQueryState(fileListKey(driveSource, "d1", ""))?.dataUpdatedAt || 0;
    await prefetchDriveRoot(qc, "d1", "", { now: updatedAt + PREDICTIVE_CACHE_STALE_MS - 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await prefetchDriveRoot(qc, "d1", "", { now: updatedAt + PREDICTIVE_CACHE_STALE_MS + 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stores truncated responses in the preview cache instead of the full listing key", async () => {
    const preview = Array.from({ length: 100 }, (_, i) => ({ name: `file-${i}.txt`, kind: "file" }));
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(preview), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "X-Luna-Truncated": "1",
      },
    }));
    vi.stubGlobal("fetch", fetchMock);

    const qc = new QueryClient();
    await prefetchDriveRoot(qc, "d1", "");

    expect(qc.getQueryData(fileListKey(driveSource, "d1", ""))).toBeUndefined();
    expect(qc.getQueryData(fileListPreviewKey(driveSource, "d1", ""))).toEqual(preview);
  });
});

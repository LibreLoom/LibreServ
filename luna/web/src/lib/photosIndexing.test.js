import { describe, expect, it } from "vitest";
import { INDEXING_REFRESH_MAX_MS, INDEXING_REFRESH_MS, indexingRefreshDelay, photosStatusNotice } from "./photosIndexing.js";

describe("indexingRefreshDelay", () => {
  it("keeps the short wait with one page or none loaded", () => {
    expect(indexingRefreshDelay(1)).toBe(INDEXING_REFRESH_MS);
    expect(indexingRefreshDelay(0)).toBe(INDEXING_REFRESH_MS);
    expect(indexingRefreshDelay(undefined)).toBe(INDEXING_REFRESH_MS);
  });

  it("grows with the pages a refresh has to reload, up to a cap", () => {
    expect(indexingRefreshDelay(3)).toBe(3 * INDEXING_REFRESH_MS);
    expect(indexingRefreshDelay(20)).toBe(INDEXING_REFRESH_MAX_MS);
  });
});

describe("photosStatusNotice", () => {
  const SCAN_ERROR =
    'Luna couldn\'t finish reading "Family photos". Open the drive\'s actions in Files and select Rescan, or unplug the drive and plug it in again.';
  const DRIVES = [{ label: "Family photos", state: "as_is" }];

  it("names the drive when a scan fails on a drive that is still here", () => {
    expect(photosStatusNotice({ lastError: SCAN_ERROR, drives: DRIVES })).toEqual({
      driveLabel: "Family photos",
    });
    expect(photosStatusNotice({
      lastError: "Luna couldn't finish reading the drive 'Family photos'. Open the drive's actions in Files and select Rescan.",
      drives: DRIVES,
    })).toEqual({ driveLabel: "Family photos" });
  });

  it("stays quiet while photos are indexing, uploading or reading for search", () => {
    expect(photosStatusNotice({ lastError: SCAN_ERROR, busy: true, drives: DRIVES })).toBeNull();
    expect(photosStatusNotice({ lastError: SCAN_ERROR, reading: true, drives: DRIVES })).toBeNull();
  });

  it("stays quiet for an unplugged, ejected, removed or unnamed drive", () => {
    expect(photosStatusNotice({
      lastError: SCAN_ERROR,
      drives: [{ label: "Family photos", state: "missing" }],
    })).toBeNull();
    expect(photosStatusNotice({
      lastError: SCAN_ERROR,
      drives: [{ label: "Family photos", state: "ejected" }],
    })).toBeNull();
    expect(photosStatusNotice({ lastError: SCAN_ERROR, drives: [] })).toBeNull();
    expect(photosStatusNotice({
      lastError: "Luna couldn't finish reading this drive. Open the drive's actions in Files and select Rescan, or unplug the drive and plug it in again.",
      drives: DRIVES,
    })).toBeNull();
  });

  it("passes through other status errors when nothing is indexing", () => {
    expect(photosStatusNotice({ lastError: "Photo search is paused after errors.", drives: DRIVES })).toEqual({
      driveLabel: null,
    });
    expect(photosStatusNotice({ lastError: null, drives: DRIVES })).toBeNull();
  });
});

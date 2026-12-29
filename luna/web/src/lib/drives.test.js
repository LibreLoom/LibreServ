import { afterEach, describe, expect, it, vi } from "vitest";
import { MOCK_UNKNOWN_PSSD_NAME } from "./devMockDrives.js";
import {
  BUSY_DRIVE_MESSAGE,
  isBusyDriveError,
  isEncryptedDrive,
  isLocked,
  isPresentDrive,
  isUnopenable,
  isWaitingForPassword,
  isWritableDrive,
  notAddedDrives,
  releaseInspectedDrive,
} from "./drives.js";

afterEach(() => vi.unstubAllGlobals());

describe("drive state predicates", () => {
  it("treats missing, ejected and failed drives as absent", () => {
    for (const state of ["missing", "ejected", "failed"]) {
      expect(isPresentDrive({ state })).toBe(false);
      expect(isWritableDrive({ state })).toBe(false);
    }
    expect(isPresentDrive({ state: "ready" })).toBe(true);
  });

  it("treats read-only drives as present but not writable", () => {
    expect(isPresentDrive({ state: "readonly" })).toBe(true);
    expect(isWritableDrive({ state: "readonly" })).toBe(false);
    expect(isWritableDrive({ state: "ready" })).toBe(true);
  });
});

describe("locked drives", () => {
  const locked = { state: "as_is", mounted: false, encrypted: true, locked: true };

  it("is locked only when protected and closed", () => {
    expect(isLocked(locked)).toBe(true);
    expect(isLocked({ ...locked, locked: false })).toBe(false);
    expect(isLocked({ locked: true })).toBe(false);
  });

  it("is not a drive Luna can't open, even though its mount is gone on purpose", () => {
    expect(isUnopenable(locked)).toBe(false);
    expect(isUnopenable({ state: "as_is", mounted: false })).toBe(true);
  });

  it("asks for a password only while the drive is plugged in and not being erased", () => {
    expect(isWaitingForPassword(locked)).toBe(true);
    expect(isWaitingForPassword({ ...locked, state: "missing" })).toBe(false);
    expect(isWaitingForPassword({ ...locked, state: "ejected" })).toBe(false);
    expect(isWaitingForPassword({ ...locked, formatting: true })).toBe(false);
  });
});

describe("encrypted drives", () => {
  it("knows a LUKS drive from its flag or its file system", () => {
    expect(isEncryptedDrive({ encrypted: true })).toBe(true);
    expect(isEncryptedDrive({ fs_type: "crypto_LUKS" })).toBe(true);
    expect(isEncryptedDrive({ fs_type: "crypto_luks" })).toBe(true);
    expect(isEncryptedDrive({ encrypted: false, fs_type: "exfat" })).toBe(false);
    expect(isEncryptedDrive({})).toBe(false);
  });
});

describe("notAddedDrives", () => {
  it("drops detected devices that already belong to an added drive, encrypted or not", () => {
    const added = [{ device: "sda" }, { device: "" }];
    const detected = [
      { name: "sda", encrypted: true, fs_type: "crypto_LUKS" },
      { name: "sdb", encrypted: true, fs_type: "crypto_LUKS" },
    ];
    expect(notAddedDrives(detected, added)).toEqual([
      { name: "sdb", encrypted: true, fs_type: "crypto_LUKS" },
    ]);
  });

  it("keeps every detected drive when none is added yet", () => {
    const detected = [{ name: "sdb" }, { name: "sdc" }];
    expect(notAddedDrives(detected, [])).toEqual(detected);
  });

  it("shows a new drive that reuses an unplugged drive's device name", () => {
    const added = [{ device: "sdb", state: "missing" }];
    const detected = [{ name: "sdb", model: "New stick" }];
    expect(notAddedDrives(detected, added)).toEqual(detected);
  });

  it("still suppresses an ejected drive that is plugged in", () => {
    const added = [{ device: "sdb", state: "ejected" }];
    expect(notAddedDrives([{ name: "sdb" }], added)).toEqual([]);
  });
});

describe("isBusyDriveError", () => {
  it("recognizes a busy drive, including lunad's catch-all error", () => {
    expect(isBusyDriveError({ status: 409, code: "drive_busy", message: "Busy" })).toBe(true);
    expect(isBusyDriveError({
      status: 500,
      message: "Luna couldn't use this drive. Make sure it is plugged in, or unplug it and plug it in again.",
    })).toBe(true);
    expect(BUSY_DRIVE_MESSAGE).not.toMatch(/unplug/i);
  });

  it("leaves real unplugged and other errors alone", () => {
    expect(isBusyDriveError({ status: 404, code: "unknown_drive", message: "Luna doesn't know this drive." })).toBe(false);
    expect(isBusyDriveError({ status: 423, code: "drive_locked", message: "This drive is locked. Enter its password to open its files." })).toBe(false);
    expect(isBusyDriveError({ status: 500, message: "Luna couldn't open this folder. Try again." })).toBe(false);
    expect(isBusyDriveError(null)).toBe(false);
  });
});

describe("releaseInspectedDrive", () => {
  it("posts to the release route for the device", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await releaseInspectedDrive({ name: "sdb1" });
    const [url, init] = /** @type {any} */ (fetchMock.mock.calls[0]);
    expect(String(url)).toContain("/api/v1/drives/sdb1/release");
    expect(init.method).toBe("POST");
  });

  it("does nothing without a drive or for the demo drive", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await releaseInspectedDrive(null);
    await releaseInspectedDrive({ name: MOCK_UNKNOWN_PSSD_NAME });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lets a failure through instead of hiding it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "nope" }), { status: 500 })));
    await expect(releaseInspectedDrive({ name: "sdb1" })).rejects.toThrow();
  });
});

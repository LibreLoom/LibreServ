import { describe, expect, it } from "vitest";
import { buildBackupItems, buildPhraseItem, visibleBackupRows } from "./needsYouBackups.js";

const MISSING = "The folder or drive that this backup copies isn't available right now.";
const FALLBACK = "The last backup didn't finish. Select Open to see why.";
const PHRASE_DETAIL = "Check that your recovery phrase still opens your offsite backups.";

/** @returns {any} */
function drive(overrides = {}) {
  return {
    id: "d1",
    kind: "drive",
    private: false,
    source_drive: "s1",
    source_name: "Photos",
    source_path: "Photos",
    destination: "Backup drive",
    target_drive: "t1",
    target_drive_name: "Backup drive",
    state: "ok",
    status: "active",
    last_ok_at: 0,
    last_error: "",
    hard: false,
    created_by: "admin",
    ...overrides,
  };
}

/** @returns {any} */
function offsite(overrides = {}) {
  return drive({
    id: "c1",
    kind: "offsite",
    source_name: "Documents",
    source_path: "Documents",
    destination: "Offsite",
    target_drive: undefined,
    target_drive_name: undefined,
    last_checked_at: 0,
    check_problem: null,
    source_missing: false,
    ...overrides,
  });
}

const ADMIN = { isAdmin: true, userId: "admin" };
const MEMBER = { isAdmin: false, userId: "sam" };

describe("visibleBackupRows", () => {
  it("lets an Admin see other users' rows that are not private", () => {
    const rows = [drive({ id: "d1", created_by: "sam" }), offsite({ id: "c1", created_by: "sam" })];
    expect(visibleBackupRows(rows, ADMIN)).toEqual(rows);
  });

  it("hides a private row someone else created, even from an Admin", () => {
    const rows = [drive({ id: "d1", private: true, created_by: "sam" })];
    expect(visibleBackupRows(rows, ADMIN)).toEqual([]);
  });

  it("lets an Admin see their own private row", () => {
    const rows = [drive({ id: "d1", private: true, created_by: "admin" })];
    expect(visibleBackupRows(rows, ADMIN)).toEqual(rows);
  });

  it("shows a Member only the rows they created", () => {
    const mine = drive({ id: "d1", created_by: "sam" });
    const theirs = drive({ id: "d2", created_by: "admin" });
    expect(visibleBackupRows([mine, theirs], MEMBER)).toEqual([mine]);
  });

  it("never shows a Member a private row someone else created", () => {
    const rows = [drive({ id: "d1", private: true, created_by: "admin" })];
    expect(visibleBackupRows(rows, MEMBER)).toEqual([]);
  });

  it("shows a Member their own private row", () => {
    const rows = [drive({ id: "d1", private: true, created_by: "sam" })];
    expect(visibleBackupRows(rows, MEMBER)).toEqual(rows);
  });

  it("returns an empty list for empty or missing rows", () => {
    expect(visibleBackupRows([], ADMIN)).toEqual([]);
    expect(visibleBackupRows(undefined, ADMIN)).toEqual([]);
    expect(visibleBackupRows(null, MEMBER)).toEqual([]);
  });

  it("shows nothing when the viewer has no user id", () => {
    const rows = [drive({ created_by: undefined })];
    expect(visibleBackupRows(rows, {})).toEqual([]);
  });
});

describe("buildBackupItems", () => {
  it("says a backup that came back from a drive is paused", () => {
    const [item] = buildBackupItems({ backupRows: [drive({ status: "paused" })], ...ADMIN });
    expect(item.title).toEqual([{ name: "Photos" }, " backup is paused"]);
    expect(item.detail).toMatch(/found this backup on a drive/);
  });

  it("gives an Admin one exact item for a failing drive backup", () => {
    const row = drive({ state: "failing", last_error: "The backup drive is full." });
    expect(buildBackupItems({ backupRows: [row], ...ADMIN })).toEqual([
      {
        id: "backup:drive:d1",
        rank: 40,
        tone: "problem",
        title: [{ name: "Photos" }, " backup didn't finish"],
        detail: "The backup drive is full.",
        action: {
          label: "Open",
          ariaLabel: "Open Photos backup",
          intent: "open-backup",
          payload: row,
        },
      },
    ]);
  });

  it("uses the fallback sentence when a failing backup has no reason", () => {
    const [item] = buildBackupItems({ backupRows: [drive({ state: "failing" })], ...ADMIN });
    expect(item.title).toEqual([{ name: "Photos" }, " backup didn't finish"]);
    expect(item.detail).toEqual(["Backing up to ", { name: "Backup drive" }, " did not finish."]);
  });

  it("names the backup drive when it is full", () => {
    const [item] = buildBackupItems({
      backupRows: [drive({ state: "failing", last_error: "Drive full." })],
      ...ADMIN,
    });
    expect(item.detail).toEqual([{ name: "Backup drive" }, " (the backup drive) is full."]);
  });

  it("titles a stale drive backup as out of date, with the real age", () => {
    const now = 1_000_000 * 1000;
    const [item] = buildBackupItems({
      backupRows: [drive({ state: "stale", last_error: "", last_ok_at: 1_000_000 - 2 * 86400 })],
      ...ADMIN,
      now,
    });
    expect(item.title).toEqual([{ name: "Photos" }, " backup is out of date"]);
    expect(item.detail).toBe("Last backed up 2 days ago.");
  });

  it("titles an offsite backup whose original is missing, with the missing-source detail", () => {
    const [item] = buildBackupItems({
      backupRows: [offsite({ source_missing: true, state: "ok", status: "active" })],
      ...ADMIN,
    });
    expect(item.id).toBe("backup:offsite:c1");
    expect(item.title).toEqual([{ name: "Documents" }, " backup can't find its original"]);
    expect(item.detail).toBe(MISSING);
  });

  it("uses the check problem as the detail when an offsite backup has only a check problem", () => {
    const [item] = buildBackupItems({
      backupRows: [offsite({ check_problem: "Offsite copy could not be read." })],
      ...ADMIN,
    });
    expect(item.title).toEqual([{ name: "Documents" }, " backup needs attention"]);
    expect(item.detail).toBe("Offsite copy could not be read.");
  });

  it("ports the card case: a failing offsite backup shows its reason", () => {
    const [item] = buildBackupItems({
      backupRows: [offsite({ state: "failing", last_error: "Offsite upload failed." })],
      ...ADMIN,
    });
    expect(item.title).toEqual([{ name: "Documents" }, " backup didn't finish"]);
    expect(item.detail).toBe("Offsite upload failed.");
  });

  it("prefers the reason text over the missing-source detail", () => {
    const [item] = buildBackupItems({
      backupRows: [offsite({ source_missing: true, last_error: "Gone.", state: "failing" })],
      ...ADMIN,
    });
    expect(item.detail).toBe("Gone.");
  });

  it("does not count a stopped backup, even when it is failing", () => {
    const rows = [drive({ status: "stopped", state: "failing", last_error: "old" })];
    expect(buildBackupItems({ backupRows: rows, ...ADMIN })).toEqual([]);
  });

  it("does not count a backup whose original was deleted", () => {
    const rows = [
      drive({ status: "source_gone", state: "failing", last_error: "old" }),
      offsite({ status: "source_gone", state: "failing", source_missing: true }),
    ];
    expect(buildBackupItems({ backupRows: rows, ...ADMIN })).toEqual([]);
  });

  it("produces nothing for healthy rows", () => {
    const rows = [drive(), offsite({ last_checked_at: 0 })];
    expect(buildBackupItems({ backupRows: rows, ...ADMIN })).toEqual([]);
  });

  it("returns an empty list for empty or missing rows", () => {
    expect(buildBackupItems({ backupRows: [], ...ADMIN })).toEqual([]);
    expect(buildBackupItems({ backupRows: undefined, ...ADMIN })).toEqual([]);
    expect(buildBackupItems({})).toEqual([]);
  });

  it("lets an Admin see another user's failing backup that is not private", () => {
    const [item] = buildBackupItems({
      backupRows: [drive({ id: "d9", state: "failing", created_by: "sam" })],
      ...ADMIN,
    });
    expect(item.id).toBe("backup:drive:d9");
  });

  it("never shows a private backup created by someone else, to an Admin or a Member", () => {
    const createdBySam = [drive({ state: "failing", private: true, created_by: "sam" })];
    const createdByAdmin = [drive({ state: "failing", private: true, created_by: "admin" })];
    expect(buildBackupItems({ backupRows: createdBySam, ...ADMIN })).toEqual([]);
    expect(buildBackupItems({ backupRows: createdByAdmin, ...MEMBER })).toEqual([]);
  });

  it("gives a Member only their own failing backups", () => {
    const rows = [
      drive({ id: "mine", state: "failing", created_by: "sam" }),
      drive({ id: "theirs", state: "failing", created_by: "admin" }),
    ];
    const items = buildBackupItems({ backupRows: rows, ...MEMBER });
    expect(items.map((item) => item.id)).toEqual(["backup:drive:mine"]);
  });

  it("returns items sorted by id", () => {
    const rows = [
      drive({ id: "b2", state: "failing" }),
      offsite({ id: "c1", state: "failing" }),
      drive({ id: "a1", state: "stale" }),
    ];
    const items = buildBackupItems({ backupRows: rows, ...ADMIN });
    expect(items.map((item) => item.id)).toEqual(["backup:offsite:c1", "backup:drive:a1", "backup:drive:b2"]);
  });
});

describe("buildPhraseItem", () => {
  it("returns the reminder for an Admin when a check is due and an offsite backup is visible", () => {
    expect(buildPhraseItem({ backupRows: [offsite()], phrase: { check_due: true }, ...ADMIN })).toEqual({
      id: "phrase-check",
      rank: 90,
      tone: "info",
      title: ["Check your recovery phrase"],
      detail: PHRASE_DETAIL,
      action: { label: "Check now", intent: "check-phrase" },
    });
  });

  it("returns null when the check is not due", () => {
    const rows = [offsite()];
    expect(buildPhraseItem({ backupRows: rows, phrase: { check_due: false }, ...ADMIN })).toBeNull();
    expect(buildPhraseItem({ backupRows: rows, phrase: {}, ...ADMIN })).toBeNull();
  });

  it("returns null when there is no phrase status", () => {
    const rows = [offsite()];
    expect(buildPhraseItem({ backupRows: rows, phrase: null, ...ADMIN })).toBeNull();
    expect(buildPhraseItem({ backupRows: rows, phrase: undefined, ...ADMIN })).toBeNull();
    expect(buildPhraseItem({ backupRows: rows, ...ADMIN })).toBeNull();
  });

  it("returns null when there are only drive backups", () => {
    expect(buildPhraseItem({ backupRows: [drive()], phrase: { check_due: true }, ...ADMIN })).toBeNull();
  });

  it("returns null when the only offsite backup is someone else's private row", () => {
    const rows = [offsite({ private: true, created_by: "sam" })];
    expect(buildPhraseItem({ backupRows: rows, phrase: { check_due: true }, ...ADMIN })).toBeNull();
  });

  it("returns null for a Member when the only offsite backup belongs to someone else", () => {
    const rows = [offsite({ created_by: "admin" })];
    expect(buildPhraseItem({ backupRows: rows, phrase: { check_due: true }, ...MEMBER })).toBeNull();
  });

  it("returns the reminder for a Member who owns an offsite backup", () => {
    const rows = [offsite({ created_by: "sam" })];
    const item = buildPhraseItem({ backupRows: rows, phrase: { check_due: true }, ...MEMBER });
    expect(item?.id).toBe("phrase-check");
    expect(item?.action).toEqual({ label: "Check now", intent: "check-phrase" });
  });
});

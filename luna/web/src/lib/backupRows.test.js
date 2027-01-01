import { describe, expect, it } from "vitest";
import {
  backupHeadline,
  backupStatus,
  backupWaitingReason,
  buildBackupRows,
  connectLinkGone,
  groupByCreator,
  lastCopyLine,
  lastTestedLine,
  LINK_AGAIN_REASON,
  needsALook,
  privateGroups,
  sortByUrgency,
  withConnectLinkReason,
} from "./backupRows.js";

const NOW = Date.UTC(2026, 9, 18, 12, 0, 0);
const DAY = 86_400_000;

/** @returns {any} */
function drive(overrides = {}) {
  return {
    id: "d1",
    kind: "drive",
    source_drive: "s1",
    source_name: "Photos",
    source_path: "Photos",
    target_drive: "t1",
    target_drive_name: "Backup drive",
    state: "ok",
    status: "active",
    last_ok_at: 0,
    hard: false,
    created_by: "u1",
    ...overrides,
  };
}

/** @returns {any} */
function offsite(overrides = {}) {
  return {
    id: "c1",
    kind: "offsite",
    source_drive: "s1",
    source_name: "Documents",
    source_path: "Documents",
    state: "ok",
    status: "active",
    last_ok_at: 0,
    created_by: "u1",
    private: false,
    last_checked_at: 0,
    check_problem: null,
    source_missing: false,
    ...overrides,
  };
}

describe("buildBackupRows", () => {
  it("keeps drive rows with the target drive as destination", () => {
    const [row] = buildBackupRows([drive()]);
    expect(row.kind).toBe("drive");
    expect(row.destination).toBe("Backup drive");
    expect(row.private).toBe(false);
  });

  it("gives offsite rows the destination Offsite", () => {
    const rows = buildBackupRows([], [offsite()]);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe("offsite");
    expect(rows[0].destination).toBe("Offsite");
  });

  it("defaults both lists to empty", () => {
    expect(buildBackupRows()).toEqual([]);
    expect(buildBackupRows(undefined, undefined)).toEqual([]);
  });

  it("keeps private rows and sorts the most urgent first", () => {
    const rows = buildBackupRows(
      [drive({ id: "ok", last_ok_at: 100 }), drive({ id: "hard", hard: true, last_ok_at: 500 })],
      [offsite({ id: "priv", private: true, last_ok_at: 50 })],
    );
    expect(rows.map((r) => r.id)).toEqual(["hard", "priv", "ok"]);
    expect(rows.find((r) => r.id === "priv").private).toBe(true);
  });
});

describe("needsALook", () => {
  it("counts a disconnected-drive wait at 24 hours and keeps its waiting status", () => {
    const row = offsite({
      paused: null,
      state: "waiting",
      waiting_reason: "Connect the original drive.",
      waiting_since: (NOW - DAY) / 1000,
    });
    expect(needsALook(row, NOW - 1)).toBe(false);
    expect(needsALook(row, NOW)).toBe(true);
    expect(needsALook({ ...row, waiting_since: null }, NOW)).toBe(false);
    expect(backupStatus(row)).toEqual({ label: "Waiting", variant: "warning" });
  });

  it("flags a failing or stale active drive backup", () => {
    expect(needsALook(drive({ state: "failing" }))).toBe(true);
    expect(needsALook(drive({ state: "stale" }))).toBe(true);
    expect(needsALook(drive())).toBe(false);
  });

  it("does not flag stopped or deleted-source backups", () => {
    expect(needsALook(drive({ state: "failing", status: "stopped" }))).toBe(false);
    expect(needsALook(drive({ state: "failing", status: "source_gone" }))).toBe(false);
  });

  it("flags a backup paused after it came back from a drive", () => {
    expect(needsALook(drive({ status: "paused" }))).toBe(true);
  });

  it("shows a backup a bigger one covers as Paused, with no look needed", () => {
    const covered = drive({
      status: "paused",
      covered_by: { path: "Photos", name: "Photos" },
    });
    expect(needsALook(covered)).toBe(false);
    const status = backupStatus(covered);
    expect(status).toMatchObject({ label: "Paused", variant: "default" });
    expect(status.hint).toMatch(/included in the backup of Photos/);
    expect(backupHeadline([covered])).toBe("All backed up");
  });

  it("shows an active first upload and keeps independent check warnings", () => {
    const uploading = offsite({
      state: "in_progress",
      waiting_reason: null,
      last_error: "Your offsite storage is full.",
      source_missing: true,
    });
    expect(needsALook(uploading, NOW)).toBe(false);
    expect(backupStatus(uploading, NOW)).toEqual({ label: "First backup in progress", variant: "default" });
    expect(backupHeadline([uploading])).toBe("First backup in progress");

    const checkFailed = { ...uploading, check_problem: "The copy could not be read." };
    expect(needsALook(checkFailed, NOW)).toBe(true);
    expect(backupStatus(checkFailed, NOW)).toEqual({ label: "Check failed", variant: "warning" });
  });

  it("says First backup in progress or Backing up whenever a run is in flight", () => {
    const first = offsite({ state: "ok", running: true, first_done: false, last_ok_at: 0 });
    expect(backupStatus(first, NOW)).toEqual({ label: "First backup in progress", variant: "default" });
    expect(lastCopyLine(first, NOW)).toBe("Backing up…");
    expect(backupHeadline([first])).toBe("First backup in progress");

    const later = offsite({ state: "ok", running: true, first_done: true, last_ok_at: NOW / 1000 - 300 });
    expect(backupStatus(later, NOW)).toEqual({ label: "Backing up", variant: "default" });
    expect(lastCopyLine(later, NOW)).toBe("Last backed up 5 min ago.");
  });

  it("flags an offsite row with a check problem", () => {
    expect(needsALook(offsite({ check_problem: "The copy could not be read." }))).toBe(true);
    expect(needsALook(offsite({ check_problem: "The copy could not be read.", status: "stopped" }))).toBe(false);
  });

  it("does not flag a drive row with a check problem", () => {
    expect(needsALook(drive({ check_problem: "Something." }))).toBe(false);
  });
});

describe("backupStatus", () => {
  it("shows Backup paused when either destination holds a large deletion", () => {
    for (const backup of [offsite, drive]) {
      expect(backupStatus(backup({ source_missing: true }))).toEqual({
        label: "Backup paused",
        variant: "warning",
      });
    }
  });

  it("labels drive rows in plain words", () => {
    expect(backupStatus(drive({ last_ok_at: 1000 })).label).toBe("Backup successful");
    expect(backupStatus(drive()).label).toBe("No copy yet");
    expect(backupStatus(drive({ state: "failing" }))).toEqual({ label: "Last copy failed", variant: "error" });
    expect(backupStatus(drive({ status: "stopped" })).label).toBe("Stopped");
    expect(backupStatus(drive({ status: "source_gone" })).label).toBe("Original is gone");
  });
});

describe("sortByUrgency and lastCopyLine", () => {
  it("puts hard errors first, then the oldest good copy", () => {
    const sorted = sortByUrgency([
      { id: "y", last_ok_at: 200 },
      { id: "x", last_ok_at: 100 },
      { id: "z", last_ok_at: 300, hard: true },
    ]);
    expect(sorted.map((r) => r.id)).toEqual(["z", "x", "y"]);
  });

  it("says when there is no good copy yet", () => {
    expect(lastCopyLine(drive(), NOW)).toBe("Not backed up yet.");
    expect(lastCopyLine(offsite({ last_ok_at: NOW / 1000 - 300 }), NOW)).toBe("Last backed up 5 min ago.");
    expect(lastCopyLine(drive({ last_ok_at: NOW / 1000 - 2 * 86400 }), NOW)).toBe("Last backed up 2 days ago.");
  });
});

describe("groupByCreator and backupHeadline", () => {
  it("groups by creator and puts Someone last", () => {
    const users = [{ id: "u1", display_name: "Max" }];
    const groups = groupByCreator(
      [drive({ id: "a", created_by: "gone" }), drive({ id: "b", created_by: "u1" })],
      users,
    );
    expect(groups.map((g) => g.name)).toEqual(["Max", "Someone"]);
  });

  it("counts rows that need a look", () => {
    expect(backupHeadline([])).toBe("No backups yet");
    expect(backupHeadline([drive({ last_ok_at: 1000 })])).toBe("All backed up");
    expect(backupHeadline([drive()])).toBe("1 backup has no copy yet");
    expect(backupHeadline([drive(), drive({ id: "d2" })])).toBe("2 backups have no copy yet");
    expect(backupHeadline([drive({ state: "stale" })])).toBe("1 backup needs attention");
    expect(backupHeadline([drive({ state: "stale" }), offsite({ check_problem: "x" })])).toBe(
      "2 backups need attention",
    );
  });
});

describe("lastTestedLine", () => {
  it("is empty when no offsite backup was ever checked", () => {
    expect(lastTestedLine([drive(), drive({ id: "d2" })], NOW)).toBeNull();
    expect(lastTestedLine([offsite({ last_checked_at: undefined })], NOW)).toBeNull();
  });

  it("uses the newest offsite check when there is one", () => {
    const rows = [
      drive(),
      offsite({ last_checked_at: (NOW - 5 * DAY) / 1000 }),
      offsite({ id: "c2", last_checked_at: (NOW - 2 * DAY) / 1000 }),
    ];
    expect(lastTestedLine(rows, NOW)).toBe("Offsite backups last checked 2 days ago");
  });

  it("reads Just now as just now", () => {
    const rows = [drive(), offsite({ last_checked_at: NOW / 1000 - 10 })];
    expect(lastTestedLine(rows, NOW)).toBe("Offsite backups last checked just now");
  });
});

describe("privateGroups", () => {
  it("names a deleted owner Deleted user", () => {
    const groups = privateGroups(
      { owners: [{ owner_id: "u9", name: "Sam", deleted: true, backups: 2, needs_look: true }] },
      [],
    );
    expect(groups).toEqual([
      { ownerId: "u9", name: "Deleted user", deleted: true, backups: 2, needsLook: 1 },
    ]);
  });

  it("uses the owner name for a live owner and handles no summary", () => {
    const groups = privateGroups({ owners: [{ owner_id: "u1", name: "Max", backups: 1, needs_look: false }] }, []);
    expect(groups[0]).toMatchObject({ name: "Max", deleted: false });
    expect(privateGroups(null, [])).toEqual([]);
  });
});

describe("a Luna Connect link this Luna lost", () => {
  const NOT_SET_UP = "Connect this Luna to Luna Connect to use offsite backups.";
  const LEGACY_NOT_SET_UP = "Connect this Luna to Luna Connect in Settings -> About -> Advanced to use offsite backups.";
  const linkGone = { managed: true, device_token_set: true, connect_active: false };

  it("is only an old link when the device token is still saved and Connect is not active", () => {
    expect(connectLinkGone(linkGone)).toBe(true);
    expect(connectLinkGone({ ...linkGone, device_token_set: false })).toBe(false);
    expect(connectLinkGone({ ...linkGone, managed: false })).toBe(false);
    expect(connectLinkGone({ ...linkGone, connect_active: true })).toBe(false);
    expect(connectLinkGone(null)).toBe(false);
  });

  it("names the website instead of another device token", () => {
    const waiting = offsite({ state: "waiting", waiting_reason: LEGACY_NOT_SET_UP, last_error: LEGACY_NOT_SET_UP });
    const shown = withConnectLinkReason(waiting, linkGone);
    expect(shown.waiting_reason).toBe(LINK_AGAIN_REASON);
    expect(shown.last_error).toBe(LINK_AGAIN_REASON);
    expect(backupStatus(shown)).toEqual({ label: "Waiting", variant: "warning" });
    expect(withConnectLinkReason(waiting, { ...linkGone, device_token_set: false })).toBe(waiting);
  });

  it("prints the short reason without the settings path", () => {
    expect(backupWaitingReason({ kind: "offsite", last_error: LEGACY_NOT_SET_UP })).toBe(NOT_SET_UP);
    expect(backupWaitingReason({ kind: "offsite", waiting_reason: LEGACY_NOT_SET_UP })).toBe(NOT_SET_UP);
    expect(NOT_SET_UP).not.toMatch(/Settings ->/);
  });

  it("leaves a different wait and a drive backup alone", () => {
    const other = offsite({ state: "waiting", waiting_reason: "Unlock the original drive with its password." });
    expect(withConnectLinkReason(other, linkGone)).toBe(other);
    const driveWaiting = drive({ waiting_reason: NOT_SET_UP });
    expect(withConnectLinkReason(driveWaiting, linkGone)).toBe(driveWaiting);
  });
});

describe("backups on a disconnected drive", () => {
  const waiting = () => drive({
    status: "active",
    state: "waiting",
    paused: null,
    waiting_reason: "Backup drive isn't connected.",
  });

  it("is Waiting, shows the drive reason, and follows normal wait timing", () => {
    expect(backupStatus(waiting())).toEqual({ label: "Waiting", variant: "warning" });
    expect(backupWaitingReason(waiting())).toBe("Backup drive isn't connected.");
    expect(needsALook(waiting(), NOW)).toBe(false);
    const longWait = { ...waiting(), waiting_since: (NOW - DAY) / 1000 };
    expect(needsALook(longWait, NOW)).toBe(true);
  });

  it("counts as waiting in the headline, not paused or all backed up", () => {
    expect(backupHeadline([waiting()])).toBe("1 backup is waiting");
    expect(backupHeadline([waiting(), waiting()])).toBe("2 backups are waiting");
  });
});

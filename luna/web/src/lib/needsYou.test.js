import { describe, expect, it, vi } from "vitest";
import { buildNeedsYouItems } from "./needsYou.js";
import { formatBytes } from "./formatBytes.js";

const MEMBER = { isAdmin: false, userId: "sam" };

/** Deep-freezes a value, so any write to the input throws in strict mode. */
function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/**
 * An Admin input with nothing to show. One healthy drive is listed so the
 * first-run "No drives yet" row does not appear unless a test asks for it.
 */
/** @returns {any} */
function emptyInput(overrides = {}) {
  return {
    isAdmin: true,
    userId: "admin",
    drives: [{ id: "spare", label: "Spare", state: "as_is" }],
    drivesLoading: false,
    driveSummaries: {},
    driveHealth: {},
    systemChecks: null,
    backupRows: [],
    phrase: null,
    connect: null,
    connectLink: null,
    network: null,
    detected: [],
    ...overrides,
  };
}

/**
 * @param {Record<string, any>} [overrides]
 * @returns {any}
 */
function drive(overrides = {}) {
  return { id: "d1", label: "Photos", state: "as_is", ...overrides };
}

/**
 * A drive backup row that needs a look.
 * @returns {any}
 */
function failingDriveRow(overrides = {}) {
  return {
    id: "b1",
    kind: "drive",
    private: false,
    source_drive: "s1",
    source_path: "Photos",
    source_name: "Photos",
    destination: "Backup drive",
    target_drive: "t1",
    target_drive_name: "Backup drive",
    state: "failing",
    status: "active",
    last_ok_at: 0,
    last_error: "The backup drive is full.",
    hard: false,
    created_by: "admin",
    ...overrides,
  };
}

/**
 * A healthy cloud backup, so it does not add a backup row but does show the phrase row.
 * @returns {any}
 */
function healthyCloudRow(overrides = {}) {
  return {
    id: "c1",
    kind: "cloud",
    private: false,
    source_drive: "s1",
    source_path: "Documents",
    source_name: "Documents",
    destination: "Cloud",
    state: "ok",
    status: "active",
    last_ok_at: 0,
    last_checked_at: 0,
    check_problem: null,
    source_missing: false,
    created_by: "admin",
    ...overrides,
  };
}

const healthyCheck = { status: "passed" };

/**
 * Every Admin trigger at once, each on its own drive or check, so no two rows collide.
 * @returns {any}
 */
function fullAdminInput(overrides = {}) {
  return emptyInput({
    drives: [
      drive({ id: "failed-drive", label: "Old USB", mounted: false }),
      drive({ id: "worn-drive", label: "Photos drive", state: "as_is" }),
      drive({ id: "full-drive", label: "Backup drive", state: "as_is" }),
    ],
    driveHealth: {
      "worn-drive": WEAR_HEALTH,
    },
    driveSummaries: {
      "full-drive": { mounted: true, total_bytes: 100e9, free_bytes: 5e9 },
    },
    systemChecks: {
      checks: {
        drive_d3_read_write: {
          status: "failed",
          category: "drives",
          message: "Luna can't save new files to Backup drive.",
          details: { drive_label: "Backup drive" },
        },
      },
    },
    backupRows: [failingDriveRow(), healthyCloudRow()],
    phrase: { check_due: true },
    connect: { state: "revoked", connect_error: "This Luna's Connect access was revoked." },
    network: { has_default_route: false },
    detected: [{ id: "usb-1" }],
    ...overrides,
  });
}

const ids = (items) => items.map((item) => item.id);

/** What lunad sends for the two drives in the dashboard/drive-unhealthy scenario. */
const FAILING_HEALTH = {
  available: true,
  reason: null,
  verdict: "failing",
  overall: "failed",
  temperature_c: 55,
  temperature_max_c: 60,
  temperature_max_source: "typical",
  reallocated_sectors: 120,
  pending_sectors: 0,
  uncorrectable_sectors: 0,
  signals: [
    { kind: "self_check_failed", level: "failing", value: null, limit: null },
    { kind: "reallocated_sectors", level: "failing", value: 120, limit: 100 },
    { kind: "temperature", level: "note", value: 55, limit: 60 },
  ],
};
const WEAR_HEALTH = {
  available: true,
  reason: null,
  verdict: "watch",
  overall: "passed",
  temperature_c: 48,
  temperature_max_c: 60,
  temperature_max_source: "typical",
  reallocated_sectors: 4,
  pending_sectors: 0,
  uncorrectable_sectors: 0,
  signals: [{ kind: "reallocated_sectors", level: "watch", value: 4, limit: 100 }],
};
const OK_HEALTH = { ...WEAR_HEALTH, verdict: "ok", reallocated_sectors: 0, signals: [] };

describe("drive rows (Admin)", () => {
  it("gives a drive Luna can't open an exact row that opens its card on Files", () => {
    const items = buildNeedsYouItems(emptyInput({ drives: [drive({ mounted: false })] }));
    expect(items).toStrictEqual([
      {
        id: "drive-unopenable:d1",
        rank: 15,
        tone: "problem",
        title: [{ name: "Photos" }, " can't be opened"],
        detail: "Its files and free space aren't available. Unplug it and plug it back in.",
        action: { label: "See what's wrong", href: "/files#drive-d1" },
      },
    ]);
  });

  it("gives a read-only drive that can't be opened the same row", () => {
    const items = buildNeedsYouItems(emptyInput({ drives: [drive({ state: "readonly", mounted: false })] }));
    expect(ids(items)).toEqual(["drive-unopenable:d1"]);
  });

  it("gives a failing drive a problem row that says to copy files off now", () => {
    const items = buildNeedsYouItems(
      emptyInput({ drives: [drive()], driveHealth: { d1: FAILING_HEALTH } }),
    );
    expect(items).toStrictEqual([
      {
        id: "drive-health:d1",
        rank: 12,
        tone: "problem",
        title: [{ name: "Photos" }, " is failing"],
        detail: "Its own self-check failed. Copy your files to another drive now.",
        action: { label: "See what's wrong", href: "/files#drive-d1" },
      },
    ]);
  });

  it("gives a worn drive a warning row that says to keep using it and back it up", () => {
    const items = buildNeedsYouItems(
      emptyInput({ drives: [drive()], driveHealth: { d1: WEAR_HEALTH } }),
    );
    expect(items).toStrictEqual([
      {
        id: "drive-health:d1",
        rank: 70,
        tone: "warning",
        title: [{ name: "Photos" }, " is showing wear"],
        detail: "4 blocks on its disk have worn out. Keep using it, and make sure it's backed up.",
        action: { label: "See what's wrong", href: "/files#drive-d1" },
      },
    ]);
  });

  it("never says needs attention or mentions smart", () => {
    for (const health of [FAILING_HEALTH, WEAR_HEALTH]) {
      const [item] = buildNeedsYouItems(emptyInput({ drives: [drive()], driveHealth: { d1: health } }));
      const text = JSON.stringify(item);
      expect(text).not.toMatch(/needs attention/i);
      expect(text).not.toMatch(/smart/i);
    }
  });

  it("shows nothing for a healthy drive, a missing report, or one without a hard drive report", () => {
    const notAHardDrive = { available: false, reason: "not_a_hard_drive", verdict: "unknown", signals: [] };
    const noReport = { available: false, reason: "no_report", verdict: "unknown", signals: [] };
    for (const health of [OK_HEALTH, null, undefined, notAHardDrive, noReport]) {
      const items = buildNeedsYouItems(emptyInput({ drives: [drive()], driveHealth: { d1: health } }));
      expect(items).toEqual([]);
    }
  });

  it("ignores health data for a drive that is not in the drive list", () => {
    expect(buildNeedsYouItems(emptyInput({ drives: [], driveHealth: { ghost: FAILING_HEALTH } }))).toEqual([
      expect.objectContaining({ id: "no-drives" }),
    ]);
  });

  it("gives a drive Luna can't open only its own row, even with old health data", () => {
    const items = buildNeedsYouItems(
      emptyInput({ drives: [drive({ mounted: false })], driveHealth: { d1: FAILING_HEALTH } }),
    );
    expect(ids(items)).toEqual(["drive-unopenable:d1"]);
  });

  it("gives a read-only drive that is almost full a Browse files row", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        drives: [drive({ state: "readonly" })],
        driveSummaries: { d1: { mounted: true, total_bytes: 100e9, free_bytes: 4e9 } },
      }),
    );
    expect(ids(items)).toEqual(["drive-full:d1"]);
  });

  it("gives an almost full drive an exact Browse files row with decimal sizes", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        drives: [drive()],
        driveSummaries: { d1: { mounted: true, total_bytes: 64e9, free_bytes: 4e9 } },
      }),
    );
    expect(items).toStrictEqual([
      {
        id: "drive-full:d1",
        rank: 80,
        tone: "problem",
        title: [{ name: "Photos" }, " is almost full"],
        detail: `${formatBytes(4e9)} free of ${formatBytes(64e9)}`,
        action: { label: "Browse files", href: "/files/d1" },
      },
    ]);
  });

  it("flags a drive at 9% free but not one at exactly 10% free", () => {
    const at = (free) =>
      buildNeedsYouItems(
        emptyInput({
          drives: [drive()],
          driveSummaries: { d1: { mounted: true, total_bytes: 100e9, free_bytes: free } },
        }),
      );
    expect(ids(at(10e9))).toEqual([]);
    expect(ids(at(9e9))).toEqual(["drive-full:d1"]);
    expect(at(9e9)[0].detail).toBe(`${formatBytes(9e9)} free of ${formatBytes(100e9)}`);
  });

  it("does not flag a drive with unknown free space, zero total, unmounted, or missing state", () => {
    const cases = [
      { state: "as_is", summary: { mounted: true, total_bytes: 100e9, free_bytes: null } },
      { state: "as_is", summary: { mounted: true, total_bytes: 0, free_bytes: 0 } },
      { state: "as_is", summary: { mounted: false, total_bytes: 100e9, free_bytes: 1e9 } },
      { state: "missing", summary: { mounted: true, total_bytes: 100e9, free_bytes: 1e9 } },
      { state: "as_is", summary: undefined },
    ];
    for (const { state, summary } of cases) {
      const items = buildNeedsYouItems(
        emptyInput({ drives: [drive({ state })], driveSummaries: { d1: summary } }),
      );
      expect(ids(items).filter((id) => id.startsWith("drive-full:"))).toEqual([]);
    }
  });
});

describe("system check rows (Admin)", () => {
  it("gives a failed check an exact row with the message and Open system checks", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        systemChecks: {
          checks: { clock: { status: "failed", category: "system", message: "The clock is wrong." } },
        },
      }),
    );
    expect(items).toStrictEqual([
      {
        id: "check:clock",
        rank: 20,
        tone: "problem",
        title: ["Clock"],
        detail: "The clock is wrong.",
        action: { label: "Open system checks", href: "/settings#about" },
      },
    ]);
  });

  it("gives a failure nobody can fix no row at all", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        systemChecks: {
          checks: {
            disk_space: { status: "failed", category: "system", message: "Luna's own storage is almost full." },
            database: { status: "failed", category: "system", message: "Signing in may not work." },
          },
        },
      }),
    );
    expect(items).toEqual([]);
  });

  it("shows no system row for a warning or a passed check", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        systemChecks: {
          checks: {
            clock: { status: "warning", message: "Clock is slow." },
            database: healthyCheck,
          },
        },
      }),
    );
    expect(items).toEqual([]);
  });

  it("drops a failed save test whose drive already has an unopenable row", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        drives: [drive({ id: "d1", label: "Photos", mounted: false })],
        systemChecks: {
          checks: {
            drive_d1_read_write: {
              status: "failed",
              category: "drives",
              message: "Could not save a test file.",
              details: { drive_label: "Photos" },
            },
          },
        },
      }),
    );
    expect(ids(items)).toEqual(["drive-unopenable:d1"]);
  });

  it("drops a failed save test whose drive already has a drive-health row", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        drives: [drive({ id: "d1", label: "Photos", state: "as_is" })],
        driveHealth: {
          d1: WEAR_HEALTH,
        },
        systemChecks: {
          checks: {
            drive_d1_read_write: {
              status: "failed",
              category: "drives",
              message: "Could not save a test file.",
              details: { drive_label: "Photos" },
            },
          },
        },
      }),
    );
    expect(ids(items)).toEqual(["drive-health:d1"]);
  });

  it("keeps a failed save test for a drive whose health is fine, with Open Files", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        drives: [drive({ id: "d1", label: "Photos", state: "as_is" })],
        driveHealth: { d1: { available: true, overall: "passed", reallocated_sectors: 0 } },
        systemChecks: {
          checks: {
            drive_d1_read_write: {
              status: "failed",
              category: "drives",
              message: "Could not save a test file.",
              details: { drive_label: "Photos" },
            },
          },
        },
      }),
    );
    expect(items).toStrictEqual([
      {
        id: "check:drive_d1_read_write",
        rank: 20,
        tone: "problem",
        title: ["Photos: save test"],
        detail: "Could not save a test file.",
        action: { label: "Open Files", href: "/files" },
      },
    ]);
  });

  it("keeps a failed save test for a drive that is not in the drive list", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        drives: [],
        systemChecks: {
          checks: {
            drive_d9_read_write: {
              status: "failed",
              category: "drives",
              details: { drive_label: "Spare" },
            },
          },
        },
      }),
    );
    expect(ids(items)).toEqual(["check:drive_d9_read_write", "no-drives"]);
  });

  it("drops a failed hard drive wear check, which the drive health row covers", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        drives: [drive()],
        systemChecks: {
          checks: { drive_d1_smart: { status: "failed", category: "drives", details: { drive_label: "Photos" } } },
        },
      }),
    );
    expect(ids(items)).toEqual([]);
  });

  it("drops the clock row when the no-route row already says the internet is down", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        network: { has_default_route: false },
        systemChecks: {
          checks: { clock: { status: "failed", message: "The clock is wrong." } },
        },
      }),
    );
    expect(ids(items)).toEqual(["no-route"]);
  });

  it("keeps the clock row when the route is up", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        network: { has_default_route: true },
        systemChecks: {
          checks: { clock: { status: "failed", message: "The clock is wrong." } },
        },
      }),
    );
    expect(items).toStrictEqual([
      {
        id: "check:clock",
        rank: 20,
        tone: "problem",
        title: ["Clock"],
        detail: "The clock is wrong.",
        action: { label: "Open system checks", href: "/settings#about" },
      },
    ]);
  });

  it("leaves backup-category checks to the backup rows", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        systemChecks: {
          checks: {
            cloud_backup_c1: { status: "failed", category: "backups", details: { folder: "Photos" } },
          },
        },
      }),
    );
    expect(items).toEqual([]);
  });
});

describe("Connect state, no route, new drive, and no drives (Admin)", () => {
  it("gives a Connect error an exact row with the error as detail", () => {
    const items = buildNeedsYouItems(
      emptyInput({ connect: { connect_error: "Luna Connect did not accept this device token." } }),
    );
    expect(items).toStrictEqual([
      {
        id: "device-token",
        rank: 50,
        tone: "problem",
        title: ["Luna Connect needs attention"],
        detail: "Luna Connect did not accept this device token.",
        action: { label: "Open Device token", href: "/settings#about", state: { focus: "device-token" } },
      },
    ]);
  });

  it("points a revoked Luna to the Luna Connect website, even when Connect also sends an error", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        connect: { state: "revoked", connect_error: "Luna Connect no longer accepts this Luna's connection." },
      }),
    );
    expect(items).toStrictEqual([
      {
        id: "device-token",
        rank: 50,
        tone: "problem",
        title: ["Luna Connect needs attention"],
        detail: "Luna Connect revoked this Luna, so cloud backups are paused. Reconnect it on the Luna Connect website.",
        action: { label: "Open Luna Connect", href: "https://connect.luna.libreloom.org" },
      },
    ]);
  });

  it("shows a paused cloud backups row for a managed Luna with a saved token that unlinked", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        connectLink: { managed: true, device_token_set: true, connect_active: false, state: "unbound" },
      }),
    );
    expect(items).toStrictEqual([
      {
        id: "connect-paused",
        rank: 55,
        tone: "warning",
        title: ["Luna Connect isn't accepting this Luna's connection"],
        detail: "Cloud backups are paused. Reconnect this Luna on the Luna Connect website.",
        action: { label: "Open Luna Connect", href: "https://connect.luna.libreloom.org" },
      },
    ]);
  });

  it("tells a Member an Admin handles the paused cloud backups, with no action", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        ...MEMBER,
        connectLink: { managed: true, device_token_set: true, connect_active: false, state: "revoked" },
      }),
    );
    expect(items).toStrictEqual([
      {
        id: "connect-paused",
        rank: 55,
        tone: "warning",
        title: ["Luna Connect isn't accepting this Luna's connection"],
        detail: "Cloud backups are paused. Ask an Admin to reconnect this Luna on the Luna Connect website.",
      },
    ]);
    expect(items[0].action).toBeUndefined();
  });

  it("keeps one revoked Connect row when the auth status also says those backups are paused", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        connect: { state: "revoked", connect_error: "Luna Connect no longer accepts this Luna's connection." },
        connectLink: { managed: true, device_token_set: true, connect_active: false, state: "revoked" },
      }),
    );
    expect(ids(items)).toEqual(["device-token"]);
    expect(items[0].detail).toBe(
      "Luna Connect revoked this Luna, so cloud backups are paused. Reconnect it on the Luna Connect website.",
    );
  });

  it("shows no paused row for a pairing window, a healthy link, or an unmanaged Luna", () => {
    const links = [
      { managed: true, device_token_set: true, connect_active: false, state: "pairing" },
      { managed: true, device_token_set: true, connect_active: true, state: "bound" },
      { managed: true, device_token_set: false, connect_active: false, state: "unbound" },
      { managed: false, device_token_set: true, connect_active: false, state: "unbound" },
    ];
    for (const connectLink of links) {
      expect(buildNeedsYouItems(emptyInput({ connectLink }))).toEqual([]);
    }
  });

  it("says the website relinks a cloud backup whose device token is still saved", () => {
    const notSetUp = "Connect this Luna to Luna Connect in Settings -> About -> Advanced to use cloud backups.";
    const items = buildNeedsYouItems(
      emptyInput({
        backupRows: [
          healthyCloudRow({ state: "waiting", waiting_reason: notSetUp, last_error: notSetUp, waiting_since: 1 }),
        ],
        connect: { managed: true, device_token_set: true, connect_active: false },
      }),
    );
    expect(items).toHaveLength(1);
    expect(items[0].detail).toBe("Waiting for this Luna to be linked again on the Luna Connect website.");
  });

  it("shows no token row for a blank, non-text, or missing error", () => {
    const malformed = /** @type {any[]} */ ([null, {}, { connect_error: "" }, { connect_error: "   " }, { connect_error: 42 }]);
    for (const connect of malformed) {
      expect(buildNeedsYouItems(emptyInput({ connect }))).toEqual([]);
    }
  });

  it("gives the no-route row only when the route is strictly down", () => {
    const items = buildNeedsYouItems(emptyInput({ network: { has_default_route: false } }));
    expect(items).toStrictEqual([
      {
        id: "no-route",
        rank: 60,
        tone: "problem",
        title: ["Luna can't reach the internet"],
        detail: "Check that your router or modem is online.",
        action: { label: "Open system checks", href: "/settings#about" },
      },
    ]);
  });

  it("shows no no-route row when the route state is undefined or null", () => {
    expect(buildNeedsYouItems(emptyInput({ network: { has_default_route: undefined } }))).toEqual([]);
    expect(buildNeedsYouItems(emptyInput({ network: { has_default_route: null } }))).toEqual([]);
    expect(buildNeedsYouItems(emptyInput({ network: null }))).toEqual([]);
    expect(buildNeedsYouItems(emptyInput({ network: { has_default_route: true } }))).toEqual([]);
  });

  it("gives a detected drive no row of its own: the dashboard shows it as a card", () => {
    expect(buildNeedsYouItems(emptyInput({ detected: [{ id: "usb-1" }] }))).toEqual([]);
  });

  it("hides the no-drives row while a new drive is waiting to be added", () => {
    expect(
      buildNeedsYouItems(emptyInput({ drives: [], drivesLoading: false, detected: [{ id: "usb-1" }] })),
    ).toEqual([]);
  });

  it("gives the no-drives row no action when there are no drives and loading is done", () => {
    const [item] = buildNeedsYouItems(emptyInput({ drives: [], drivesLoading: false }));
    expect(item).toStrictEqual({
      id: "no-drives",
      rank: 100,
      tone: "info",
      title: ["No drives yet"],
      detail: "Plug a USB drive into Luna to get started.",
    });
    expect(item).not.toHaveProperty("action");
  });

  it("shows no no-drives row while drives are still loading", () => {
    expect(buildNeedsYouItems(emptyInput({ drives: [], drivesLoading: true }))).toEqual([]);
  });

  it("shows no no-drives row when there is at least one drive", () => {
    expect(buildNeedsYouItems(emptyInput({ drives: [drive({ state: "ejected" })] }))).toEqual([]);
  });
});

describe("ordering", () => {
  it("sorts every Admin row by rank", () => {
    const items = buildNeedsYouItems(fullAdminInput());
    expect(items.map((item) => item.rank)).toEqual([15, 20, 40, 50, 60, 70, 80, 90]);
    expect(ids(items)).toEqual([
      "drive-unopenable:failed-drive",
      "check:drive_d3_read_write",
      "backup:drive:b1",
      "device-token",
      "no-route",
      "drive-health:worn-drive",
      "drive-full:full-drive",
      "phrase-check",
    ]);
  });

  it("puts the no-drives row last", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        drives: [],
        systemChecks: {
          checks: {
            drive_d3_read_write: {
              status: "failed",
              category: "drives",
              message: "Luna can't save new files to Backup drive.",
              details: { drive_label: "Backup drive" },
            },
          },
        },
        backupRows: [failingDriveRow(), healthyCloudRow()],
        phrase: { check_due: true },
        connect: { connect_error: "Revoked." },
        network: { has_default_route: false },
        detected: [],
      }),
    );
    expect(ids(items)).toEqual([
      "check:drive_d3_read_write",
      "backup:drive:b1",
      "device-token",
      "no-route",
      "phrase-check",
      "no-drives",
    ]);
    expect(items.at(-1).rank).toBe(100);
  });

  it("orders two rows of the same rank by id", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        drives: [
          drive({ id: "b-drive", label: "B", mounted: false }),
          drive({ id: "a-drive", label: "A", mounted: false }),
        ],
      }),
    );
    expect(ids(items)).toEqual(["drive-unopenable:a-drive", "drive-unopenable:b-drive"]);
  });
});

describe("Member view", () => {
  it("shows a Member only their own failing backup, never Admin rows", () => {
    const items = buildNeedsYouItems({
      ...fullAdminInput({
        backupRows: [
          failingDriveRow({ id: "own", created_by: "sam", last_error: "Drive unplugged." }),
          failingDriveRow({ id: "theirs", created_by: "admin" }),
          healthyCloudRow({ id: "own-cloud", created_by: "sam" }),
        ],
        phrase: null,
      }),
      ...MEMBER,
    });
    expect(ids(items)).toEqual(["backup:drive:own"]);
  });

  it("adds the phrase row to a Member's own backups when the check is due", () => {
    const items = buildNeedsYouItems({
      ...fullAdminInput({
        backupRows: [
          failingDriveRow({ id: "own", created_by: "sam" }),
          failingDriveRow({ id: "theirs", created_by: "admin" }),
          healthyCloudRow({ id: "own-cloud", created_by: "sam" }),
        ],
        phrase: { check_due: true },
      }),
      ...MEMBER,
    });
    expect(ids(items)).toEqual(["backup:drive:own", "phrase-check"]);
    expect(items[1]).toStrictEqual({
      id: "phrase-check",
      rank: 90,
      tone: "info",
      title: ["Check your recovery phrase"],
      detail: "It's been a while. Make sure your recovery phrase still opens your cloud backups.",
      action: { label: "Check now", intent: "check-phrase" },
    });
  });

  it("keeps every Admin trigger off a Member, even with an empty drive list", () => {
    const items = buildNeedsYouItems({
      ...fullAdminInput({
        drives: [],
        drivesLoading: false,
        backupRows: [
          failingDriveRow({ id: "own", created_by: "sam" }),
          failingDriveRow({ id: "theirs", created_by: "admin" }),
          healthyCloudRow({ id: "own-cloud", created_by: "sam" }),
        ],
        phrase: { check_due: true },
      }),
      ...MEMBER,
    });
    expect(ids(items)).toEqual(["backup:drive:own", "phrase-check"]);
  });

  it("gives a Member no drive, system, network, token, new drive or storage row", () => {
    const items = buildNeedsYouItems({ ...fullAdminInput({ backupRows: [] }), ...MEMBER });
    expect(items).toEqual([]);
  });

  it("gives a Member no no-drives row with an empty drive list", () => {
    expect(buildNeedsYouItems(emptyInput({ isAdmin: false, userId: "sam", drives: [] }))).toEqual([]);
  });

  it("does not show a Member's phrase row when only another person's cloud backup exists", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        isAdmin: false,
        userId: "sam",
        phrase: { check_due: true },
        backupRows: [healthyCloudRow({ created_by: "admin" })],
      }),
    );
    expect(items).toEqual([]);
  });
});

describe("backups and the phrase row (Admin and Member)", () => {
  it("shows an Admin another person's failing backup that is not private", () => {
    const items = buildNeedsYouItems(
      emptyInput({ backupRows: [failingDriveRow({ id: "b9", created_by: "sam" })] }),
    );
    expect(ids(items)).toEqual(["backup:drive:b9"]);
  });

  it("hides another person's private failing backup from an Admin", () => {
    const items = buildNeedsYouItems(
      emptyInput({ backupRows: [failingDriveRow({ id: "p1", private: true, created_by: "sam" })] }),
    );
    expect(items).toEqual([]);
  });

  it("shows an Admin their own private failing backup", () => {
    const items = buildNeedsYouItems(
      emptyInput({ backupRows: [failingDriveRow({ id: "p2", private: true, created_by: "admin" })] }),
    );
    expect(ids(items)).toEqual(["backup:drive:p2"]);
  });

  it("hides another person's private failing backup from a Member", () => {
    const items = buildNeedsYouItems(
      emptyInput({
        isAdmin: false,
        userId: "sam",
        backupRows: [failingDriveRow({ id: "p3", private: true, created_by: "admin" })],
      }),
    );
    expect(items).toEqual([]);
  });

  it("shows the phrase row only when the check is due and a visible cloud backup exists", () => {
    const withCloud = emptyInput({ phrase: { check_due: true }, backupRows: [healthyCloudRow()] });
    expect(ids(buildNeedsYouItems(withCloud))).toEqual(["phrase-check"]);

    const notDue = emptyInput({ phrase: { check_due: false }, backupRows: [healthyCloudRow()] });
    expect(buildNeedsYouItems(notDue)).toEqual([]);

    const noCloud = emptyInput({ phrase: { check_due: true }, backupRows: [failingDriveRow()] });
    expect(ids(buildNeedsYouItems(noCloud))).toEqual(["backup:drive:b1"]);

    const onlyHiddenCloud = emptyInput({
      phrase: { check_due: true },
      backupRows: [healthyCloudRow({ private: true, created_by: "sam" })],
    });
    expect(buildNeedsYouItems(onlyHiddenCloud)).toEqual([]);
  });

  it("shows no phrase row when the phrase is null", () => {
    expect(buildNeedsYouItems(emptyInput({ phrase: null, backupRows: [healthyCloudRow()] }))).toEqual([]);
  });
});

describe("empty and null input", () => {
  it("returns nothing for a Member with null or empty input", () => {
    const nulls = {
      isAdmin: false,
      userId: "sam",
      drives: [],
      drivesLoading: false,
      driveSummaries: null,
      driveHealth: null,
      systemChecks: null,
      backupRows: null,
      phrase: null,
      connect: null,
      network: null,
      detected: null,
    };
    expect(buildNeedsYouItems(nulls)).toEqual([]);
    expect(buildNeedsYouItems({ ...nulls, backupRows: [], driveSummaries: {}, driveHealth: {}, detected: [] })).toEqual([]);
  });

  it("returns nothing for an Admin with null input while drives are loading", () => {
    const nulls = {
      isAdmin: true,
      userId: "admin",
      drives: [],
      drivesLoading: true,
      driveSummaries: null,
      driveHealth: null,
      systemChecks: null,
      backupRows: null,
      phrase: null,
      connect: null,
      network: null,
      detected: null,
    };
    expect(buildNeedsYouItems(nulls)).toEqual([]);
    expect(buildNeedsYouItems({ ...nulls, systemChecks: { checks: {} }, driveHealth: {}, driveSummaries: {} })).toEqual([]);
  });

  it("tolerates a missing drive list and a missing user id", () => {
    expect(buildNeedsYouItems(/** @type {any} */ ({ isAdmin: false, backupRows: [] }))).toEqual([]);
    expect(buildNeedsYouItems(/** @type {any} */ ({ isAdmin: true, drivesLoading: true }))).toEqual([]);
  });
});

describe("purity", () => {
  it("does not change its input, even when every branch runs", () => {
    const input = deepFreeze(fullAdminInput());
    expect(() => buildNeedsYouItems(input)).not.toThrow();
    expect(ids(buildNeedsYouItems(input))).toHaveLength(8);
  });

  it("does not change a Member's input either", () => {
    const input = deepFreeze({
      ...fullAdminInput({
        backupRows: [
          failingDriveRow({ id: "own", created_by: "sam" }),
          healthyCloudRow({ id: "own-cloud", created_by: "sam" }),
        ],
        phrase: { check_due: true },
      }),
      ...MEMBER,
    });
    expect(() => buildNeedsYouItems(input)).not.toThrow();
    expect(ids(buildNeedsYouItems(input))).toEqual(["backup:drive:own", "phrase-check"]);
  });

  it("reads no clock when the caller passes now", () => {
    const now = vi.spyOn(Date, "now");
    try {
      buildNeedsYouItems({ ...fullAdminInput(), now: 1_700_000_000_000 });
      expect(now).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("gives the same rows for the same input", () => {
    expect(buildNeedsYouItems(fullAdminInput())).toStrictEqual(buildNeedsYouItems(fullAdminInput()));
  });

  describe("locked drives", () => {
    const locked = (id, label) => drive({ id, label, mounted: false, encrypted: true, locked: true });
    const paused = { id: "b1", kind: "drive", status: "active", state: "failing", paused: "locked", locked_drive_names: ["Photos"], source_name: "Photos", created_by: "admin", private: false, last_ok_at: 1 };

    it("says one locked drive by name and links an Admin to its card", () => {
      const items = buildNeedsYouItems(emptyInput({ drives: [locked("d1", "Photos")] }));
      const row = items.find((i) => i.id === "drives-locked");
      expect(row.title).toEqual([{ name: "Photos" }, " is locked."]);
      expect(row.action.href).toBe("/files#drive-d1");
    });

    it("counts several, and says backups are paused only when one really is", () => {
      const drives = [locked("d1", "Photos"), locked("d2", "Backup")];
      const without = buildNeedsYouItems(emptyInput({ drives })).find((i) => i.id === "drives-locked");
      expect(without.title).toEqual(["2 drives are locked."]);
      const withPaused = buildNeedsYouItems(emptyInput({ drives, backupRows: [paused] }));
      expect(withPaused.find((i) => i.id === "drives-locked").title).toEqual(["2 drives are locked, so backups are paused."]);
      // The paused backup is explained by that row, not repeated as a failure.
      expect(withPaused.some((i) => i.id.startsWith("backup:"))).toBe(false);
    });

    it("shows a Member the row and sends them to the drive, where the prompt is", () => {
      const items = buildNeedsYouItems({ ...emptyInput({ drives: [locked("d1", "Photos")] }), ...MEMBER });
      expect(items.find((i) => i.id === "drives-locked").action.href).toBe("/files/d1");
    });

    it("is not reported as a drive Luna can't open", () => {
      const items = buildNeedsYouItems(emptyInput({ drives: [locked("d1", "Photos")] }));
      expect(items.some((i) => i.id.startsWith("drive-unopenable"))).toBe(false);
    });
  });
});

import { describeDriveHealth } from "./driveHealth.js";
import { isUnopenable } from "./drives.js";
import { formatBytes } from "./formatBytes.js";
import { DEVICE_TOKEN_HREF, DEVICE_TOKEN_STATE } from "./deviceTokenLink.js";
import { withConnectLinkReason } from "./backupRows.js";
import { buildBackupItems, buildPhraseItem, visibleBackupRows } from "./needsYouBackups.js";
import { isPausedByLock, lockedDrives, lockedDrivesTitle } from "./driveCrypt.js";
import { buildSystemCheckItems } from "./needsYouChecks.js";

/**
 * @typedef {{
 *   id: string,
 *   rank: number,
 *   tone: "problem" | "warning" | "info",
 *   title: Array<string | { name: string }>,
 *   detail?: string | Array<string | { name: string }>,
 *   action?: { label: string, ariaLabel?: string, href?: string, state?: any, intent?: "open-backup" | "check-phrase", payload?: any },
 * }} NeedsYouItem
 */

/**
 * @typedef {{
 *   isAdmin: boolean,
 *   userId: string,
 *   drives: Array<{ id: string, label: string, state: string, mounted?: boolean }>,
 *   drivesLoading: boolean,
 *   driveSummaries: Record<string, { mounted?: boolean, total_bytes?: number | null, free_bytes?: number | null } | undefined>,
 *   driveHealth: Record<string, object | null | undefined>,
 *   systemChecks: { checks?: Record<string, any> } | null,
 *   backupRows: import("./backupRows.js").BackupRow[],
 *   phrase: { check_due?: boolean } | null,
 *   connect: { connect_error?: string, state?: string } | null,
 *   connectLink?: { managed?: boolean, device_token_set?: boolean, connect_active?: boolean, state?: string } | null,
 *   network: { has_default_route?: boolean } | null,
 *   detected: any[],
 *   now?: number,
 * }} NeedsYouInput
 */

/** A drive below this share of free space is flagged as almost full. */
const ALMOST_FULL_RATIO = 0.1;

/** The website is the only place a lunad bound to Connect can be relinked or removed. */
const LUNA_CONNECT_URL = "https://connect.luna.libreloom.org";

/**
 * Every "Needs you" row for this viewer, most urgent first (lower rank first, ties by id).
 * Admins see drive, system, network, token and storage rows. Everyone sees
 * the backup rows they may open and the recovery phrase reminder.
 *
 * Pure: it reads only its input and never fetches. It reads the clock only when `now` is not given.
 *
 * @param {NeedsYouInput} input
 * @returns {NeedsYouItem[]}
 */
export function buildNeedsYouItems(input) {
  const isAdmin = !!input?.isAdmin;
  const userId = input?.userId ?? "";
  // After a remote unbind, a cloud backup still holding its device token waits on the website,
  // not on another token, so the row says the step that actually relinks it.
  const backupRows = (input?.backupRows ?? []).map((row) => withConnectLinkReason(row, input?.connect));

  /** @type {NeedsYouItem[]} */
  const items = [];
  if (isAdmin) items.push(...buildAdminItems(input));

  // A device-token row already explains a revoked or rejected Connect link, so the paused
  // backup row would repeat it. An unlinked Luna with a saved token has no other row.
  const pausedItem = connectPausedItem(input);
  if (pausedItem && !items.some((item) => item.id === "device-token")) items.push(pausedItem);

  // Everyone who can see a drive can unlock it, so everyone is told it is locked.
  const lockedItem = buildLockedItem({ drives: input?.drives, backupRows, isAdmin, userId });
  if (lockedItem) items.push(lockedItem);

  items.push(...buildBackupItems({ backupRows, isAdmin, userId, now: input?.now }));
  const phraseItem = buildPhraseItem({ backupRows, phrase: input?.phrase ?? null, isAdmin, userId });
  if (phraseItem) items.push(phraseItem);

  return items.sort(byRankThenId);
}

/**
 * True when this Luna was provisioned to Luna Connect and no longer links, with its device
 * token still saved. A pairing, a healthy link or a failed status read never matches.
 * @param {NeedsYouInput["connectLink"]} link
 */
function connectPaused(link) {
  return Boolean(link)
    && link.managed === true
    && link.device_token_set === true
    && link.connect_active === false
    && (link.state === "unbound" || link.state === "revoked");
}

/**
 * Cloud backups are paused while a managed Luna with a device token is unlinked. An Admin can
 * relink or remove it on the website; a Member can only be told an Admin handles it.
 * @param {NeedsYouInput} input
 * @returns {NeedsYouItem | null}
 */
function connectPausedItem(input) {
  if (!connectPaused(input?.connectLink)) return null;
  const isAdmin = !!input?.isAdmin;
  return {
    id: "connect-paused",
    rank: 55,
    tone: "warning",
    title: ["Luna Connect isn't accepting this Luna's connection"],
    detail: isAdmin
      ? "Cloud backups are paused. Reconnect this Luna on the Luna Connect website."
      : "Cloud backups are paused. Ask an Admin to reconnect this Luna on the Luna Connect website.",
    ...(isAdmin ? { action: { label: "Open Luna Connect", href: LUNA_CONNECT_URL } } : {}),
  };
}

/**
 * One row for every locked drive the viewer can see. It says backups are paused
 * only when a backup the viewer can see really is waiting on a locked drive.
 * An Admin goes to the drive's card, which has the password prompt and the
 * protection sheet; a Member goes to the drive, which asks for the password.
 * @param {{ drives?: Array<{ id: string, label: string, state?: string, encrypted?: boolean, locked?: boolean, formatting?: boolean }>, backupRows?: import("./backupRows.js").BackupRow[], isAdmin: boolean, userId: string }} input
 * @returns {NeedsYouItem | null}
 */
function buildLockedItem({ drives, backupRows, isAdmin, userId }) {
  const locked = lockedDrives(drives);
  if (locked.length === 0) return null;
  const paused = visibleBackupRows(backupRows, { isAdmin, userId }).some(isPausedByLock);
  const names = locked.flatMap((d, i) => (i === 0 ? [{ name: d.label }] : [", ", { name: d.label }]));
  const href = isAdmin
    ? (locked.length === 1 ? `/files#drive-${locked[0].id}` : "/files")
    : (locked.length === 1 ? `/files/${locked[0].id}` : "/files");
  return {
    id: "drives-locked",
    rank: 20,
    tone: "warning",
    title: lockedDrivesTitle(locked, paused),
    detail: locked.length > 1 ? ["Locked: ", ...names] : "Enter its password to open its files.",
    action: { label: locked.length === 1 ? "Unlock" : "Unlock them", href },
  };
}

/**
 * Rows only an Admin sees. Coverage flags are set only when the row they describe is made,
 * so a row that is not shown never hides another check.
 * @param {NeedsYouInput} input
 * @returns {NeedsYouItem[]}
 */
function buildAdminItems(input) {
  const drives = Array.isArray(input.drives) ? input.drives : [];
  const driveSummaries = input.driveSummaries ?? {};
  const driveHealth = input.driveHealth ?? {};

  /** @type {NeedsYouItem[]} */
  const items = [];
  /** @type {string[]} */
  const coveredDriveLabels = [];

  for (const drive of drives) {
    if (!drive) continue;

    if (isUnopenable(drive)) {
      items.push(driveUnopenableItem(drive));
      coveredDriveLabels.push(drive.label);
      continue;
    }

    const health = driveHealth[drive.id];
    if (health != null) {
      const copy = describeDriveHealth(/** @type {any} */ (health));
      if (copy?.needsYou) {
        items.push(driveHealthItem(drive, copy.needsYou));
        coveredDriveLabels.push(drive.label);
      }
    }

    const summary = driveSummaries[drive.id];
    if (isAlmostFull(drive, summary)) items.push(driveFullItem(drive, summary));
  }

  // A revoked Luna always carries the credential-rejected error; the website is where it is fixed.
  const revoked = input.connect?.state === "revoked";
  const connectError = revoked
    ? "Luna Connect revoked this Luna, so cloud backups are paused. Reconnect it on the Luna Connect website."
    : input.connect?.connect_error || "";
  const connectShown = typeof connectError === "string" && connectError.trim() !== "";
  if (connectShown) items.push(deviceTokenItem(connectError, revoked));

  const noRouteShown = input.network?.has_default_route === false;
  if (noRouteShown) items.push(noRouteItem());

  items.push(
    ...buildSystemCheckItems({
      systemChecks: input.systemChecks ?? null,
      coveredDriveLabels,
      noRouteShown,
    }),
  );

  // A drive Luna just found gets its own card on the dashboard, so "No drives yet" would contradict it.
  const driveWaiting = Array.isArray(input.detected) && input.detected.length > 0;
  if (!input.drivesLoading && drives.length === 0 && !driveWaiting) items.push(noDrivesItem());

  return items;
}

/** Where a drive's problem is explained: its card on the Files page. */
const whatsWrongAction = (/** @type {{ id: string }} */ drive) => ({
  label: "See what's wrong",
  href: `/files#drive-${drive.id}`,
});

/** @param {{ id: string, label: string }} drive
 * @returns {NeedsYouItem}
 */
function driveUnopenableItem(drive) {
  return {
    id: `drive-unopenable:${drive.id}`,
    rank: 15,
    tone: "problem",
    title: [{ name: drive.label }, " can't be opened"],
    detail: "Its files and free space aren't available. Unplug it and plug it back in.",
    action: whatsWrongAction(drive),
  };
}

/**
 * @param {{ id: string, label: string }} drive
 * @param {{ tone: "problem" | "warning", rank: number, title: string, detail: string }} needsYou
 * @returns {NeedsYouItem}
 */
function driveHealthItem(drive, needsYou) {
  return {
    id: `drive-health:${drive.id}`,
    rank: needsYou.rank,
    tone: needsYou.tone,
    title: [{ name: drive.label }, needsYou.title],
    detail: needsYou.detail,
    action: whatsWrongAction(drive),
  };
}

/**
 * Only drives Luna can browse (as is or read-only) with a known, mounted size.
 * @param {{ state: string }} drive
 * @param {{ mounted?: boolean, total_bytes?: number | null, free_bytes?: number | null } | undefined} summary
 */
function isAlmostFull(drive, summary) {
  if (drive.state !== "as_is" && drive.state !== "readonly") return false;
  if (!summary?.mounted) return false;
  if (!(Number(summary.total_bytes) > 0)) return false;
  if (summary.free_bytes == null) return false;
  return Number(summary.free_bytes) / Number(summary.total_bytes) < ALMOST_FULL_RATIO;
}

/**
 * @param {{ id: string, label: string }} drive
 * @param {{ total_bytes?: number | null, free_bytes?: number | null }} summary
 * @returns {NeedsYouItem}
 */
function driveFullItem(drive, summary) {
  return {
    id: `drive-full:${drive.id}`,
    rank: 80,
    tone: "problem",
    title: [{ name: drive.label }, " is almost full"],
    detail: `${formatBytes(Number(summary.free_bytes))} free of ${formatBytes(Number(summary.total_bytes))}`,
    action: { label: "Browse files", href: `/files/${drive.id}` },
  };
}

/**
 * One Connect row. A revoked Luna is relinked on the website, so its button goes there;
 * any other Connect error is about the device token, which lives in Settings.
 * @param {string} error
 * @param {boolean} [revoked]
 * @returns {NeedsYouItem}
 */
function deviceTokenItem(error, revoked = false) {
  return {
    id: "device-token",
    rank: 50,
    tone: "problem",
    title: ["Luna Connect needs attention"],
    detail: error,
    action: revoked
      ? { label: "Open Luna Connect", href: LUNA_CONNECT_URL }
      : { label: "Open Device token", href: DEVICE_TOKEN_HREF, state: DEVICE_TOKEN_STATE },
  };
}

/** @returns {NeedsYouItem} */
function noRouteItem() {
  return {
    id: "no-route",
    rank: 60,
    tone: "problem",
    title: ["Luna can't reach the internet"],
    detail: "Check that your router or modem is online.",
    action: { label: "Open system checks", href: "/settings#about", state: { openSystemChecks: true } },
  };
}

/** @returns {NeedsYouItem} */
function noDrivesItem() {
  return {
    id: "no-drives",
    rank: 100,
    tone: "info",
    title: ["No drives yet"],
    detail: "Plug a USB drive into Luna to get started.",
  };
}

/**
 * Lower rank first; equal ranks by id, compared by code unit so the order does not depend on locale.
 * @param {NeedsYouItem} a
 * @param {NeedsYouItem} b
 */
function byRankThenId(a, b) {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

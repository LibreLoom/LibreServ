// Encrypted drives: state, physical unlock, lock, and change password. Copies
// crates/lunad/src/api/drive_crypt.rs (and drives/crypt/vault.rs): who may do what,
// the status codes and codes, the messages, and the rate limit on wrong passwords.
//
// A closed LUKS container is a PHYSICAL fact about a stick, not a property of the
// registered drive row. Registered rows carry `encrypted` and never `locked`;
// a closed encrypted row is simply disconnected (`state: "missing"`, `mounted:
// false`, `mount_point: ""`). The closed stick itself appears on `/drives/detected`
// as `encrypted: true, locked: true`, and only the Admin-only physical unlock
// routes (`POST /api/v1/drives/{name}/unlock` and `.../unlock-and-add`) open it.
//
// What a scenario can set on a drive row (all optional):
//   password    the password that opens it (default PASSWORD below)
//   lockBusy    something has files open from it, so locking is refused
//   mountBroken encrypted and open in the database, but no verified mount ("disconnected")
//   mock, missingTool  why a plain drive can't be protected (drive_crypt::protect_blocker)
// and on a physical closed stick in world.detected:
//   encrypted: true, locked: true, fs_type: "crypto_LUKS"
//   password       the password that opens it (default PASSWORD)
//   marker_id      the drive id inside the container (volume_label is its inner label);
//                  legacy seeds may spell it drive_id
//   volume_label   the name a new drive is added under
//   no_marker      a foreign LUKS container with no Luna identity inside it
import { fail, get, post } from "../engine.js";
import { hasDriveAccess, isAdmin, requireAdmin } from "../policy.js";
import { nextId, summary } from "../world.js";
import { nowS } from "../fsmodel.js";
import { activeRun, MOCK_PROTECT_REASON, missingToolReason } from "./format.js";

export const PASSWORD = "correct-horse-1";
const WRONG = "That password didn't work.";
const WRONG_LOCKED_OUT = "That password didn't work. Too many wrong tries, so wait a few minutes before trying again.";
const TOO_MANY = "Too many wrong tries. Wait a few minutes, then try again.";
const NO_MARKER = "This encrypted drive doesn't have a Luna identity inside it. Erase it to set it up here.";
/** drives/mod.rs ENCRYPTED_MESSAGE. */
export const ENCRYPTED_MESSAGE = "This drive is encrypted and locked. Unlock it with its password to add it.";
const MAX_FAILURES = 5;
const GB = 1_000_000_000;

const driveOf = (world, id) => {
  const d = world.drives.find((x) => x.id === id);
  if (!d) throw fail(404, "Luna doesn't know this drive.", "unknown_drive");
  return d;
};
const passwordOf = (d) => d.password ?? PASSWORD;
const present = (d) => d.state !== "missing" && d.state !== "ejected";
const mountPointOf = (d) => `/mnt/${d.id}`;
const setMounted = (world, d, mounted) => {
  d.mounted = mounted;
  if (world.summaries?.[d.id]) world.summaries[d.id].mounted = mounted;
};

/** A detected stick holding a closed LUKS container: the physical fact. */
const detectedEncrypted = (d) => Boolean(d?.encrypted) || String(d?.fs_type ?? "").toLowerCase() === "crypto_luks";
/** `/drives/detected` `locked`: true iff the physical LUKS container is closed. */
export const detectedLocked = (d) => (detectedEncrypted(d) ? d?.locked !== false : Boolean(d?.locked));
const markerIdOf = (d) => d?.marker_id ?? d?.drive_id ?? null;

function authorize(world, user, id) {
  if (!hasDriveAccess(world, user, id)) throw fail(403, "You don't have access to this drive.");
}

/** drive_crypt::protect_blocker: a folder mock drive or a Luna missing cryptsetup tools. */
export function protectBlocker(d) {
  if (d.mock) return MOCK_PROTECT_REASON;
  if (d.missingTool) return missingToolReason(typeof d.missingTool === "string" ? d.missingTool : "cryptsetup");
  return null;
}

/** UnlockGuard: five wrong tries lock one person out of one drive, doubling from a minute. */
const guard = (world) => (world.unlockTries ??= {});
function checkNotLockedOut(world, user, key) {
  if ((guard(world)[`${user.id}:${key}`]?.until ?? 0) > nowS()) throw fail(429, TOO_MANY, "too_many_tries");
}
function wrongPassword(world, user, key) {
  const slot = (guard(world)[`${user.id}:${key}`] ??= { count: 0, until: 0 });
  slot.count += 1;
  const lockedOut = slot.count >= MAX_FAILURES;
  if (lockedOut) slot.until = nowS() + 60 * 2 ** Math.min(slot.count - MAX_FAILURES, 10);
  return fail(401, lockedOut ? WRONG_LOCKED_OUT : WRONG, "wrong_password", { locked_out: lockedOut });
}
const clearTries = (world, user, key) => { delete guard(world)[`${user.id}:${key}`]; };

/** drive_crypt::ready: connected, encrypted, and not being erased. */
function ready(world, d) {
  if (!present(d)) throw fail(400, "This drive is not connected. Plug it in, or unlock it first.");
  if (!d.encrypted) throw fail(400, "This drive isn't encrypted.");
  if (activeRun(world, d.device)) throw fail(400, "Luna is erasing this drive right now. Try again when it finishes.");
}

const connected = (world, d) => Boolean(d.encrypted) && present(d) && d.mounted !== false && d.mount_point !== "" && !(world.summaries?.[d.id]?.mounted === false);

/** Does a row's container count as open and usable? */
const unlocked = (world, d) => connected(world, d) && !d.mountBroken && !activeRun(world, d.device);

/** The physical stick entry for a closed encrypted row. */
function closedPhysical(world, d) {
  return {
    name: d.device || "sdb",
    model: d.model || "USB drive",
    size_bytes: d.size_bytes ?? world.summaries?.[d.id]?.total_bytes ?? 64 * GB,
    removable: true,
    usb: true,
    mount_point: null,
    fs_type: "crypto_LUKS",
    encrypted: true,
    locked: true,
    // Fake-only secrets; never serialized into /drives/detected.
    password: passwordOf(d),
    marker_id: d.id,
    volume_label: d.label,
  };
}

/** Put (or replace) the closed physical stick for `d` on world.detected. */
function addClosedPhysical(world, d) {
  const phys = closedPhysical(world, d);
  world.detected = [
    ...(world.detected || []).filter((x) => x.name !== phys.name && markerIdOf(x) !== d.id),
    phys,
  ];
}

/** Remove any physical stick entry that belongs to `d` (same name or same marker). */
function removePhysical(world, d) {
  const name = d.device || "";
  world.detected = (world.detected || []).filter((x) => x.name !== name && markerIdOf(x) !== d.id);
}

/**
 * Close an open encrypted drive's container: the row becomes disconnected and its
 * physical stick shows up on world.detected as a locked LUKS device. Used by both
 * POST /drives/{id}/lock and POST /drives/{id}/eject.
 */
export function closeDrive(world, d) {
  d.state = "missing";
  d.mounted = false;
  d.mount_point = "";
  setMounted(world, d, false);
  addClosedPhysical(world, d);
}

get("/api/v1/drives/:id/encryption", ({ world, user, params }) => {
  authorize(world, user, params.id);
  const d = driveOf(world, params.id);
  const formatting = Boolean(activeRun(world, d.device));
  // Same precedence as the contract: not_encrypted, formatting, unlocked, disconnected.
  const status = !d.encrypted ? "not_encrypted"
    : formatting ? "formatting"
      : unlocked(world, d) ? "unlocked"
        : "disconnected";
  const cantProtectReason = d.encrypted ? null : protectBlocker(d);
  return {
    drive_id: d.id, label: d.label, encrypted: Boolean(d.encrypted), unlocked: status === "unlocked",
    present: d.encrypted ? status === "unlocked" : present(d),
    status,
    can_protect: !d.encrypted && cantProtectReason === null,
    ...(cantProtectReason ? { cant_protect_reason: cantProtectReason } : {}),
  };
});

/** POST /api/v1/drives/{name}/unlock and POST /api/v1/drives/{name}/unlock-and-add. */
function physicalUnlock({ world, user, params, body }) {
  requireAdmin(user, "Only an Admin can unlock this drive.");
  if (!String(body.password ?? "")) throw fail(400, "Enter this drive's password.");
  const found = world.detected.find((x) => x.name === params.name);
  if (!found) throw fail(404, "Luna can't see this drive. Plug it in and try again.");
  if (activeRun(world, found.name)) throw fail(409, "Luna is erasing this drive right now. Try again when it finishes.", "drive_busy");
  if (!detectedEncrypted(found)) throw fail(400, "Luna couldn't find the encrypted part of this drive.");
  checkNotLockedOut(world, user, found.name);
  if (body.password !== (found.password ?? PASSWORD)) throw wrongPassword(world, user, found.name);
  if (found.no_marker) throw fail(400, NO_MARKER);
  const marker = markerIdOf(found);
  const existing = marker ? world.drives.find((x) => x.id === marker) : null;
  if (existing && !existing.encrypted) throw fail(409, "A drive with this identity is already added without a password.");
  clearTries(world, user, found.name);
  const pw = found.password ?? PASSWORD;
  const id = existing ? existing.id : (marker || nextId("d"));
  const markerLabel = String(found.volume_label ?? "").trim() || "Encrypted drive";
  const label = existing ? (String(existing.label ?? "").trim() || markerLabel) : markerLabel;
  world.detected = world.detected.filter((x) => x.name !== found.name);
  if (existing) {
    existing.label = label;
    existing.device = found.name;
    existing.state = "as_is";
    existing.fs_type = "ext4";
    existing.mount_point = mountPointOf(existing);
    existing.encrypted = true;
    existing.mountBroken = false;
    existing.password = pw;
    setMounted(world, existing, true);
    return { ok: true, drive_id: id, label: existing.label, added: false };
  }
  const row = {
    id, label, state: "as_is", device: found.name, fs_type: "ext4",
    mount_point: mountPointOf({ id }), mounted: true, encrypted: true, password: pw,
  };
  world.drives.push(row);
  world.fs = { ...(world.fs || {}), [id]: { nodes: {}, trash: [] } };
  world.summaries[id] = summary(id, { shortcuts: [] });
  return { ok: true, drive_id: id, label, added: true };
}

post("/api/v1/drives/:name/unlock", physicalUnlock);
post("/api/v1/drives/:name/unlock-and-add", physicalUnlock);

post("/api/v1/drives/:id/lock", ({ world, user, params }) => {
  if (!isAdmin(user)) throw fail(403, "Only an Admin can lock this drive.");
  authorize(world, user, params.id);
  const d = driveOf(world, params.id);
  if (!d.encrypted) throw fail(400, "This drive isn't encrypted.");
  if (activeRun(world, d.device)) throw fail(400, "Luna is erasing this drive right now. Try again when it finishes.");
  if (d.lockBusy) throw fail(409, "Something is still using this drive. Close any files open from it, then try again.", "drive_busy");
  // Closing an already closed container is an idempotent success, like lunad.
  if (d.state === "missing" || d.mounted === false) {
    setMounted(world, d, false);
    const phys = (world.detected || []).find((x) => markerIdOf(x) === d.id);
    if (phys) Object.assign(phys, closedPhysical(world, d), { name: phys.name });
    return { ok: true };
  }
  closeDrive(world, d);
  return { ok: true };
});

post("/api/v1/drives/:id/password", ({ world, user, params, body }) => {
  if (!isAdmin(user)) throw fail(403, "Only an Admin can change this drive's password.");
  if (!String(body.current_password ?? "") || !String(body.new_password ?? "")) throw fail(400, "Enter the current and the new password.");
  const text = String(body.new_password);
  const d = driveOf(world, params.id);
  ready(world, d);
  checkNotLockedOut(world, user, d.id);
  if (body.current_password !== passwordOf(d)) throw wrongPassword(world, user, d.id);
  clearTries(world, user, d.id);
  d.password = text;
  return { ok: true };
});

/**
 * For scenarios: make a drive an encrypted one. By default the container is
 * closed (disconnected row + its physical closed LUKS stick on world.detected).
 * `{ open: true }` (or legacy `{ locked: false }`) leaves it open and mounted.
 * @param {any} world @param {string} id @param {{ open?: boolean, locked?: boolean, password?: string, model?: string, size_bytes?: number }} [opts]
 */
export function encryptDrive(world, id, opts = {}) {
  const open = opts.open ?? (opts.locked === undefined ? false : !opts.locked);
  const d = driveOf(world, id);
  d.encrypted = true;
  d.password = opts.password || PASSWORD;
  d.mountBroken = false;
  if (opts.model !== undefined) d.model = opts.model;
  if (opts.size_bytes !== undefined) d.size_bytes = opts.size_bytes;
  if (open) {
    d.state = "as_is";
    d.mounted = true;
    d.mount_point = d.mount_point || mountPointOf(d);
    setMounted(world, d, true);
    removePhysical(world, d);
    return;
  }
  d.state = "missing";
  d.mounted = false;
  d.mount_point = "";
  setMounted(world, d, false);
  addClosedPhysical(world, d);
}

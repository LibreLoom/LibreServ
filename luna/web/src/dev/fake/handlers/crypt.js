// Encrypted drives: state, unlock, lock, change password, and unlock-and-add. Copies
// crates/lunad/src/api/drive_crypt.rs (and drives/crypt/vault.rs): who may do what, the
// status codes and codes, the messages, and the rate limit on wrong passwords.
//
// A drive row carries `encrypted` and `locked`. Locking clears `mount_point` and marks
// the drive unmounted, like db::set_drive_locked, so every consumer sees the same
// native locked state (file routes refuse it with 423 `drive_locked` + DRIVE_LOCKED,
// like files::drive_root).
//
// What a scenario can set on a drive row (all optional):
//   password    the password that opens it (default PASSWORD below)
//   lockBusy    something has files open from it, so locking is refused
//   mountBroken encrypted and open in the database, but no verified mount ("unavailable")
//   mock, missingTool  why a plain drive can't be protected (drive_crypt::protect_blocker)
// and on a detected drive (an encrypted one Luna hasn't registered):
//   encrypted: true, password, volume_label (the name it is added under)
//   drive_id    the marker id inside the container, for re-adding a known drive whose
//               device name changed (drive_crypt::unlock_and_add)
import { fail, get, post } from "../engine.js";
import { hasDriveAccess, isAdmin, requireAdmin } from "../policy.js";
import { nextId, summary } from "../world.js";
import { nowS } from "../fsmodel.js";
import { activeRun, MOCK_PROTECT_REASON, missingToolReason } from "./format.js";

export const PASSWORD = "correct-horse-1";
const WRONG = "That password didn't work.";
const WRONG_LOCKED_OUT = "That password didn't work. Too many wrong tries, so wait a few minutes before trying again.";
const TOO_MANY = "Too many wrong tries. Wait a few minutes, then try again.";
const MAX_FAILURES = 5;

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

/** drive_crypt::ready: plugged in, encrypted, not being erased. */
function ready(world, d) {
  if (!present(d)) throw fail(400, "This drive is unplugged. Plug it in and try again.");
  if (!d.encrypted) throw fail(400, "This drive isn't encrypted.");
  if (activeRun(world, d.device)) throw fail(409, "Luna is erasing this drive right now. Try again when it finishes.", "drive_busy");
}

get("/api/v1/drives/:id/encryption", ({ world, user, params }) => {
  authorize(world, user, params.id);
  const d = driveOf(world, params.id);
  const formatting = Boolean(activeRun(world, d.device));
  // Same precedence as encryption_state: not_encrypted, unplugged, formatting,
  // locked, unlocked, unavailable.
  const status = !d.encrypted ? "not_encrypted"
    : !present(d) ? "unplugged"
      : formatting ? "formatting"
        : d.locked ? "locked"
          : d.mountBroken || d.mounted === false || world.summaries?.[d.id]?.mounted === false ? "unavailable"
            : "unlocked";
  const cantProtectReason = d.encrypted ? null : protectBlocker(d);
  return {
    drive_id: d.id, label: d.label, encrypted: Boolean(d.encrypted), unlocked: status === "unlocked",
    locked: Boolean(d.encrypted && d.locked), present: present(d), status,
    can_protect: !d.encrypted && cantProtectReason === null,
    ...(cantProtectReason ? { cant_protect_reason: cantProtectReason } : {}),
  };
});

post("/api/v1/drives/:id/unlock", ({ world, user, params, body }) => {
  authorize(world, user, params.id);
  const d = driveOf(world, params.id);
  ready(world, d);
  // Real unlock only returns already_unlocked when the mapper, mount and marker all agree.
  if (!d.locked && !d.mountBroken && present(d) && d.mounted !== false && world.summaries?.[d.id]?.mounted !== false) {
    return { ok: true, already_unlocked: true };
  }
  if (!String(body.password ?? "")) throw fail(400, "Enter this drive's password.");
  checkNotLockedOut(world, user, d.id);
  if (body.password !== passwordOf(d)) throw wrongPassword(world, user, d.id);
  clearTries(world, user, d.id);
  d.locked = false;
  d.mountBroken = false;
  // record_unlocked only re-arms a missing/ejected row; other states stay as they were.
  if (d.state === "missing" || d.state === "ejected") d.state = "as_is";
  d.mount_point = mountPointOf(d);
  setMounted(world, d, true);
  return { ok: true };
});

post("/api/v1/drives/:id/lock", ({ world, user, params }) => {
  if (!isAdmin(user)) throw fail(403, "Only an Admin can lock this drive.");
  authorize(world, user, params.id);
  const d = driveOf(world, params.id);
  ready(world, d);
  if (d.locked) return { ok: true, already_locked: true };
  if (d.lockBusy) throw fail(409, "Something is still using this drive. Close any files open from it, then try again.", "drive_busy");
  d.locked = true;
  d.mount_point = "";
  setMounted(world, d, false);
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

post("/api/v1/drives/:name/unlock-and-add", ({ world, user, params, body }) => {
  requireAdmin(user, "Only an Admin can manage drives.");
  if (!String(body.password ?? "")) throw fail(400, "Enter this drive's password.");
  const found = world.detected.find((x) => x.name === params.name);
  if (!found) throw fail(404, "Luna can't see this drive. Plug it in and try again.");
  if (activeRun(world, found.name)) throw fail(409, "Luna is erasing this drive right now. Try again when it finishes.", "drive_busy");
  if (!found.encrypted && String(found.fs_type ?? "").toLowerCase() !== "crypto_luks") {
    throw fail(400, "Luna couldn't find the encrypted part of this drive.");
  }
  checkNotLockedOut(world, user, found.name);
  if (body.password !== (found.password ?? PASSWORD)) throw wrongPassword(world, user, found.name);
  clearTries(world, user, found.name);
  // The container carries a marker with its drive id. A known drive can come back
  // under a new device name; an already-registered drive on this device is refused.
  const id = found.drive_id ?? nextId("d");
  const existing = world.drives.find((x) => x.id === id);
  if (existing && (!existing.encrypted || (existing.device === found.name && existing.state !== "missing"))) {
    throw fail(409, "Luna already knows this drive. Find it in your drives to unlock it.");
  }
  world.detected = world.detected.filter((x) => x.name !== params.name);
  const pw = found.password ?? PASSWORD;
  if (existing) {
    existing.device = found.name;
    existing.state = "as_is";
    existing.fs_type = "ext4";
    existing.mount_point = mountPointOf(existing);
    existing.encrypted = true;
    existing.locked = false;
    existing.mountBroken = false;
    existing.password = pw;
    setMounted(world, existing, true);
    return { ok: true, drive_id: id };
  }
  const row = {
    id, label: found.volume_label || "Encrypted drive", state: "as_is", device: found.name, fs_type: "ext4",
    mount_point: mountPointOf({ id }), mounted: true, encrypted: true, locked: false, password: pw,
  };
  world.drives.push(row);
  world.fs = { ...(world.fs || {}), [id]: { nodes: {}, trash: [] } };
  world.summaries[id] = summary(id, { shortcuts: [] });
  return { ok: true, drive_id: id };
});

/** For scenarios: make a drive an encrypted one, locked or not. */
/** @param {any} world @param {string} id @param {{ locked?: boolean, password?: string }} [opts] */
export function encryptDrive(world, id, opts = {}) {
  const { locked = true, password } = opts;
  const d = driveOf(world, id);
  d.encrypted = true;
  d.locked = locked;
  d.mountBroken = false;
  d.mount_point = locked ? "" : (d.mount_point || mountPointOf(d));
  setMounted(world, d, !locked);
  if (password !== undefined) d.password = password;
}

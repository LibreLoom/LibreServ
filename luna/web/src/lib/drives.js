/**
 * Drive-state predicates shared by the Files page, the drive menu,
 * and the file explorer.
 */

import { postJson } from "./api.js";
import { isMockUnknownDrive } from "./devMockDrives.js";

/** lunad's catch-all 500 when a drive's database or mount is briefly busy. */
const BUSY_DRIVE_ERROR =
  "Luna couldn't use this drive. Make sure it is plugged in, or unplug it and plug it in again.";
export const BUSY_DRIVE_MESSAGE =
  "Luna is busy with this drive right now. Wait a moment, then try again.";

/**
 * True for a drive that is temporarily busy (or being erased), including
 * lunad's catch-all file-operation error that used to tell people to unplug.
 * @param {any} error
 */
export function isBusyDriveError(error) {
  const code = error?.code;
  if (code === "drive_busy" || code === "drive_erasing") return true;
  const message = String(error?.message || "");
  if (message === BUSY_DRIVE_ERROR) return true;
  return (error?.status === 409 || error?.status === 500) && /\bbusy\b/i.test(message);
}

/**
 * The drive is protected with a password and is closed right now. It is not
 * broken: it needs its password, and its mount is gone on purpose.
 * @param {{ encrypted?: boolean, locked?: boolean }} drive
 */
export function isLocked(drive) {
  return Boolean(drive.encrypted && drive.locked);
}

/**
 * The drive has a LUKS container, whether Luna has added it or not. A detected
 * drive can arrive with only its file system, so the type counts too.
 * @param {{ encrypted?: boolean, fs_type?: string | null }} drive
 */
export function isEncryptedDrive(drive) {
  return Boolean(drive?.encrypted) || String(drive?.fs_type || "").toLowerCase() === "crypto_luks";
}

/**
 * A password-protected drive that is here and closed, so its card asks for the
 * password. An unplugged, ejected or being-erased drive can't be unlocked.
 * @param {{ state?: string, encrypted?: boolean, locked?: boolean, formatting?: boolean }} drive
 */
export function isWaitingForPassword(drive) {
  return isLocked(drive) && !drive.formatting && drive.state !== "missing" && drive.state !== "ejected";
}

/**
 * Drives Luna has found but has not added. A device that already belongs to an
 * added drive is Luna's, whether it is mounted or ejected (an ejected encrypted
 * drive still plugged in never appears twice). A `missing` drive no longer
 * claims its kernel name: once unplugged, Linux can reuse `sdb` for a new stick,
 * and that new drive must show up right away instead of waiting for the
 * unplugged drive's row to be removed.
 * @param {any[]} detected
 * @param {any[]} addedDrives
 * @returns {any[]}
 */
export function notAddedDrives(detected, addedDrives) {
  const addedDevices = new Set(
    (addedDrives || [])
      .filter((drive) => drive?.state !== "missing")
      .map((drive) => drive?.device)
      .filter(Boolean),
  );
  return (detected || []).filter((drive) => !addedDevices.has(drive?.name));
}

/**
 * Luna knows this drive and it is plugged in, but Luna can't open it (its
 * mount is gone). Its files and free space aren't available. A locked drive
 * is not this: it just needs its password.
 * @param {{ state?: string, mounted?: boolean, encrypted?: boolean, locked?: boolean }} drive
 */
export function isUnopenable(drive) {
  return (drive.state === "as_is" || drive.state === "readonly") && drive.mounted === false && !isLocked(drive);
}

/**
 * Drive is plugged in, listed and open (not missing, ejected, failed, or
 * unopenable). A failed drive has mount or I/O errors, so it can't be browsed.
 * @param {{ state?: string, mounted?: boolean }} drive
 */
export function isPresentDrive(drive) {
  return (
    drive.state !== "missing"
    && drive.state !== "ejected"
    && drive.state !== "failed"
    && drive.mounted !== false
  );
}

/**
 * Drive can accept writes — present and not read-only.
 * @param {{ state?: string }} drive
 */
export function isWritableDrive(drive) {
  return isPresentDrive(drive) && drive.state !== "readonly";
}

/**
 * Let go of a drive Luna opened read-only to show its contents, once the
 * inspect window closes. Nothing happens for a missing drive or a demo
 * drive. A failure is thrown so the caller can tell the person.
 * @param {{ name?: string } | null | undefined} drive
 * @returns {Promise<void>}
 */
export async function releaseInspectedDrive(drive) {
  if (!drive?.name || isMockUnknownDrive(drive.name)) return;
  await postJson(`/api/v1/drives/${encodeURIComponent(drive.name)}/release`, {});
}


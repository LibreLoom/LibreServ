// Plain-language helpers for password-protected drives: who may do what, what
// to say about a refused password, and the line the dashboard and backups use
// when drives are locked. Backend: crates/lunad/src/api/drive_crypt.rs.

export const EMPTY_PASSWORD_PROBLEM = "Enter a password.";

/**
 * Drives that are here, protected, and waiting for a password. An unplugged,
 * ejected or erased drive can't be unlocked right now, so it never gets an
 * "Unlock" notice that would fail.
 * @template {{ encrypted?: boolean, locked?: boolean, state?: string, formatting?: boolean }} T
 * @param {T[] | null | undefined} drives
 * @returns {T[]}
 */
export function lockedDrives(drives) {
  return (drives || []).filter(
    (d) => d.encrypted && d.locked
      && d.state !== "missing" && d.state !== "ejected" && !d.formatting,
  );
}

/**
 * Why a new password can't be used yet, in one sentence, or "" when it can.
 * Any password is allowed, so long as there is one and it matches.
 * @param {string} password
 * @param {string} again
 */
export function newPasswordProblem(password, again) {
  if (!password) return EMPTY_PASSWORD_PROBLEM;
  if (password !== again) return "The two passwords don't match.";
  return "";
}

/**
 * A plain count of locked drives for the dashboard: one drive by name, several
 * as a number. `paused` says whether any backup is waiting on them.
 * @param {{ label: string }[]} drives
 * @param {boolean} paused
 * @returns {Array<string | { name: string }>}
 */
export function lockedDrivesTitle(drives, paused) {
  const tail = paused ? ", so backups are paused." : ".";
  if (drives.length === 1) return [{ name: drives[0].label }, ` is locked${tail}`];
  return [`${drives.length} drives are locked${tail}`];
}

/** Does this backup row wait on a locked drive? */
export const isPausedByLock = (/** @type {any} */ row) => row?.paused === "locked";

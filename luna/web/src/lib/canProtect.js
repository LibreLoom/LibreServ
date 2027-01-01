/**
 * Protect is useful when Luna can keep a spare copy somewhere:
 * another plugged-in drive, or offsite backup when that is unlocked.
 *
 * Use logical OR (`||`), not bitwise OR (`|`).
 *
 * @param {{ driveCount?: number, offsiteBackupConnected?: boolean }} opts
 * @returns {boolean}
 */
export function canProtect({ driveCount = 0, offsiteBackupConnected = false } = {}) {
  return driveCount >= 2 || Boolean(offsiteBackupConnected);
}

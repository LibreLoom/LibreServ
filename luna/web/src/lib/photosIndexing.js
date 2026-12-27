/** Shortest wait between timeline refreshes while photos are indexing. */
export const INDEXING_REFRESH_MS = 4000;
/** Longest wait, so new photos still turn up while someone is scrolled deep. */
export const INDEXING_REFRESH_MAX_MS = 30_000;

/**
 * How long to wait between timeline refreshes while indexing. A refresh
 * refetches every page already loaded (the list is paged by offset, so pages
 * must be reloaded together), so its cost grows with how far the person has
 * scrolled; the wait grows with it to keep lunad's load flat during a scan.
 *
 * @param {number | undefined} pagesLoaded
 */
export function indexingRefreshDelay(pagesLoaded) {
  const pages = Math.max(1, Math.floor(Number(pagesLoaded) || 1));
  return Math.min(INDEXING_REFRESH_MAX_MS, INDEXING_REFRESH_MS * pages);
}

/** The daemon's catalog-scan error, with the drive name quoted or "this drive". */
const SCAN_ERROR_RE =
  /^Luna couldn't finish reading (?:the drive )?(?:"([^"]+)"|'([^']+)'|this drive)\./i;

/**
 * Whether a Photos status error should be shown as a warning, and which drive
 * it names. Scanning, uploading and content indexing are progress, not a
 * problem. A failed scan on a drive that is unplugged or gone is not a problem
 * either, and "this drive" means lunad could not identify a drive the person
 * can act on.
 *
 * @param {{
 *   lastError?: string | null,
 *   busy?: boolean,
 *   reading?: boolean,
 *   drives?: Array<{ label?: string, state?: string }> | null,
 * }} status
 * @returns {{ driveLabel: string | null } | null}
 */
export function photosStatusNotice({ lastError, busy, reading, drives }) {
  if (busy || reading) return null;
  const message = typeof lastError === "string" ? lastError.trim() : "";
  if (!message) return null;
  const match = SCAN_ERROR_RE.exec(message);
  if (!match) return { driveLabel: null };
  const driveLabel = match[1] || match[2] || null;
  if (!driveLabel) return null;
  const drive = (Array.isArray(drives) ? drives : []).find((d) => d.label === driveLabel);
  if (!drive || drive.state === "missing" || drive.state === "ejected") return null;
  return { driveLabel };
}

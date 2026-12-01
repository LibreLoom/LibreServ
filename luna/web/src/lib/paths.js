/** Public API alias for a drive's trash folder — browses like a real path. */
export const TRASH_PATH = ".luna-trash";

/** Virtual path of a drive's Backups folder: `.luna-backups/<backup id>/<folder inside it>`. */
export const BACKUPS_PATH = ".luna-backups";

/** Is `path` the Backups folder or somewhere inside it? */
export function isBackupsPath(path) {
  return path === BACKUPS_PATH || path.startsWith(`${BACKUPS_PATH}/`);
}

/** Is `path` the trash folder itself or somewhere inside it? */
export function isTrashPath(path) {
  return path === TRASH_PATH || path.startsWith(`${TRASH_PATH}/`);
}

/**
 * Display name for a `.luna-trash/...` path. Top-level entries carry a
 * generated `{nonce}-` (or `{nonce}-{n}-`) prefix on disk that must never
 * reach the UI; deeper paths already carry real names.
 */
export function trashDisplayName(path) {
  const base = pathBasename(path);
  const match = base.match(/^\d+-(\d+-)?(.+)$/);
  return match ? match[2] : base;
}

/** Join a relative drive path with a child name. */
export function joinPath(base, name) {
  return base ? `${base}/${name}` : name;
}

/** Parent of a relative path, or null at the drive root. */
export function parentPath(path) {
  if (!path) return null;
  const idx = path.lastIndexOf("/");
  return idx < 0 ? "" : path.slice(0, idx);
}

/** Router href for a folder on a drive. */
export function folderHref(driveId, folderPath) {
  if (!folderPath) return `/files/${driveId}`;
  return `/files/${driveId}?path=${encodeURIComponent(folderPath)}`;
}

/** Router href for opening a file in its folder on a drive. */
export function fileHref(driveId, filePath) {
  const folder = parentPath(filePath) ?? "";
  const name = pathBasename(filePath);
  const base = folderHref(driveId, folder);
  if (!name) return base;
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}file=${encodeURIComponent(name)}`;
}

/**
 * Router href for a search hit: folders open into themselves; files open the
 * parent folder and deep-link a `select=` path so the browser can highlight
 * and scroll to the file. A mail message inside a `.lunamailbak` opens the
 * backup in the viewer at that message instead.
 *
 * @param {{
 *   drive_id: string,
 *   path: string,
 *   kind?: string,
 *   parent?: string | null,
 *   container?: string | null,
 *   message_id?: number | null,
 * }} item
 */
export function searchResultHref(item) {
  if (item.kind === "dir") {
    return folderHref(item.drive_id, item.path || "");
  }
  if (item.kind === "message" && item.container && item.message_id != null) {
    const folder = parentPath(item.container) ?? "";
    const base = folderHref(item.drive_id, folder);
    const sep = base.includes("?") ? "&" : "?";
    return `${base}${sep}file=${encodeURIComponent(pathBasename(item.container))}&message=${encodeURIComponent(item.message_id)}`;
  }
  const folder = item.parent != null ? item.parent : (parentPath(item.path) ?? "");
  const base = folderHref(item.drive_id, folder);
  if (!item.path) return base;
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}select=${encodeURIComponent(item.path)}`;
}

/** Human-readable size (decimal). */
export function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1000) return `${n} B`;
  if (n < 1000 * 1000) return `${(n / 1000).toFixed(1)} KB`;
  if (n < 1000 * 1000 * 1000) return `${(n / 1000 / 1000).toFixed(1)} MB`;
  return `${(n / 1000 / 1000 / 1000).toFixed(1)} GB`;
}

/** Download URL for a file or folder on a drive (folders arrive as a zip). */
export function downloadHref(driveId, filePath) {
  return `/api/v1/drives/${driveId}/files/content?path=${encodeURIComponent(filePath)}&download=1`;
}

/** Inline content URL (images, video, plain text). Luna forces download for unsafe types. */
export function contentHref(driveId, filePath) {
  return `/api/v1/drives/${driveId}/files/content?path=${encodeURIComponent(filePath)}`;
}

/** Last segment of a relative path. */
export function pathBasename(path) {
  if (!path) return "";
  const idx = path.lastIndexOf("/");
  return idx < 0 ? path : path.slice(idx + 1);
}

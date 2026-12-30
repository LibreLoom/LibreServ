import { useSyncExternalStore } from "react";

/**
 * In-memory revision counter for edited photos. Bumping a photo's revision
 * appends a query version to its content and thumbnail URLs so the browser
 * fetches the newly saved pixels instead of a cached copy.
 */

const revisions = new Map();
const listeners = new Set();

function keyFor(driveId, path) {
  return `${driveId || ""}\0${path || ""}`;
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Bump the local revision for a photo after saving an overwrite.
 * @param {string} driveId
 * @param {string} path
 * @returns {number}
 */
export function bumpPhotoRevision(driveId, path) {
  if (!driveId || !path) return 0;
  const key = keyFor(driveId, path);
  const next = (revisions.get(key) || 0) + 1;
  revisions.set(key, next);
  for (const listener of listeners) listener();
  return next;
}

/**
 * Current local edit revision for a photo (0 when unedited in this session).
 * @param {string | undefined} driveId
 * @param {string | undefined} path
 * @returns {number}
 */
export function getPhotoRevision(driveId, path) {
  if (!driveId || !path) return 0;
  return revisions.get(keyFor(driveId, path)) || 0;
}

/**
 * Subscribe to the local edit revision for one photo.
 * @param {string | undefined} driveId
 * @param {string | undefined} path
 * @returns {number}
 */
export function usePhotoRevision(driveId, path) {
  return useSyncExternalStore(
    subscribe,
    () => getPhotoRevision(driveId, path),
    () => 0,
  );
}

/**
 * Append `&v=<rev>` (or `?v=<rev>`) to a Luna media URL when the photo has
 * been overwritten in this session. Returns the original URL untouched when
 * unedited or when the URL is a blob/data URI.
 *
 * @param {string} url
 * @param {string | undefined} driveId
 * @param {string | undefined} path
 * @returns {string}
 */
export function withPhotoRevision(url, driveId, path) {
  if (!url || url.startsWith("blob:") || url.startsWith("data:")) return url;
  const rev = getPhotoRevision(driveId, path);
  if (!rev) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}v=${rev}`;
}

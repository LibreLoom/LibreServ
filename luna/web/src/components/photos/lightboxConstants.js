import { contentHref, downloadHref } from "../../lib/paths.js";
import { needsPhotoPreview } from "../../lib/fileKinds.js";

/** @typedef {import("./PhotoThumb.jsx").PhotosPhoto} PhotosPhoto */

/** Full-screen photos lightbox layer. Modals opened from it must stack higher. */
export const LIGHTBOX_Z_CLASS = "z-[80]";
/** Use on ModalCard `overlayClassName` when the dialog opens over PhotoLightbox. */
export const ABOVE_LIGHTBOX_OVERLAY_CLASS = "z-[90]";

/**
 * Prefer photos preview for HEIC, TIFF and RAW when available; otherwise drive content URL.
 * @param {PhotosPhoto} photo
 * @param {{ contentSrc?: string }} [opts]
 */
export function resolveDisplaySrc(photo, opts = {}) {
  if (opts.contentSrc) return opts.contentSrc;
  if (photo?.content) return photo.content;
  if (needsPhotoPreview(photo?.name) && photo?.drive_id && photo?.path) {
    return `/api/v1/photos/preview?drive_id=${encodeURIComponent(photo.drive_id)}&path=${encodeURIComponent(photo.path)}`;
  }
  if (photo?.drive_id && photo?.path) return contentHref(photo.drive_id, photo.path);
  return photo?.thumb || "";
}

/**
 * @param {PhotosPhoto} photo
 * @param {{ downloadSrc?: string }} [opts]
 */
export function resolveDownloadSrc(photo, opts = {}) {
  if (opts.downloadSrc) return opts.downloadSrc;
  if (photo?.download) return photo.download;
  if (photo?.drive_id && photo?.path) return downloadHref(photo.drive_id, photo.path);
  return photo?.thumb || "";
}

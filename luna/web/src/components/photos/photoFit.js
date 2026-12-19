/** @typedef {{ width: number, height: number }} Size */

/**
 * The intrinsic pixel size of a loaded image or video element.
 * @param {Element|null|undefined} el
 * @returns {Size|null}
 */
export function mediaNaturalSize(el) {
  if (el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0 && el.naturalHeight > 0) {
    return { width: el.naturalWidth, height: el.naturalHeight };
  }
  if (el instanceof HTMLVideoElement && el.videoWidth > 0 && el.videoHeight > 0) {
    return { width: el.videoWidth, height: el.videoHeight };
  }
  return null;
}

/**
 * The size a photo should be laid out at: the loaded media's natural size
 * first, then the indexed dimensions from lunad.
 * @param {{ width?: number, height?: number }|null|undefined} photo
 * @param {Element|null|undefined} media
 * @returns {Size|null}
 */
export function photoIntrinsicSize(photo, media) {
  const natural = mediaNaturalSize(media);
  if (natural) return natural;
  if (photo?.width > 0 && photo?.height > 0) {
    return { width: photo.width, height: photo.height };
  }
  return null;
}

/**
 * Fit a photo inside a stage the same way `max-width: 100%; max-height: 100%`
 * does: shrink to fit, never upscale.
 * @param {number} stageW
 * @param {number} stageH
 * @param {number} width
 * @param {number} height
 * @returns {Size|null}
 */
export function fitPhotoSize(stageW, stageH, width, height) {
  if (!(stageW > 0 && stageH > 0 && width > 0 && height > 0)) return null;
  const scale = Math.min(1, stageW / width, stageH / height);
  return { width: width * scale, height: height * scale };
}

/**
 * The centered fitted photo rect inside a pane.
 * @param {{ left: number, top: number, width: number, height: number }} paneRect
 * @param {number} width
 * @param {number} height
 * @returns {{ left: number, top: number, width: number, height: number }|null}
 */
export function fittedPhotoRect(paneRect, width, height) {
  const size = fitPhotoSize(paneRect.width, paneRect.height, width, height);
  if (!size) return null;
  return {
    left: paneRect.left + (paneRect.width - size.width) / 2,
    top: paneRect.top + (paneRect.height - size.height) / 2,
    width: size.width,
    height: size.height,
  };
}

import { fileExtension, isImageFile, needsPhotoPreview } from "../../lib/fileKinds.js";

/**
 * Pure geometry, color math, format selection, and canvas rendering for
 * Luna's built-in photo editor. Keeping the pipeline pixel-deterministic
 * means the live preview and the saved full-resolution file match across
 * browsers without CSS filter quirks.
 */

/**
 * @typedef {{ x: number, y: number, w: number, h: number }} CropRect
 * @typedef {"free" | "original" | "1:1" | "4:3" | "3:2" | "16:9"} AspectId
 * @typedef {"original" | "vivid" | "warm" | "cool" | "mono" | "film" | "dramatic" | "matte"} FilterId
 * @typedef {{
 *   rotation: 0 | 90 | 180 | 270,
 *   straighten: number,
 *   flipH: boolean,
 *   flipV: boolean,
 *   crop: CropRect,
 *   aspect: AspectId,
 *   brightness: number,
 *   contrast: number,
 *   saturation: number,
 *   warmth: number,
 *   vignette: number,
 *   filter: FilterId,
 * }} PhotoEditState
 */

/** @type {CropRect} */
export const FULL_CROP = Object.freeze({ x: 0, y: 0, w: 1, h: 1 });

/** Minimum normalized crop edge length (5% of image width/height). */
export const MIN_CROP_SIZE = 0.05;

/** @type {PhotoEditState} */
export const DEFAULT_EDITS = Object.freeze({
  rotation: 0,
  straighten: 0,
  flipH: false,
  flipV: false,
  crop: FULL_CROP,
  aspect: "free",
  brightness: 0,
  contrast: 0,
  saturation: 0,
  warmth: 0,
  vignette: 0,
  filter: "original",
});

/**
 * Formats the browser canvas can encode back into the same format cleanly
 * without flattening animations or dropping camera RAW data.
 */
const OVERWRITABLE_IMAGE_EXT = new Set(["jpg", "jpeg", "jpe", "jfif", "png", "webp"]);

/**
 * @typedef {{
 *   id: FilterId,
 *   label: string,
 *   brightness: number,
 *   contrast: number,
 *   saturation: number,
 *   warmth: number,
 *   sepia: number,
 *   fade: number,
 *   grayscale: number,
 * }} FilterPreset
 */

/** @type {readonly FilterPreset[]} */
export const FILTER_PRESETS = Object.freeze([
  { id: "original", label: "Original", brightness: 0, contrast: 0, saturation: 0, warmth: 0, sepia: 0, fade: 0, grayscale: 0 },
  { id: "vivid", label: "Vivid", brightness: 4, contrast: 18, saturation: 30, warmth: 4, sepia: 0, fade: 0, grayscale: 0 },
  { id: "warm", label: "Warm", brightness: 5, contrast: 6, saturation: 12, warmth: 32, sepia: 12, fade: 0, grayscale: 0 },
  { id: "cool", label: "Cool", brightness: 2, contrast: 8, saturation: 6, warmth: -28, sepia: 0, fade: 0, grayscale: 0 },
  { id: "mono", label: "Mono", brightness: 2, contrast: 18, saturation: -100, warmth: 0, sepia: 0, fade: 0, grayscale: 100 },
  { id: "film", label: "Film", brightness: 4, contrast: -6, saturation: -14, warmth: 18, sepia: 20, fade: 14, grayscale: 0 },
  { id: "dramatic", label: "Dramatic", brightness: -6, contrast: 32, saturation: -18, warmth: -6, sepia: 0, fade: 0, grayscale: 0 },
  { id: "matte", label: "Matte", brightness: 6, contrast: -14, saturation: -10, warmth: 6, sepia: 6, fade: 22, grayscale: 0 },
]);

/** @type {readonly { id: AspectId, label: string, ratio: number | "original" | null }[]} */
export const ASPECT_PRESETS = Object.freeze([
  { id: "free", label: "Free", ratio: null },
  { id: "original", label: "Original", ratio: "original" },
  { id: "1:1", label: "1:1", ratio: 1 },
  { id: "4:3", label: "4:3", ratio: 4 / 3 },
  { id: "3:2", label: "3:2", ratio: 3 / 2 },
  { id: "16:9", label: "16:9", ratio: 16 / 9 },
]);

/**
 * True when a photo item can open in the editor (still images with a drive
 * path; excludes videos and entries without a writable drive path).
 *
 * @param {{ kind?: string, name?: string, drive_id?: string, path?: string } | null | undefined} photo
 */
export function isEditablePhoto(photo) {
  if (!photo || photo.kind === "video") return false;
  if (!photo.drive_id || !photo.path) return false;
  const name = photo.name || photo.path;
  return isImageFile(name) || needsPhotoPreview(name);
}

/**
 * True when saving can safely replace the original file in its own format.
 * HEIC, TIFF, RAW, GIF, APNG, BMP and ICO always save as a new copy so
 * originals and animations stay intact.
 *
 * @param {string} name
 */
export function canOverwriteOriginal(name) {
  return OVERWRITABLE_IMAGE_EXT.has(fileExtension(name));
}

/**
 * Output format and filename for saving an edited photo.
 *
 * @param {string} name
 * @param {boolean} saveAsCopy
 * @returns {{ mime: string, quality: number | undefined, filename: string, formatLabel: string }}
 */
export function exportSpecForName(name, saveAsCopy) {
  const base = String(name || "photo.jpg").split("/").pop() || "photo.jpg";
  const ext = fileExtension(base);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;

  let mime = "image/jpeg";
  let quality = /** @type {number | undefined} */ (0.92);
  let outExt = "jpg";
  let formatLabel = "JPEG";

  if (ext === "png") {
    mime = "image/png";
    quality = undefined;
    outExt = "png";
    formatLabel = "PNG";
  } else if (ext === "webp") {
    mime = "image/webp";
    quality = 0.92;
    outExt = "webp";
    formatLabel = "WebP";
  } else if (ext === "jpg" || ext === "jpeg" || ext === "jpe" || ext === "jfif") {
    mime = "image/jpeg";
    quality = 0.92;
    outExt = ext;
    formatLabel = "JPEG";
  }

  const filename = saveAsCopy ? `${stem} (edited).${outExt}` : `${stem}.${outExt}`;
  return { mime, quality, filename, formatLabel };
}

/**
 * Clamp a number into [min, max].
 * @param {number} value
 * @param {number} min
 * @param {number} max
 */
export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * True when any edit differs from the unedited default state.
 * @param {PhotoEditState} edits
 */
export function hasEdits(edits) {
  return (
    edits.rotation !== 0 ||
    Math.abs(edits.straighten) > 0.01 ||
    edits.flipH ||
    edits.flipV ||
    edits.filter !== "original" ||
    edits.brightness !== 0 ||
    edits.contrast !== 0 ||
    edits.saturation !== 0 ||
    edits.warmth !== 0 ||
    edits.vignette !== 0 ||
    isCropped(edits.crop)
  );
}

/**
 * True when the crop rectangle trims away part of the frame.
 * @param {CropRect} crop
 */
export function isCropped(crop) {
  return (
    crop.x > 0.001 ||
    crop.y > 0.001 ||
    crop.w < 0.999 ||
    crop.h < 0.999
  );
}

/**
 * Dimensions after applying the 90-degree rotation step.
 * @param {number} naturalW
 * @param {number} naturalH
 * @param {number} rotation
 */
export function orientedSize(naturalW, naturalH, rotation) {
  const norm = ((rotation % 360) + 360) % 360;
  if (norm === 90 || norm === 270) {
    return { width: naturalH, height: naturalW };
  }
  return { width: naturalW, height: naturalH };
}

/**
 * Minimum uniform scale needed so a rectangle of `width x height` rotated by
 * `angleDeg` still completely covers its unrotated bounding box (no empty
 * triangles in the corners).
 *
 * @param {number} width
 * @param {number} height
 * @param {number} angleDeg
 */
export function straightenCoverScale(width, height, angleDeg) {
  const rad = (Math.abs(angleDeg) * Math.PI) / 180;
  if (rad < 1e-6 || width <= 0 || height <= 0) return 1;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return Math.max(c + (height / width) * s, c + (width / height) * s);
}

/**
 * Final exported pixel dimensions for an image with the given edits.
 * @param {number} naturalW
 * @param {number} naturalH
 * @param {PhotoEditState} edits
 */
export function computeOutputDimensions(naturalW, naturalH, edits) {
  if (!(naturalW > 0 && naturalH > 0)) return { width: 0, height: 0 };
  const oriented = orientedSize(naturalW, naturalH, edits.rotation);
  return {
    width: Math.max(1, Math.round(oriented.width * edits.crop.w)),
    height: Math.max(1, Math.round(oriented.height * edits.crop.h)),
  };
}

/**
 * Rotate a normalized crop box along with a 90-degree turn of the photo.
 * @param {CropRect} crop
 * @param {"cw" | "ccw"} direction
 * @returns {CropRect}
 */
export function rotateCrop90(crop, direction) {
  if (direction === "cw") {
    return clampCrop({
      x: 1 - (crop.y + crop.h),
      y: crop.x,
      w: crop.h,
      h: crop.w,
    });
  }
  return clampCrop({
    x: crop.y,
    y: 1 - (crop.x + crop.w),
    w: crop.h,
    h: crop.w,
  });
}

/**
 * Mirror a normalized crop box across the horizontal or vertical axis.
 * @param {CropRect} crop
 * @param {"h" | "v"} axis
 * @returns {CropRect}
 */
export function flipCrop(crop, axis) {
  if (axis === "h") {
    return clampCrop({ ...crop, x: 1 - (crop.x + crop.w) });
  }
  return clampCrop({ ...crop, y: 1 - (crop.y + crop.h) });
}

/**
 * Keep a crop rect safely inside [0, 1] with at least MIN_CROP_SIZE on each side.
 * @param {CropRect} crop
 * @returns {CropRect}
 */
export function clampCrop(crop) {
  const w = clamp(crop.w, MIN_CROP_SIZE, 1);
  const h = clamp(crop.h, MIN_CROP_SIZE, 1);
  const x = clamp(crop.x, 0, 1 - w);
  const y = clamp(crop.y, 0, 1 - h);
  return { x, y, w, h };
}

/**
 * Resolve an AspectId to a numeric width/height ratio in pixels, or null for Free.
 * @param {AspectId} aspect
 * @param {number} orientedW
 * @param {number} orientedH
 * @returns {number | null}
 */
export function resolveAspectRatio(aspect, orientedW, orientedH) {
  if (aspect === "free") return null;
  if (aspect === "original") {
    return orientedW > 0 && orientedH > 0 ? orientedW / orientedH : null;
  }
  const found = ASPECT_PRESETS.find((p) => p.id === aspect);
  return typeof found?.ratio === "number" ? found.ratio : null;
}

/**
 * Fit the largest centered crop rectangle inside the current crop box (or full
 * image when the current crop is already tiny) matching `aspectRatio`.
 *
 * @param {CropRect} current
 * @param {number | null} aspectRatio
 * @param {number} orientedW
 * @param {number} orientedH
 * @returns {CropRect}
 */
export function cropForAspect(current, aspectRatio, orientedW, orientedH) {
  if (!aspectRatio || !(orientedW > 0 && orientedH > 0)) {
    return clampCrop(current);
  }
  const imgRatio = orientedW / orientedH;
  // Normalized ratio: (w * orientedW) / (h * orientedH) = aspectRatio
  // => w / h = aspectRatio / imgRatio
  const normRatio = aspectRatio / imgRatio;
  const cx = current.x + current.w / 2;
  const cy = current.y + current.h / 2;

  let w = current.w;
  let h = w / normRatio;
  if (h > current.h) {
    h = current.h;
    w = h * normRatio;
  }
  if (w > 1) {
    w = 1;
    h = w / normRatio;
  }
  if (h > 1) {
    h = 1;
    w = h * normRatio;
  }
  if (w < MIN_CROP_SIZE || h < MIN_CROP_SIZE) {
    // Grow from full frame if the old crop box was too narrow for the new ratio.
    if (normRatio >= 1) {
      w = 1;
      h = clamp(1 / normRatio, MIN_CROP_SIZE, 1);
    } else {
      h = 1;
      w = clamp(normRatio, MIN_CROP_SIZE, 1);
    }
  }
  return clampCrop({
    x: clamp(cx - w / 2, 0, 1 - w),
    y: clamp(cy - h / 2, 0, 1 - h),
    w,
    h,
  });
}

/**
 * Update a crop rectangle during a pointer drag on a handle or inside the box.
 *
 * @param {CropRect} start
 * @param {"move" | "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se"} handle
 * @param {number} dxNorm Delta X as a fraction of the image width
 * @param {number} dyNorm Delta Y as a fraction of the image height
 * @param {number | null} aspectRatio Pixel aspect ratio, or null for freeform
 * @param {number} orientedW
 * @param {number} orientedH
 * @returns {CropRect}
 */
export function resizeCropRect(start, handle, dxNorm, dyNorm, aspectRatio, orientedW, orientedH) {
  if (handle === "move") {
    return {
      x: clamp(start.x + dxNorm, 0, 1 - start.w),
      y: clamp(start.y + dyNorm, 0, 1 - start.h),
      w: start.w,
      h: start.h,
    };
  }

  let left = start.x;
  let right = start.x + start.w;
  let top = start.y;
  let bottom = start.y + start.h;

  const hasW = handle.includes("w");
  const hasE = handle.includes("e");
  const hasN = handle.includes("n");
  const hasS = handle.includes("s");

  if (hasW) left = clamp(left + dxNorm, 0, right - MIN_CROP_SIZE);
  if (hasE) right = clamp(right + dxNorm, left + MIN_CROP_SIZE, 1);
  if (hasN) top = clamp(top + dyNorm, 0, bottom - MIN_CROP_SIZE);
  if (hasS) bottom = clamp(bottom + dyNorm, top + MIN_CROP_SIZE, 1);

  if (!aspectRatio || !(orientedW > 0 && orientedH > 0)) {
    return clampCrop({ x: left, y: top, w: right - left, h: bottom - top });
  }

  const normRatio = aspectRatio / (orientedW / orientedH);
  let w = right - left;
  let h = bottom - top;

  // Choose the driving axis based on which handle is being dragged.
  const driveByHeight = (hasN || hasS) && !hasW && !hasE;
  if (driveByHeight) {
    w = h * normRatio;
    const cx = (start.x + start.x + start.w) / 2;
    left = cx - w / 2;
    right = cx + w / 2;
    if (left < 0) {
      left = 0;
      right = Math.min(1, w);
      h = (right - left) / normRatio;
    } else if (right > 1) {
      right = 1;
      left = Math.max(0, 1 - w);
      h = (right - left) / normRatio;
    }
    if (hasN) top = bottom - h;
    else bottom = top + h;
  } else {
    h = w / normRatio;
    if (!hasN && !hasS) {
      const cy = (start.y + start.y + start.h) / 2;
      top = cy - h / 2;
      bottom = cy + h / 2;
      if (top < 0) {
        top = 0;
        bottom = Math.min(1, h);
        w = (bottom - top) * normRatio;
      } else if (bottom > 1) {
        bottom = 1;
        top = Math.max(0, 1 - h);
        w = (bottom - top) * normRatio;
      }
      if (hasW) left = right - w;
      else right = left + w;
    } else {
      const maxH = hasN ? bottom : 1 - top;
      if (h > maxH) {
        h = maxH;
        w = h * normRatio;
      }
      const maxW = hasW ? right : 1 - left;
      if (w > maxW) {
        w = maxW;
        h = w / normRatio;
      }
      if (hasW) left = right - w;
      else right = left + w;
      if (hasN) top = bottom - h;
      else bottom = top + h;
    }
  }

  return clampCrop({ x: left, y: top, w: right - left, h: bottom - top });
}

/**
 * Resolve combined adjustment values from the user's sliders plus the active
 * filter preset.
 * @param {PhotoEditState} edits
 */
export function resolveToneParams(edits) {
  const preset = FILTER_PRESETS.find((p) => p.id === edits.filter) || FILTER_PRESETS[0];
  return {
    brightness: clamp(edits.brightness + preset.brightness, -100, 100),
    contrast: clamp(edits.contrast + preset.contrast, -100, 100),
    saturation: clamp(edits.saturation + preset.saturation, -100, 100),
    warmth: clamp(edits.warmth + preset.warmth, -100, 100),
    sepia: preset.sepia,
    fade: preset.fade,
    grayscale: preset.grayscale,
    vignette: clamp(edits.vignette, -100, 100),
  };
}

/**
 * True when any tonal or filter pixel pass is needed.
 * @param {ReturnType<typeof resolveToneParams>} tone
 */
export function hasToneChanges(tone) {
  return (
    tone.brightness !== 0 ||
    tone.contrast !== 0 ||
    tone.saturation !== 0 ||
    tone.warmth !== 0 ||
    tone.sepia !== 0 ||
    tone.fade !== 0 ||
    tone.grayscale !== 0 ||
    tone.vignette !== 0
  );
}

/**
 * Apply brightness, contrast, saturation, warmth, sepia, grayscale, and fade
 * directly to an RGBA buffer in place. Pure math, identical in every browser.
 *
 * @param {Uint8ClampedArray} data
 * @param {ReturnType<typeof resolveToneParams>} tone
 */
export function applyToneToPixels(data, tone) {
  const brightnessOffset = tone.brightness * 1.4;
  // Smooth photographic contrast curve: -100 -> 0.4, 0 -> 1.0, +100 -> 1.75
  const contrastFactor = tone.contrast >= 0
    ? 1 + (tone.contrast / 100) * 0.75
    : 1 + (tone.contrast / 100) * 0.6;
  const satFactor = tone.grayscale >= 100
    ? 0
    : Math.max(0, 1 + tone.saturation / 100);
  const warmR = tone.warmth * 0.42;
  const warmG = tone.warmth * 0.12;
  const warmB = -tone.warmth * 0.42;
  const sepiaAmt = clamp(tone.sepia / 100, 0, 1);
  const fadeLift = clamp(tone.fade / 100, 0, 1) * 32;
  const fadeScale = 1 - fadeLift / 255;

  for (let i = 0; i < data.length; i += 4) {
    let r = data[i];
    let g = data[i + 1];
    let b = data[i + 2];

    // Brightness + warmth
    r += brightnessOffset + warmR;
    g += brightnessOffset + warmG;
    b += brightnessOffset + warmB;

    // Contrast around mid-grey
    r = (r - 128) * contrastFactor + 128;
    g = (g - 128) * contrastFactor + 128;
    b = (b - 128) * contrastFactor + 128;

    // Saturation (Rec. 709 luma)
    if (satFactor !== 1) {
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = luma + (r - luma) * satFactor;
      g = luma + (g - luma) * satFactor;
      b = luma + (b - luma) * satFactor;
    }

    // Optional film sepia tint
    if (sepiaAmt > 0) {
      const sr = r * 0.393 + g * 0.769 + b * 0.189;
      const sg = r * 0.349 + g * 0.686 + b * 0.168;
      const sb = r * 0.272 + g * 0.534 + b * 0.131;
      r = r + (sr - r) * sepiaAmt;
      g = g + (sg - g) * sepiaAmt;
      b = b + (sb - b) * sepiaAmt;
    }

    // Matte / film lifted shadows
    if (fadeLift > 0) {
      r = r * fadeScale + fadeLift;
      g = g * fadeScale + fadeLift;
      b = b * fadeScale + fadeLift;
    }

    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
  }
}

/**
 * Bounding geometry for Lightroom-style crop and straighten context: the full
 * rotated image (`bboxW x bboxH`) surrounds the axis-aligned inscribed frame
 * (`fullW x fullH`) where normalized crop coordinates live.
 *
 * @param {number} naturalW
 * @param {number} naturalH
 * @param {PhotoEditState} edits
 */
export function cropContextBounds(naturalW, naturalH, edits) {
  const oriented = orientedSize(naturalW, naturalH, edits.rotation);
  const fullW = oriented.width;
  const fullH = oriented.height;
  if (!(fullW > 0 && fullH > 0)) {
    return {
      fullW: 0,
      fullH: 0,
      bboxW: 0,
      bboxH: 0,
      cover: 1,
      frameLeft: 0,
      frameTop: 0,
      frameWidth: 1,
      frameHeight: 1,
    };
  }
  const cover = straightenCoverScale(fullW, fullH, edits.straighten);
  const rad = (Math.abs(edits.straighten) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const bboxW = cover * (fullW * cos + fullH * sin);
  const bboxH = cover * (fullW * sin + fullH * cos);
  return {
    fullW,
    fullH,
    bboxW,
    bboxH,
    cover,
    frameLeft: (bboxW - fullW) / (2 * bboxW),
    frameTop: (bboxH - fullH) / (2 * bboxH),
    frameWidth: fullW / bboxW,
    frameHeight: fullH / bboxH,
  };
}

/**
 * Draw the edited image onto `canvas`.
 *
 * - When `cropContext` is true (Crop tab preview), the canvas shows the entire
 *   rotated and straightened image as context (including tilted corners that
 *   extend outside the crop frame) and dims everything outside `edits.crop`.
 * - When `applyCrop` is true (Adjust/Filters preview and full-res export), the
 *   canvas is sized tightly to the cropped output region.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {HTMLImageElement} image
 * @param {PhotoEditState} edits
 * @param {{ applyCrop?: boolean, cropContext?: boolean, maxDimension?: number }} [opts]
 */
export function renderEditedCanvas(canvas, image, edits, opts = {}) {
  const cropContext = opts.cropContext === true;
  const applyCrop = !cropContext && opts.applyCrop !== false;
  const maxDimension = opts.maxDimension || 0;
  const natW = image.naturalWidth || image.width;
  const natH = image.naturalHeight || image.height;
  if (!(natW > 0 && natH > 0)) return;

  const bounds = cropContextBounds(natW, natH, edits);
  const fullW = bounds.fullW;
  const fullH = bounds.fullH;
  const cover = bounds.cover;
  const crop = applyCrop ? edits.crop : FULL_CROP;

  let outW = cropContext
    ? Math.max(1, Math.round(bounds.bboxW))
    : Math.max(1, Math.round(fullW * crop.w));
  let outH = cropContext
    ? Math.max(1, Math.round(bounds.bboxH))
    : Math.max(1, Math.round(fullH * crop.h));
  let scale = 1;
  if (maxDimension > 0 && Math.max(outW, outH) > maxDimension) {
    scale = maxDimension / Math.max(outW, outH);
    outW = Math.max(1, Math.round(outW * scale));
    outH = Math.max(1, Math.round(outH * scale));
  }

  if (canvas.width !== outW) canvas.width = outW;
  if (canvas.height !== outH) canvas.height = outH;

  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return;

  ctx.save();
  ctx.clearRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  const centerX = cropContext ? outW / 2 : (0.5 - crop.x) * fullW * scale;
  const centerY = cropContext ? outH / 2 : (0.5 - crop.y) * fullH * scale;
  ctx.translate(centerX, centerY);

  ctx.scale(
    (edits.flipH ? -1 : 1) * cover * scale,
    (edits.flipV ? -1 : 1) * cover * scale,
  );
  ctx.rotate(((edits.rotation + edits.straighten) * Math.PI) / 180);
  ctx.drawImage(image, -natW / 2, -natH / 2, natW, natH);
  ctx.restore();

  const tone = resolveToneParams(edits);
  const needsPixels =
    tone.brightness !== 0 ||
    tone.contrast !== 0 ||
    tone.saturation !== 0 ||
    tone.warmth !== 0 ||
    tone.sepia !== 0 ||
    tone.fade !== 0 ||
    tone.grayscale !== 0;

  if (needsPixels) {
    const imgData = ctx.getImageData(0, 0, outW, outH);
    applyToneToPixels(imgData.data, tone);
    ctx.putImageData(imgData, 0, 0);
  }

  const cropX = cropContext
    ? (bounds.frameLeft + bounds.frameWidth * edits.crop.x) * outW
    : 0;
  const cropY = cropContext
    ? (bounds.frameTop + bounds.frameHeight * edits.crop.y) * outH
    : 0;
  const cropW = cropContext ? bounds.frameWidth * edits.crop.w * outW : outW;
  const cropH = cropContext ? bounds.frameHeight * edits.crop.h * outH : outH;

  if (tone.vignette !== 0) {
    const strength = (Math.abs(tone.vignette) / 100) * 0.78;
    const cx = cropX + cropW / 2;
    const cy = cropY + cropH / 2;
    const inner = Math.min(cropW, cropH) * 0.28;
    const outer = Math.hypot(cropW / 2, cropH / 2);
    const grad = ctx.createRadialGradient(cx, cy, inner, cx, cy, outer);
    const lightEdges = tone.vignette < 0;
    // color-scan: ignore-next-line -- photographic vignette radial gradient on image canvas
    grad.addColorStop(0, lightEdges ? "rgba(255, 255, 255, 0)" : "rgba(0, 0, 0, 0)");
    // color-scan: ignore-next-line -- photographic vignette radial gradient on image canvas
    grad.addColorStop(1, lightEdges ? `rgba(255, 255, 255, ${strength.toFixed(3)})` : `rgba(0, 0, 0, ${strength.toFixed(3)})`);
    ctx.save();
    if (cropContext) {
      ctx.beginPath();
      ctx.rect(cropX, cropY, cropW, cropH);
      ctx.clip();
    }
    ctx.fillStyle = grad;
    ctx.fillRect(cropX, cropY, cropW, cropH);
    ctx.restore();
  }

  if (cropContext) {
    // Dim the cropped-out area and rotated corners as Lightroom-style context.
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, outW, outH);
    ctx.rect(cropX, cropY, cropW, cropH);
    // color-scan: ignore-next-line -- Lightroom-style dimmed crop context overlay on canvas
    ctx.fillStyle = "rgba(0, 0, 0, 0.56)";
    ctx.fill("evenodd");
    ctx.restore();
  }
}

/**
 * Render the edited photo at full resolution and encode it as a Blob.
 *
 * @param {HTMLImageElement} image
 * @param {PhotoEditState} edits
 * @param {string} mime
 * @param {number | undefined} quality
 * @returns {Promise<Blob>}
 */
export async function exportEditedBlob(image, edits, mime, quality) {
  const canvas = document.createElement("canvas");
  renderEditedCanvas(canvas, image, edits, { applyCrop: true });
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Your browser could not encode this image."));
      },
      mime,
      quality,
    );
  });
}

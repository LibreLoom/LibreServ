/* eslint-disable react-refresh/only-export-components -- exports composable editor pieces used inline by PhotoLightbox */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import PropTypes from "prop-types";
import {
  Copy,
  Crop,
  Eye,
  FlipHorizontal2,
  FlipVertical2,
  Redo2,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Save,
  SlidersHorizontal,
  Sparkles,
  Undo2,
  X,
} from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import MediaSlider from "@libreloom/ui/components/ui/MediaSlider.jsx";
import { ActionTooltipGroup, Tooltip } from "@libreloom/ui/components/ui/Tooltip.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import useDialogFocus from "@libreloom/ui/hooks/useDialogFocus.js";
import { useShortcut } from "@libreloom/ui/context/ShortcutsContext.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import { M3_SPRING, M3_TIME, springStateAt } from "@libreloom/ui/motion/index.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { apiErrorMessage, apiFetch, postForm } from "../../lib/api.js";
import { joinPath, parentPath } from "../../lib/paths.js";
import { lockBodyScroll } from "../../utils/bodyScrollLock.js";
import { bumpPhotoRevision, withPhotoRevision } from "./photoRevisionStore.js";
import { fitPhotoSize } from "./photoFit.js";
import {
  ASPECT_PRESETS,
  DEFAULT_EDITS,
  FILTER_PRESETS,
  FULL_CROP,
  canOverwriteOriginal,
  computeOutputDimensions,
  cropContextBounds,
  cropForAspect,
  exportEditedBlob,
  exportSpecForName,
  flipCrop,
  hasEdits,
  isCropped,
  orientedSize,
  renderEditedCanvas,
  resizeCropRect,
  resolveAspectRatio,
  rotateCrop90,
} from "./photoEditorMath.js";

/** @typedef {import("./PhotoThumb.jsx").PhotosPhoto} PhotosPhoto */
/** @typedef {import("./photoEditorMath.js").PhotoEditState} PhotoEditState */
/** @typedef {import("./photoEditorMath.js").AspectId} AspectId */
/** @typedef {import("./photoEditorMath.js").FilterId} FilterId */

const EDITOR_Z_CLASS = "z-[90]";
const EDITOR_MODAL_Z_CLASS = "z-[100]";
const EDITOR_TOOLTIP_Z_CLASS = "z-[110]";
const MAX_HISTORY = 40;
/** Spring used for 90-degree rotations and horizontal/vertical flips. */
const TRANSFORM_SPRING = M3_SPRING.spatialDefault;
/** Cap live preview canvas pixels so pixel adjustments stay interactive. */
const PREVIEW_MAX_DIM = 1280;
/** Filter swatch preview size (px) rendered as a small version of the full image. */
const SWATCH_MAX_DIM = 320;

const TABS = [
  { value: "adjust", label: "Adjust", icon: SlidersHorizontal },
  { value: "crop", label: "Crop", icon: Crop },
  { value: "filters", label: "Filters", icon: Sparkles },
];

const ADJUST_CONTROLS = [
  { key: "brightness", label: "Brightness", min: -100, max: 100, step: 1 },
  { key: "contrast", label: "Contrast", min: -100, max: 100, step: 1 },
  { key: "saturation", label: "Saturation", min: -100, max: 100, step: 1 },
  { key: "warmth", label: "Warmth", min: -100, max: 100, step: 1 },
  { key: "vignette", label: "Vignette", min: -100, max: 100, step: 1 },
];

/** @type {readonly { id: "nw"|"n"|"ne"|"e"|"se"|"s"|"sw"|"w", label: string, posClass: string, cursorClass: string }[]} */
const CROP_HANDLES = [
  { id: "nw", label: "Resize top-left corner", posClass: "-top-3 -left-3", cursorClass: "cursor-nwse-resize" },
  { id: "n", label: "Resize top edge", posClass: "-top-3 left-1/2 -translate-x-1/2", cursorClass: "cursor-ns-resize" },
  { id: "ne", label: "Resize top-right corner", posClass: "-top-3 -right-3", cursorClass: "cursor-nesw-resize" },
  { id: "e", label: "Resize right edge", posClass: "top-1/2 -right-3 -translate-y-1/2", cursorClass: "cursor-ew-resize" },
  { id: "se", label: "Resize bottom-right corner", posClass: "-bottom-3 -right-3", cursorClass: "cursor-nwse-resize" },
  { id: "s", label: "Resize bottom edge", posClass: "-bottom-3 left-1/2 -translate-x-1/2", cursorClass: "cursor-ns-resize" },
  { id: "sw", label: "Resize bottom-left corner", posClass: "-bottom-3 -left-3", cursorClass: "cursor-nesw-resize" },
  { id: "w", label: "Resize left edge", posClass: "top-1/2 -left-3 -translate-y-1/2", cursorClass: "cursor-ew-resize" },
];

function formatSigned(value, unit = "") {
  const rounded = Math.round(value * 10) / 10;
  if (rounded === 0) return `0${unit}`;
  return `${rounded > 0 ? "+" : ""}${rounded}${unit}`;
}

/**
 * Slider row using Luna's shared MediaSlider mapped onto [min, max].
 * Clicking the value readout resets that adjustment back to 0.
 *
 * @param {{
 *   label: string,
 *   slot: string,
 *   value: number,
 *   min: number,
 *   max: number,
 *   step: number,
 *   unit?: string,
 *   onChange: (value: number) => void,
 *   onDragStart?: () => void,
 *   onDragEnd?: () => void,
 *   onReset: () => void,
 * }} props
 */
function AdjustSliderRow({
  label,
  slot,
  value,
  min,
  max,
  step,
  unit = "",
  onChange,
  onDragStart,
  onDragEnd,
  onReset,
}) {
  const draggingRef = useRef(false);
  const range = max - min;
  const sliderValue = value - min;
  const valueText = formatSigned(value, unit);
  const nonZero = Math.abs(value) > 0.001;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm text-primary">{label}</span>
        <button
          type="button"
          onClick={() => {
            if (!nonZero) return;
            haptic("light");
            onReset();
          }}
          disabled={!nonZero}
          aria-label={`Reset ${label.toLowerCase()}`}
          title={nonZero ? `Reset ${label.toLowerCase()}` : undefined}
          className={`m-press rounded-pill px-2 py-0.5 font-mono text-xs tabular-nums outline-none no-focus-outline focus-visible:ring-2 focus-visible:ring-accent ${
            nonZero
              ? "surface-primary cursor-pointer"
              : "text-primary cursor-default"
          }`}
        >
          {valueText}
        </button>
      </div>
      <MediaSlider
        label={label}
        slot={slot}
        value={sliderValue}
        max={range}
        step={step}
        pageStep={step * 10}
        valueText={valueText}
        onDrag={(next) => {
          if (next !== null && !draggingRef.current) {
            draggingRef.current = true;
            onDragStart?.();
          } else if (next === null && draggingRef.current) {
            draggingRef.current = false;
            onDragEnd?.();
          }
        }}
        onChange={(next) => {
          const raw = min + next;
          const snapped = Math.round(raw / step) * step;
          onChange(Math.min(max, Math.max(min, snapped)));
        }}
      />
    </div>
  );
}

AdjustSliderRow.propTypes = {
  label: PropTypes.string.isRequired,
  slot: PropTypes.string.isRequired,
  value: PropTypes.number.isRequired,
  min: PropTypes.number.isRequired,
  max: PropTypes.number.isRequired,
  step: PropTypes.number.isRequired,
  unit: PropTypes.string,
  onChange: PropTypes.func.isRequired,
  onDragStart: PropTypes.func,
  onDragEnd: PropTypes.func,
  onReset: PropTypes.func.isRequired,
};

/**
 * State and actions for one photo editing session. Runs idle when `active` is
 * false so PhotoLightbox can mount the editor chrome inline without fetching
 * or decoding anything until the user actually clicks Edit.
 *
 * @param {{
 *   active: boolean,
 *   photo: PhotosPhoto | null | undefined,
 *   src: string,
 *   onExit: () => void,
 *   onSaved?: (result: { mode: "overwrite" | "copy", driveId: string, path: string, name: string }) => void,
 *   registerEscape?: boolean,
 * }} opts
 */
export function usePhotoEditorSession({
  active,
  photo,
  src,
  onExit,
  onSaved,
  registerEscape = false,
}) {
  const { addToast } = useToast();
  const canvasRef = useRef(/** @type {HTMLCanvasElement|null} */ (null));
  const transformFrameRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const cropFrameRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const prevTransformRef = useRef(
    /** @type {{ rotation: number, flipH: boolean, flipV: boolean, w: number, h: number }|null} */ (null),
  );
  const transformAnimRef = useRef(
    /** @type {{
     *   raf: number,
     *   startT: number,
     *   rz: number, vrz: number,
     *   rx: number, vrx: number,
     *   ry: number, vry: number,
     *   sc: number, vsc: number,
     * }|null} */ (null),
  );

  const [tab, setTab] = useState(/** @type {"adjust"|"crop"|"filters"} */ ("adjust"));
  const [comparing, setComparing] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [savingMode, setSavingMode] = useState(/** @type {"overwrite"|"copy"|null} */ (null));
  const [saveError, setSaveError] = useState(/** @type {string|null} */ (null));

  const [image, setImage] = useState(/** @type {HTMLImageElement|null} */ (null));
  const [loadState, setLoadState] = useState(/** @type {"idle"|"loading"|"ready"|"error"} */ ("idle"));
  const [loadError, setLoadError] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);

  const [history, setHistory] = useState(
    /** @type {{ past: PhotoEditState[], present: PhotoEditState, future: PhotoEditState[] }} */ ({
      past: [],
      present: DEFAULT_EDITS,
      future: [],
    }),
  );
  const dragBeforeRef = useRef(/** @type {PhotoEditState|null} */ (null));
  const cropDragRef = useRef(
    /** @type {{
     *   pointerId: number,
     *   handle: "move"|"n"|"s"|"e"|"w"|"nw"|"ne"|"sw"|"se",
     *   startX: number,
     *   startY: number,
     *   boxW: number,
     *   boxH: number,
     *   startCrop: import("./photoEditorMath.js").CropRect,
     *   before: PhotoEditState,
     * }|null} */ (null),
  );
  const [cropDragging, setCropDragging] = useState(false);

  const photoName = photo?.name || "";
  const photoDriveId = photo?.drive_id || "";
  const photoPath = photo?.path || "";

  const effectiveSrc = useMemo(
    () => (active && src ? withPhotoRevision(src, photoDriveId, photoPath) : ""),
    [active, src, photoDriveId, photoPath],
  );

  // Reset session state each time editing opens on a photo (or reloads).
  const sessionKey = active ? `${photoDriveId}\0${photoPath}\0${effectiveSrc}\0${reloadNonce}` : "";
  const [sessionScope, setSessionScope] = useState(sessionKey);
  if (sessionScope !== sessionKey) {
    setSessionScope(sessionKey);
    if (active) {
      const samePhoto = sessionScope.startsWith(`${photoDriveId}\0${photoPath}\0`) && sessionScope !== "";
      setLoadState("loading");
      setLoadError("");
      setImage(null);
      if (!samePhoto) {
        setTab("adjust");
        setComparing(false);
        setDiscardOpen(false);
        setSaveError(null);
        setHistory({ past: [], present: DEFAULT_EDITS, future: [] });
      }
    } else {
      setComparing(false);
      setDiscardOpen(false);
      setSaveError(null);
      setLoadState("idle");
      setImage(null);
    }
  }

  // Clear any live transform spring when closing or unmounting.
  useEffect(() => {
    if (!active) {
      prevTransformRef.current = null;
      if (transformAnimRef.current != null) {
        cancelAnimationFrame(transformAnimRef.current.raf);
        transformAnimRef.current = null;
      }
    }
  }, [active]);

  useEffect(() => () => {
    if (transformAnimRef.current != null) {
      cancelAnimationFrame(transformAnimRef.current.raf);
      transformAnimRef.current = null;
    }
  }, []);

  const edits = history.present;
  const dirty = useMemo(() => hasEdits(edits), [edits]);
  const canOverwrite = useMemo(() => canOverwriteOriginal(photoName), [photoName]);
  const busy = savingMode !== null;

  const natW = image?.naturalWidth || photo?.width || 0;
  const natH = image?.naturalHeight || photo?.height || 0;
  const oriented = useMemo(() => orientedSize(natW, natH, edits.rotation), [natW, natH, edits.rotation]);
  const outputDims = useMemo(() => computeOutputDimensions(natW, natH, edits), [natW, natH, edits]);
  const cropBounds = useMemo(() => cropContextBounds(natW, natH, edits), [natW, natH, edits]);

  // Load the source image via authenticated fetch -> blob URL so the canvas
  // stays untainted and session cookies are always included.
  useEffect(() => {
    if (!active || !effectiveSrc) return undefined;
    const controller = new AbortController();
    let objectUrl = "";
    let cancelled = false;

    (async () => {
      try {
        const res = await apiFetch(effectiveSrc, { signal: controller.signal });
        if (!res.ok) {
          throw new Error("Luna couldn't open this photo for editing.");
        }
        const blob = await res.blob();
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = () => reject(new Error("Your browser couldn't decode this image."));
          img.src = objectUrl;
        });
        if (cancelled) return;
        setImage(img);
        setLoadState("ready");
      } catch (err) {
        if (cancelled || /** @type {any} */ (err)?.name === "AbortError") return;
        setLoadError(apiErrorMessage(err, "Luna couldn't open this photo for editing."));
        setLoadState("error");
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [active, effectiveSrc, reloadNonce]);

  // Build crisp small previews from the full edited image when the Filters tab
  // is open. Depends on geometry and slider values (not the selected filter)
  // so picking different filters does not regenerate the swatches.
  const swatches = useMemo(() => {
    /** @type {Record<string, string>} */
    const next = {};
    if (!active || !image || tab !== "filters" || typeof document === "undefined") return next;
    const baseEdits = {
      rotation: edits.rotation,
      straighten: edits.straighten,
      flipH: edits.flipH,
      flipV: edits.flipV,
      crop: edits.crop,
      aspect: edits.aspect,
      brightness: edits.brightness,
      contrast: edits.contrast,
      saturation: edits.saturation,
      warmth: edits.warmth,
      vignette: edits.vignette,
    };
    const canvas = document.createElement("canvas");
    for (const preset of FILTER_PRESETS) {
      renderEditedCanvas(
        canvas,
        image,
        { ...baseEdits, filter: preset.id },
        { applyCrop: true, maxDimension: SWATCH_MAX_DIM },
      );
      try {
        next[preset.id] = canvas.toDataURL("image/jpeg", 0.85);
      } catch {
        next[preset.id] = "";
      }
    }
    return next;
  }, [
    active,
    image,
    tab,
    edits.rotation,
    edits.straighten,
    edits.flipH,
    edits.flipV,
    edits.crop,
    edits.aspect,
    edits.brightness,
    edits.contrast,
    edits.saturation,
    edits.warmth,
    edits.vignette,
  ]);

  // Render the live canvas whenever edits, tab, or comparison state change.
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!active || !canvas || !image || loadState !== "ready") return;
    const activeEdits = comparing ? DEFAULT_EDITS : edits;
    const cropContext = !comparing && tab === "crop";
    renderEditedCanvas(canvas, image, activeEdits, {
      cropContext,
      applyCrop: !comparing && tab !== "crop",
      maxDimension: PREVIEW_MAX_DIM,
    });
  }, [active, image, loadState, edits, tab, comparing]);

  // Animate 90-degree rotations and horizontal/vertical flips on the M3
  // Expressive spatial spring. Rapid clicks accumulate onto the live spring
  // state so chained rotations spin smoothly without snapping.
  useLayoutEffect(() => {
    const frame = transformFrameRef.current;
    const canvas = canvasRef.current;
    if (!active || !frame || !canvas || !image || loadState !== "ready") return undefined;

    const cur = {
      rotation: comparing ? 0 : edits.rotation,
      flipH: comparing ? false : edits.flipH,
      flipV: comparing ? false : edits.flipV,
      w: canvas.offsetWidth,
      h: canvas.offsetHeight,
    };

    const prev = prevTransformRef.current;
    prevTransformRef.current = cur;
    if (!prev || motionIsInstant()) {
      frame.style.transform = "";
      return undefined;
    }

    let dRot = (cur.rotation - prev.rotation) % 360;
    if (dRot > 180) dRot -= 360;
    if (dRot < -180) dRot += 360;
    const flippedH = cur.flipH !== prev.flipH;
    const flippedV = cur.flipV !== prev.flipV;

    if (dRot === 0 && !flippedH && !flippedV) return undefined;

    const now = performance.now();
    let rz = 0;
    let vrz = 0;
    let rx = 0;
    let vrx = 0;
    let ry = 0;
    let vry = 0;
    let sc = 0;
    let vsc = 0;

    const live = transformAnimRef.current;
    if (live) {
      cancelAnimationFrame(live.raf);
      const elapsed = Math.max(0, (now - live.startT) / 1000);
      const sRz = springStateAt(TRANSFORM_SPRING, { from: live.rz, to: 0, velocity: live.vrz }, elapsed);
      const sRx = springStateAt(TRANSFORM_SPRING, { from: live.rx, to: 0, velocity: live.vrx }, elapsed);
      const sRy = springStateAt(TRANSFORM_SPRING, { from: live.ry, to: 0, velocity: live.vry }, elapsed);
      const sSc = springStateAt(TRANSFORM_SPRING, { from: live.sc, to: 0, velocity: live.vsc }, elapsed);
      rz = sRz.value;
      vrz = sRz.velocity;
      rx = sRx.value;
      vrx = sRx.velocity;
      ry = sRy.value;
      vry = sRy.velocity;
      sc = sSc.value;
      vsc = sSc.velocity;
    }

    rz -= dRot;
    if (flippedH) ry += 180;
    if (flippedV) rx += 180;
    if (Math.abs(dRot) === 90 && prev.w > 0 && cur.h > 0) {
      const ratio = Math.min(2, Math.max(0.5, prev.w / cur.h));
      sc = ratio - 1;
    }

    const anim = {
      raf: 0,
      startT: now,
      rz,
      vrz,
      rx,
      vrx,
      ry,
      vry,
      sc,
      vsc,
    };
    transformAnimRef.current = anim;

    const applyTransform = (z, x, y, scaleOffset) => {
      const parts = [];
      if (Math.abs(x) > 0.05 || Math.abs(y) > 0.05) {
        parts.push("perspective(1200px)");
      }
      if (Math.abs(z) > 0.05) parts.push(`rotateZ(${z.toFixed(2)}deg)`);
      if (Math.abs(y) > 0.05) parts.push(`rotateY(${y.toFixed(2)}deg)`);
      if (Math.abs(x) > 0.05) parts.push(`rotateX(${x.toFixed(2)}deg)`);
      if (Math.abs(scaleOffset) > 0.001) parts.push(`scale(${(1 + scaleOffset).toFixed(4)})`);
      frame.style.transform = parts.join(" ");
    };

    applyTransform(rz, rx, ry, sc);

    const tick = (t) => {
      if (transformAnimRef.current !== anim) return;
      const elapsed = Math.max(0, (t - anim.startT) / 1000);
      const sRz = springStateAt(TRANSFORM_SPRING, { from: anim.rz, to: 0, velocity: anim.vrz }, elapsed);
      const sRx = springStateAt(TRANSFORM_SPRING, { from: anim.rx, to: 0, velocity: anim.vrx }, elapsed);
      const sRy = springStateAt(TRANSFORM_SPRING, { from: anim.ry, to: 0, velocity: anim.vry }, elapsed);
      const sSc = springStateAt(TRANSFORM_SPRING, { from: anim.sc, to: 0, velocity: anim.vsc }, elapsed);

      const done =
        Math.abs(sRz.value) < 0.15 && Math.abs(sRz.velocity) < 2 &&
        Math.abs(sRx.value) < 0.15 && Math.abs(sRx.velocity) < 2 &&
        Math.abs(sRy.value) < 0.15 && Math.abs(sRy.velocity) < 2 &&
        Math.abs(sSc.value) < 0.002 && Math.abs(sSc.velocity) < 0.05;

      if (done || elapsed > 1.2) {
        transformAnimRef.current = null;
        frame.style.transform = "";
        return;
      }

      applyTransform(sRz.value, sRx.value, sRy.value, sSc.value);
      anim.raf = requestAnimationFrame(tick);
    };

    anim.raf = requestAnimationFrame(tick);
    return undefined;
  }, [active, image, loadState, comparing, edits.rotation, edits.flipH, edits.flipV]);

  const commitChange = useCallback((/** @type {(cur: PhotoEditState) => PhotoEditState} */ updater) => {
    setSaveError(null);
    setHistory((prev) => {
      const next = updater(prev.present);
      if (next === prev.present) return prev;
      const past = [...prev.past, prev.present].slice(-MAX_HISTORY);
      return { past, present: next, future: [] };
    });
  }, []);

  const previewChange = useCallback((/** @type {(cur: PhotoEditState) => PhotoEditState} */ updater) => {
    setSaveError(null);
    setHistory((prev) => {
      const next = updater(prev.present);
      if (next === prev.present) return prev;
      return { ...prev, present: next };
    });
  }, []);

  const beginContinuousDrag = useCallback(() => {
    setHistory((prev) => {
      dragBeforeRef.current = prev.present;
      return prev;
    });
  }, []);

  const endContinuousDrag = useCallback(() => {
    const before = dragBeforeRef.current;
    dragBeforeRef.current = null;
    if (!before) return;
    setHistory((prev) => {
      if (JSON.stringify(prev.present) === JSON.stringify(before)) return prev;
      const past = [...prev.past, before].slice(-MAX_HISTORY);
      return { past, present: prev.present, future: [] };
    });
  }, []);

  const undo = useCallback(() => {
    setSaveError(null);
    setHistory((prev) => {
      if (prev.past.length === 0) return prev;
      const previous = prev.past[prev.past.length - 1];
      return {
        past: prev.past.slice(0, -1),
        present: previous,
        future: [prev.present, ...prev.future].slice(0, MAX_HISTORY),
      };
    });
  }, []);

  const redo = useCallback(() => {
    setSaveError(null);
    setHistory((prev) => {
      if (prev.future.length === 0) return prev;
      const next = prev.future[0];
      return {
        past: [...prev.past, prev.present].slice(-MAX_HISTORY),
        present: next,
        future: prev.future.slice(1),
      };
    });
  }, []);

  const resetAll = useCallback(() => {
    if (!dirty) return;
    commitChange(() => DEFAULT_EDITS);
  }, [dirty, commitChange]);

  const requestClose = useCallback(() => {
    if (busy) return;
    if (dirty) {
      setDiscardOpen(true);
      return;
    }
    onExit();
  }, [busy, dirty, onExit]);

  const confirmDiscard = useCallback(() => {
    setDiscardOpen(false);
    onExit();
  }, [onExit]);

  const handleSave = useCallback(async (/** @type {boolean} */ saveAsCopy) => {
    if (!image || !photoDriveId || !photoPath || busy) return;
    const asCopy = saveAsCopy || !canOverwrite;
    const mode = asCopy ? "copy" : "overwrite";
    setSavingMode(mode);
    setSaveError(null);

    try {
      const spec = exportSpecForName(photoName, asCopy);
      const blob = await exportEditedBlob(image, edits, spec.mime, spec.quality);
      const folder = parentPath(photoPath) ?? "";
      const file = new File([blob], spec.filename, { type: spec.mime });
      const form = new FormData();
      form.append("path", folder);
      form.append("file", file, spec.filename);

      const conflict = asCopy ? "keep_both=1" : "overwrite=1";
      const entry = await postForm(
        `/api/v1/drives/${photoDriveId}/files/upload?path=${encodeURIComponent(folder)}&${conflict}`,
        form,
      );

      const savedName = entry?.name || spec.filename;
      const savedPath = joinPath(folder, savedName);
      if (!asCopy) {
        bumpPhotoRevision(photoDriveId, photoPath);
      }
      addToast({
        type: "success",
        message: asCopy ? `Saved copy as ${savedName}.` : "Photo saved.",
      });
      onSaved?.({
        mode,
        driveId: photoDriveId,
        path: savedPath,
        name: savedName,
      });
      onExit();
    } catch (err) {
      haptic("error");
      setSaveError(apiErrorMessage(err, "Luna couldn't save your edited photo. Try again."));
    } finally {
      setSavingMode(null);
    }
  }, [image, photoDriveId, photoPath, photoName, busy, canOverwrite, edits, addToast, onSaved, onExit]);

  const rotate = useCallback((/** @type {"cw"|"ccw"} */ dir) => {
    commitChange((cur) => {
      const delta = dir === "cw" ? 90 : 270;
      const nextRotation = /** @type {0|90|180|270} */ ((cur.rotation + delta) % 360);
      return {
        ...cur,
        rotation: nextRotation,
        crop: rotateCrop90(cur.crop, dir),
      };
    });
  }, [commitChange]);

  const flip = useCallback((/** @type {"h"|"v"} */ axis) => {
    commitChange((cur) => ({
      ...cur,
      flipH: axis === "h" ? !cur.flipH : cur.flipH,
      flipV: axis === "v" ? !cur.flipV : cur.flipV,
      crop: flipCrop(cur.crop, axis),
    }));
  }, [commitChange]);

  const selectAspect = useCallback((/** @type {AspectId} */ aspect) => {
    commitChange((cur) => {
      const ratio = resolveAspectRatio(aspect, oriented.width, oriented.height);
      return {
        ...cur,
        aspect,
        crop: ratio ? cropForAspect(cur.crop, ratio, oriented.width, oriented.height) : cur.crop,
      };
    });
  }, [commitChange, oriented.width, oriented.height]);

  const resetCrop = useCallback(() => {
    commitChange((cur) => ({
      ...cur,
      crop: FULL_CROP,
      aspect: "free",
      straighten: 0,
    }));
  }, [commitChange]);

  const startCropDrag = useCallback((
    /** @type {import("react").PointerEvent} */ event,
    /** @type {"move"|"n"|"s"|"e"|"w"|"nw"|"ne"|"sw"|"se"} */ handle,
  ) => {
    if (event.button !== 0 || comparing) return;
    const frame = cropFrameRef.current;
    if (!frame) return;
    const rect = frame.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    haptic("rigid");
    cropDragRef.current = {
      pointerId: event.pointerId,
      handle,
      startX: event.clientX,
      startY: event.clientY,
      boxW: rect.width,
      boxH: rect.height,
      startCrop: edits.crop,
      before: edits,
    };
    setCropDragging(true);
  }, [comparing, edits]);

  const moveCropDrag = useCallback((/** @type {import("react").PointerEvent} */ event) => {
    const drag = cropDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dxNorm = (event.clientX - drag.startX) / drag.boxW;
    const dyNorm = (event.clientY - drag.startY) / drag.boxH;
    const ratio = resolveAspectRatio(drag.before.aspect, oriented.width, oriented.height);
    const nextCrop = resizeCropRect(
      drag.startCrop,
      drag.handle,
      dxNorm,
      dyNorm,
      ratio,
      oriented.width,
      oriented.height,
    );
    previewChange((cur) => ({ ...cur, crop: nextCrop }));
  }, [oriented.width, oriented.height, previewChange]);

  const endCropDrag = useCallback((/** @type {import("react").PointerEvent} */ event) => {
    const drag = cropDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    cropDragRef.current = null;
    setCropDragging(false);
    haptic("light");
    setHistory((prev) => {
      if (JSON.stringify(prev.present) === JSON.stringify(drag.before)) return prev;
      const past = [...prev.past, drag.before].slice(-MAX_HISTORY);
      return { past, present: prev.present, future: [] };
    });
  }, []);

  useShortcut("Escape", requestClose, {
    label: "Close photo editor",
    group: "Photo editor",
    priority: 2,
    allowInModal: true,
    enabled: active && registerEscape && !discardOpen,
  });
  useShortcut("Mod+Z", undo, {
    label: "Undo photo edit",
    group: "Photo editor",
    priority: 2,
    allowInModal: true,
    enabled: active && !discardOpen && history.past.length > 0 && !busy,
  });
  useShortcut("Mod+Shift+Z", redo, {
    label: "Redo photo edit",
    group: "Photo editor",
    priority: 2,
    allowInModal: true,
    enabled: active && !discardOpen && history.future.length > 0 && !busy,
  });
  useShortcut("Mod+S", () => void handleSave(!canOverwrite), {
    label: "Save edited photo",
    group: "Photo editor",
    priority: 2,
    allowInModal: true,
    enabled: active && !discardOpen && loadState === "ready" && dirty && !busy,
  });

  const retryLoad = useCallback(() => setReloadNonce((n) => n + 1), []);

  return {
    active,
    canvasRef,
    transformFrameRef,
    cropFrameRef,
    tab,
    setTab,
    comparing,
    setComparing,
    discardOpen,
    setDiscardOpen,
    savingMode,
    saveError,
    loadState,
    loadError,
    retryLoad,
    edits,
    dirty,
    canOverwrite,
    busy,
    natW,
    natH,
    outputDims,
    cropBounds,
    cropDragging,
    swatches,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    undo,
    redo,
    resetAll,
    requestClose,
    confirmDiscard,
    handleSave,
    rotate,
    flip,
    selectAspect,
    resetCrop,
    commitChange,
    previewChange,
    beginContinuousDrag,
    endContinuousDrag,
    startCropDrag,
    moveCropDrag,
    endCropDrag,
  };
}

/** @typedef {ReturnType<typeof usePhotoEditorSession>} PhotoEditorSession */

/**
 * Header controls rendered on the right side of the top bar while editing.
 *
 * @param {{
 *   session: PhotoEditorSession,
 *   cancelRef?: import("react").RefObject<HTMLButtonElement | null>,
 * }} props
 */
export function PhotoEditorHeaderActions({ session, cancelRef }) {
  const {
    outputDims,
    canUndo,
    canRedo,
    comparing,
    setComparing,
    dirty,
    busy,
    canOverwrite,
    loadState,
    savingMode,
    undo,
    redo,
    resetAll,
    requestClose,
    handleSave,
  } = session;

  return (
    <div className="m-late flex flex-wrap items-center justify-end gap-1.5">
      {outputDims.width > 0 && outputDims.height > 0 && (
        <span
          data-slot="photo-editor-dimensions"
          className="hidden shrink-0 rounded-pill surface-secondary px-2.5 py-0.5 font-mono text-xs tabular-nums sm:inline-block"
        >
          {outputDims.width} x {outputDims.height}
        </span>
      )}
      <ActionTooltipGroup className="flex items-center gap-1">
        <Tooltip content="Undo" popupClassName={EDITOR_TOOLTIP_Z_CLASS}>
          <Button
            variant="ghost"
            surface="primary"
            size="icon"
            aria-label="Undo"
            disabled={!canUndo || busy}
            onClick={undo}
          >
            <Undo2 size={ICON_SIZE.sm} aria-hidden="true" />
          </Button>
        </Tooltip>
        <Tooltip content="Redo" popupClassName={EDITOR_TOOLTIP_Z_CLASS}>
          <Button
            variant="ghost"
            surface="primary"
            size="icon"
            aria-label="Redo"
            disabled={!canRedo || busy}
            onClick={redo}
          >
            <Redo2 size={ICON_SIZE.sm} aria-hidden="true" />
          </Button>
        </Tooltip>
        <Tooltip content={comparing ? "Show edited" : "Compare original"} popupClassName={EDITOR_TOOLTIP_Z_CLASS}>
          <Button
            variant="ghost"
            surface="primary"
            size="icon"
            aria-label={comparing ? "Show edited" : "Compare original"}
            aria-pressed={comparing}
            disabled={!dirty || busy}
            onPointerDown={() => {
              if (dirty && !busy) setComparing(true);
            }}
            onPointerUp={() => setComparing(false)}
            onPointerLeave={() => setComparing(false)}
            onPointerCancel={() => setComparing(false)}
            onClick={(event) => {
              if (event.detail === 0) setComparing((v) => !v);
            }}
          >
            <Eye size={ICON_SIZE.sm} aria-hidden="true" />
          </Button>
        </Tooltip>
        <Tooltip content="Reset all" popupClassName={EDITOR_TOOLTIP_Z_CLASS}>
          <Button
            variant="ghost"
            surface="primary"
            size="icon"
            aria-label="Reset all"
            disabled={!dirty || busy}
            onClick={resetAll}
          >
            <RotateCcw size={ICON_SIZE.sm} aria-hidden="true" />
          </Button>
        </Tooltip>
      </ActionTooltipGroup>

      <Button
        ref={cancelRef}
        variant="outline"
        surface="primary"
        size="sm"
        disabled={busy}
        onClick={requestClose}
      >
        <X size={ICON_SIZE.sm} aria-hidden="true" />
        Cancel
      </Button>

      {canOverwrite ? (
        <>
          <Button
            variant="outline"
            surface="primary"
            size="sm"
            loading={savingMode === "copy"}
            disabled={loadState !== "ready" || !dirty || busy}
            onClick={() => void handleSave(true)}
          >
            <Copy size={ICON_SIZE.sm} aria-hidden="true" />
            Save as copy
          </Button>
          <Button
            variant="secondary"
            surface="primary"
            size="sm"
            loading={savingMode === "overwrite"}
            disabled={loadState !== "ready" || !dirty || busy}
            onClick={() => void handleSave(false)}
          >
            <Save size={ICON_SIZE.sm} aria-hidden="true" />
            Save
          </Button>
        </>
      ) : (
        <Button
          variant="secondary"
          surface="primary"
          size="sm"
          loading={savingMode === "copy"}
          disabled={loadState !== "ready" || !dirty || busy}
          onClick={() => void handleSave(true)}
        >
          <Save size={ICON_SIZE.sm} aria-hidden="true" />
          Save copy
        </Button>
      )}
    </div>
  );
}

/**
 * Interactive canvas + Lightroom-style crop overlay. Renders in place inside
 * the photo stage only when decoded (keeping the underlying lightbox photo
 * visible during the brief decode so the image never blinks black).
 *
 * @param {{
 *   session: PhotoEditorSession,
 *   className?: string,
 * }} props
 */
export function PhotoEditorStage({ session, className = "" }) {
  const {
    canvasRef,
    transformFrameRef,
    cropFrameRef,
    tab,
    comparing,
    loadState,
    loadError,
    retryLoad,
    edits,
    natW,
    natH,
    outputDims,
    cropBounds,
    cropDragging,
    startCropDrag,
    moveCropDrag,
    endCropDrag,
  } = session;

  const stageRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const cropZoomRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const prevCropViewRef = useRef(
    /** @type {{ inCrop: boolean, visW: number, visH: number, offsetX: number, offsetY: number }|null} */ (null),
  );
  const cropAnimRef = useRef(
    /** @type {{ raf: number, startT: number, tx: number, vtx: number, ty: number, vty: number, sc: number, vsc: number }|null} */ (null),
  );
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 });
  const showCropOverlay = loadState === "ready" && tab === "crop" && !comparing;
  const [cropOverlayVisible, setCropOverlayVisible] = useState(
    () => showCropOverlay && motionIsInstant(),
  );
  const [seenCropOverlay, setSeenCropOverlay] = useState(showCropOverlay);
  if (seenCropOverlay !== showCropOverlay) {
    setSeenCropOverlay(showCropOverlay);
    setCropOverlayVisible(showCropOverlay && motionIsInstant());
  }

  useEffect(() => {
    if (!showCropOverlay || cropOverlayVisible) return undefined;
    let frame2 = 0;
    const frame1 = requestAnimationFrame(() => {
      frame2 = requestAnimationFrame(() => setCropOverlayVisible(true));
    });
    return () => {
      cancelAnimationFrame(frame1);
      if (frame2) cancelAnimationFrame(frame2);
    };
  }, [showCropOverlay, cropOverlayVisible]);

  useEffect(() => () => {
    if (cropAnimRef.current != null) {
      cancelAnimationFrame(cropAnimRef.current.raf);
      cropAnimRef.current = null;
    }
  }, []);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return undefined;
    const read = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      setStageSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    read();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", read);
      return () => window.removeEventListener("resize", read);
    }
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [loadState]);

  const contentW = comparing
    ? natW
    : showCropOverlay
      ? cropBounds.bboxW
      : outputDims.width;
  const contentH = comparing
    ? natH
    : showCropOverlay
      ? cropBounds.bboxH
      : outputDims.height;
  // Padding inside the stage leaves breathing room for crop corner handles
  // without clipping them at the edge of the viewport.
  const pad = showCropOverlay ? 24 : 0;
  const fitted = loadState === "ready"
    ? fitPhotoSize(
      Math.max(1, stageSize.w - 16 - pad),
      Math.max(1, stageSize.h - pad),
      contentW,
      contentH,
    )
    : null;

  // Smoothly spring the photo between full-frame Adjust/Filters and the
  // slightly inset Crop view (zooming out from or into the active crop box).
  useLayoutEffect(() => {
    const zoomEl = cropZoomRef.current;
    if (!zoomEl || !fitted || loadState !== "ready") {
      if (loadState !== "ready") prevCropViewRef.current = null;
      return undefined;
    }

    let visW = fitted.width;
    let visH = fitted.height;
    let offsetX = 0;
    let offsetY = 0;
    if (showCropOverlay) {
      const frameLeft = cropBounds.frameLeft * fitted.width;
      const frameTop = cropBounds.frameTop * fitted.height;
      const frameW = cropBounds.frameWidth * fitted.width;
      const frameH = cropBounds.frameHeight * fitted.height;
      visW = Math.max(1, frameW * edits.crop.w);
      visH = Math.max(1, frameH * edits.crop.h);
      const cx = frameLeft + frameW * (edits.crop.x + edits.crop.w / 2);
      const cy = frameTop + frameH * (edits.crop.y + edits.crop.h / 2);
      offsetX = cx - fitted.width / 2;
      offsetY = cy - fitted.height / 2;
    }

    const cur = { inCrop: showCropOverlay, visW, visH, offsetX, offsetY };
    const prev = prevCropViewRef.current;
    prevCropViewRef.current = cur;

    if (!prev || prev.inCrop === cur.inCrop || motionIsInstant()) {
      return undefined;
    }

    const now = performance.now();
    let curTx = 0;
    let curTy = 0;
    let curSc = 0;
    let vtx = 0;
    let vty = 0;
    let vsc = 0;

    const live = cropAnimRef.current;
    if (live) {
      cancelAnimationFrame(live.raf);
      const elapsed = Math.max(0, (now - live.startT) / 1000);
      const sTx = springStateAt(TRANSFORM_SPRING, { from: live.tx, to: 0, velocity: live.vtx }, elapsed);
      const sTy = springStateAt(TRANSFORM_SPRING, { from: live.ty, to: 0, velocity: live.vty }, elapsed);
      const sSc = springStateAt(TRANSFORM_SPRING, { from: live.sc, to: 0, velocity: live.vsc }, elapsed);
      curTx = sTx.value;
      vtx = sTx.velocity;
      curTy = sTy.value;
      vty = sTy.velocity;
      curSc = sSc.value;
      vsc = sSc.velocity;
    }

    const scaleRatio = Math.min(3, Math.max(0.35, (prev.visW * (1 + curSc)) / cur.visW));
    const startTx = prev.offsetX + curTx - scaleRatio * cur.offsetX;
    const startTy = prev.offsetY + curTy - scaleRatio * cur.offsetY;
    const startSc = scaleRatio - 1;

    const anim = {
      raf: 0,
      startT: now,
      tx: startTx,
      vtx,
      ty: startTy,
      vty,
      sc: startSc,
      vsc,
    };
    cropAnimRef.current = anim;

    const apply = (tx, ty, sc) => {
      zoomEl.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${(1 + sc).toFixed(4)})`;
    };
    apply(startTx, startTy, startSc);

    const tick = (t) => {
      if (cropAnimRef.current !== anim) return;
      const elapsed = Math.max(0, (t - anim.startT) / 1000);
      const sTx = springStateAt(TRANSFORM_SPRING, { from: anim.tx, to: 0, velocity: anim.vtx }, elapsed);
      const sTy = springStateAt(TRANSFORM_SPRING, { from: anim.ty, to: 0, velocity: anim.vty }, elapsed);
      const sSc = springStateAt(TRANSFORM_SPRING, { from: anim.sc, to: 0, velocity: anim.vsc }, elapsed);

      const done =
        Math.abs(sTx.value) < 0.25 && Math.abs(sTx.velocity) < 3 &&
        Math.abs(sTy.value) < 0.25 && Math.abs(sTy.velocity) < 3 &&
        Math.abs(sSc.value) < 0.002 && Math.abs(sSc.velocity) < 0.05;

      if (done || elapsed > 1.2) {
        cropAnimRef.current = null;
        zoomEl.style.transform = "";
        return;
      }
      apply(sTx.value, sTy.value, sSc.value);
      anim.raf = requestAnimationFrame(tick);
    };

    anim.raf = requestAnimationFrame(tick);
    return undefined;
  }, [
    loadState,
    showCropOverlay,
    fitted,
    cropBounds.frameLeft,
    cropBounds.frameTop,
    cropBounds.frameWidth,
    cropBounds.frameHeight,
    edits.crop.x,
    edits.crop.y,
    edits.crop.w,
    edits.crop.h,
  ]);

  if (loadState === "error") {
    return (
      <div
        data-slot="photo-editor-stage"
        className={cn("flex h-full w-full items-center justify-center p-4", className)}
      >
        <div className="max-w-sm space-y-3 rounded-large-element surface-secondary p-4">
          <PageNotice variant="error">{loadError}</PageNotice>
          <Button variant="primary" surface="secondary" size="sm" onClick={retryLoad}>
            <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
            Try again
          </Button>
        </div>
      </div>
    );
  }

  if (loadState !== "ready") return null;

  return (
    <div
      ref={stageRef}
      data-slot="photo-editor-stage"
      className={cn("flex h-full w-full items-center justify-center overflow-hidden px-2", className)}
    >
      <div ref={cropZoomRef} className="inline-flex items-center justify-center">
      <div
        ref={transformFrameRef}
        className="relative inline-flex items-center justify-center select-none"
        style={fitted ? { width: fitted.width, height: fitted.height } : undefined}
      >
        <canvas
          ref={canvasRef}
          data-slot="photo-editor-canvas"
          className="block h-full w-full"
        />

        {comparing && (
          <span
            data-slot="photo-editor-original-badge"
            className="m-late pointer-events-none absolute left-3 top-3 rounded-pill surface-secondary px-3 py-1 font-mono text-xs"
          >
            Original
          </span>
        )}

        {showCropOverlay && (
          <div
            ref={cropFrameRef}
            data-slot="photo-editor-crop-overlay"
            className={cn(
              "m-panel-in absolute touch-none",
              cropOverlayVisible ? "scale-100 opacity-100" : "scale-[0.97] opacity-0",
            )}
            style={{
              left: `${cropBounds.frameLeft * 100}%`,
              top: `${cropBounds.frameTop * 100}%`,
              width: `${cropBounds.frameWidth * 100}%`,
              height: `${cropBounds.frameHeight * 100}%`,
            }}
          >
            {/* Active crop box over the bright un-dimmed canvas region */}
            <div
              data-slot="photo-editor-crop-box"
              data-no-press-scale=""
              onPointerDown={(e) => startCropDrag(e, "move")}
              onPointerMove={moveCropDrag}
              onPointerUp={endCropDrag}
              onPointerCancel={endCropDrag}
              className="absolute cursor-move border-2 border-secondary"
              style={{
                left: `${edits.crop.x * 100}%`,
                top: `${edits.crop.y * 100}%`,
                width: `${edits.crop.w * 100}%`,
                height: `${edits.crop.h * 100}%`,
              }}
            >
              {/* Rule-of-thirds guides */}
              <span
                aria-hidden="true"
                className={`pointer-events-none absolute inset-y-0 left-1/3 w-px bg-secondary/45 ${cropDragging ? "opacity-100" : "opacity-65"}`}
              />
              <span
                aria-hidden="true"
                className={`pointer-events-none absolute inset-y-0 left-2/3 w-px bg-secondary/45 ${cropDragging ? "opacity-100" : "opacity-65"}`}
              />
              <span
                aria-hidden="true"
                className={`pointer-events-none absolute inset-x-0 top-1/3 h-px bg-secondary/45 ${cropDragging ? "opacity-100" : "opacity-65"}`}
              />
              <span
                aria-hidden="true"
                className={`pointer-events-none absolute inset-x-0 top-2/3 h-px bg-secondary/45 ${cropDragging ? "opacity-100" : "opacity-65"}`}
              />

              {/* 8 resize handles */}
              {CROP_HANDLES.map((handle) => (
                <button
                  key={handle.id}
                  type="button"
                  data-no-press-scale=""
                  data-crop-handle={handle.id}
                  aria-label={handle.label}
                  onPointerDown={(e) => startCropDrag(e, handle.id)}
                  onPointerMove={moveCropDrag}
                  onPointerUp={endCropDrag}
                  onPointerCancel={endCropDrag}
                  className={`absolute ${handle.posClass} ${handle.cursorClass} flex h-6 w-6 items-center justify-center rounded-pill outline-none no-focus-outline focus-visible:ring-2 focus-visible:ring-accent`}
                >
                  <span className="h-3 w-3 rounded-pill surface-secondary border-2 border-primary" />
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      </div>
    </div>
  );
}

/**
 * Shared controls card body used by both desktop side panel and mobile drawer.
 * @param {{ session: PhotoEditorSession }} props
 */
function PhotoEditorControlsBody({ session }) {
  const {
    tab,
    setTab,
    saveError,
    canOverwrite,
    edits,
    loadState,
    busy,
    swatches,
    rotate,
    flip,
    selectAspect,
    resetCrop,
    commitChange,
    previewChange,
    beginContinuousDrag,
    endContinuousDrag,
  } = session;

  const cropHasChange = isCropped(edits.crop) || Math.abs(edits.straighten) > 0.01;

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto rounded-large-element surface-secondary p-4 ring-2 ring-accent">
      <SegmentedControl
        aria-label="Editing tools"
        surface="secondary"
        options={TABS}
        value={tab}
        onChange={(next) => {
          setTab(/** @type {"adjust"|"crop"|"filters"} */ (next));
        }}
      />

      {saveError && (
        <PageNotice variant="error">{saveError}</PageNotice>
      )}

      {!canOverwrite && (
        <PageNotice variant="info">
          Saves as a new JPEG copy so the original file stays untouched.
        </PageNotice>
      )}

      {tab === "adjust" && (
        <div className="flex flex-col gap-3">
          {ADJUST_CONTROLS.map((ctrl) => (
            <AdjustSliderRow
              key={ctrl.key}
              label={ctrl.label}
              slot={`photo-editor-${ctrl.key}`}
              value={/** @type {number} */ (edits[ctrl.key])}
              min={ctrl.min}
              max={ctrl.max}
              step={ctrl.step}
              onDragStart={beginContinuousDrag}
              onDragEnd={endContinuousDrag}
              onChange={(next) =>
                previewChange((cur) => ({ ...cur, [ctrl.key]: next }))
              }
              onReset={() =>
                commitChange((cur) => ({ ...cur, [ctrl.key]: 0 }))
              }
            />
          ))}
        </div>
      )}

      {tab === "crop" && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <span className="font-mono text-xs text-primary">Rotate and flip</span>
            <ActionTooltipGroup className="grid grid-cols-4 gap-2">
              <Tooltip content="Rotate left" popupClassName={EDITOR_TOOLTIP_Z_CLASS}>
                <Button
                  variant="outline"
                  surface="secondary"
                  size="sm"
                  fullWidth
                  aria-label="Rotate left"
                  disabled={loadState !== "ready" || busy}
                  onClick={() => rotate("ccw")}
                >
                  <RotateCcw size={ICON_SIZE.sm} aria-hidden="true" />
                </Button>
              </Tooltip>
              <Tooltip content="Rotate right" popupClassName={EDITOR_TOOLTIP_Z_CLASS}>
                <Button
                  variant="outline"
                  surface="secondary"
                  size="sm"
                  fullWidth
                  aria-label="Rotate right"
                  disabled={loadState !== "ready" || busy}
                  onClick={() => rotate("cw")}
                >
                  <RotateCw size={ICON_SIZE.sm} aria-hidden="true" />
                </Button>
              </Tooltip>
              <Tooltip content="Flip horizontal" popupClassName={EDITOR_TOOLTIP_Z_CLASS}>
                <Button
                  variant={edits.flipH ? "primary" : "outline"}
                  surface="secondary"
                  size="sm"
                  fullWidth
                  aria-label="Flip horizontal"
                  aria-pressed={edits.flipH}
                  disabled={loadState !== "ready" || busy}
                  onClick={() => flip("h")}
                >
                  <FlipVertical2 size={ICON_SIZE.sm} aria-hidden="true" />
                </Button>
              </Tooltip>
              <Tooltip content="Flip vertical" popupClassName={EDITOR_TOOLTIP_Z_CLASS}>
                <Button
                  variant={edits.flipV ? "primary" : "outline"}
                  surface="secondary"
                  size="sm"
                  fullWidth
                  aria-label="Flip vertical"
                  aria-pressed={edits.flipV}
                  disabled={loadState !== "ready" || busy}
                  onClick={() => flip("v")}
                >
                  <FlipHorizontal2 size={ICON_SIZE.sm} aria-hidden="true" />
                </Button>
              </Tooltip>
            </ActionTooltipGroup>
          </div>

          <AdjustSliderRow
            label="Straighten"
            slot="photo-editor-straighten"
            value={edits.straighten}
            min={-45}
            max={45}
            step={0.5}
            unit=" deg"
            onDragStart={beginContinuousDrag}
            onDragEnd={endContinuousDrag}
            onChange={(next) =>
              previewChange((cur) => ({ ...cur, straighten: next }))
            }
            onReset={() =>
              commitChange((cur) => ({ ...cur, straighten: 0 }))
            }
          />

          <div className="flex flex-col gap-2">
            <span className="font-mono text-xs text-primary">Aspect ratio</span>
            <div className="grid grid-cols-3 gap-2">
              {ASPECT_PRESETS.map((preset) => {
                const selected = edits.aspect === preset.id;
                return (
                  <Button
                    key={preset.id}
                    variant={selected ? "primary" : "outline"}
                    surface="secondary"
                    size="sm"
                    fullWidth
                    aria-pressed={selected}
                    disabled={loadState !== "ready" || busy}
                    onClick={() => selectAspect(preset.id)}
                  >
                    {preset.label}
                  </Button>
                );
              })}
            </div>
          </div>

          <Button
            variant="outline"
            surface="secondary"
            size="sm"
            fullWidth
            disabled={!cropHasChange || busy}
            onClick={resetCrop}
          >
            <RotateCcw size={ICON_SIZE.sm} aria-hidden="true" />
            Reset crop
          </Button>
        </div>
      )}

      {tab === "filters" && (
        <div
          role="radiogroup"
          aria-label="Photo filters"
          className="grid grid-cols-2 gap-2"
        >
          {FILTER_PRESETS.map((preset) => {
            const selected = edits.filter === preset.id;
            const thumb = swatches[preset.id];
            return (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={loadState !== "ready" || busy}
                onClick={() => {
                  haptic("selection");
                  commitChange((cur) => ({ ...cur, filter: preset.id }));
                }}
                className={`m-press flex flex-col items-center gap-1.5 rounded-large-element border-2 p-2 text-center outline-none no-focus-outline focus-visible:ring-2 focus-visible:ring-accent cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                  selected
                    ? "surface-primary border-accent"
                    : "surface-secondary border-primary/20 hover:border-primary"
                }`}
              >
                <div className="flex h-20 w-full items-center justify-center">
                  {thumb ? (
                    <img
                      src={thumb}
                      alt=""
                      draggable={false}
                      className="max-h-full max-w-full rounded-[6px] object-contain"
                    />
                  ) : (
                    <div className="h-full w-full" />
                  )}
                </div>
                <span className="font-mono text-xs">{preset.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function useIsDesktopEditor() {
  const read = () =>
    typeof window === "undefined" || typeof window.matchMedia !== "function"
      ? true
      : window.matchMedia("(min-width: 1024px)").matches;
  const [desktop, setDesktop] = useState(read);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia("(min-width: 1024px)");
    const onChange = () => setDesktop(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return desktop;
}

/**
 * Desktop side panel that glides open on `m-resize-x` + `m-panel-in` (the
 * same pattern as PhotoInfoPanel), pushing the photo smoothly to the left
 * without unmounting or reloading the viewer.
 *
 * @param {{ session: PhotoEditorSession, open: boolean }} props
 */
export function PhotoEditorDesktopPanel({ session, open }) {
  const desktop = useIsDesktopEditor();
  if (!desktop) return null;
  return (
    <aside
      data-slot="photo-editor-controls"
      aria-label="Photo editing tools"
      aria-hidden={!open}
      inert={!open || undefined}
      className={cn(
        "shrink-0 overflow-hidden",
        "m-resize-x",
        open ? "w-[22.5rem]" : "w-0 pointer-events-none",
      )}
    >
      <div
        className={cn(
          "m-panel-in h-full w-[22.5rem] origin-right p-3",
          open ? "translate-x-0 scale-100 opacity-100" : "translate-x-3 scale-[0.98] opacity-0",
        )}
      >
        <PhotoEditorControlsBody session={session} />
      </div>
    </aside>
  );
}

/**
 * Mobile bottom panel that expands smoothly below the photo stage.
 *
 * @param {{ session: PhotoEditorSession, open: boolean }} props
 */
export function PhotoEditorMobilePanel({ session, open }) {
  const desktop = useIsDesktopEditor();
  if (desktop) return null;
  return (
    <div
      data-slot="photo-editor-controls-mobile"
      aria-label="Photo editing tools"
      aria-hidden={!open}
      inert={!open || undefined}
      data-open={open ? "true" : "false"}
      className="m-expand shrink-0"
    >
      <div className="max-h-[42vh] p-3 pt-1">
        <PhotoEditorControlsBody session={session} />
      </div>
    </div>
  );
}

/**
 * Unsaved-edits guard dialog shared by inline and standalone editor shells.
 * @param {{ session: PhotoEditorSession }} props
 */
export function PhotoEditorDiscardModal({ session }) {
  return (
    <ConfirmModal
      open={session.discardOpen}
      onClose={() => session.setDiscardOpen(false)}
      onConfirm={session.confirmDiscard}
      title="Discard your edits?"
      message="Your changes to this photo haven't been saved yet."
      variant="warning"
      confirmLabel="Discard"
      overlayClassName={EDITOR_MODAL_Z_CLASS}
    />
  );
}

/**
 * Standalone photo editor dialog wrapper (used by direct tests and callers
 * outside PhotoLightbox). Inside PhotoLightbox, the composable pieces above
 * render inline on the same stage so the photo glides smoothly in place.
 *
 * @param {{
 *   photo: PhotosPhoto,
 *   src: string,
 *   onClose: () => void,
 *   onSaved?: (result: { mode: "overwrite" | "copy", driveId: string, path: string, name: string }) => void,
 * }} props
 */
export default function PhotoEditor({ photo, src, onClose, onSaved }) {
  const dialogRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const cancelBtnRef = useRef(/** @type {HTMLButtonElement|null} */ (null));
  const closeTimerRef = useRef(/** @type {ReturnType<typeof setTimeout>|null} */ (null));
  const [closing, setClosing] = useState(false);

  const finishClose = useCallback(() => {
    if (closing) return;
    setClosing(true);
    const delay = motionIsInstant() ? 0 : M3_TIME.feedback;
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, delay);
  }, [closing, onClose]);

  useEffect(() => lockBodyScroll(), []);
  useEffect(() => () => {
    if (closeTimerRef.current != null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const session = usePhotoEditorSession({
    active: !closing,
    photo,
    src,
    onExit: finishClose,
    onSaved,
    registerEscape: true,
  });

  useDialogFocus(dialogRef, { active: !session.discardOpen, initialFocusRef: cancelBtnRef });

  return createPortal(
    <>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`Edit ${photo.name}`}
        data-slot="photo-editor"
        data-contrast-surface="primary"
        data-state={closing ? "closed" : "open"}
        className={`m-layer fixed inset-0 ${EDITOR_Z_CLASS} flex flex-col overscroll-none surface-primary`}
      >
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-secondary/15 px-4 py-3">
          <p className="min-w-0 flex-1 truncate font-mono text-sm text-secondary">{photo.name}</p>
          <PhotoEditorHeaderActions session={session} cancelRef={cancelBtnRef} />
        </header>
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <div className="flex min-h-0 flex-1 flex-col">
            <PhotoEditorStage session={session} />
            <PhotoEditorMobilePanel session={session} open={!closing} />
          </div>
          <PhotoEditorDesktopPanel session={session} open={!closing} />
        </div>
      </div>
      <PhotoEditorDiscardModal session={session} />
    </>,
    document.body,
  );
}

PhotoEditor.propTypes = {
  photo: PropTypes.shape({
    drive_id: PropTypes.string.isRequired,
    path: PropTypes.string.isRequired,
    name: PropTypes.string.isRequired,
    width: PropTypes.number,
    height: PropTypes.number,
    kind: PropTypes.string,
  }).isRequired,
  src: PropTypes.string.isRequired,
  onClose: PropTypes.func.isRequired,
  onSaved: PropTypes.func,
};

/* eslint-disable react-refresh/only-export-components -- lightbox exports URL helpers used by the Photos pages and tests */
import { lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import PropTypes from "prop-types";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FolderOpen,
  Image,
  Images,
  Info,
  Play,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import Share from "@libreloom/ui/components/common/ShareIcon.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import FavoriteHeart from "@libreloom/ui/components/ui/FavoriteHeart.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { ActionTooltipGroup, Tooltip } from "@libreloom/ui/components/ui/Tooltip.jsx";
import LightboxMedia from "./LightboxMedia.jsx";
import FaceOverlay from "./FaceOverlay.jsx";
import NamePersonModal from "./NamePersonModal.jsx";
import {
  PhotoEditorDesktopPanel,
  PhotoEditorDiscardModal,
  PhotoEditorHeaderActions,
  PhotoEditorMobilePanel,
  PhotoEditorStage,
  usePhotoEditorSession,
} from "./PhotoEditor.jsx";
import { isEditablePhoto } from "./photoEditorMath.js";
import { usePhotoRevision, withPhotoRevision } from "./photoRevisionStore.js";
import { fitPhotoSize, fittedPhotoRect, mediaNaturalSize, photoIntrinsicSize } from "./photoFit.js";
import { contentHref, downloadHref, folderHref } from "../../lib/paths.js";
import { apiErrorMessage } from "../../lib/api.js";
import {
  invalidatePeopleQueries,
  peopleApi,
  photosFacesQuery,
} from "../../lib/photosPeople.js";
import { needsPhotoPreview } from "../../lib/fileKinds.js";
import { Link } from "react-router-dom";
import { lockBodyScroll } from "../../utils/bodyScrollLock.js";
import { afterPageReady } from "../../lib/afterPageReady.js";
import { photoSelectionKey } from "../../hooks/useMultiSelect.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import useDialogFocus from "@libreloom/ui/hooks/useDialogFocus.js";
import { useFavoriteVerification } from "@libreloom/ui/hooks/useFavoriteVerification.js";
import { useShortcut } from "@libreloom/ui/context/ShortcutsContext.jsx";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import { M3_SPRING, M3_TIME, springStateAt } from "@libreloom/ui/motion/index.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const PhotoInfoPanel = lazy(() => import("./PhotoInfoPanel.jsx"));

/** @typedef {import("./PhotoThumb.jsx").PhotosPhoto} PhotosPhoto */

/** Matches the m-layer exit (effects-default fade), with a frame to spare. */
const FULLSCREEN_EXIT_MS = M3_TIME.feedback;
/** Breathing room between panes so neighbors peek in like a carousel. */
const PANE_GAP_PX = 12;
/**
 * How far (px) a filename slides as one photo replaces the next. The photo
 * travels a full pane step; the filename follows the same live progress at a
 * small scale so its motion stays readable even at low frame rates.
 */
const FILENAME_TRAVEL_PX = 12;
/**
 * M3 Expressive default spatial spring for carousel settles (damping ratio 0.8,
 * stiffness 380): settles with a gentle overshoot instead of a large bounce.
 */
const SWIPE_SPRING = M3_SPRING.spatialDefault;
/**
 * M3 Expressive default spatial spring for zoom settles (px/s², px/s):
 * damping ratio 0.8, stiffness 380. The zoom path stays no-overshoot.
 */
const SPRING_STIFFNESS = M3_SPRING.spatialDefault.stiffness;
const SPRING_DAMPING = 2 * M3_SPRING.spatialDefault.dampingRatio * Math.sqrt(SPRING_STIFFNESS);
const SETTLE_EPS_PX = 0.5;
const SETTLE_EPS_VEL = 15; // px/s
const SETTLE_TIMEOUT_MS = 1200;
/** Spring that expands a grid thumbnail into the viewer's fitted photo. */
const FLY_OPEN_SPRING = { dampingRatio: 25 / (2 * Math.sqrt(260)), stiffness: 260 };
/** Matches --radius-large-element on the lightbox media. */
const FLY_TARGET_RADIUS_PX = 24;

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function rectFromDom(rect) {
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
  };
}

function measureOriginRect(el) {
  if (!el || !el.isConnected || typeof el.getBoundingClientRect !== "function") return null;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? rectFromDom(rect) : null;
}

/**
 * The fitted photo rect inside a full-stage pane, matching the lightbox
 * media's `max-h-full max-w-full object-contain` box: shrink to fit, never
 * upscale past the photo's own pixel size.
 */
function targetPhotoRect(photo, pane, originEl = null) {
  if (!pane) return null;
  const paneRect = pane.getBoundingClientRect();
  if (!(paneRect.width > 0 && paneRect.height > 0)) return null;
  const media = pane.querySelector('[data-slot="lightbox-media"]');
  let size = photoIntrinsicSize(photo, media);
  if (!size) {
    const originImg = originEl?.querySelector?.("img");
    if (originImg instanceof HTMLImageElement && originImg.naturalWidth > 0 && originImg.naturalHeight > 0) {
      size = { width: originImg.naturalWidth, height: originImg.naturalHeight };
    }
  }
  if (!size) {
    const mediaRect = media?.getBoundingClientRect();
    if (mediaRect && mediaRect.width > 0 && mediaRect.height > 0) return rectFromDom(mediaRect);
    return rectFromDom(paneRect);
  }
  return fittedPhotoRect(paneRect, size.width, size.height) || rectFromDom(paneRect);
}

/**
 * The centered 45%-capped thumbnail placeholder rect inside the viewer pane.
 * This is where the flight lands while the full image is still loading.
 */
function thumbnailStageRect(photo, pane, originEl = null) {
  if (!pane) return null;
  const thumb = pane.querySelector('img[aria-hidden="true"]');
  const rect = thumb?.getBoundingClientRect();
  if (rect && rect.width > 0 && rect.height > 0) return rectFromDom(rect);
  const paneRect = pane.getBoundingClientRect();
  if (!(paneRect.width > 0 && paneRect.height > 0)) return null;
  let size = photoIntrinsicSize(photo, thumb);
  if (!size) {
    const originImg = originEl?.querySelector?.("img");
    if (originImg instanceof HTMLImageElement && originImg.naturalWidth > 0 && originImg.naturalHeight > 0) {
      size = { width: originImg.naturalWidth, height: originImg.naturalHeight };
    }
  }
  if (!size) return null;
  const fitted = fitPhotoSize(paneRect.width * 0.45, paneRect.height * 0.45, size.width, size.height);
  if (!fitted) return null;
  return {
    left: paneRect.left + (paneRect.width - fitted.width) / 2,
    top: paneRect.top + (paneRect.height - fitted.height) / 2,
    width: fitted.width,
    height: fitted.height,
  };
}

function radiusOf(el, fallback) {
  if (!el || typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return fallback;
  }
  const parsed = parseFloat(window.getComputedStyle(el).borderTopLeftRadius);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function setCloneRect(el, rect, radius) {
  el.style.left = `${rect.left}px`;
  el.style.top = `${rect.top}px`;
  el.style.width = `${rect.width}px`;
  el.style.height = `${rect.height}px`;
  el.style.borderRadius = `${radius}px`;
}

function createFlyClone(layer, src, rect, radius) {
  if (!layer || !src) return null;
  const el = document.createElement("div");
  el.dataset.slot = "photo-lightbox-fly-clone";
  el.className = "pointer-events-none fixed overflow-hidden surface-secondary";
  el.style.zIndex = "200";
  const img = document.createElement("img");
  img.src = src;
  img.alt = "";
  img.draggable = false;
  img.className = "block h-full w-full object-cover";
  el.append(img);
  setCloneRect(el, rect, radius);
  layer.append(el);
  return el;
}

/**
 * Spring a rectangle and corner radius on rAF. `getTarget` may return a new
 * target mid-flight; the current position and velocity are sampled first so
 * the spring changes course instead of jumping.
 */
function runRectSpring({ spring, from, target, radius, targetRadius, getTarget, onUpdate, onDone }) {
  const axes = ["left", "top", "width", "height"];
  let cancelled = false;
  let raf = 0;
  let currentTarget = target;
  let currentRadius = targetRadius;
  let startT = performance.now();
  const progressStart = startT;
  /** Initial displacement from the current target, per axis. */
  const offsets = {
    left: from.left - target.left,
    top: from.top - target.top,
    width: from.width - target.width,
    height: from.height - target.height,
  };
  const velocities = { left: 0, top: 0, width: 0, height: 0 };
  let radOffset = radius - targetRadius;
  let radVelocity = 0;

  /** Sample the spring at `now`, returning the live rect/radius/velocity. */
  const sample = (now) => {
    const elapsed = Math.max(0, (now - startT) / 1000);
    const pos = /** @type {{ left:number, top:number, width:number, height:number }} */ ({});
    const vel = /** @type {{ left:number, top:number, width:number, height:number }} */ ({});
    for (const axis of axes) {
      const state = springStateAt(
        spring,
        { from: offsets[axis], to: 0, velocity: velocities[axis] },
        elapsed,
      );
      pos[axis] = currentTarget[axis] + state.value;
      vel[axis] = state.velocity;
    }
    const rState = springStateAt(
      spring,
      { from: radOffset, to: 0, velocity: radVelocity },
      elapsed,
    );
    return {
      pos,
      vel,
      radPos: currentRadius + rState.value,
      radVel: rState.velocity,
      elapsed,
    };
  };

  const tick = (now) => {
    if (cancelled) return;
    const next = getTarget?.();
    if (next) {
      const live = sample(now);
      for (const axis of axes) {
        offsets[axis] = live.pos[axis] - next.rect[axis];
        velocities[axis] = live.vel[axis];
      }
      radOffset = live.radPos - next.radius;
      radVelocity = live.radVel;
      currentTarget = next.rect;
      currentRadius = next.radius;
      startT = now;
    }
    const live = sample(now);
    const progress = springStateAt(
      spring,
      { from: 0, to: 1, velocity: 0 },
      Math.max(0, (now - progressStart) / 1000),
    );
    onUpdate?.(live.pos, live.radPos, progress.value);
    const rectDone = axes.every((axis) => (
      Math.abs(live.pos[axis] - currentTarget[axis]) < SETTLE_EPS_PX &&
      Math.abs(live.vel[axis]) < SETTLE_EPS_VEL
    ));
    const radiusDone = Math.abs(live.radPos - currentRadius) < 0.05 && Math.abs(live.radVel) < SETTLE_EPS_VEL;
    const progressDone = Math.abs(progress.value - 1) < 0.0015 && Math.abs(progress.velocity) < 0.02;
    if (rectDone && radiusDone && progressDone) {
      onUpdate?.({ ...currentTarget }, currentRadius, 1);
      onDone?.();
      return;
    }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  return {
    cancel() {
      cancelled = true;
      cancelAnimationFrame(raf);
    },
  };
}
/** Momentum projection (ms) — a swipe commits where the fling would land. */
const FLING_PROJECT_MS = 160;
/** Release velocity (px/ms) that commits a flick even from a short drag. */
const FLICK_VEL_PX_MS = 0.35;
/** Time constant (ms) for smoothing touch samples, independent of event rate. */
const VELOCITY_SMOOTHING_MS = 45;
/** A held finger loses its velocity under this e-fold time (ms) before lift. */
const VELOCITY_HOLD_MS = 80;
/** Velocity push (pane-widths/s) each button/keyboard commit adds — rapid
 *  clicks accumulate momentum, so "click fast" really does go faster. */
const NAV_IMPULSE_STEPS_S = 1.6;
/** How long the committed destination must sit still before its pane (and its
 *  neighbors) mounts full-res media — chained navigation keeps this moving so
 *  skipped photos only ever fetch their thumbnails. */
const PRIME_DELAY_MS = 80;
/** Minimum px before a touch gesture picks a horizontal/vertical axis. */
const AXIS_LOCK_PX = 8;
/** Rubber-band tension when dragging past the first/last photo. */
const RUBBER_BAND_C = 0.55;
/** Pinch/meta zoom limits, as a multiple of the fitted photo. */
const MIN_ZOOM = 1;
/** Baseline resting max zoom (also used when dimensions are unavailable). */
const MIN_MAX_ZOOM = 10;
/** Hard upper bound so huge panoramas stay within compositor limits. */
const MAX_ZOOM_CEILING = 64;
/**
 * Maximum physical screen pixels allowed per image pixel (the screen
 * equivalent of a minimum effective DPI).
 */
const MAX_DEVICE_PX_PER_IMAGE_PX = 8;
/** Rubber-band scale overshoot allowed past the resting zoom ceiling. */
const MAX_ZOOM_OVERSHOOT = 0.5;
/** Double-tap/double-click zoom, as a multiple of the fitted photo. */
const DOUBLE_TAP_ZOOM = 2.5;
/** Two taps this close in time and place count as one double-tap. */
const DOUBLE_TAP_MS = 350;
const DOUBLE_TAP_DIST_PX = 64;
/** Diminishing-returns pull (px) when panning or pinching past an edge. */
const ZOOM_OVERSCROLL_DIM_PX = 80;
/** Idle pause (ms) before a ctrl+wheel overshoot springs back into range. */
const WHEEL_SETTLE_MS = 140;

/** Diminishing-returns drag past a bound — soft, not stiff. */
function rubberBand(dx, dim) {
  const d = Math.abs(dx);
  return Math.sign(dx) * ((dim * RUBBER_BAND_C * d) / (dim + RUBBER_BAND_C * d));
}

/**
 * Clamp one axis of a zoom translate so the scaled media covers the pane on
 * that axis, or sits centered when it is smaller than the pane.
 * @param {number} t translate px
 * @param {number} scale zoom multiple
 * @param {number} pos media offset within the unzoomed pane (px)
 * @param {number} size media size within the unzoomed pane (px)
 * @param {number} stage pane size on this axis (px)
 */
function clampZoomAxis(t, scale, pos, size, stage) {
  const scaledSize = scale * size;
  const scaledPos = t + scale * pos;
  if (scaledSize <= stage) return (stage - scaledSize) / 2 - scale * pos;
  const clampedPos = Math.max(stage - scaledSize, Math.min(0, scaledPos));
  return clampedPos - scale * pos;
}

/**
 * Resting max zoom for a photo as a multiple of its fitted CSS size, scaled
 * to the image's natural resolution and `devicePixelRatio` so high-resolution
 * photos can zoom closer while small images keep the baseline floor.
 * @param {PhotosPhoto | null | undefined} photo
 * @param {Element | null | undefined} media
 * @param {MediaBase} base
 * @returns {number}
 */
export function computeMaxZoom(photo, media, base) {
  const size = photoIntrinsicSize(photo, media);
  if (!size || !(base.w > 0 && base.h > 0)) return MIN_MAX_ZOOM;
  const nativeRatio = Math.max(size.width / base.w, size.height / base.h);
  if (!Number.isFinite(nativeRatio) || nativeRatio <= 0) return MIN_MAX_ZOOM;
  const dpr =
    typeof window !== "undefined" && window.devicePixelRatio > 0
      ? window.devicePixelRatio
      : 1;
  const byResolution = (nativeRatio * MAX_DEVICE_PX_PER_IMAGE_PX) / dpr;
  return Math.max(MIN_MAX_ZOOM, Math.min(MAX_ZOOM_CEILING, byResolution));
}

/**
 * Soften a pinch scale past the limits — the photo resists, then springs
 * back to the clamped range on release.
 * @param {number} raw requested zoom multiple
 * @param {number} [maxZoom] resting maximum zoom multiple
 */
function softScale(raw, maxZoom = MIN_MAX_ZOOM) {
  if (raw > maxZoom) {
    return Math.min(maxZoom + MAX_ZOOM_OVERSHOOT, maxZoom + (raw - maxZoom) * 0.35);
  }
  if (raw < MIN_ZOOM) return Math.max(MIN_ZOOM - 0.3, MIN_ZOOM + (raw - MIN_ZOOM) * 0.35);
  return raw;
}

/**
 * @typedef {{ scale: number, x: number, y: number }} ZoomState
 * @typedef {{ x: number, y: number, w: number, h: number }} MediaBase
 */

/**
 * Clamp (hard, for a resting zoom) or soften (rubber-banded, mid-gesture) a
 * zoom against the media's fitted bounds. A mid-gesture caller has already
 * softened the scale with `softScale` and its translate is derived from that
 * same value, so it is kept as given; a resting zoom is clamped to the limits
 * while keeping `anchor` (default: pane center) fixed in place.
 * @param {ZoomState} z
 * @param {MediaBase} base media rect inside the unzoomed pane
 * @param {{ w: number, h: number }} pane pane size (px)
 * @param {boolean} soft mid-gesture resistance past the bounds
 * @param {number} [maxZoom] resting maximum zoom multiple
 * @param {{ x: number, y: number } | null} [anchor] unzoomed pane point to pin when clamping scale
 * @returns {ZoomState}
 */
function resolveZoom(z, base, pane, soft, maxZoom = MIN_MAX_ZOOM, anchor = null) {
  const scale = soft ? z.scale : Math.max(MIN_ZOOM, Math.min(maxZoom, z.scale));
  let rawX = z.x;
  let rawY = z.y;
  if (!soft && z.scale > 0 && scale !== z.scale) {
    const ax = anchor ? anchor.x : pane.w / 2;
    const ay = anchor ? anchor.y : pane.h / 2;
    const ratio = scale / z.scale;
    rawX = ax - ratio * (ax - z.x);
    rawY = ay - ratio * (ay - z.y);
  }
  let x = clampZoomAxis(rawX, scale, base.x, base.w, pane.w);
  let y = clampZoomAxis(rawY, scale, base.y, base.h, pane.h);
  if (soft) {
    x += rubberBand(z.x - x, ZOOM_OVERSCROLL_DIM_PX);
    y += rubberBand(z.y - y, ZOOM_OVERSCROLL_DIM_PX);
  }
  return { scale, x, y };
}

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

function useIsDesktop() {
  const read = () =>
    typeof window === "undefined" || typeof window.matchMedia !== "function"
      ? true
      : window.matchMedia("(min-width: 768px)").matches;
  const [desktop, setDesktop] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = () => setDesktop(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return desktop;
}

/** Fetch the current photo's faces and draw boxes over the fitted image. */
function PhotoFaceBoxes({ photo, onSelectFace }) {
  const { data } = useQuery({
    ...photosFacesQuery(photo.drive_id, photo.path),
    enabled: Boolean(photo.drive_id && photo.path && photo.kind !== "video"),
  });
  const faces = Array.isArray(data?.faces) ? data.faces : [];
  if (!faces.length) return null;
  const shown = [];
  for (const face of faces) {
    if (!face || !(face.id || face.face_uid)) continue;
    const named = Boolean(face.person && (face.person.id || face.person.name));
    const canEdit = Boolean(face.can_edit ?? data?.can_edit);
    if (!named && !canEdit) continue;
    shown.push({ ...face, can_edit: canEdit });
  }
  if (!shown.length) return null;
  return <FaceOverlay faces={shown} onSelect={onSelectFace} className="z-10" />;
}

PhotoFaceBoxes.propTypes = {
  photo: PropTypes.object.isRequired,
  onSelectFace: PropTypes.func,
};

/** Warm the current photo's face query as soon as the owner lightbox opens. */
function PhotoFacesWatcher({ photo }) {
  useQuery({
    ...photosFacesQuery(photo.drive_id, photo.path),
    enabled: Boolean(photo.drive_id && photo.path && photo.kind !== "video"),
  });
  return null;
}

PhotoFacesWatcher.propTypes = {
  photo: PropTypes.object.isRequired,
};

/**
 * Immersive full-screen photo/video viewer.
 *
 * @param {{
 *   photos: PhotosPhoto[],
 *   index?: number,
 *   photoKey?: string,
 *   mode?: "owner"|"guest",
 *   contentSrc?: string,
 *   downloadSrc?: string,
 *   srcFor?: (photo: PhotosPhoto) => string,
 *   open?: boolean,
 *   onClose: () => void,
 *   onIndexChange: (index: number) => void,
 *   onFavorite?: (photo: PhotosPhoto) => Promise<unknown> | void,
 *   canEdit?: boolean,
 *   onPhotoSaved?: (result: { mode: "overwrite" | "copy", driveId: string, path: string, name: string }) => void,
 *   onEdit?: (photo: PhotosPhoto) => void,
 *   onShare?: (photo: PhotosPhoto) => void,
 *   onAlbum?: (photo: PhotosPhoto) => void,
 *   onTrash?: (photo: PhotosPhoto) => void,
 *   onSetCover?: (photo: PhotosPhoto) => void,
 *   slideshow?: boolean,
 *   onSlideshowChange?: (on: boolean) => void,
 *   showOpenFolder?: boolean,
 *   originEl?: HTMLElement|null,
 *   onOpenPerson?: (person: { id?: string, name?: string|null }) => void,
 *   onNameFace?: (face: object) => void,
 *   onPeopleChanged?: () => void,
 * }} props
 */
export default function PhotoLightbox({
  photos,
  index: indexProp,
  photoKey,
  mode = "owner",
  contentSrc,
  downloadSrc,
  srcFor = resolveDisplaySrc,
  open = true,
  onClose,
  onIndexChange,
  onFavorite,
  canEdit = false,
  onPhotoSaved,
  onEdit,
  onShare,
  onAlbum,
  onTrash,
  onSetCover,
  slideshow = false,
  onSlideshowChange,
  showOpenFolder = true,
  originEl = null,
  onOpenPerson,
  onNameFace,
  onPeopleChanged,
}) {
  const resolvedIndex = useMemo(() => {
    if (photoKey) {
      const found = photos.findIndex((p) => photoSelectionKey(p) === photoKey);
      if (found >= 0) return found;
    }
    return typeof indexProp === "number" ? indexProp : 0;
  }, [photoKey, photos, indexProp]);

  const index = Math.max(0, Math.min(resolvedIndex, Math.max(photos.length - 1, 0)));
  const photo = photos[index];
  const currentRevision = usePhotoRevision(photo?.drive_id, photo?.path);
  const [isClosing, setIsClosing] = useState(false);
  const [favoriteSlow, setFavoriteSlow] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const currentPhotoKey = photo ? photoSelectionKey(photo) : "";
  const [editingKey, setEditingKey] = useState(currentPhotoKey);
  if (editingKey !== currentPhotoKey) {
    setEditingKey(currentPhotoKey);
    if (editing) setEditing(false);
  }
  // The details panel (and its Leaflet map chunk) is heavy; mount it only
  // after the viewer settles or when someone asks for details, never during
  // the photo's opening animation and first decode.
  const [infoPanelMounted, setInfoPanelMounted] = useState(false);
  const [readyPhotoKey, setReadyPhotoKey] = useState("");
  const currentPhotoKeyRef = useRef(currentPhotoKey);
  currentPhotoKeyRef.current = currentPhotoKey;
  const markCurrentMediaReady = useCallback(() => {
    setReadyPhotoKey(currentPhotoKeyRef.current);
  }, []);
  const activeMediaReady = Boolean(currentPhotoKey && readyPhotoKey === currentPhotoKey);
  const [fromGridKey] = useState(() => (originEl && photo ? photoSelectionKey(photo) : null));
  const [gridFlightActive, setGridFlightActive] = useState(() => Boolean(originEl && photo));
  // Carousel layout anchor: the index the panes render around. It lags the
  // `index` prop while a spring settle plays so the outgoing photo keeps its
  // pane. During drags/settles the track transform is written straight to the
  // DOM — React only owns the resting position.
  const [layoutIndex, setLayoutIndex] = useState(index);
  // Extra panes a live drag has pulled into view — the window grows under the
  // finger so a long pull travels across many photos without hitting a wall.
  const [reach, setReach] = useState(/** @type {{first:number,last:number}|null} */ (null));
  const guest = mode === "guest";
  // Optional so standalone lightbox tests without the app query provider still mount.
  const queryClient = useContext(QueryClientContext);
  const isDesktop = useIsDesktop();
  const [nameFaceTarget, setNameFaceTarget] = useState(/** @type {any} */ (null));
  const [faceNameBusy, setFaceNameBusy] = useState(false);
  const [faceNameError, setFaceNameError] = useState("");
  const isClosingRef = useRef(false);
  const exitTimerRef = useRef(/** @type {ReturnType<typeof setTimeout> | null} */ (null));
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const stageRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const dialogRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const closeButtonRef = useRef(/** @type {HTMLButtonElement|null} */ (null));
  const trackElRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const stepRef = useRef(0);
  const trackXRef = useRef(0);
  const gestureRef = useRef(/** @type {any} */ (null));
  // Set when a real swipe ends so the synthetic click that follows touchend
  // (React attaches touch listeners passively — preventDefault won't reach it)
  // is swallowed instead of firing a second navigation under the fingertip.
  const suppressClickUntil = useRef(0);
  const settleRef = useRef(/** @type {{dest:number,fromOffset:number,velocity:number,startT:number,raf:(number|null),timer:(ReturnType<typeof setTimeout>|null)}|null} */ (null));
  const stopSettling = useCallback(() => {
    const settle = settleRef.current;
    if (!settle) return;
    settleRef.current = null;
    if (settle.raf != null) cancelAnimationFrame(settle.raf);
    if (settle.timer != null) clearTimeout(settle.timer);
  }, []);
  // The grid tile that opened the viewer, and the shared-element clone that
  // expands from it into the viewport (and back on close).
  const originElRef = useRef(/** @type {HTMLElement|null} */ (originEl));
  originElRef.current = originEl;
  const photoRef = useRef(photo);
  photoRef.current = photo;
  const srcForRef = useRef(srcFor);
  srcForRef.current = srcFor;
  const bgRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const headerRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const filenameViewportRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const bodyRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const cloneLayerRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const flyAnimRef = useRef(/** @type {{ cancel: () => void, clone: HTMLElement|null }|null} */ (null));
  const openFlightPlayedRef = useRef(false);
  const hiddenOriginRef = useRef(/** @type {{ el: HTMLElement, visibility: string }|null} */ (null));

  const setOriginHidden = useCallback((hidden) => {
    if (hidden) {
      const origin = originElRef.current;
      if (origin && !hiddenOriginRef.current) {
        hiddenOriginRef.current = { el: origin, visibility: origin.style.visibility };
        origin.style.visibility = "hidden";
      }
      return;
    }
    const saved = hiddenOriginRef.current;
    hiddenOriginRef.current = null;
    if (saved?.el?.isConnected) saved.el.style.visibility = saved.visibility;
  }, []);

  const restoreFlyStyles = useCallback(() => {
    if (bgRef.current) bgRef.current.style.opacity = "";
    if (headerRef.current) headerRef.current.style.opacity = "";
    if (bodyRef.current) bodyRef.current.style.opacity = "";
    if (stageRef.current) stageRef.current.style.opacity = "";
    cloneLayerRef.current?.replaceChildren();
    setOriginHidden(false);
  }, [setOriginHidden]);

  // --- Pinch zoom -----------------------------------------------------------
  // Zoom state lives in a ref and is written straight to the current pane's
  // DOM transform (like the track), so pinch/pan frames never re-render.
  // The pane transform is `translate(x, y) scale(scale)` with the origin at
  // its top-left; (x, y) is in unzoomed pane px. Navigation resets it.
  const zoomRef = useRef(/** @type {ZoomState} */ ({ scale: 1, x: 0, y: 0 }));
  const zoomSettleRef = useRef(/** @type {any} */ (null));
  const wheelSettleRef = useRef(/** @type {ReturnType<typeof setTimeout> | null} */ (null));
  const wheelAnchorRef = useRef(/** @type {{ x: number, y: number } | null} */ (null));
  const lastTapRef = useRef(/** @type {{ t: number, x: number, y: number, handledByTouch?: boolean } | null} */ (null));

  const stopZoomSettling = useCallback(() => {
    if (wheelSettleRef.current != null) {
      clearTimeout(wheelSettleRef.current);
      wheelSettleRef.current = null;
    }
    const s = zoomSettleRef.current;
    if (!s) return;
    zoomSettleRef.current = null;
    if (s.raf != null) cancelAnimationFrame(s.raf);
    if (s.timer != null) clearTimeout(s.timer);
  }, []);

  const currentPaneEl = useCallback(
    () => /** @type {HTMLElement|null} */ (trackElRef.current?.querySelector("[data-current-photo]")) || null,
    [],
  );

  const paneSize = useCallback(() => {
    const pane = currentPaneEl();
    const stage = stageRef.current;
    return {
      w: pane?.clientWidth || stage?.clientWidth || window.innerWidth || 1,
      h: pane?.clientHeight || stage?.clientHeight || window.innerHeight || 1,
    };
  }, [currentPaneEl]);

  /** Expand the clicked grid thumbnail into the viewer's fitted photo. */
  const playOpenFlight = useCallback(() => {
    const origin = originElRef.current;
    const pane = currentPaneEl();
    const layer = cloneLayerRef.current;
    const currentPhoto = photoRef.current;
    if (!origin || !pane || !layer || !currentPhoto || motionIsInstant()) return false;
    const originRect = measureOriginRect(origin);
    if (!originRect) return false;
    const media = pane.querySelector('[data-slot="lightbox-media"]');
    const thumbEl = pane.querySelector('img[aria-hidden="true"]');
    let fullTargeted = Boolean(mediaNaturalSize(media));
    let targetRect = fullTargeted
      ? targetPhotoRect(currentPhoto, pane, origin)
      : thumbnailStageRect(currentPhoto, pane, origin) || targetPhotoRect(currentPhoto, pane, origin);
    if (!targetRect) return false;
    const src = currentPhoto.thumb || srcForRef.current?.(currentPhoto) || "";
    if (!src) return false;
    const originRadius = radiusOf(origin, 0);
    const targetRadius = radiusOf(fullTargeted ? media : thumbEl, FLY_TARGET_RADIUS_PX);

    if (bgRef.current) bgRef.current.style.opacity = "0";
    if (headerRef.current) headerRef.current.style.opacity = "0";
    if (bodyRef.current) bodyRef.current.style.opacity = "0";
    if (stageRef.current) stageRef.current.style.opacity = "0";

    const clone = createFlyClone(layer, src, originRect, originRadius);
    if (!clone) {
      restoreFlyStyles();
      return false;
    }
    setOriginHidden(true);
    const getTarget = () => {
      if (fullTargeted) return null;
      const mediaNow = pane.querySelector('[data-slot="lightbox-media"]');
      if (!mediaNaturalSize(mediaNow)) return null;
      const rect = targetPhotoRect(currentPhoto, pane, origin);
      if (!rect) return null;
      fullTargeted = true;
      return { rect, radius: radiusOf(mediaNow, FLY_TARGET_RADIUS_PX) };
    };
    let handle = null;
    const anim = runRectSpring({
      spring: FLY_OPEN_SPRING,
      from: originRect,
      target: targetRect,
      radius: originRadius,
      targetRadius,
      getTarget,
      onUpdate: (rect, radius, progress) => {
        setCloneRect(clone, rect, radius);
        if (bgRef.current) bgRef.current.style.opacity = String(clamp01(progress * 1.6));
        const chrome = clamp01((progress - 0.45) / 0.45);
        if (headerRef.current) headerRef.current.style.opacity = String(chrome);
        if (bodyRef.current) bodyRef.current.style.opacity = String(chrome);
      },
      onDone: () => {
        let waitFrames = 0;
        const finish = () => {
          if (flyAnimRef.current !== handle) return;
          const stageEl = pane.querySelector('[data-slot="lightbox-media-stage"]');
          const phase = stageEl?.getAttribute("data-phase");
          if (fullTargeted && phase === "loading" && waitFrames < 6) {
            waitFrames += 1;
            requestAnimationFrame(finish);
            return;
          }
          flyAnimRef.current = null;
          clone.remove();
          if (bgRef.current) bgRef.current.style.opacity = "";
          if (headerRef.current) headerRef.current.style.opacity = "";
          if (bodyRef.current) bodyRef.current.style.opacity = "";
          if (stageRef.current) stageRef.current.style.opacity = "";
          setOriginHidden(false);
          setGridFlightActive(false);
        };
        finish();
      },
    });
    handle = { cancel: () => anim.cancel(), clone };
    flyAnimRef.current = handle;
    return true;
  }, [currentPaneEl, restoreFlyStyles, setOriginHidden]);

  /**
   * The fitted media's rect inside the unzoomed pane, so pan/zoom bounds
   * follow the photo itself rather than its letterbox. Rects include the
   * live zoom transform, so they are divided back out by the scale.
   * @returns {MediaBase}
   */
  const measureMediaBase = useCallback(() => {
    const pane = currentPaneEl();
    const { scale } = zoomRef.current;
    const media = pane?.querySelector('[data-slot="lightbox-media"]');
    if (pane && media && scale > 0) {
      const pr = pane.getBoundingClientRect();
      const mr = media.getBoundingClientRect();
      if (pr.width > 0 && mr.width > 0) {
        return {
          x: (mr.left - pr.left) / scale,
          y: (mr.top - pr.top) / scale,
          w: mr.width / scale,
          h: mr.height / scale,
        };
      }
    }
    const { w, h } = paneSize();
    return { x: 0, y: 0, w, h };
  }, [currentPaneEl, paneSize]);

  /** Resting max zoom for the active photo at its current fitted size. */
  const maxZoomFor = useCallback(
    (/** @type {MediaBase} */ base) => {
      const media = currentPaneEl()?.querySelector('[data-slot="lightbox-media"]');
      return computeMaxZoom(photoRef.current, media, base);
    },
    [currentPaneEl],
  );

  /** Write the zoom straight to the current pane — no React render. */
  const writeZoom = useCallback(
    (/** @type {ZoomState} */ z) => {
      zoomRef.current = z;
      const el = currentPaneEl();
      if (!el) return;
      // Encourage separate compositing while zoomed so moving photo edges
      // do not leave thin repaint trails on the track behind them.
      el.style.transform =
        z.scale === 1 && z.x === 0 && z.y === 0
          ? ""
          : `translate3d(${z.x}px, ${z.y}px, 0px) scale(${z.scale})`;
    },
    [currentPaneEl],
  );

  /** Back to the fitted photo, clearing any pane a stale zoom clings to. */
  const resetZoom = useCallback(() => {
    stopZoomSettling();
    zoomRef.current = { scale: 1, x: 0, y: 0 };
    trackElRef.current
      ?.querySelectorAll("[data-zoom-pane]")
      .forEach((el) => {
        if (el instanceof HTMLElement) el.style.transform = "";
      });
  }, [stopZoomSettling]);

  /**
   * Spring the zoom to a resting target (snap-back after a pinch/pan past
   * the bounds, double-tap toggle). Critically damped, like the track
   * spring — no overshoot; reduced motion jumps straight there.
   * @param {ZoomState} target
   */
  const settleZoomTo = useCallback(
    (target) => {
      stopZoomSettling();
      const from = { ...zoomRef.current };
      const done = () => {
        const s = zoomSettleRef.current;
        if (!s) return;
        zoomSettleRef.current = null;
        if (s.raf != null) cancelAnimationFrame(s.raf);
        if (s.timer != null) clearTimeout(s.timer);
        writeZoom({ ...target });
      };
      const atRest =
        Math.abs(from.scale - target.scale) < 0.001 &&
        Math.abs(from.x - target.x) < SETTLE_EPS_PX &&
        Math.abs(from.y - target.y) < SETTLE_EPS_PX;
      if (motionIsInstant() || atRest) {
        zoomSettleRef.current = { raf: null, timer: null };
        done();
        return;
      }
      const s = {
        target,
        scale: from.scale, x: from.x, y: from.y,
        vScale: 0, vx: 0, vy: 0,
        raf: /** @type {number|null} */ (0),
        timer: /** @type {ReturnType<typeof setTimeout>|null} */ (null),
      };
      s.timer = setTimeout(done, SETTLE_TIMEOUT_MS);
      let last = performance.now();
      const step = (/** @type {number} */ now) => {
        if (zoomSettleRef.current !== s) return;
        const dt = Math.min((now - last) / 1000, 0.05);
        last = now;
        /** @type {(key: "scale"|"x"|"y", velKey: "vScale"|"vx"|"vy") => number} */
        const springAxis = (key, velKey) => {
          const prev = s[key] - target[key];
          const a = -SPRING_STIFFNESS * prev - SPRING_DAMPING * s[velKey];
          s[velKey] += a * dt;
          s[key] += s[velKey] * dt;
          if (prev !== 0 && Math.sign(s[key] - target[key]) !== Math.sign(prev)) {
            s[key] = target[key];
            s[velKey] = 0;
          }
          return Math.abs(s[key] - target[key]);
        };
        const errScale = springAxis("scale", "vScale");
        const errX = springAxis("x", "vx");
        const errY = springAxis("y", "vy");
        writeZoom({ scale: s.scale, x: s.x, y: s.y });
        if (
          errScale < 0.001 && errX < SETTLE_EPS_PX && errY < SETTLE_EPS_PX &&
          Math.abs(s.vScale) < 0.01 && Math.abs(s.vx) < SETTLE_EPS_VEL && Math.abs(s.vy) < SETTLE_EPS_VEL
        ) {
          done();
          return;
        }
        s.raf = requestAnimationFrame(step);
      };
      zoomSettleRef.current = s;
      s.raf = requestAnimationFrame(step);
    },
    [stopZoomSettling, writeZoom],
  );

  /**
   * Zoom to `rawScale` keeping the content point under (`clientX`, `clientY`)
   * pinned there — the pinch/double-tap/cursor anchor. Animated (spring to
   * the clamped target) on request; otherwise written live with soft bounds.
   * @param {number} rawScale
   * @param {number} clientX
   * @param {number} clientY
   * @param {boolean} animate
   * @returns {ZoomState}
   */
  const applyZoomAtPoint = useCallback(
    (rawScale, clientX, clientY, animate) => {
      const base = measureMediaBase();
      const maxZoom = maxZoomFor(base);
      const pane = paneSize();
      const z = zoomRef.current;
      const rect = currentPaneEl()?.getBoundingClientRect();
      const originX = (rect?.left || 0) - z.x;
      const originY = (rect?.top || 0) - z.y;
      const mx = clientX - originX;
      const my = clientY - originY;
      const scale = animate
        ? Math.max(MIN_ZOOM, Math.min(maxZoom, rawScale))
        : softScale(rawScale, maxZoom);
      const anchorX = (mx - z.x) / z.scale;
      const anchorY = (my - z.y) / z.scale;
      const resolved = resolveZoom(
        { scale, x: mx - scale * anchorX, y: my - scale * anchorY },
        base,
        pane,
        !animate,
        maxZoom,
      );
      if (animate) settleZoomTo(resolved);
      else {
        stopZoomSettling();
        writeZoom(resolved);
      }
      return resolved;
    },
    [currentPaneEl, maxZoomFor, measureMediaBase, paneSize, settleZoomTo, stopZoomSettling, writeZoom],
  );

  const onIndexChangeRef = useRef(onIndexChange);
  onIndexChangeRef.current = onIndexChange;
  const live = useRef({ layoutIndex, index, photosLength: photos.length });
  live.current = { layoutIndex, index, photosLength: photos.length };
  // The album, for callbacks that must not change identity between renders
  // (a stable panel callback keeps the details body memoized).
  const photosRef = useRef(photos);
  photosRef.current = photos;
  // The destination the user has committed to — leads `layoutIndex` (which only
  // re-anchors when a settle lands) and may lead the `index` prop by a frame.
  // Chained swipes/clicks stack onto this, so rapid repeats keep advancing.
  // State (not just a ref) so the pane window re-renders to cover it even when
  // the commit came from our own emit rather than a prop change.
  const [pendingIdx, setPendingIdx] = useState(index);
  const pendingRef = useRef(index);
  const setPending = useCallback((v) => {
    pendingRef.current = v;
    setPendingIdx(v);
  }, []);
  // Last destination we emitted — lets the sync effect tell our own late emit
  // apart from an independent parent navigation.
  const lastEmittedRef = useRef(/** @type {number|null} */ (null));
  // The pane range React last committed — panes only exist inside it.
  const windowRef = useRef(/** @type {{first:number,last:number}|null} */ (null));

  const layout = Math.max(0, Math.min(layoutIndex, Math.max(photos.length - 1, 0)));
  // The mounted window covers the anchor, the committed destination, and any
  // pane a live drag is reaching for — a chained swipe or a long pull always
  // finds its next pane already mounted.
  const pending = Math.max(0, Math.min(pendingIdx, Math.max(photos.length - 1, 0)));
  const covFirst = Math.min(layout, pending) - 1;
  const covLast = Math.max(layout, pending) + 1;
  const firstPane = Math.max(0, Math.min(covFirst, reach?.first ?? covFirst));
  const lastPane = Math.min(photos.length - 1, Math.max(covLast, reach?.last ?? covLast));

  const requestClose = useCallback((feedback = true) => {
    if (isClosingRef.current) return;
    if (feedback) haptic("light");
    isClosingRef.current = true;
    stopSettling();
    stopZoomSettling();
    gestureRef.current = null;
    if (originElRef.current) {
      flyAnimRef.current?.cancel();
      flyAnimRef.current = null;
      restoreFlyStyles();
      setGridFlightActive(false);
    }
    setIsClosing(true);
    const delay = motionIsInstant() ? 0 : FULLSCREEN_EXIT_MS;
    if (delay === 0) {
      onCloseRef.current?.();
      return;
    }
    exitTimerRef.current = setTimeout(() => {
      exitTimerRef.current = null;
      onCloseRef.current?.();
    }, delay);
  }, [stopSettling, stopZoomSettling, restoreFlyStyles]);

  const previousOpen = useRef(open);
  useLayoutEffect(() => {
    if (open && !previousOpen.current) {
      if (exitTimerRef.current != null) clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
      isClosingRef.current = false;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Cancel an interrupted exit before it paints.
      setIsClosing(false);
      setLayoutIndex(live.current.index);
      setPending(live.current.index);
      setReach(null);
      lastEmittedRef.current = null;
    }
    previousOpen.current = open;
    if (!open && !isClosingRef.current) {
      requestClose(false);
    }
  }, [open, requestClose, setPending]);

  useEffect(() => () => {
    if (exitTimerRef.current != null) {
      clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    stopSettling();
    stopZoomSettling();
  }, [stopSettling, stopZoomSettling]);

  // Before the first paint: the page must never scroll under a lightbox
  // already on screen.
  useLayoutEffect(() => lockBodyScroll(), []);



  useEffect(() => {
    if (!slideshow || isClosing || photos.length < 2) return undefined;
    let tick;
    function schedule() {
      clearTimeout(tick);
      if (document.visibilityState === "hidden") return;
      tick = setTimeout(() => {
        if (gestureRef.current || settleRef.current) {
          schedule();
          return;
        }
        onIndexChangeRef.current?.(
          live.current.index >= live.current.photosLength - 1 ? 0 : live.current.index + 1,
        );
      }, 4000);
    }
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      clearTimeout(tick);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [slideshow, isClosing, photos.length]);

  /** Width of one pane + gap — the distance of a full slide step. */
  const slideStep = useCallback(() => {
    if (!stepRef.current) {
      const width = trackElRef.current?.clientWidth || stageRef.current?.clientWidth || window.innerWidth || 1;
      stepRef.current = width + PANE_GAP_PX;
    }
    return stepRef.current;
  }, []);

  /** Track translate (px) that centers pane `i` within the mounted window. */
  const paneX = useCallback(
    (i) => -(i - (windowRef.current?.first ?? 0)) * slideStep(),
    [slideStep],
  );

  /** Mirror the carousel's live position onto the filename labels. */
  const writeFilenames = useCallback((txPx) => {
    const viewport = filenameViewportRef.current;
    if (!viewport) return;
    const first = windowRef.current?.first ?? 0;
    const center = first - txPx / slideStep();
    // A settle spring overshoots its destination, which would otherwise fade
    // in the photo after it. Keep the label's crossfade between where the
    // settle started and where it ends, while the offset still follows the
    // live overshoot for the subtle filename travel.
    let fadeCenter = center;
    const settle = settleRef.current;
    if (settle) {
      const dest = Math.max(0, Math.min(settle.dest, live.current.photosLength - 1));
      const start = dest - settle.fromOffset / slideStep();
      fadeCenter = Math.max(Math.min(start, dest), Math.min(Math.max(start, dest), center));
    }
    for (const el of Array.from(viewport.children)) {
      if (!(el instanceof HTMLElement)) continue;
      const paneIndex = Number(el.dataset.filenamePane);
      if (!Number.isFinite(paneIndex)) continue;
      const delta = paneIndex - center;
      const fadeDelta = paneIndex - fadeCenter;
      const opacity = Math.max(0, 1 - Math.abs(fadeDelta));
      const offset = Math.max(-1, Math.min(1, delta)) * FILENAME_TRAVEL_PX;
      el.style.opacity = String(Math.round(opacity * 1000) / 1000);
      el.style.transform = `translate3d(${Math.round(offset * 100) / 100}px, 0px, 0px)`;
    }
  }, [slideStep]);

  /** Write the track transform straight to the DOM — no React render. */
  const writeTrack = useCallback((txPx) => {
    const el = trackElRef.current;
    if (!el) return;
    trackXRef.current = txPx;
    // 3D keeps the strip on its own composited layer: a 2D transform repaints
    // every pane each spring frame, and the repaint can leave a stale 1px
    // thumbnail-edge sliver behind when the overshoot settles.
    el.style.transform = `translate3d(${txPx}px, 0px, 0px)`;
    writeFilenames(txPx);
  }, [writeFilenames]);

  // Every track write comes through writeTrack, including spring frames.
  const readTrack = useCallback(() => trackXRef.current, []);

  // Defined via refs so the spring loop and touch handlers always see fresh state.
  const syncTrackRef = useRef(/** @type {((fromLayout?: number) => void)|null} */ (null));

  /** Pick a photo from the details panel's mini map. Stable identity so the
   *  panel's memoized body is not rebuilt on unrelated renders. */
  const selectFromPanel = useCallback((p) => {
    const next = photosRef.current.indexOf(p);
    if (next >= 0 && next !== live.current.index) {
      haptic("selection");
      onIndexChangeRef.current?.(next);
    }
  }, []);

  /** Close the details panel. Stable for the same reason. */
  const closeInfo = useCallback(() => setInfoOpen(false), []);

  /** Show or hide details; mounts the lazy panel on first request. */
  const toggleInfo = useCallback(() => {
    setInfoPanelMounted(true);
    setInfoOpen((v) => !v);
  }, []);

  const openFaceName = useCallback((face) => {
    if (!face) return;
    if (onNameFace) {
      onNameFace(face);
      return;
    }
    const current = photoRef.current;
    const faceId = face.id || face.face_uid;
    if (!current || !faceId) return;
    const box = face.box && typeof face.box === "object" ? face.box : face;
    setFaceNameError("");
    setNameFaceTarget({
      id: faceId,
      kind: "face",
      name: null,
      count: 1,
      can_edit: true,
      cover: {
        thumb: current.thumb || "",
        x1: box?.x1,
        y1: box?.y1,
        x2: box?.x2,
        y2: box?.y2,
        width: current.width,
        height: current.height,
        face: faceId,
      },
    });
  }, [onNameFace]);

  const handleFaceSelect = useCallback((face) => {
    if (!face) return;
    if (face.person && face.person.id) {
      onOpenPerson?.(face.person);
      return;
    }
    if (!face.can_edit) return;
    openFaceName(face);
  }, [onOpenPerson, openFaceName]);

  const handleNameFace = useCallback((face) => {
    openFaceName(face);
  }, [openFaceName]);

  const closeFaceName = useCallback(() => {
    if (faceNameBusy) return;
    setNameFaceTarget(null);
    setFaceNameError("");
  }, [faceNameBusy]);

  const saveFaceName = useCallback(async (name) => {
    const target = nameFaceTarget;
    if (!target?.id || faceNameBusy) return;
    setFaceNameBusy(true);
    setFaceNameError("");
    try {
      await peopleApi.rename(target.id, name);
      invalidatePeopleQueries(queryClient);
      onPeopleChanged?.();
      setNameFaceTarget(null);
    } catch (err) {
      setFaceNameError(apiErrorMessage(err, "Luna couldn't save that name. Try again."));
    } finally {
      setFaceNameBusy(false);
    }
  }, [nameFaceTarget, faceNameBusy, queryClient, onPeopleChanged]);

  const finishSettle = useCallback(() => {
    const s = settleRef.current;
    if (!s) return;
    settleRef.current = null;
    if (s.raf != null) cancelAnimationFrame(s.raf);
    if (s.timer != null) clearTimeout(s.timer);
    // Pin the exact landing spot in the CURRENT window, then re-anchor. React
    // commits the shifted pane window and the layout effect re-pins under the
    // new anchor in the same frame — the photo under your finger never moves.
    const dest = Math.max(0, Math.min(s.dest, live.current.photosLength - 1));
    writeTrack(paneX(dest));
    setLayoutIndex(dest);
    syncTrackRef.current?.(dest);
  }, [paneX, writeTrack]);

  /**
   * Spring the track from its live position to `dest`'s pane using the exact
   * damped-harmonic-oscillator solution. The fling's velocity (px/ms) carries
   * in, the M3E default spatial spring gently overshoots and settles, and the
   * target is re-evaluated per frame so a shifting pane window never teleports
   * the photo.
   */
  const settleTo = useCallback(
    (dest, velocity = 0) => {
      stopSettling();
      const el = trackElRef.current;
      const offset = readTrack() - paneX(dest);
      const s = {
        dest,
        /** Displacement from the destination pane at release (px). */
        fromOffset: offset,
        /** Initial spring velocity (px/s). */
        velocity: velocity * 1000,
        startT: performance.now(),
        raf: /** @type {number|null} */ (0),
        timer: /** @type {ReturnType<typeof setTimeout>|null} */ (null),
      };
      if (
        !el ||
        motionIsInstant() ||
        (Math.abs(s.fromOffset) < SETTLE_EPS_PX && Math.abs(s.velocity) < SETTLE_EPS_VEL)
      ) {
        writeTrack(paneX(dest));
        settleRef.current = { dest, fromOffset: 0, velocity: 0, startT: 0, raf: null, timer: null };
        finishSettle();
        return;
      }
      s.timer = setTimeout(finishSettle, SETTLE_TIMEOUT_MS);
      const tick = (now) => {
        if (settleRef.current !== s) return;
        const elapsed = Math.max(0, (now - s.startT) / 1000);
        const state = springStateAt(
          SWIPE_SPRING,
          { from: s.fromOffset, to: 0, velocity: s.velocity },
          elapsed,
        );
        writeTrack(paneX(s.dest) + state.value);
        if (Math.abs(state.value) < SETTLE_EPS_PX && Math.abs(state.velocity) < SETTLE_EPS_VEL) {
          finishSettle();
          return;
        }
        s.raf = requestAnimationFrame(tick);
      };
      settleRef.current = s;
      s.raf = requestAnimationFrame(tick);
    },
    [finishSettle, readTrack, paneX, stopSettling, writeTrack],
  );

  /**
   * Re-aim an in-flight track spring without losing its current position or
   * velocity. The oscillator restarts from the live state relative to the new
   * destination.
   */
  const retargetSettle = useCallback(
    (s, dest, velocity = 0, boost = false) => {
      const now = performance.now();
      const elapsed = Math.max(0, (now - s.startT) / 1000);
      const state = springStateAt(
        SWIPE_SPRING,
        { from: s.fromOffset, to: 0, velocity: s.velocity },
        elapsed,
      );
      const x = paneX(s.dest) + state.value;
      let v = velocity ? velocity * 1000 : state.velocity;
      if (boost) v += Math.sign(paneX(dest) - x) * slideStep() * NAV_IMPULSE_STEPS_S;
      s.dest = dest;
      s.fromOffset = x - paneX(dest);
      s.velocity = v;
      s.startT = now;
      if (s.timer != null) clearTimeout(s.timer);
      s.timer = setTimeout(finishSettle, SETTLE_TIMEOUT_MS);
    },
    [finishSettle, paneX, slideStep],
  );

  /**
   * Commit to a destination photo: pending advances now (so the pane window
   * grows to cover it on the next render and a follow-up commit can chain onto
   * it), the parent hears about it immediately, and the spring glides there.
   * If a spring is already in flight the commit just re-aims it — momentum is
   * preserved, and `boost` (button/keyboard nav) adds an impulse per click so
   * rapid clicking whips the strip faster instead of queueing hops.
   */
  const commitTo = useCallback(
    (dest, vel = 0, boost = false) => {
      if (isClosingRef.current) return;
      // The incoming photo opens at fit, never carrying this one's zoom.
      resetZoom();
      setPending(dest);
      if (dest !== live.current.index) {
        lastEmittedRef.current = dest;
        onIndexChangeRef.current?.(dest);
      }
      const s = settleRef.current;
      if (s) {
        retargetSettle(s, dest, vel, boost);
        return;
      }
      const impulse = boost
        ? Math.sign(paneX(dest) - readTrack()) * slideStep() * NAV_IMPULSE_STEPS_S
        : 0;
      settleTo(dest, (impulse / 1000) + vel);
    },
    [settleTo, retargetSettle, setPending, paneX, slideStep, readTrack, resetZoom],
  );

  const viewing = Boolean(photo);
  // Warm the details panel once the active photo has loaded, painted, settled
  // its queries, and the viewer is still, so its lazy chunk and Leaflet
  // evaluation stay out of the open-photo path.
  useEffect(() => {
    if (
      !viewing
      || !activeMediaReady
      || infoPanelMounted
      || (typeof navigator !== "undefined" && /** @type {any} */ (navigator).connection?.saveData)
    ) {
      return undefined;
    }
    return afterPageReady(queryClient, () => setInfoPanelMounted(true), { quietMs: 700, timeout: 2200 });
  }, [viewing, activeMediaReady, infoPanelMounted, queryClient]);
  // The heart stays in flight until the parent's onFavorite promise settles:
  // PhotosPage resolves it only after the favorite endpoint and a list refresh
  // have both confirmed the stored state.
  const favoriteAction = useFavoriteVerification({
    favorited: Boolean(photo?.favorited),
    identity: photo ? photoSelectionKey(photo) : "",
    onToggle: onFavorite && photo ? () => onFavorite(photo) : undefined,
  });
  const favoriteLabel = favoriteAction.displayFavorited ? "Remove from favorites" : "Favorite";
  const currentSrcForEditor = photo ? (contentSrc || srcFor(photo)) : "";
  const editor = usePhotoEditorSession({
    active: editing && !isClosing,
    photo,
    src: currentSrcForEditor,
    onExit: () => setEditing(false),
    onSaved: onPhotoSaved,
  });
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const editorRequestCloseRef = useRef(editor.requestClose);
  editorRequestCloseRef.current = editor.requestClose;
  const canEditPhoto = Boolean(!guest && (canEdit || onEdit) && isEditablePhoto(photo));
  const openEditor = useCallback(() => {
    if (!photo || !isEditablePhoto(photo)) return;
    if (onEdit) {
      onEdit(photo);
      return;
    }
    setInfoOpen(false);
    resetZoom();
    onSlideshowChange?.(false);
    setEditing(true);
  }, [photo, onEdit, resetZoom, onSlideshowChange]);

  const detailsShowing = useRef(infoOpen);
  detailsShowing.current = infoOpen;
  useEffect(() => {
    if (!viewing) return undefined;
    function onKey(e) {
      if (e.defaultPrevented || isClosingRef.current || e.key !== "Escape") return;
      if (document.fullscreenElement) {
        e.preventDefault();
        document.exitFullscreen?.().catch(() => {});
        return;
      }
      const modals = [...document.querySelectorAll('[aria-modal="true"]')].filter(
        (node) => typeof node.checkVisibility !== "function" || node.checkVisibility({ visibilityProperty: true }),
      );
      if (modals.length > 0 && modals.at(-1) !== dialogRef.current) return;
      if (editingRef.current) {
        haptic("light");
        editorRequestCloseRef.current?.();
      } else if (detailsShowing.current) {
        haptic("light");
        setInfoOpen(false);
      } else {
        requestClose();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewing, requestClose]);

  const isTopmostDialog = useCallback(() => {
    const dialog = dialogRef.current;
    if (!dialog) return false;
    const modals = [...document.querySelectorAll('[aria-modal="true"]')].filter(
      (node) => typeof node.checkVisibility !== "function" || node.checkVisibility({ visibilityProperty: true }),
    );
    return modals.length === 0 || modals.at(-1) === dialog;
  }, []);

  const currentVideoEl = useCallback(() => {
    const el = trackElRef.current?.querySelector("[data-current-photo] video");
    return el instanceof HTMLVideoElement ? el : null;
  }, []);

  // The rest of the lightbox keys go through the shared shortcut layer so the
  // `?` sheet lists them. Dialog-safe: this lightbox is itself the open dialog.
  useShortcut("ArrowLeft", () => {
    if (isClosingRef.current || editingRef.current || !isTopmostDialog()) return false;
    // Navigate from the committed destination, not the rendered prop —
    // held/rapid keys keep accumulating instead of waiting on animations.
    if (pendingRef.current > 0) {
      haptic("selection");
      commitTo(pendingRef.current - 1, 0, true);
    } else {
      haptic("rigid");
    }
  }, { label: "Previous photo", group: "Photos", enabled: viewing && !editing, allowInModal: true, repeat: true });
  useShortcut("ArrowRight", () => {
    if (isClosingRef.current || editingRef.current || !isTopmostDialog()) return false;
    if (pendingRef.current < photos.length - 1) {
      haptic("selection");
      commitTo(pendingRef.current + 1, 0, true);
    } else {
      haptic("rigid");
    }
  }, { label: "Next photo", group: "Photos", enabled: viewing && !editing, allowInModal: true, repeat: true });
  useShortcut("f", () => {
    if (isClosingRef.current || editingRef.current || !isTopmostDialog()) return false;
    haptic("selection");
    favoriteAction.toggle();
  }, { label: "Favorite or unfavorite", group: "Photos", enabled: viewing && !guest && !editing, allowInModal: true });
  useShortcut("i", () => {
    if (isClosingRef.current || editingRef.current || !isTopmostDialog()) return false;
    haptic("light");
    toggleInfo();
  }, { label: "Show or hide photo details", group: "Photos", enabled: viewing && !editing, allowInModal: true });
  const canEditCurrent = Boolean(viewing && !editing && canEditPhoto);
  useShortcut("e", () => {
    if (isClosingRef.current || editingRef.current || !isTopmostDialog()) return false;
    haptic("light");
    openEditor();
  }, { label: "Edit photo", group: "Photos", enabled: canEditCurrent, allowInModal: true });
  useShortcut("Delete", () => {
    if (isClosingRef.current || editingRef.current || !isTopmostDialog()) return false;
    onTrash?.(photo);
  }, { label: "Move to trash", group: "Photos", enabled: viewing && !guest && !editing, allowInModal: true });
  const viewingVideo = viewing && photo?.kind === "video";
  useShortcut(["Space", "k"], (event) => {
    if (isClosingRef.current || gestureRef.current || settleRef.current || !isTopmostDialog()) return false;
    if (event.target instanceof Element && event.target.closest('[role="menu"], [role="listbox"]')) return false;
    const current = currentVideoEl();
    if (!current) return false;
    haptic("light");
    if (current.paused || current.ended) {
      if (current.ended) current.currentTime = 0;
      current.play()?.catch(() => {});
    } else {
      current.pause();
    }
  }, {
    label: "Play or pause the video",
    group: "Video",
    enabled: viewingVideo,
    allowInModal: true,
    allowOnActivatable: true,
    priority: 1,
  });
  useShortcut("m", () => {
    if (isClosingRef.current || !isTopmostDialog()) return false;
    const current = currentVideoEl();
    if (!current) return false;
    haptic("light");
    current.muted = !current.muted;
  }, { label: "Mute or unmute the video", group: "Video", enabled: viewingVideo, allowInModal: true });
  useShortcut("j", () => {
    if (isClosingRef.current || !isTopmostDialog()) return false;
    const current = currentVideoEl();
    if (!current) return false;
    haptic("selection");
    current.currentTime = Math.max(0, current.currentTime - 10);
  }, { label: "Jump back 10 seconds", group: "Video", enabled: viewingVideo, allowInModal: true, repeat: true });
  useShortcut("l", () => {
    if (isClosingRef.current || !isTopmostDialog()) return false;
    const current = currentVideoEl();
    if (!current) return false;
    haptic("selection");
    const max = Number.isFinite(current.duration) && current.duration > 0 ? current.duration : current.currentTime + 10;
    current.currentTime = Math.min(max, current.currentTime + 10);
  }, { label: "Jump forward 10 seconds", group: "Video", enabled: viewingVideo, allowInModal: true, repeat: true });

  const syncTrack = useCallback(
    /** @param {number} [fromLayout] */
    (fromLayout) => {
      if (gestureRef.current || isClosingRef.current) return;
      const target = live.current.index;
      const pending = pendingRef.current;
      if (target !== pending) {
        if (target === lastEmittedRef.current) {
          // Our own commit landing late while the user already went elsewhere —
          // re-assert the real destination rather than snapping back.
          lastEmittedRef.current = pending;
          onIndexChangeRef.current?.(pending);
          return;
        }
        setPending(target);
        if (Math.abs(target - (fromLayout ?? live.current.layoutIndex)) > 8) {
          // A distant jump should never mount the intervening album.
          stopSettling();
          setReach(null);
          setLayoutIndex(target);
          lastEmittedRef.current = null;
          return;
        }
      } else {
        // The commit landed (or never diverged) — external navigation is
        // authoritative again, so a stale emit can't hijack it later.
        lastEmittedRef.current = null;
      }
      const dest = pendingRef.current;
      const s = settleRef.current;
      if (s) {
        // In flight — re-aim the running spring instead of queueing or
        // dropping the navigation. Momentum carries through the retarget, and
        // the watchdog resets so a long chain can't snap mid-glide.
        retargetSettle(s, dest);
        return;
      }
      const layout = fromLayout ?? live.current.layoutIndex;
      if (dest === layout) return;
      if (Math.abs(dest - layout) === 1) settleTo(dest, 0);
      else setLayoutIndex(dest);
    },
    [settleTo, retargetSettle, setPending, stopSettling],
  );
  syncTrackRef.current = syncTrack;

  // After the pane window commits, keep the DOM translate honest — post-commit
  // but pre-paint, so a window shift never paints a displaced track. Leading
  // panes being added/removed shifts every pane's DOM-x by `df` steps, so the
  // translate (and any live spring/drag baseline) shifts with it — the pane
  // under the view never moves. When the window is stable and nothing is in
  // flight, pin to the anchor's resting spot.
  useLayoutEffect(() => {
    const prev = windowRef.current;
    windowRef.current = { first: firstPane, last: lastPane };
    if (!prev || (!gestureRef.current && !settleRef.current)) {
      writeTrack(paneX(layout));
      return;
    }
    const df = prev.first - firstPane;
    if (df !== 0) {
      const dpx = df * slideStep();
      if (gestureRef.current) gestureRef.current.grab -= dpx;
      writeTrack(readTrack() - dpx);
      return;
    }
    // A pane joined or left the window while the track stayed put — give the
    // new filename label its live opacity/offset before paint.
    writeFilenames(readTrack());
  }, [firstPane, lastPane, layout, paneX, writeTrack, writeFilenames, readTrack, slideStep]);

  // Opening from a grid tile: expand the thumbnail into the fitted photo
  // before the viewer chrome appears. Cleanup cancels a dev StrictMode replay
  // or an unmount and restores the chrome so a second setup starts clean.
  useLayoutEffect(() => {
    if (!open) {
      openFlightPlayedRef.current = false;
      return undefined;
    }
    if (openFlightPlayedRef.current) return undefined;
    openFlightPlayedRef.current = true;
    playOpenFlight();
    return () => {
      flyAnimRef.current?.cancel();
      flyAnimRef.current = null;
      restoreFlyStyles();
      openFlightPlayedRef.current = false;
    };
  }, [open, playOpenFlight, restoreFlyStyles]);

  // A zoom belongs to one photo: navigating (swipe, keys, slideshow, the
  // details panel, a parent-driven jump) always lands back at fit.
  const prevIndexRef = useRef(index);
  useLayoutEffect(() => {
    if (prevIndexRef.current !== index) {
      prevIndexRef.current = index;
      resetZoom();
    }
  }, [index, resetZoom]);

  // Spring (or jump, for non-adjacent moves) when the parent changes `index`.
  useLayoutEffect(() => {
    syncTrack();
  }, [index, layoutIndex, syncTrack]);

  // Full-res media mounts only within ±1 of `primePane` — the trailing edge of
  // the committed destination. A single hop follows instantly (keeps neighbor
  // preloading for normal browsing); rapid chained navigation keeps `pending`
  // moving, so the panes we whip past stay thumbnail-only and never start a
  // heavy fetch. The "illusion": thumbs blur past, sharpness follows where
  // you stop.
  const [primePane, setPrimePane] = useState(index);
  const lastCommitT = useRef(0);
  useEffect(() => {
    if (primePane === pending) return undefined;
    const now = performance.now();
    const idleMs = now - lastCommitT.current;
    lastCommitT.current = now;
    if (idleMs > PRIME_DELAY_MS) {
      setPrimePane(pending);
      return undefined;
    }
    const t = setTimeout(() => setPrimePane(pending), PRIME_DELAY_MS);
    return () => clearTimeout(t);
  }, [pending, primePane]);

  // Stage resizes (info panel, orientation, window) change the pane step — the
  // px translate would go stale, so rescale it and any live spring/drag
  // baseline to keep the same fractional pane position under the view.
  useLayoutEffect(() => {
    const track = trackElRef.current;
    if (!track) return undefined;
    const resize = () => {
      const width = track.clientWidth;
      const lastStep = slideStep();
      const nextStep = width + PANE_GAP_PX;
      if (!width || nextStep === lastStep) return;
      stepRef.current = nextStep;
      const scale = nextStep / lastStep;
      const oldTx = readTrack();
      const tx = oldTx * scale;
      if (settleRef.current) {
        settleRef.current.fromOffset *= scale;
        settleRef.current.velocity *= scale;
      }
      if (gestureRef.current) gestureRef.current.grab += tx - oldTx;
      writeTrack(tx);
      // A live zoom's bounds moved with the stage — re-clamp it in place.
      const z = zoomRef.current;
      if (z.scale !== 1 || z.x !== 0 || z.y !== 0) {
        stopZoomSettling();
        const base = measureMediaBase();
        writeZoom(resolveZoom(z, base, paneSize(), false, maxZoomFor(base)));
      }
    };
    // With ResizeObserver the first delivery carries this same box after the
    // frame's layout (before paint), so the open commit does not force one by
    // reading clientWidth here. The transform is already at its resting spot
    // on mount; only a *change* needs rescaling.
    if (typeof ResizeObserver === "undefined") {
      resize();
      window.addEventListener("resize", resize);
      return () => window.removeEventListener("resize", resize);
    }
    const ro = new ResizeObserver(resize);
    ro.observe(track);
    return () => ro.disconnect();
  }, [readTrack, slideStep, viewing, writeTrack, stopZoomSettling, writeZoom, maxZoomFor, measureMediaBase, paneSize]);

  // A first touch can interrupt the slide before layoutIndex catches up.
  // Center the pane that owns the zoom before measuring the gesture anchor.
  const centerForZoom = useCallback(() => {
    stopSettling();
    const selected = live.current.index;
    writeTrack(paneX(selected));
    setLayoutIndex(selected);
  }, [stopSettling, writeTrack, paneX]);

  /** Double-tap/double-click: zoom in at the tap, or back out to fit. */
  const toggleZoomAt = useCallback(
    (/** @type {number} */ clientX, /** @type {number} */ clientY) => {
      centerForZoom();
      if (zoomRef.current.scale > MIN_ZOOM + 0.01) applyZoomAtPoint(MIN_ZOOM, clientX, clientY, true);
      else applyZoomAtPoint(DOUBLE_TAP_ZOOM, clientX, clientY, true);
    },
    [applyZoomAtPoint, centerForZoom],
  );

  // Wheel and two-finger scrolling pan a zoomed photo. Trackpad pinch
  // zoom is reported as ctrl+wheel (Chrome,
  // Firefox) and as Safari gesture events — both must be handled natively
  // here because the listeners have to be non-passive to stop the browser
  // zooming the whole page instead. The scale anchors on the cursor, or the
  // stage center for Safari's pointer-free gesture events.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;
    let safariStartScale = 1;
    let safariActive = false;
    const onWheel = (/** @type {WheelEvent} */ e) => {
      if (isClosingRef.current || gestureRef.current || photoRef.current?.kind === "video") return;
      const z = zoomRef.current;
      if (!e.ctrlKey && z.scale <= MIN_ZOOM) return;
      e.preventDefault();
      lastTapRef.current = null;
      const mode = e.deltaMode;
      if (e.ctrlKey) {
        const unit = mode === 1 ? 16 : mode === 2 ? window.innerHeight : 1;
        const factor = Math.exp(-e.deltaY * unit * 0.002);
        if (Number.isFinite(factor) && factor > 0) {
          if (settleRef.current) centerForZoom();
          const wheelBase = measureMediaBase();
          const maxZoom = maxZoomFor(wheelBase);
          const rect = currentPaneEl()?.getBoundingClientRect();
          wheelAnchorRef.current = {
            x: e.clientX - ((rect?.left || 0) - z.x),
            y: e.clientY - ((rect?.top || 0) - z.y),
          };
          const resolved = applyZoomAtPoint(z.scale * factor, e.clientX, e.clientY, false);
          // Trackpads emit no end event for ctrl+wheel, so spring back after a
          // brief pause instead of leaving the photo parked past the limit.
          if (resolved.scale > maxZoom || resolved.scale < MIN_ZOOM) {
            wheelSettleRef.current = setTimeout(() => {
              wheelSettleRef.current = null;
              const base = measureMediaBase();
              settleZoomTo(
                resolveZoom(
                  zoomRef.current,
                  base,
                  paneSize(),
                  false,
                  maxZoomFor(base),
                  wheelAnchorRef.current,
                ),
              );
            }, WHEEL_SETTLE_MS);
          }
        }
        return;
      }

      const pane = paneSize();
      // Some browsers already put Shift+wheel on the horizontal axis.
      const dx = e.shiftKey ? e.deltaX || e.deltaY : e.deltaX;
      const dy = e.shiftKey ? 0 : e.deltaY;
      const xUnit = mode === 1 ? 16 : mode === 2 ? pane.w : 1;
      const yUnit = mode === 1 ? 16 : mode === 2 ? pane.h : 1;
      stopZoomSettling();
      const panBase = measureMediaBase();
      writeZoom(resolveZoom({
        scale: z.scale,
        x: z.x - dx * xUnit,
        y: z.y - dy * yUnit,
      }, panBase, pane, false, maxZoomFor(panBase)));
    };
    const onGestureStart = (/** @type {Event} */ e) => {
      if (photoRef.current?.kind === "video") return;
      e.preventDefault();
      // iOS fires these alongside the touch pinch, which anchors on the
      // fingers themselves — the gesture path is for trackpads, where no
      // touch gesture is active. Never fight the touch handler for a zoom.
      if (gestureRef.current) {
        safariActive = false;
        return;
      }
      centerForZoom();
      safariActive = true;
      safariStartScale = zoomRef.current.scale;
      stopZoomSettling();
      lastTapRef.current = null;
    };
    const onGestureChange = (/** @type {any} */ e) => {
      e.preventDefault();
      if (!safariActive || gestureRef.current) return;
      const rect = stage.getBoundingClientRect();
      applyZoomAtPoint(
        safariStartScale * (e.scale || 1),
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
        false,
      );
    };
    const onGestureEnd = (/** @type {Event} */ e) => {
      e.preventDefault();
      safariActive = false;
      const base = measureMediaBase();
      settleZoomTo(resolveZoom(zoomRef.current, base, paneSize(), false, maxZoomFor(base)));
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    stage.addEventListener("gesturestart", onGestureStart);
    stage.addEventListener("gesturechange", onGestureChange);
    stage.addEventListener("gestureend", onGestureEnd);
    return () => {
      stage.removeEventListener("wheel", onWheel);
      stage.removeEventListener("gesturestart", onGestureStart);
      stage.removeEventListener("gesturechange", onGestureChange);
      stage.removeEventListener("gestureend", onGestureEnd);
    };
  }, [viewing, centerForZoom, applyZoomAtPoint, settleZoomTo, maxZoomFor, measureMediaBase, paneSize, stopZoomSettling, writeZoom, currentPaneEl]);

  /**
   * A clean tap (no drag, no pinch) that pairs with the previous tap zooms:
   * in at the tap point when fitted, back out to fit when zoomed. Returns
   * true when the tap was consumed as the second half of a double-tap.
   * @param {number} x
   * @param {number} y
   * @param {any} target touchend target, to leave buttons alone
   */
  function handleTap(x, y, target) {
    if (photoRef.current?.kind === "video") {
      lastTapRef.current = null;
      return false;
    }
    if (target instanceof Element && target.closest("button, [data-video-controls]")) {
      lastTapRef.current = null;
      return false;
    }
    const now = performance.now();
    const last = lastTapRef.current;
    if (
      last && !last.handledByTouch &&
      now - last.t <= DOUBLE_TAP_MS &&
      Math.hypot(x - last.x, y - last.y) <= DOUBLE_TAP_DIST_PX
    ) {
      lastTapRef.current = { t: now, x, y, handledByTouch: true };
      haptic("light");
      toggleZoomAt(x, y);
      return true;
    }
    lastTapRef.current = { t: now, x, y };
    return false;
  }

  /**
   * Two fingers down: the gesture becomes a pinch. Any carousel drag in
   * flight is cancelled where it stands — the track returns to its resting
   * pane — and the content point under the fingers' midpoint is anchored
   * so it stays under the moving midpoint while the scale follows the
   * finger distance.
   * @param {any} g live gesture
   */
  function enterPinch(g) {
    if (photoRef.current?.kind === "video") return;
    const pts = Array.from(g.pointers.values()).slice(0, 2);
    if (pts.length < 2) return;
    centerForZoom();
    g.base = measureMediaBase();
    g.maxZoom = maxZoomFor(g.base);
    const z = zoomRef.current;
    const rect = currentPaneEl()?.getBoundingClientRect();
    const midX = (pts[0].x + pts[1].x) / 2;
    const midY = (pts[0].y + pts[1].y) / 2;
    g.mode = "pinch";
    g.axis = null;
    g.pinchStartScale = z.scale;
    g.pinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
    g.pinchOrigin = { x: (rect?.left || 0) - z.x, y: (rect?.top || 0) - z.y };
    g.pinchAnchor = {
      x: (midX - g.pinchOrigin.x - z.x) / z.scale,
      y: (midY - g.pinchOrigin.y - z.y) / z.scale,
    };
    g.lastAnchor = { x: midX - g.pinchOrigin.x, y: midY - g.pinchOrigin.y };
    lastTapRef.current = null;
  }

  /** Spring a finished pinch/pan back inside its bounds (or to rest). */
  function finishZoomGesture(anchor = null) {
    const base = measureMediaBase();
    settleZoomTo(resolveZoom(zoomRef.current, base, paneSize(), false, maxZoomFor(base), anchor));
  }

  function onTouchStart(e) {
    if (isClosingRef.current || editingRef.current) return;
    if (e.target instanceof Element && e.target.closest("[data-video-controls]")) return;
    const changed = Array.from(e.changedTouches || []);
    if (!changed.length) return;
    const existing = gestureRef.current;
    if (existing) {
      // A second finger landing turns the gesture into a pinch — a swipe
      // or pan already under way is cancelled into the zoom.
      for (const t of changed) {
        existing.pointers.set(t.identifier, { id: t.identifier, x: t.clientX, y: t.clientY });
      }
      if (existing.pointers.size >= 2 && existing.mode !== "pinch") enterPinch(existing);
      return;
    }
    const t = changed[0];
    // A touch mid-spring grabs the track where it is — the DOM already holds
    // the live position and the committed destination stays pending, we just
    // stop the loop and continue from the measured offset.
    stopSettling();
    stopZoomSettling();
    setReach(null);
    const grab = readTrack();
    const zoomed = zoomRef.current.scale > MIN_ZOOM + 0.001;
    const now = performance.now();
    const startPane = Math.max(
      0,
      Math.min(
        live.current.photosLength - 1,
        Math.round((windowRef.current?.first ?? 0) - grab / slideStep()),
      ),
    );
    const initialBase = measureMediaBase();
    gestureRef.current = {
      id: t.identifier,
      x0: t.clientX,
      y0: t.clientY,
      lastX: t.clientX,
      lastT: now,
      vel: 0,
      axis: null,
      grab,
      startPane,
      near: startPane,
      pointers: new Map(changed.map((touch) => [
        touch.identifier,
        { id: touch.identifier, x: touch.clientX, y: touch.clientY },
      ])),
      // Zoomed: one finger pans the photo. Fitted: it may become a swipe.
      mode: zoomed ? "pan" : null,
      startX: t.clientX,
      startY: t.clientY,
      lastPX: t.clientX,
      lastPY: t.clientY,
      t0: now,
      base: initialBase,
      maxZoom: maxZoomFor(initialBase),
      pinchStartScale: zoomRef.current.scale,
      pinchDist: 0,
      pinchOrigin: { x: 0, y: 0 },
      pinchAnchor: { x: 0, y: 0 },
      lastAnchor: null,
    };
    // Both fingers can land in the same touchstart (a fast two-finger
    // gesture): that is a pinch from the outset, not a swipe on the first
    // finger waiting for a second event that will never come.
    if (gestureRef.current.pointers.size >= 2) enterPinch(gestureRef.current);
  }

  function onTouchMove(e) {
    const g = gestureRef.current;
    if (!g) return;
    const changed = Array.from(/** @type {TouchList} */ (e.changedTouches) || []);
    for (const touch of changed) {
      if (g.pointers.has(touch.identifier) || g.pointers.size < 2) {
        g.pointers.set(touch.identifier, { id: touch.identifier, x: touch.clientX, y: touch.clientY });
      }
    }
    if (g.mode === "pinch") {
      const pts = Array.from(g.pointers.values()).slice(0, 2);
      if (pts.length < 2) return;
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (!dist) return;
      const scale = softScale(g.pinchStartScale * (dist / g.pinchDist), g.maxZoom);
      const midX = (pts[0].x + pts[1].x) / 2 - g.pinchOrigin.x;
      const midY = (pts[0].y + pts[1].y) / 2 - g.pinchOrigin.y;
      g.lastAnchor = { x: midX, y: midY };
      writeZoom(resolveZoom({
        scale,
        x: midX - scale * g.pinchAnchor.x,
        y: midY - scale * g.pinchAnchor.y,
      }, g.base, paneSize(), true, g.maxZoom));
      return;
    }
    if (g.mode === "pan") {
      const pt = g.pointers.get(g.id);
      if (!pt) return;
      const z = zoomRef.current;
      writeZoom(resolveZoom({
        scale: z.scale,
        x: z.x + (pt.x - g.lastPX),
        y: z.y + (pt.y - g.lastPY),
      }, g.base, paneSize(), true, g.maxZoom));
      g.lastPX = pt.x;
      g.lastPY = pt.y;
      return;
    }
    const found = g.pointers.get(g.id) || changed.find((touch) => touch.identifier === g.id);
    if (!found) return;
    const t = { clientX: found.x ?? found.clientX, clientY: found.y ?? found.clientY };
    const dx = t.clientX - g.x0;
    const dy = t.clientY - g.y0;
    if (!g.axis) {
      if (Math.abs(dx) < AXIS_LOCK_PX && Math.abs(dy) < AXIS_LOCK_PX) return;
      g.axis = Math.abs(dx) >= Math.abs(dy) ? "h" : "v";
    }
    if (g.axis !== "h") return;
    const now = performance.now();
    const dt = now - g.lastT;
    if (dt > 0) {
      const sample = (t.clientX - g.lastX) / dt;
      const alpha = 1 - Math.exp(-dt / VELOCITY_SMOOTHING_MS);
      g.vel += alpha * (sample - g.vel);
      g.lastX = t.clientX;
      g.lastT = now;
    }
    const step = slideStep();
    const { first, last } = windowRef.current ?? { first: 0, last: 0 };
    const len = live.current.photosLength;
    const rawTx = g.grab + dx;
    const posIdx = first - rawTx / step;
    // The window grows under the finger: request whichever pane the pull is
    // reaching toward so it mounts on the next commit — a long drag never
    // hits a wall, it just keeps sliding through the album.
    const wantFirst = Math.max(0, Math.floor(posIdx));
    const wantLast = Math.min(len - 1, Math.ceil(posIdx));
    if (wantFirst < first || wantLast > last) {
      setReach((r) => {
        const rf = Math.min(r?.first ?? wantFirst, wantFirst);
        const rl = Math.max(r?.last ?? wantLast, wantLast);
        return r && r.first === rf && r.last === rl ? r : { first: rf, last: rl };
      });
    }
    // Physical limits: free motion between the two end photos, diminishing-
    // returns rubber-band past photo 0's and photo len-1's centers.
    const firstBound = first * step;
    const lastBound = -(len - 1 - first) * step;
    let tx = rawTx;
    if (rawTx > firstBound) tx = firstBound + rubberBand(rawTx - firstBound, step);
    else if (rawTx < lastBound) tx = lastBound + rubberBand(rawTx - lastBound, step);
    // Detent tick: the strip feels like it has notches — a soft haptic each
    // time the nearest pane changes under the finger.
    const near = Math.max(0, Math.min(len - 1, Math.round(first - tx / step)));
    if (near !== g.near) {
      g.near = near;
      haptic("light");
    }
    // Direct DOM write — the photo rides the finger, no render round-trip.
    writeTrack(tx);
  }

  function endGesture(e, cancelled) {
    const g = gestureRef.current;
    if (!g) return;
    const changed = Array.from(/** @type {TouchList|undefined} */ (e.changedTouches) || []);
    for (const t of changed) g.pointers.delete(t.identifier);
    if (g.pointers.size > 0) {
      // A finger lifted while others stay down. A pinch hands over to a
      // one-finger pan on the remaining finger — it never becomes a swipe.
      if (g.mode === "pinch") {
        const [remaining] = g.pointers.values();
        g.mode = "pan";
        g.id = remaining.id;
        g.startX = remaining.x;
        g.startY = remaining.y;
        g.lastPX = remaining.x;
        g.lastPY = remaining.y;
        g.t0 = performance.now();
        g.lastAnchor = null;
      }
      return;
    }
    gestureRef.current = null;
    setReach(null);
    const touch = changed.find((item) => item.identifier === g.id) || changed[0];
    if (g.mode === "pinch") {
      suppressClickUntil.current = performance.now() + 350;
      finishZoomGesture(g.lastAnchor);
      return;
    }
    if (g.mode === "pan") {
      const endX = touch?.clientX ?? g.lastPX;
      const endY = touch?.clientY ?? g.lastPY;
      const moved = Math.hypot(endX - g.startX, endY - g.startY);
      if (!cancelled && moved > AXIS_LOCK_PX) {
        suppressClickUntil.current = performance.now() + 350;
      }
      const isTap =
        !cancelled &&
        moved <= AXIS_LOCK_PX &&
        performance.now() - g.t0 <= DOUBLE_TAP_MS;
      if (isTap && handleTap(endX, endY, e.target)) return;
      finishZoomGesture();
      return;
    }
    if (!touch && !cancelled) {
      settleTo(pendingRef.current);
      return;
    }
    const step = slideStep();
    const { first } = windowRef.current ?? { first: 0 };
    const len = live.current.photosLength;
    const dx = (touch?.clientX ?? g.lastX) - g.x0;
    // Use the last position written, including end-of-track resistance.
    const tx = readTrack();
    // Pane position in fractional index units — 0.0 = photo 0.
    const curFloat = first - tx / step;
    let dest;
    let flicking = false;
    if (cancelled) {
      settleTo(pendingRef.current);
      return;
    }
    // A clean tap (or the second of a double-tap) never navigates: the first
    // half just arms the double-tap, the second half zooms.
    const tapMoved = Math.hypot((touch?.clientX ?? g.x0) - g.x0, (touch?.clientY ?? g.y0) - g.y0);
    const isTap =
      g.axis === null &&
      tapMoved <= AXIS_LOCK_PX &&
      performance.now() - g.t0 <= DOUBLE_TAP_MS;
    if (isTap && handleTap(touch?.clientX ?? g.x0, touch?.clientY ?? g.y0, e.target)) return;
    const now = performance.now();
    const hold = Math.max(0, now - g.lastT);
    const releaseVel = g.vel * Math.exp(-hold / VELOCITY_HOLD_MS);
    if (g.axis !== "h") {
      // Vertical grabs just release at the nearest pane.
      dest = Math.round(curFloat);
    } else {
      // A slow drag can cross panes under the finger, but it only settles on
      // the adjacent photo. Anchor the dragged position to one pane from the
      // start, then let a fast release's momentum carry it further — only a
      // really fast fling can skip more than one photo.
      const anchored = g.startPane + Math.max(-1, Math.min(1, curFloat - g.startPane));
      const projected = anchored - (releaseVel * FLING_PROJECT_MS) / step;
      dest = Math.round(projected);
      flicking = Math.abs(releaseVel) > FLICK_VEL_PX_MS;
      if (flicking && dest === g.startPane) {
        dest = g.startPane + (releaseVel < 0 ? 1 : -1);
      }
      // A real swipe suppresses the synthetic click that follows touchend —
      // otherwise lifting over a chevron fires a second navigation.
      if (Math.abs(dx) > AXIS_LOCK_PX) suppressClickUntil.current = now + 350;
    }
    const wanted = dest;
    dest = Math.max(0, Math.min(len - 1, dest));
    if (dest !== live.current.layoutIndex) haptic("selection");
    else if (wanted < 0 || wanted > len - 1) haptic("rigid");
    commitTo(dest, g.axis === "h" ? releaseVel : 0);
  }

  // Focus lands on Close, Tab stays in the lightbox, the Photos page behind it is
  // inert, and focus returns to the thumbnail that opened it.
  useDialogFocus(dialogRef, { active: Boolean(photo), initialFocusRef: closeButtonRef });

  if (!photo) return null;

  const dl = resolveDownloadSrc(photo, { downloadSrc });
  const folder = (photo.path || "").split("/").slice(0, -1).join("/");
  const showFaceBoxes = Boolean(
    queryClient &&
      isDesktop &&
      infoOpen &&
      !slideshow &&
      !editing &&
      !guest &&
      photo.kind !== "video",
  );

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      onClickCapture={(e) => {
        if (!isClosingRef.current) return;
        e.preventDefault();
        e.stopPropagation();
      }}
      aria-label={photo.name}
      data-slot="photo-lightbox"
      data-mode={mode}
      data-contrast-surface="primary"
      data-state={isClosing ? "closed" : "open"}
      className={`${gridFlightActive && !isClosing ? "" : "m-layer "}fixed inset-0 ${LIGHTBOX_Z_CLASS} flex flex-col overscroll-none text-secondary`}
    >
      <div
        ref={bgRef}
        data-slot="photo-lightbox-bg"
        aria-hidden="true"
        className="absolute inset-0 z-0 surface-primary"
      />
      {queryClient && !guest && photo.kind !== "video" ? (
        <PhotoFacesWatcher photo={photo} />
      ) : null}
      <div ref={headerRef} className="relative z-10 flex items-center justify-between gap-3 px-4 py-3">
        <div
          ref={filenameViewportRef}
          data-slot="photo-lightbox-filename"
          className="grid min-w-0 flex-1 grid-cols-1 overflow-hidden"
        >
          {photos.slice(firstPane, lastPane + 1).map((p, paneI) => {
            const paneIndex = firstPane + paneI;
            const active = paneIndex === index;
            return (
              <p
                key={`${paneIndex}:${photoSelectionKey(p)}`}
                data-filename-pane={paneIndex}
                aria-hidden={!active || undefined}
                className={`col-start-1 row-start-1 min-w-0 font-mono text-sm truncate ${active ? "" : "pointer-events-none select-none"}`}
              >
                {p.name}
              </p>
            );
          })}
        </div>
        {editing ? (
          <PhotoEditorHeaderActions session={editor} />
        ) : (
        <ActionTooltipGroup className="flex items-center gap-1 shrink-0">
          {!guest && onSlideshowChange && (
            <Tooltip
              content={slideshow ? "Stop slideshow" : "Start slideshow"}
              popupClassName="z-[100]"
            >
              <Button
                variant="ghost"
                surface="primary"
                size="icon"
                className="rounded-full"
                aria-label={slideshow ? "Stop slideshow" : "Start slideshow"}
                aria-pressed={slideshow}
                onClick={() => {
                  haptic("light");
                  onSlideshowChange(!slideshow);
                }}
              >
                <Play size={18} fill={slideshow ? "currentColor" : "none"} />
              </Button>
            </Tooltip>
          )}
          <Tooltip content="Photo details" popupClassName="z-[100]">
            <Button
              variant="ghost"
              surface="primary"
              size="icon"
              className="rounded-full"
              aria-label="Photo details"
              aria-pressed={infoOpen}
              onClick={() => {
                haptic("light");
                toggleInfo();
              }}
            >
              <Info size={18} />
            </Button>
          </Tooltip>
          <Tooltip content="Close" popupClassName="z-[100]">
            <Button
              ref={closeButtonRef}
              variant="ghost"
              surface="primary"
              size="icon"
              className="rounded-full"
              onClick={() => requestClose()}
              aria-label="Close"
            >
              <X size={20} />
            </Button>
          </Tooltip>
        </ActionTooltipGroup>
        )}
      </div>

      <div ref={bodyRef} className="relative z-10 flex min-h-0 flex-1">
        <div className="flex min-h-0 flex-1 flex-col">
          <div
            ref={stageRef}
            data-slot="photo-lightbox-stage"
            className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden px-2 touch-none"
            onTouchStart={onTouchStart}
            onTouchMove={onTouchMove}
            onTouchEnd={(e) => endGesture(e, false)}
            onTouchCancel={(e) => endGesture(e, true)}
            onDoubleClick={(e) => {
              if (editingRef.current) return;
              if (photoRef.current?.kind === "video") return;
              if (e.target instanceof Element && e.target.closest("button, [data-video-controls]")) return;
              // A touch double-tap already handled this pair — the browser
              // may still deliver the mouse double-click that follows it.
              const last = lastTapRef.current;
              if (last?.handledByTouch && performance.now() - last.t < 600) return;
              haptic("light");
              toggleZoomAt(e.clientX, e.clientY);
            }}
            onClickCapture={(e) => {
              if (performance.now() < suppressClickUntil.current && e.detail !== 0) {
                suppressClickUntil.current = 0;
                e.preventDefault();
                e.stopPropagation();
              }
            }}
          >
            {!editing && index > 0 && (
              <Tooltip content="Previous photo" popupClassName="z-[100]" className="absolute left-2 z-10">
                <Button
                  variant="ghost"
                  surface="primary"
                  size="icon"
                  className="rounded-full shrink-0"
                  aria-label="Previous"
                  onClick={(e) => {
                    if (e.detail > 0) e.currentTarget.blur();
                    const next = pendingRef.current - 1;
                    if (next < 0) {
                      haptic("rigid");
                      return;
                    }
                    haptic("selection");
                    commitTo(next, 0, true);
                  }}
                >
                  <ChevronLeft size={28} />
                </Button>
              </Tooltip>
            )}
            <div
              ref={trackElRef}
              data-slot="photo-lightbox-track"
              className={`flex h-full w-full ${editing && editor.loadState === "ready" ? "pointer-events-none opacity-0" : ""}`}
              // transform is owned entirely by the imperative path (drag writes,
              // spring ticks, and the window-shift compensation effect) — React
              // must never write it, or a mid-flight prop write teleports the track.
              style={{ columnGap: PANE_GAP_PX }}
            >
              {photos.slice(firstPane, lastPane + 1).map((p, paneI) => {
                const paneIndex = firstPane + paneI;
                const isCurrent = paneIndex === index;
                const rawPaneSrc = isCurrent && contentSrc ? contentSrc : srcFor(p);
                const paneSrc = withPhotoRevision(rawPaneSrc, p.drive_id, p.path);
                const displayPanePhoto = p.thumb && currentRevision >= 0
                  ? { ...p, thumb: withPhotoRevision(p.thumb, p.drive_id, p.path) }
                  : p;
                // Transit panes (whipped past during chained navigation) mount only
                // their thumbnail — the full-res fetch waits until the destination
                // holds still, so a 10-click sprint never loads 10 photos.
                const lite = Math.abs(paneIndex - primePane) > 1;
                const gridFlight = gridFlightActive && isCurrent && photoSelectionKey(p) === fromGridKey;
                return (
                  <div
                    key={`${paneIndex}:${photoSelectionKey(p)}`}
                    className="h-full w-full shrink-0 select-none"
                    data-current-photo={isCurrent ? "" : undefined}
                    data-zoom-pane=""
                    // Pinch zoom scales the pane from its top-left; the
                    // translate is written imperatively with the scale.
                    style={{ transformOrigin: "0 0" }}
                    inert={!isCurrent || undefined}
                    aria-hidden={!isCurrent || undefined}
                  >
                    <LightboxMedia
                      photo={displayPanePhoto}
                      src={paneSrc}
                      downloadSrc={isCurrent && downloadSrc ? downloadSrc : resolveDownloadSrc(p)}
                      autoPlay={isCurrent ? !slideshow : false}
                      interactive={isCurrent}
                      lite={lite}
                      timed={isCurrent}
                      fromGrid={gridFlight}
                      onReady={isCurrent ? markCurrentMediaReady : undefined}
                      overlay={
                        showFaceBoxes && isCurrent ? (
                          <PhotoFaceBoxes photo={displayPanePhoto} onSelectFace={handleFaceSelect} />
                        ) : null
                      }
                    />
                  </div>
                );
              })}
            </div>
            {editing && (
              <PhotoEditorStage
                session={editor}
                className="absolute inset-0 z-10"
              />
            )}
            {!editing && index < photos.length - 1 && (
              <Tooltip content="Next photo" popupClassName="z-[100]" className="absolute right-2 z-10">
                <Button
                  variant="ghost"
                  surface="primary"
                  size="icon"
                  className="rounded-full shrink-0"
                  aria-label="Next"
                  onClick={(e) => {
                    if (e.detail > 0) e.currentTarget.blur();
                    const next = pendingRef.current + 1;
                    if (next > photos.length - 1) {
                      haptic("rigid");
                      return;
                    }
                    haptic("selection");
                    commitTo(next, 0, true);
                  }}
                >
                  <ChevronRight size={28} />
                </Button>
              </Tooltip>
            )}
          </div>

          <div
            className="m-expand shrink-0"
            data-open={editing ? "false" : "true"}
            aria-hidden={editing || undefined}
            inert={editing || undefined}
          >
          <div
            data-slot="photo-lightbox-actions"
            className="flex flex-wrap items-center justify-center gap-2 px-4 py-4"
          >
            <ActionTooltipGroup className="flex flex-wrap items-center gap-2 rounded-pill surface-secondary px-2 py-2">
              {!guest && onFavorite && (
                <Tooltip content={favoriteLabel} popupClassName="z-[100]">
                  <Button
                    variant="ghost"
                    size="sm"
                    haptic="selection"
                    onClick={favoriteAction.toggle}
                    aria-label={favoriteLabel}
                    aria-busy={favoriteAction.pending || undefined}
                  >
                    <FavoriteHeart
                      favorited={Boolean(photo.favorited)}
                      phase={favoriteAction.phase}
                      size={18}
                      onSlowChange={setFavoriteSlow}
                    />
                    {favoriteSlow ? (
                      <Spinner size={12} label="Loading" className="m-favorite-spinner" />
                    ) : null}
                  </Button>
                </Tooltip>
              )}
              {canEditPhoto && (
                <Tooltip content="Edit photo" popupClassName="z-[100]">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      haptic("light");
                      openEditor();
                    }}
                    aria-label="Edit photo"
                  >
                    <SlidersHorizontal size={18} />
                  </Button>
                </Tooltip>
              )}
              {!guest && onAlbum && (
                <Tooltip content="Add to album" popupClassName="z-[100]">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      haptic("light");
                      onAlbum(photo);
                    }}
                    aria-label="Add to album"
                  >
                    <Images size={18} />
                  </Button>
                </Tooltip>
              )}
              {!guest && onSetCover && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    haptic("selection");
                    onSetCover(photo);
                  }}
                  aria-label="Set as album cover"
                >
                  <Image size={ICON_SIZE.sm} aria-hidden="true" />
                  Set as cover
                </Button>
              )}
              {!guest && onShare && (
                <Tooltip content="Share" popupClassName="z-[100]">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      haptic("light");
                      onShare(photo);
                    }}
                    aria-label="Share"
                  >
                    <Share size={18} />
                  </Button>
                </Tooltip>
              )}
              <Tooltip content="Download" popupClassName="z-[100]">
                <Button variant="ghost" size="sm" asChild>
                  <a href={dl} download onClick={() => haptic("light")}>
                    <Download size={18} />
                    <span className="sr-only">Download</span>
                  </a>
                </Button>
              </Tooltip>
              {!guest && showOpenFolder && photo.drive_id && (
                <Tooltip content="Open folder" popupClassName="z-[100]">
                  <Button variant="ghost" size="sm" asChild>
                    <Link to={folderHref(photo.drive_id, folder)} onClick={() => haptic("selection")}>
                      <FolderOpen size={18} />
                      <span className="sr-only">Open folder</span>
                    </Link>
                  </Button>
                </Tooltip>
              )}
              {!guest && onTrash && (
                <Tooltip content="Move to trash" popupClassName="z-[100]">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      haptic("warning");
                      onTrash(photo);
                    }}
                    aria-label="Move to trash"
                  >
                    <Trash2 size={18} />
                  </Button>
                </Tooltip>
              )}
            </ActionTooltipGroup>
          </div>
          </div>
          {canEditPhoto && <PhotoEditorMobilePanel session={editor} open={editing} />}
        </div>
        {canEditPhoto && <PhotoEditorDesktopPanel session={editor} open={editing} />}
        {infoPanelMounted ? (
          <Suspense fallback={null}>
            <PhotoInfoPanel
              photo={photo}
              open={infoOpen}
              onClose={closeInfo}
              photos={photos}
              onSelectPhoto={selectFromPanel}
              showOpenFolder={showOpenFolder}
              allowPeople={!guest}
              onOpenPerson={onOpenPerson}
              onNameFace={handleNameFace}
            />
          </Suspense>
        ) : null}
      </div>
      <PhotoEditorDiscardModal session={editor} />
      <NamePersonModal
        open={Boolean(nameFaceTarget)}
        mode="name"
        target={nameFaceTarget}
        busy={faceNameBusy}
        error={faceNameError}
        onClose={closeFaceName}
        onSave={saveFaceName}
        overlayClassName={ABOVE_LIGHTBOX_OVERLAY_CLASS}
      />
      <div
        ref={cloneLayerRef}
        data-slot="photo-lightbox-clone-layer"
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-[200]"
      />
    </div>,
    document.body,
  );
}

PhotoLightbox.propTypes = {
  photos: PropTypes.arrayOf(PropTypes.object).isRequired,
  index: PropTypes.number,
  photoKey: PropTypes.string,
  mode: PropTypes.oneOf(["owner", "guest"]),
  contentSrc: PropTypes.string,
  downloadSrc: PropTypes.string,
  srcFor: PropTypes.func,
  open: PropTypes.bool,
  onClose: PropTypes.func.isRequired,
  onIndexChange: PropTypes.func.isRequired,
  onFavorite: PropTypes.func,
  canEdit: PropTypes.bool,
  onPhotoSaved: PropTypes.func,
  onEdit: PropTypes.func,
  onShare: PropTypes.func,
  onAlbum: PropTypes.func,
  onTrash: PropTypes.func,
  onSetCover: PropTypes.func,
  slideshow: PropTypes.bool,
  onSlideshowChange: PropTypes.func,
  showOpenFolder: PropTypes.bool,
  originEl: PropTypes.shape({ getBoundingClientRect: PropTypes.func }),
  onOpenPerson: PropTypes.func,
  onNameFace: PropTypes.func,
  onPeopleChanged: PropTypes.func,
};

PhotoLightbox.defaultProps = {
  mode: "owner",
  open: true,
  slideshow: false,
  srcFor: resolveDisplaySrc,
  originEl: null,
};

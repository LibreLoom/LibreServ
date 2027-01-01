import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Download, ImageOff, VideoOff } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import { M3_SPRING, M3_TIME, springStateAt } from "@libreloom/ui/motion/index.js";
import { usePresence } from "@libreloom/ui/motion/usePresence.js";
import { needsPhotoPreview } from "../../lib/fileKinds.js";
import { perfCancel, perfEnd, perfPending } from "../../lib/perf.js";
import { fitPhotoSize } from "./photoFit.js";
import VideoPlayer from "./VideoPlayer.jsx";
import ThumbRingArc from "./ThumbRingArc.jsx";
import { isLunadThumb, stageThumbSrcSet } from "./thumbSrc.js";

/** @typedef {import("./PhotoThumb.jsx").PhotosPhoto} PhotosPhoto */

/** The gallery thumbnail's cap inside the viewer stage. */
const THUMB_STAGE_RATIO = 0.45;
/** Thumbnail CSS cap for the stand-in image (kept for the shared stage layout). */
const THUMB_STAGE_CAP = "max-h-[45cqh] max-w-[45cqw]";
/** Matches --radius-large-element on the thumbnail so corners morph smoothly to square. */
const THUMB_RADIUS_PX = 24;
/** Keep the ring a hair inside the thumbnail's clipped edge so browser pixel
 *  snapping cannot leave a light seam between the photo and the stroke. */
const RING_OVERLAP_PX = 1;
const RING_PAD_PX = 6;
/** 4px arc and 2px track visible, plus the 1px tucked under the thumbnail. */
const RING_STROKE_PX = 5;
const RING_TRACK_STROKE_PX = 3;
/** Long edge of the stand-in while a carousel thumbnail is still loading (2x). */
const THUMB_PLACEHOLDER_PX = 320;
/** Stable style objects so steady re-renders do not churn inline style props. */
const HIDDEN_MEDIA_STYLE = { opacity: 0 };
const SHOWN_MEDIA_STYLE = { opacity: 1 };

/** The frame resize uses the critically damped spatial resize spring so a
 *  retarget mid-flight keeps its velocity without overshooting past the view. */
const FRAME_SPRING = M3_SPRING.resize;
const FRAME_SETTLE_PX = 0.25;
const FRAME_SETTLE_VEL = 1;

/** Rendered thumbnail box, preserving subpixel layout values when available. */
function thumbBoxSize(el) {
  const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
  const w = rect && rect.width > 0 ? rect.width : el.offsetWidth;
  const h = rect && rect.height > 0 ? rect.height : el.offsetHeight;
  return { w, h };
}

/** Perimeter of the rounded rect whose inner edge is the thumbnail border. */
function roundedRectPerimeter(w, h, r) {
  return (
    2 * Math.max(0, w - r * 2)
    + 2 * Math.max(0, h - r * 2)
    + 2 * Math.PI * r
  );
}

/** Natural pixel size of a loaded image or video, when the browser knows it. */
function mediaSizeFromEl(el) {
  if (el instanceof HTMLImageElement && el.naturalWidth > 0 && el.naturalHeight > 0) {
    return { width: el.naturalWidth, height: el.naturalHeight };
  }
  if (el instanceof HTMLVideoElement && el.videoWidth > 0 && el.videoHeight > 0) {
    return { width: el.videoWidth, height: el.videoHeight };
  }
  return null;
}

/** Live { value, velocity } state of an in-flight frame spring at `now`. */
function sampleFrame(anim, now) {
  const seconds = Math.max(0, (now - anim.startT) / 1000);
  const state = (/** @type {"w"|"h"|"r"} */ key) => springStateAt(
    FRAME_SPRING,
    { from: anim.from[key], to: anim.target[key], velocity: anim.vel[key] },
    seconds,
  );
  return { w: state("w"), h: state("h"), r: state("r") };
}

/**
 * Photo/video stage for PhotoLightbox. While the full media downloads, the
 * grid thumbnail shows at a small size; once the media is decoded it grows
 * from the thumbnail's footprint to the fitted full-size view, so the wait
 * reads as one continuous motion instead of a jump.
 *
 * The visible frame (skeleton, thumbnail, then full photo) is one spring-driven
 * box. A new target mid-flight — thumbnail finishing while the skeleton is
 * still growing, or the full photo arriving mid-resize — carries the current
 * size and velocity onto the new target instead of restarting.
 *
 * `lite` panes (carousel panes being swept past) render the thumbnail only,
 * so rapid navigation never downloads full media for every photo passed.
 *
 * Media the browser can't decode — a video codec it doesn't support, or a
 * corrupt file — swaps to a notice with a download link instead of hanging
 * forever on the thumbnail. HEIC, TIFF and RAW stills whose transcoded preview isn't
 * ready are the one exception: they fall back to the drive thumbnail and
 * say so, since a stretched thumb beats a dead pane but is still a preview.
 *
 * `timed` marks the pane the person opened: it ends the W9 timing in
 * luna/perf (preview decoded, then full photo decoded) and is the only pane
 * that shows the thumbnail loading ring.
 *
 * @param {{ photo: PhotosPhoto, src: string, downloadSrc?: string, autoPlay?: boolean, interactive?: boolean, lite?: boolean, timed?: boolean, fromGrid?: boolean, overlay?: import("react").ReactNode, onReady?: () => void }} props
 */
function LightboxMedia({ photo, src, downloadSrc = "", autoPlay = true, interactive = true, lite = false, timed = false, fromGrid = false, overlay = null, onReady = undefined }) {
  // "loading" (thumbnail only) -> "primed" (full media visible, frame growing) -> "grown".
  const [phase, setPhase] = useState("loading");
  const [failed, setFailed] = useState(false);
  const [thumbFallback, setThumbFallback] = useState(false);
  const [reduced] = useState(() => motionIsInstant());
  const [loaderKey, setLoaderKey] = useState("");
  const [stage, setStage] = useState({ w: 0, h: 0 });
  const [frame, setFrame] = useState({ w: 0, h: 0, r: THUMB_RADIUS_PX });
  const [thumbSize, setThumbSize] = useState({ w: 0, h: 0 });
  const [thumbDims, setThumbDims] = useState(/** @type {{ width: number, height: number }|null} */ (null));
  const [mediaDims, setMediaDims] = useState(/** @type {{ width: number, height: number }|null} */ (null));
  const [thumbLoaded, setThumbLoaded] = useState(false);
  const [skeleton, setSkeleton] = useState(Boolean(photo.thumb));
  const thumbSkeletonTimer = useRef(/** @type {ReturnType<typeof setTimeout>|null} */ (null));
  const stageRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const thumbBoxRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const thumbRef = useRef(/** @type {HTMLImageElement|null} */ (null));
  const mediaRef = useRef(/** @type {HTMLElement|null} */ (null));
  const frameLive = useRef({
    w: 0,
    h: 0,
    r: THUMB_RADIUS_PX,
    vw: 0,
    vh: 0,
    vr: 0,
    initialized: false,
  });
  const frameAnim = useRef(/** @type {{
   * startT: number,
   * from: { w: number, h: number, r: number },
   * vel: { w: number, h: number, r: number },
   * target: { w: number, h: number, r: number },
   * raf: number,
   * }|null} */(null));
  const frameSettle = useRef(() => {});
  const lastReset = useRef(photo.thumb || "");
  const thumbLoadedForRef = useRef(/** @type {string|null} */ (null));

  // A new thumb replays its skeleton, and a recycled/unmounted pane drops any
  // pending skeleton fade.
  const [seenThumb, setSeenThumb] = useState(photo.thumb);
  if (seenThumb !== photo.thumb) {
    setSeenThumb(photo.thumb);
    thumbLoadedForRef.current = null;
    setThumbLoaded(false);
    setThumbDims(null);
    setSkeleton(Boolean(photo.thumb));
  }

  useLayoutEffect(() => () => {
    if (thumbSkeletonTimer.current !== null) {
      clearTimeout(thumbSkeletonTimer.current);
      thumbSkeletonTimer.current = null;
    }
  }, [photo.thumb]);

  // A new src means new media to decode — replay the reveal and clear any
  // stale failure left by the previous source.
  const [seen, setSeen] = useState({ src, lite });
  if (seen.src !== src || seen.lite !== lite) {
    setSeen({ src, lite });
    setPhase("loading");
    if (seen.src !== src) {
      setLoaderKey("");
      setFailed(false);
      setThumbFallback(false);
      setMediaDims(null);
    }
  }

  // Off-center carousel panes mount with autoPlay=false — pause a video that
  // kept playing after sliding away from center.
  useLayoutEffect(() => {
    const el = /** @type {HTMLMediaElement|null} */ (mediaRef.current);
    if (!autoPlay && el instanceof HTMLMediaElement && !el.paused) {
      el.pause();
    }
  }, [autoPlay]);

  // The stage is the centering container and the basis for the three targets:
  // the 320px-capped skeleton, the 45%-capped thumbnail, and the fitted photo.
  // Read layout size (not transformed rects) so pane zoom never retargets the
  // loading frame.
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return undefined;
    const read = (/** @type {ResizeObserverEntry|undefined} */ entry) => {
      const w = entry?.contentRect?.width ?? el.clientWidth;
      const h = entry?.contentRect?.height ?? el.clientHeight;
      setStage((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    read(undefined);
    if (typeof ResizeObserver === "undefined") {
      const onResize = () => read(undefined);
      window.addEventListener("resize", onResize);
      return () => window.removeEventListener("resize", onResize);
    }
    const ro = new ResizeObserver((entries) => read(entries[entries.length - 1]));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // jsdom has no layout; this fallback measurement keeps the ring testable and
  // covers the frame before the stage measurement lands. In the browser the
  // ring uses the live frame box directly.
  useLayoutEffect(() => {
    const el = thumbBoxRef.current || thumbRef.current;
    if (!el) return;
    const { w, h } = thumbBoxSize(el);
    setThumbSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
  }, [photo.thumb, skeleton, thumbLoaded]);

  // Only the active pane shows a loading indicator while waiting on full
  // media (including while rapid scrolling holds the pane in `lite` mode).
  // Deferred one tick via setTimeout(0) so already-cached images that resolve
  // synchronously in their ref callback never mount or linger the ring.
  const loadingLabel = photo.kind === "video" ? "Loading video" : "Loading photo";
  const canShowLoader = timed && !failed && phase === "loading";
  const loadingKey = `${src}\0${photo.thumb || ""}`;
  const showLoader = canShowLoader && loaderKey === loadingKey;
  const { present: ringPresent } = usePresence(showLoader, { exit: M3_TIME.feedback });
  const hasPreview = Boolean(photo.thumb) || photo.kind === "video";
  const ringMounted = timed && hasPreview && ringPresent;

  useEffect(() => {
    if (!onReady || (phase === "loading" && !failed && !thumbFallback)) return;
    onReady();
  }, [onReady, phase, failed, thumbFallback]);

  useEffect(() => {
    if (!canShowLoader) return undefined;
    const timer = setTimeout(() => setLoaderKey(loadingKey), 0);
    return () => clearTimeout(timer);
  }, [canShowLoader, loadingKey]);

  frameSettle.current = () => {
    setPhase((current) => (current === "primed" ? "grown" : current));
  };

  // Resolve the single frame target from state. The aspect ratio is the same
  // across skeleton, thumbnail, and full photo, so changing targets is a
  // continuous resize (with a corner radius morph only on the way to full).
  const photoDims = photo.width > 0 && photo.height > 0
    ? { width: photo.width, height: photo.height }
    : null;
  let target = /** @type {{ w: number, h: number, r: number }|null} */ (null);
  if (stage.w > 0 && stage.h > 0) {
    if (photo.kind !== "video" && !lite && phase !== "loading") {
      const dims = mediaDims ?? photoDims;
      if (dims) {
        const fit = fitPhotoSize(stage.w, stage.h, dims.width, dims.height);
        if (fit) target = { w: fit.width, h: fit.height, r: 0 };
      }
    }
    if (!target && photo.thumb && thumbLoaded) {
      const dims = thumbDims ?? photoDims;
      if (dims) {
        const fit = fitPhotoSize(
          stage.w * THUMB_STAGE_RATIO,
          stage.h * THUMB_STAGE_RATIO,
          dims.width,
          dims.height,
        );
        if (fit) target = { w: fit.width, h: fit.height, r: THUMB_RADIUS_PX };
      }
    }
    if (!target) {
      const ratio = photoDims ? photoDims.width / photoDims.height : 4 / 3;
      const capW = THUMB_PLACEHOLDER_PX * Math.min(1, ratio);
      const w = Math.min(
        stage.w * THUMB_STAGE_RATIO,
        stage.h * THUMB_STAGE_RATIO * ratio,
        capW,
      );
      if (w > 0) target = { w, h: w / ratio, r: THUMB_RADIUS_PX };
    }
  }
  const targetW = target ? target.w : null;
  const targetH = target ? target.h : null;
  const targetR = target ? target.r : null;
  const instantMotion = reduced || fromGrid;
  const resetKey = photo.thumb || "";

  // One retargetable spring drives the visible frame through all three sizes.
  // When the target changes mid-flight, sample the live spring first and keep
  // that position and velocity for the new target.
  useLayoutEffect(() => {
    if (targetW == null || targetH == null || targetR == null) return undefined;
    const live = frameLive.current;
    if (lastReset.current !== resetKey) {
      lastReset.current = resetKey;
      live.initialized = false;
    }
    const stopAnim = () => {
      if (frameAnim.current) {
        cancelAnimationFrame(frameAnim.current.raf);
        frameAnim.current = null;
      }
    };
    const apply = (w, h, r) => {
      setFrame((prev) => (
        Math.abs(prev.w - w) < 0.01 && Math.abs(prev.h - h) < 0.01 && Math.abs(prev.r - r) < 0.01
          ? prev
          : { w, h, r }
      ));
    };
    const snap = () => {
      stopAnim();
      live.w = targetW;
      live.h = targetH;
      live.r = targetR;
      live.vw = 0;
      live.vh = 0;
      live.vr = 0;
      live.initialized = true;
      apply(targetW, targetH, targetR);
      frameSettle.current?.();
    };
    if (instantMotion || !live.initialized) {
      snap();
      return undefined;
    }
    const now = performance.now();
    const current = frameAnim.current
      ? sampleFrame(frameAnim.current, now)
      : {
          w: { value: live.w, velocity: live.vw },
          h: { value: live.h, velocity: live.vh },
          r: { value: live.r, velocity: live.vr },
        };
    stopAnim();
    const from = { w: current.w.value, h: current.h.value, r: current.r.value };
    const vel = { w: current.w.velocity, h: current.h.velocity, r: current.r.velocity };
    const already =
      Math.abs(from.w - targetW) < 0.05
      && Math.abs(from.h - targetH) < 0.05
      && Math.abs(from.r - targetR) < 0.05
      && Math.abs(vel.w) < 0.05
      && Math.abs(vel.h) < 0.05
      && Math.abs(vel.r) < 0.05;
    if (already) {
      snap();
      return undefined;
    }
    const anim = {
      startT: now,
      from,
      vel,
      target: { w: targetW, h: targetH, r: targetR },
      raf: 0,
    };
    const tick = (/** @type {number} */ t) => {
      if (frameAnim.current !== anim) return;
      const state = sampleFrame(anim, t);
      const w = Math.max(0, state.w.value);
      const h = Math.max(0, state.h.value);
      const r = Math.max(0, state.r.value);
      live.w = w;
      live.h = h;
      live.r = r;
      live.vw = state.w.velocity;
      live.vh = state.h.velocity;
      live.vr = state.r.velocity;
      apply(w, h, r);
      const settled =
        Math.abs(state.w.value - anim.target.w) <= FRAME_SETTLE_PX
        && Math.abs(state.h.value - anim.target.h) <= FRAME_SETTLE_PX
        && Math.abs(state.r.value - anim.target.r) <= FRAME_SETTLE_PX
        && Math.abs(state.w.velocity) <= FRAME_SETTLE_VEL
        && Math.abs(state.h.velocity) <= FRAME_SETTLE_VEL
        && Math.abs(state.r.velocity) <= FRAME_SETTLE_VEL;
      if (settled) {
        frameAnim.current = null;
        live.w = anim.target.w;
        live.h = anim.target.h;
        live.r = anim.target.r;
        live.vw = 0;
        live.vh = 0;
        live.vr = 0;
        apply(anim.target.w, anim.target.h, anim.target.r);
        frameSettle.current?.();
        return;
      }
      anim.raf = requestAnimationFrame(tick);
    };
    frameAnim.current = anim;
    anim.raf = requestAnimationFrame(tick);
    return undefined;
  }, [targetW, targetH, targetR, instantMotion, resetKey]);

  useEffect(() => () => {
    if (frameAnim.current) {
      cancelAnimationFrame(frameAnim.current.raf);
      frameAnim.current = null;
    }
  }, []);

  const isVideo = photo.kind === "video";
  // The thumb swap exists for transcoded previews (HEIC, TIFF, RAW) that 404 until the backend
  // preview lands. For anything else a failed load is a real failure — a
  // stretched thumbnail standing in for the photo reads as a broken render
  // with no explanation. Already showing the thumb src (or out of retries)
  // counts as a failure too.
  const canThumbFallback =
    !isVideo && !thumbFallback && needsPhotoPreview(photo.name)
    && photo.thumb && photo.thumb !== src;

  /**
   * End a W9 timing once `el` has decoded (luna/perf).
   * @param {string[]} ids
   * @param {Element | null} el
   */
  const endOnDecode = useCallback((ids, el) => {
    if (!timed) return;
    const pending = ids.filter(perfPending);
    if (pending.length === 0) return;
    const done = () => {
      if (el?.isConnected) pending.forEach((id) => perfEnd(id));
    };
    if (el instanceof HTMLImageElement && typeof el.decode === "function") el.decode().then(done, done);
    else done();
  }, [timed]);

  const clearSkeleton = useCallback(() => {
    if (thumbSkeletonTimer.current !== null) {
      clearTimeout(thumbSkeletonTimer.current);
      thumbSkeletonTimer.current = null;
    }
    setSkeleton(false);
  }, []);

  const markThumbLoaded = useCallback((/** @type {HTMLImageElement} */ el) => {
    const key = photo.thumb || "";
    if (thumbLoadedForRef.current === key) return;
    thumbLoadedForRef.current = key;
    if (el.naturalWidth > 0 && el.naturalHeight > 0) {
      setThumbDims({ width: el.naturalWidth, height: el.naturalHeight });
    }
    setThumbLoaded(true);
    // Keep the skeleton behind the image until its fade covers it.
    if (thumbSkeletonTimer.current !== null) {
      clearTimeout(thumbSkeletonTimer.current);
    }
    thumbSkeletonTimer.current = setTimeout(() => {
      thumbSkeletonTimer.current = null;
      setSkeleton(false);
    }, M3_TIME.feedback);
    endOnDecode(["W9"], el);
  }, [endOnDecode, photo.thumb]);

  const markThumbLoadedRef = useRef(markThumbLoaded);
  markThumbLoadedRef.current = markThumbLoaded;
  const bindThumbRef = useCallback((/** @type {HTMLImageElement|null} */ el) => {
    thumbRef.current = el;
    // A cached thumbnail can already be complete before React attaches onLoad;
    // count it at once instead of leaving the preview hidden until an event.
    if (el && el.complete && el.naturalWidth > 0) markThumbLoadedRef.current?.(el);
  }, []);
  const handleThumbLoad = useCallback((/** @type {import("react").SyntheticEvent<HTMLImageElement>} */ e) => {
    markThumbLoaded(e.currentTarget);
  }, [markThumbLoaded]);

  const handleReady = useCallback(() => {
    if (!thumbFallback) {
      endOnDecode(["W9", "W9:full"], mediaRef.current);
    }
    if (phase !== "loading") return;
    const dims = mediaSizeFromEl(mediaRef.current);
    if (dims) setMediaDims(dims);
    clearSkeleton();
    if (photo.kind === "video" || fromGrid || reduced || !(stage.w > 0 && stage.h > 0)) {
      setPhase("grown");
      return;
    }
    setPhase("primed");
  }, [thumbFallback, endOnDecode, phase, clearSkeleton, photo.kind, fromGrid, reduced, stage.w, stage.h]);

  const handleReadyRef = useRef(handleReady);
  handleReadyRef.current = handleReady;
  const bindFullRef = useCallback((/** @type {HTMLImageElement|null} */ el) => {
    mediaRef.current = el;
    if (el && el.complete && el.naturalWidth > 0) handleReadyRef.current?.();
  }, []);
  const bindVideoRef = useCallback((/** @type {HTMLVideoElement|null} */ el) => {
    mediaRef.current = el;
    if (el && el.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) handleReadyRef.current?.();
  }, []);
  const handleFullError = useCallback(() => {
    if (canThumbFallback) {
      setThumbFallback(true);
    } else {
      if (timed) perfCancel("W9:full");
      setFailed(true);
    }
  }, [canThumbFallback, timed]);
  const handleVideoError = useCallback(() => setFailed(true), []);

  const ringInset = RING_PAD_PX;
  const ringBoxW = frame.w > 0 && frame.h > 0 ? frame.w : thumbSize.w;
  const ringBoxH = frame.w > 0 && frame.h > 0 ? frame.h : thumbSize.h;
  const hasMeasuredThumb = ringBoxW > 0 && ringBoxH > 0;
  const ringTrackOffset = RING_TRACK_STROKE_PX / 2;
  const ringVarsStyle = /** @type {any} */ ({});
  let boxRadius = THUMB_RADIUS_PX;
  let thumbRadius = 0;
  let ringInnerRadius = 0;
  let ringInnerPerimeter = 0;
  let ringSvgW = 0;
  let ringSvgH = 0;
  if (ringMounted) {
    boxRadius = frame.w > 0 && frame.h > 0 ? frame.r : THUMB_RADIUS_PX;
    thumbRadius = Math.min(boxRadius, ringBoxW / 2, ringBoxH / 2);
    ringInnerRadius = Math.max(0, thumbRadius - RING_OVERLAP_PX);
    ringInnerPerimeter = roundedRectPerimeter(
      Math.max(0, ringBoxW - RING_OVERLAP_PX * 2),
      Math.max(0, ringBoxH - RING_OVERLAP_PX * 2),
      ringInnerRadius,
    );
    const ringPerimeter = ringInnerPerimeter + Math.PI * RING_STROKE_PX;
    ringSvgW = ringBoxW + ringInset * 2;
    ringSvgH = ringBoxH + ringInset * 2;
    ringVarsStyle["--m-thumb-ring-length"] = `${ringPerimeter}px`;
  }

  return (
    <div
      ref={stageRef}
      data-slot="lightbox-media-stage"
      data-phase={phase}
      className="relative flex h-full w-full items-center justify-center"
      style={{ containerType: "size" }}
    >
      <div
        ref={thumbBoxRef}
        data-slot="lightbox-media-frame"
        className="relative"
        style={{
          width: frame.w > 0 ? `${frame.w}px` : undefined,
          height: frame.h > 0 ? `${frame.h}px` : undefined,
          // Keep the photo on its own composited layer while the details
          // panel glides the stage's width: moving a cached image texture
          // avoids the thin strips its trailing edge leaves inside the
          // composited carousel track during the resize.
          transform: "translate3d(0px, 0px, 0px)",
        }}
      >
        {(isVideo ? phase === "loading" && !failed && (skeleton || !thumbLoaded) : photo.thumb && skeleton) ? (
          <span
            data-slot="lightbox-thumb-skeleton"
            aria-hidden="true"
            className="m-skeleton pointer-events-none block absolute inset-0 rounded-large-element bg-secondary/10"
          />
        ) : null}
        {ringMounted ? (
          <svg
            aria-hidden="true"
            data-slot="lightbox-thumb-ring"
            data-state={showLoader ? "open" : "closed"}
            viewBox={hasMeasuredThumb ? `0 0 ${ringSvgW} ${ringSvgH}` : undefined}
            className="m-thumb-ring pointer-events-none absolute"
            style={{
              left: `${-ringInset}px`,
              top: `${-ringInset}px`,
              width: hasMeasuredThumb ? `${ringSvgW}px` : "0px",
              height: hasMeasuredThumb ? `${ringSvgH}px` : "0px",
              ...ringVarsStyle,
            }}
          >
            {hasMeasuredThumb ? (
              <>
                <rect
                  x={RING_PAD_PX + RING_OVERLAP_PX - ringTrackOffset}
                  y={RING_PAD_PX + RING_OVERLAP_PX - ringTrackOffset}
                  width={Math.max(0, ringBoxW - RING_OVERLAP_PX * 2) + RING_TRACK_STROKE_PX}
                  height={Math.max(0, ringBoxH - RING_OVERLAP_PX * 2) + RING_TRACK_STROKE_PX}
                  rx={ringInnerRadius + ringTrackOffset}
                  ry={ringInnerRadius + ringTrackOffset}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={RING_TRACK_STROKE_PX}
                  strokeOpacity="0.18"
                />
                <ThumbRingArc
                  pad={RING_PAD_PX}
                  overlap={RING_OVERLAP_PX}
                  width={ringBoxW}
                  height={ringBoxH}
                  radius={thumbRadius}
                  innerPerimeter={ringInnerPerimeter}
                  strokeWidth={RING_STROKE_PX}
                />
              </>
            ) : null}
          </svg>
        ) : null}
        <div
          className="absolute inset-0 overflow-hidden"
          style={{ borderRadius: `${frame.r}px` }}
        >
          {photo.thumb ? (
            <img
              ref={bindThumbRef}
              src={photo.thumb}
              // The grid's size of it, already in the browser cache.
              srcSet={isLunadThumb(photo.thumb) ? stageThumbSrcSet(photo.thumb) : undefined}
              alt=""
              aria-hidden="true"
              draggable={false}
              decoding="async"
              fetchPriority={timed ? "high" : "low"}
              onLoad={handleThumbLoad}
              onError={clearSkeleton}
              className={`absolute inset-0 h-full w-full ${THUMB_STAGE_CAP} block rounded-large-element object-contain${lite ? "" : " m-fade"}`}
              style={
                !thumbLoaded || (!lite && (phase === "grown" || failed))
                  ? HIDDEN_MEDIA_STYLE
                  : SHOWN_MEDIA_STYLE
              }
            />
          ) : null}
          {!lite && !failed && !isVideo ? (
            <img
              key={src}
              ref={bindFullRef}
              src={thumbFallback ? photo.thumb : src}
              alt={photo.name}
              data-slot="lightbox-media"
              draggable={false}
              decoding="async"
              fetchPriority={timed ? "high" : "low"}
              className="absolute inset-0 h-full w-full max-h-full max-w-full object-contain"
              style={phase === "loading" ? HIDDEN_MEDIA_STYLE : SHOWN_MEDIA_STYLE}
              onLoad={handleReady}
              onError={handleFullError}
            />
          ) : null}
        </div>
        {overlay ? (
          <div
            data-slot="lightbox-media-overlay"
            className="pointer-events-none absolute inset-0"
          >
            {overlay}
          </div>
        ) : null}
        {hasPreview && showLoader && hasMeasuredThumb ? (
          <span className="sr-only" role="status">
            {loadingLabel}
          </span>
        ) : null}
      </div>
      {/* Keep controls outside the clipped thumbnail frame. */}
      {!lite && !failed && isVideo ? (
        <VideoPlayer
          key={src}
          src={src}
          name={photo.name}
          autoPlay={autoPlay}
          preload={autoPlay || timed ? "auto" : "metadata"}
          interactive={interactive}
          ready={phase !== "loading"}
          mediaClassName={reduced ? "" : "m-fade"}
          mediaStyle={phase === "loading" ? HIDDEN_MEDIA_STYLE : SHOWN_MEDIA_STYLE}
          videoRef={bindVideoRef}
          onReady={handleReady}
          onError={handleVideoError}
        />
      ) : null}
      {showLoader && (!hasPreview || !hasMeasuredThumb) ? (
        <div
          data-slot="lightbox-loading-spinner"
          className="pointer-events-none absolute inset-0 flex items-center justify-center"
        >
          <Spinner size="lg" label={loadingLabel} />
        </div>
      ) : null}
      {!lite && failed ? (
        <div
          role="alert"
          data-slot="lightbox-media-error"
          className="absolute inset-0 m-auto flex h-fit w-fit max-w-[min(22rem,85%)] flex-col items-center gap-3 rounded-large-element surface-secondary px-8 py-6 text-center m-late"
        >
          {isVideo ? (
            <VideoOff size={28} aria-hidden="true" />
          ) : (
            <ImageOff size={28} aria-hidden="true" />
          )}
          <p className="text-sm">
            {isVideo
              ? "This video could not play here. Download it to watch it on your device."
              : "This photo could not open here. Download it to open it on your device."}
          </p>
          {downloadSrc ? (
            <Button variant="primary" size="sm" asChild>
              <a href={downloadSrc} download>
                <Download size={16} />
                Download
              </a>
            </Button>
          ) : null}
        </div>
      ) : null}
      {!lite && thumbFallback && !failed ? (
        <p className="absolute inset-x-0 bottom-4 mx-auto w-fit max-w-[85%] rounded-pill surface-secondary px-4 py-2 text-center text-xs m-late">
          The full-size photo could not load. This is a small preview.
        </p>
      ) : null}
    </div>
  );
}

LightboxMedia.propTypes = {
  photo: PropTypes.shape({
    name: PropTypes.string,
    kind: PropTypes.string,
    thumb: PropTypes.string,
    width: PropTypes.number,
    height: PropTypes.number,
  }).isRequired,
  src: PropTypes.string.isRequired,
  downloadSrc: PropTypes.string,
  autoPlay: PropTypes.bool,
  interactive: PropTypes.bool,
  lite: PropTypes.bool,
  timed: PropTypes.bool,
  fromGrid: PropTypes.bool,
  overlay: PropTypes.node,
  onReady: PropTypes.func,
};

LightboxMedia.defaultProps = {
  downloadSrc: "",
  autoPlay: true,
  lite: false,
  timed: false,
  fromGrid: false,
  overlay: null,
  onReady: undefined,
};

export default memo(LightboxMedia);

import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Download, ImageOff, VideoOff } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import { M3_TIME } from "@libreloom/ui/motion/index.js";
import { usePresence } from "@libreloom/ui/motion/usePresence.js";
import { needsPhotoPreview } from "../../lib/fileKinds.js";
import { perfCancel, perfEnd, perfPending } from "../../lib/perf.js";
import ThumbRingArc from "./ThumbRingArc.jsx";
import { isLunadThumb, stageThumbSrcSet } from "./thumbSrc.js";

/** @typedef {import("./PhotoThumb.jsx").PhotosPhoto} PhotosPhoto */

/** Fallback grow origin when there is no thumbnail to measure against. */
const EMPTY_STAGE_SCALE = 0.9;
/** Thumbnail layer cap so the grow always has room to read (stage-relative). */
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

/**
 * Photo/video stage for PhotoLightbox. While the full media downloads, the
 * grid thumbnail shows at a small size; once the media is decoded it grows
 * from the thumbnail's footprint to the fitted full-size view, so the wait
 * reads as one continuous motion instead of a jump.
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
 * @param {{ photo: PhotosPhoto, src: string, downloadSrc?: string, autoPlay?: boolean, lite?: boolean, timed?: boolean, fromGrid?: boolean }} props
 */
function LightboxMedia({ photo, src, downloadSrc = "", autoPlay = true, lite = false, timed = false, fromGrid = false }) {
  // "loading" (thumbnail only) -> "primed" (media at thumbnail scale) -> "grown".
  const [phase, setPhase] = useState("loading");
  const [failed, setFailed] = useState(false);
  const [thumbFallback, setThumbFallback] = useState(false);
  const [reduced] = useState(() => motionIsInstant());
  const [loaderKey, setLoaderKey] = useState("");
  const [thumbSize, setThumbSize] = useState({ w: 0, h: 0 });
  const [thumbLoaded, setThumbLoaded] = useState(false);
  const [skeleton, setSkeleton] = useState(Boolean(photo.thumb));
  const thumbSkeletonTimer = useRef(/** @type {ReturnType<typeof setTimeout>|null} */ (null));
  const scaleFrom = useRef(1);
  const thumbBoxRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const thumbRef = useRef(/** @type {HTMLImageElement|null} */ (null));
  const mediaRef = useRef(/** @type {HTMLElement|null} */ (null));

  // A new thumb replays its skeleton, and a recycled/unmounted pane drops any
  // pending skeleton fade.
  const [seenThumb, setSeenThumb] = useState(photo.thumb);
  if (seenThumb !== photo.thumb) {
    setSeenThumb(photo.thumb);
    setThumbLoaded(false);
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

  // Measure the thumbnail wrapper so the ring tracks either the loading
  // skeleton or the decoded thumbnail box with explicit pixel geometry.
  useLayoutEffect(() => {
    const el = thumbBoxRef.current || thumbRef.current;
    if (!el) return undefined;
    const measure = () => {
      const { w, h } = thumbBoxSize(el);
      setThumbSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [photo.thumb, skeleton, thumbLoaded]);

  useEffect(() => {
    if (phase !== "primed") return undefined;
    // Let the primed frame paint before releasing the grow transition.
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => setPhase("grown"));
    });
    return () => {
      cancelAnimationFrame(outer);
      if (inner) cancelAnimationFrame(inner);
    };
  }, [phase]);

  // Only the active pane shows a loading indicator while waiting on full
  // media (including while rapid scrolling holds the pane in `lite` mode).
  // Deferred one tick via setTimeout(0) so already-cached images that resolve
  // synchronously in their ref callback never mount or linger the ring.
  const loadingLabel = photo.kind === "video" ? "Loading video" : "Loading photo";
  const canShowLoader = timed && !failed && phase === "loading";
  const loadingKey = `${src}\0${photo.thumb || ""}`;
  const showLoader = canShowLoader && loaderKey === loadingKey;
  const { present: ringPresent } = usePresence(showLoader, { exit: M3_TIME.feedback });
  const ringMounted = timed && Boolean(photo.thumb) && ringPresent;

  useEffect(() => {
    if (!canShowLoader) return undefined;
    const timer = setTimeout(() => setLoaderKey(loadingKey), 0);
    return () => clearTimeout(timer);
  }, [canShowLoader, loadingKey]);

  /**
   * End a W9 timing once `el` has decoded (luna/perf).
   * @param {string[]} ids
   * @param {Element | null} el
   */
  function endOnDecode(ids, el) {
    if (!timed) return;
    const pending = ids.filter(perfPending);
    if (pending.length === 0) return;
    const done = () => {
      if (el?.isConnected) pending.forEach((id) => perfEnd(id));
    };
    if (el instanceof HTMLImageElement && typeof el.decode === "function") el.decode().then(done, done);
    else done();
  }

  function handleReady() {
    if (!thumbFallback) {
      endOnDecode(["W9", "W9:full"], mediaRef.current);
    }
    if (phase !== "loading") return;
    if (fromGrid || reduced) {
      setPhase("grown");
      return;
    }
    const t = thumbRef.current?.getBoundingClientRect();
    const m = mediaRef.current?.getBoundingClientRect();
    scaleFrom.current =
      t?.width && t?.height && m?.width && m?.height
        ? Math.min(1, Math.max(t.width / m.width, t.height / m.height))
        : EMPTY_STAGE_SCALE;
    setPhase("primed");
  }

  const isVideo = photo.kind === "video";
  // The thumb swap exists for transcoded previews (HEIC, TIFF, RAW) that 404 until the backend
  // preview lands. For anything else a failed load is a real failure — a
  // stretched thumbnail standing in for the photo reads as a broken render
  // with no explanation. Already showing the thumb src (or out of retries)
  // counts as a failure too.
  const canThumbFallback =
    !isVideo && !thumbFallback && needsPhotoPreview(photo.name)
    && photo.thumb && photo.thumb !== src;
  const mediaStyle =
    phase === "primed"
      ? {
          opacity: 1,
          transform: `scale(${scaleFrom.current})`,
        }
      : { opacity: phase === "loading" ? 0 : 1 };
  const primedRadiusPx =
    scaleFrom.current > 0
      ? Math.round((THUMB_RADIUS_PX / scaleFrom.current) * 100) / 100
      : THUMB_RADIUS_PX;
  const imgMediaStyle =
    phase === "primed" && photo.thumb
      ? {
          ...mediaStyle,
          borderRadius: `${primedRadiusPx}px`,
        }
      : phase === "grown"
        ? {
            ...mediaStyle,
            borderRadius: "0px",
          }
        : mediaStyle;
  const mediaMotionClass = reduced
    ? ""
    : fromGrid
      ? "m-fade"
      : phase === "primed"
        ? "m-fade"
        : "m-media-grow";

  const ringInset = RING_PAD_PX;
  const hasMeasuredThumb = thumbSize.w > 0 && thumbSize.h > 0;
  const thumbRatio =
    photo.width > 0 && photo.height > 0 ? photo.width / photo.height : 4 / 3;
  const skeletonStyle = {
    aspectRatio:
      photo.width > 0 && photo.height > 0 ? `${photo.width} / ${photo.height}` : "4 / 3",
    width: `min(45cqw, calc(45cqh * ${thumbRatio}), ${Math.round(THUMB_PLACEHOLDER_PX * Math.min(1, thumbRatio))}px)`,
  };
  const thumbRadius = Math.min(THUMB_RADIUS_PX, thumbSize.w / 2, thumbSize.h / 2);
  const ringInnerRadius = Math.max(0, thumbRadius - RING_OVERLAP_PX);
  const ringInnerPerimeter = roundedRectPerimeter(
    Math.max(0, thumbSize.w - RING_OVERLAP_PX * 2),
    Math.max(0, thumbSize.h - RING_OVERLAP_PX * 2),
    ringInnerRadius,
  );
  const ringPerimeter = ringInnerPerimeter + Math.PI * RING_STROKE_PX;
  const ringSvgW = thumbSize.w + ringInset * 2;
  const ringSvgH = thumbSize.h + ringInset * 2;
  const ringTrackOffset = RING_TRACK_STROKE_PX / 2;
  const ringVarsStyle = /** @type {any} */ ({
    "--m-thumb-ring-length": `${ringPerimeter}px`,
  });

  return (
    <div
      data-slot="lightbox-media-stage"
      data-phase={phase}
      className="relative flex h-full w-full items-center justify-center"
      style={{ containerType: "size" }}
    >
      {photo.thumb ? (
        <div ref={thumbBoxRef} className="relative inline-grid place-items-center">
          {skeleton ? (
            <span
              data-slot="lightbox-thumb-skeleton"
              aria-hidden="true"
              className={`m-skeleton pointer-events-none block rounded-large-element bg-secondary/10 ${
                thumbLoaded ? "absolute inset-0" : "col-start-1 row-start-1"
              }`}
              style={thumbLoaded ? undefined : skeletonStyle}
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
                    width={Math.max(0, thumbSize.w - RING_OVERLAP_PX * 2) + RING_TRACK_STROKE_PX}
                    height={Math.max(0, thumbSize.h - RING_OVERLAP_PX * 2) + RING_TRACK_STROKE_PX}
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
                    width={thumbSize.w}
                    height={thumbSize.h}
                    radius={thumbRadius}
                    innerPerimeter={ringInnerPerimeter}
                    strokeWidth={RING_STROKE_PX}
                  />
                </>
              ) : null}
            </svg>
          ) : null}
          <img
            ref={thumbRef}
            src={photo.thumb}
            // The grid's size of it, already in the browser cache.
            srcSet={isLunadThumb(photo.thumb) ? stageThumbSrcSet(photo.thumb) : undefined}
            alt=""
            aria-hidden="true"
            draggable={false}
            onLoad={(e) => {
              const { w, h } = thumbBoxSize(e.currentTarget);
              setThumbSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
              setThumbLoaded(true);
              // Keep the skeleton behind the image until its fade covers it.
              if (thumbSkeletonTimer.current !== null) {
                clearTimeout(thumbSkeletonTimer.current);
              }
              thumbSkeletonTimer.current = setTimeout(() => {
                thumbSkeletonTimer.current = null;
                setSkeleton(false);
              }, M3_TIME.feedback);
              endOnDecode(["W9"], e.currentTarget);
            }}
            onError={() => {
              if (thumbSkeletonTimer.current !== null) {
                clearTimeout(thumbSkeletonTimer.current);
                thumbSkeletonTimer.current = null;
              }
              setSkeleton(false);
            }}
            className={`relative col-start-1 row-start-1 ${THUMB_STAGE_CAP} block rounded-large-element object-contain${lite ? "" : " m-fade"}`}
            style={{
              opacity:
                !thumbLoaded || (!lite && (phase === "grown" || failed)) ? 0 : 1,
            }}
          />
          {showLoader ? (
            <span className="sr-only" role="status">
              {loadingLabel}
            </span>
          ) : null}
          {showLoader && !hasMeasuredThumb ? (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <Spinner size="lg" label={loadingLabel} />
            </div>
          ) : null}
        </div>
      ) : showLoader ? (
        <Spinner size="lg" label={loadingLabel} />
      ) : null}
      {lite ? null : failed ? (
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
      ) : isVideo ? (
        <video
          key={src}
          ref={(el) => {
            mediaRef.current = el;
            if (el && el.readyState >= 2) handleReady();
          }}
          controls
          autoPlay={autoPlay}
          preload={autoPlay || timed ? "auto" : "metadata"}
          className={`absolute inset-0 m-auto max-h-full max-w-full rounded-large-element ${mediaMotionClass}`}
          style={mediaStyle}
          src={src}
          data-slot="lightbox-media"
          onLoadedData={handleReady}
          onError={() => setFailed(true)}
        />
      ) : (
        <img
          key={src}
          ref={(el) => {
            mediaRef.current = el;
            if (el && el.complete && el.naturalWidth > 0) handleReady();
          }}
          src={thumbFallback ? photo.thumb : src}
          alt={photo.name}
          data-slot="lightbox-media"
          draggable={false}
          className={`absolute inset-0 m-auto max-h-full max-w-full object-contain ${mediaMotionClass}`}
          style={imgMediaStyle}
          onLoad={handleReady}
          onError={() => {
            if (canThumbFallback) {
              setThumbFallback(true);
            } else {
              if (timed) perfCancel("W9:full");
              setFailed(true);
            }
          }}
        />
      )}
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
  lite: PropTypes.bool,
  timed: PropTypes.bool,
  fromGrid: PropTypes.bool,
};

LightboxMedia.defaultProps = {
  downloadSrc: "",
  autoPlay: true,
  lite: false,
  timed: false,
  fromGrid: false,
};

export default memo(LightboxMedia);

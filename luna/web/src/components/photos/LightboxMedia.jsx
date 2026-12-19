import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Download, ImageOff, VideoOff } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import { needsPhotoPreview } from "../../lib/fileKinds.js";
import { perfCancel, perfEnd, perfPending } from "../../lib/perf.js";
import { isLunadThumb, stageThumbSrcSet } from "./thumbSrc.js";

/** @typedef {import("./PhotoThumb.jsx").PhotosPhoto} PhotosPhoto */

/** Fallback grow origin when there is no thumbnail to measure against. */
const EMPTY_STAGE_SCALE = 0.9;
/** Thumbnail layer cap so the grow always has room to read. */
const THUMB_STAGE_CAP = "max-h-[45%] max-w-[45%]";
/** Wait this long on a thumbnail before showing the loading ring. */
const THUMB_LOADER_DELAY_MS = 250;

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
 * luna/perf (preview decoded, then full photo decoded). No visible effect.
 *
 * @param {{ photo: PhotosPhoto, src: string, downloadSrc?: string, autoPlay?: boolean, lite?: boolean, timed?: boolean, fromGrid?: boolean }} props
 */
function LightboxMedia({ photo, src, downloadSrc = "", autoPlay = true, lite = false, timed = false, fromGrid = false }) {
  // "loading" (thumbnail only) -> "primed" (media at thumbnail scale) -> "grown".
  const [phase, setPhase] = useState("loading");
  const [failed, setFailed] = useState(false);
  const [thumbFallback, setThumbFallback] = useState(false);
  const [reduced] = useState(() => motionIsInstant());
  const [loadingKey, setLoadingKey] = useState("");
  const [thumbBox, setThumbBox] = useState({ left: 0, top: 0, width: 0, height: 0 });
  const scaleFrom = useRef(1);
  const thumbRef = useRef(/** @type {HTMLImageElement|null} */ (null));
  const mediaRef = useRef(/** @type {HTMLElement|null} */ (null));

  // A new src means new media to decode — replay the reveal and clear any
  // stale failure left by the previous source.
  const [seen, setSeen] = useState({ src, lite });
  if (seen.src !== src || seen.lite !== lite) {
    setSeen({ src, lite });
    setPhase("loading");
    if (seen.src !== src) {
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

  // Measure the thumbnail's rendered box so the loading ring can hug its
  // rounded corners at any aspect ratio.
  useLayoutEffect(() => {
    const el = thumbRef.current;
    if (!el) return undefined;
    const measure = () => {
      const next = {
        left: el.offsetLeft,
        top: el.offsetTop,
        width: el.offsetWidth,
        height: el.offsetHeight,
      };
      setThumbBox((prev) => (
        prev.left === next.left && prev.top === next.top &&
        prev.width === next.width && prev.height === next.height
          ? prev
          : next
      ));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [photo.thumb, lite, phase]);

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
  const mediaMotionClass = reduced
    ? ""
    : fromGrid
      ? "m-fade"
      : phase === "primed"
        ? "m-fade"
        : "m-media-grow";
  const showingThumb = timed && !failed && (lite || phase === "loading");
  const loadingKeyNow = `${src}\0${photo.thumb || ""}`;
  const showLoader = showingThumb && Boolean(photo.thumb) && loadingKey === loadingKeyNow;

  useEffect(() => {
    if (!showingThumb || !photo.thumb) return undefined;
    const timer = setTimeout(() => setLoadingKey(loadingKeyNow), THUMB_LOADER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [showingThumb, photo.thumb, loadingKeyNow]);

  return (
    <div
      data-slot="lightbox-media-stage"
      data-phase={phase}
      className="relative flex h-full w-full items-center justify-center"
    >
      {photo.thumb ? (
        <img
          ref={thumbRef}
          src={photo.thumb}
          // The grid's size of it, already in the browser cache.
          srcSet={isLunadThumb(photo.thumb) ? stageThumbSrcSet(photo.thumb) : undefined}
          alt=""
          aria-hidden="true"
          draggable={false}
          onLoad={(e) => endOnDecode(["W9"], e.currentTarget)}
          className={`${THUMB_STAGE_CAP} rounded-large-element object-contain${lite ? "" : " m-fade"}`}
          style={{
            opacity: !lite && (phase === "grown" || failed) ? 0 : 1,
          }}
        />
      ) : null}
      {showLoader && thumbBox.width > 0 && thumbBox.height > 0 ? (
        <svg
          aria-hidden="true"
          data-slot="lightbox-loading-ring"
          viewBox={`0 0 ${thumbBox.width} ${thumbBox.height}`}
          className="pointer-events-none absolute overflow-visible text-primary"
          style={{
            left: `${thumbBox.left}px`,
            top: `${thumbBox.top}px`,
            width: `${thumbBox.width}px`,
            height: `${thumbBox.height}px`,
          }}
        >
          <rect
            x="0.75"
            y="0.75"
            width={Math.max(0, thumbBox.width - 1.5)}
            height={Math.max(0, thumbBox.height - 1.5)}
            rx="23.25"
            ry="23.25"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeOpacity="0.22"
          />
          <rect
            className="m-photo-loading-line"
            x="0.75"
            y="0.75"
            width={Math.max(0, thumbBox.width - 1.5)}
            height={Math.max(0, thumbBox.height - 1.5)}
            rx="23.25"
            ry="23.25"
            pathLength="100"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.25"
            strokeLinecap="round"
          />
        </svg>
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
          style={mediaStyle}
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

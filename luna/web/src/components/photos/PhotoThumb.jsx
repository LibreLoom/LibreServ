import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Check, Heart, Play } from "lucide-react";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { M3_TIME } from "@libreloom/ui/motion/index.js";
import PrivateBadge from "../private/PrivateBadge.jsx";
import { gridThumbSrcSet, isLunadThumb } from "./thumbSrc.js";
import { canWatchNearViewport, whenNearViewport } from "./nearViewport.js";
import { getSelectMode } from "./selectModeStore.js";
import { usePhotoRevision, withPhotoRevision } from "./photoRevisionStore.js";
import { photoMatchLabel } from "./photoSearch.js";

const LONG_PRESS_MS = 450;
/** Cells that fade in one after another when a grid first appears. */

/**
 * One photos photo as lunad lists it (`member_photo_json` in
 * `crates/lunad/src/api/photos.rs`), plus the client-side `content` and
 * `download` URLs a caller may attach. Every field is optional because the
 * grid, the lightbox and the public album link each receive a subset.
 *
 * @typedef {{
 *   drive_id?: string,
 *   path?: string,
 *   name?: string,
 *   kind?: string,
 *   size?: number,
 *   width?: number,
 *   height?: number,
 *   taken_at?: number|null,
 *   thumb?: string,
 *   content?: string,
 *   download?: string,
 *   favorited?: boolean,
 *   private?: boolean,
 *   lat?: number,
 *   lon?: number,
 *   place_label?: string,
 *   camera_make?: string,
 *   camera_model?: string,
 *   lens?: string,
 *   iso?: number,
 *   focal_mm?: number,
 *   flash?: number,
 *   duration_secs?: number,
 *   match?: string,
 *   snippet?: Array<{ text: string, hit?: boolean }> | string | null,
 * }} PhotosPhoto
 */

/**
 * The picture itself, memoized separately from the cell.
 *
 * Entering select mode changes every cell's own props (mode, handlers,
 * aria-pressed), and without this the image element and its load bookkeeping
 * were rebuilt for every thumbnail on screen: 60 cells cost a 95ms commit.
 * The child only re-renders when the photo or its size actually changes.
 */
/** @type {import("react").NamedExoticComponent<{ photo: PhotosPhoto, srcSet?: string, sizes?: string, gated: boolean }>} */
const ThumbImage = memo(function ThumbImage({ photo, srcSet, sizes, gated }) {
  const imgRef = useRef(/** @type {HTMLImageElement|null} */ (null));
  const started = useRef(false);
  const shownThumb = useRef(photo.thumb);
  const hideTimer = useRef(/** @type {ReturnType<typeof setTimeout>|null} */ (null));
  const [skeleton, setSkeleton] = useState(Boolean(photo.thumb));
  const [seenThumb, setSeenThumb] = useState(photo.thumb);
  if (seenThumb !== photo.thumb) {
    setSeenThumb(photo.thumb);
    setSkeleton(Boolean(photo.thumb));
  }

  // A recycled cell or unmount drops any pending skeleton fade.
  useLayoutEffect(() => () => {
    if (hideTimer.current !== null) {
      clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  }, [photo.thumb]);

  useLayoutEffect(() => {
    const img = imgRef.current;
    if (!gated || !img || !photo.thumb) return undefined;
    const show = () => {
      started.current = true;
      if (srcSet) img.srcset = srcSet;
      else img.removeAttribute("srcset");
      if (img.getAttribute("src") !== photo.thumb) {
        delete img.dataset.thumbLoaded;
        delete img.dataset.thumbError;
        img.src = photo.thumb || "";
      }
      img.removeAttribute("data-thumb-pending");
    };
    if (started.current) {
      show();
      return undefined;
    }
    return whenNearViewport(img, show);
  }, [gated, photo.thumb, srcSet]);

  const imgRefCallback = useCallback((img) => {
    imgRef.current = img;
    if (!img) return;
    if (shownThumb.current !== photo.thumb) {
      delete img.dataset.thumbLoaded;
      delete img.dataset.thumbError;
      shownThumb.current = photo.thumb;
      if (hideTimer.current !== null) {
        clearTimeout(hideTimer.current);
        hideTimer.current = null;
      }
    }
    if (img.getAttribute("src") === photo.thumb && img.complete && img.naturalWidth > 0) {
      img.dataset.thumbLoaded = "1";
    }
  }, [photo.thumb]);

  if (!photo.thumb) {
    return (
      <span className="flex h-full w-full items-center justify-center font-mono text-xs">
        {photo.kind === "video" ? "Video" : "Photo"}
      </span>
    );
  }
  return (
    <>
      {skeleton ? (
        <span
          data-slot="photo-thumb-skeleton"
          aria-hidden="true"
          className="m-skeleton pointer-events-none absolute inset-0 bg-primary/10"
        />
      ) : null}
      <img
        ref={imgRefCallback}
        src={gated ? undefined : photo.thumb}
        srcSet={gated ? undefined : srcSet}
        sizes={srcSet ? sizes : undefined}
        data-thumb-pending={gated ? "" : undefined}
        alt=""
        loading={gated ? undefined : "lazy"}
        decoding="async"
        onLoad={(e) => {
          if (e.currentTarget.getAttribute("src") === photo.thumb) {
            e.currentTarget.dataset.thumbLoaded = "1";
            // Keep the skeleton behind the image until its fade covers it.
            if (hideTimer.current !== null) clearTimeout(hideTimer.current);
            hideTimer.current = setTimeout(() => {
              hideTimer.current = null;
              setSkeleton(false);
            }, M3_TIME.feedback);
          }
        }}
        onError={(e) => {
          if (e.currentTarget.getAttribute("src") === photo.thumb) {
            e.currentTarget.dataset.thumbError = "1";
            if (hideTimer.current !== null) {
              clearTimeout(hideTimer.current);
              hideTimer.current = null;
            }
            setSkeleton(false);
          }
        }}
        className="relative m-fade h-full w-full object-cover opacity-0 data-[thumb-loaded]:opacity-100"
      />
    </>
  );
});

/**
 * Dense edge-to-edge photo cell for the timeline grid.
 *
 * @param {{
 *   photo: PhotosPhoto,
 *   onOpen?: (photo: PhotosPhoto, originEl?: HTMLElement) => void,
 *   onToggle?: (photo: PhotosPhoto, opts?: { range?: boolean }) => void,
 *   onLongPress?: (photo: PhotosPhoto) => void,
 *   onDragSelectStart?: (photo: PhotosPhoto) => void,
 *   onDragSelectEnter?: (photo: PhotosPhoto) => void,
 *   selected?: boolean,
 *   style?: object,
 *   sizes?: string,
 * }} props
 *   sizes: the cell's width for `srcset`; lunad thumbnails then come
 *   grid-sized where that is enough.
 */
function PhotoThumb({
  photo,
  onOpen = undefined,
  onToggle = undefined,
  onLongPress = undefined,
  onDragSelectStart = undefined,
  onDragSelectEnter = undefined,
  selected = false,
  style = undefined,
  sizes = undefined,
}) {
  const revision = usePhotoRevision(photo.drive_id, photo.path);
  const displayPhoto = revision && photo.thumb
    ? { ...photo, thumb: withPhotoRevision(photo.thumb, photo.drive_id, photo.path) }
    : photo;
  const srcSet = sizes && isLunadThumb(displayPhoto.thumb) ? gridThumbSrcSet(displayPhoto.thumb) : undefined;
  // The image is asked for once the cell nears the screen (nearViewport.js),
  // so a jump loads what is in view first. Its src is set on the element,
  // not through a render; `data-thumb-pending` marks it until then (W7/W8).
  const [gated] = useState(canWatchNearViewport);
  const longTimer = useRef(/** @type {ReturnType<typeof setTimeout>|null} */ (null));
  const longFired = useRef(false);
  const toggledOnPointerDown = useRef(false);
  const pressWasTouch = useRef(false);
  useLayoutEffect(() => () => {
    if (longTimer.current !== null) clearTimeout(longTimer.current);
    longTimer.current = null;
    longFired.current = false;
    toggledOnPointerDown.current = false;
    pressWasTouch.current = false;
  }, [photo]);

  function clearLong() {
    if (longTimer.current) {
      clearTimeout(longTimer.current);
      longTimer.current = null;
    }
  }

  function fireLongPress() {
    clearLong();
    if (longFired.current) return;
    longFired.current = true;
    haptic("rigid");
    onLongPress?.(photo);
  }

  function startLong(e) {
    clearLong();
    longFired.current = false;
    toggledOnPointerDown.current = false;
    pressWasTouch.current = e.pointerType === "touch" || e.pointerType === "pen";
    // Desktop drag-to-select: primary button down starts a range drag.
    if (getSelectMode() && e.button === 0 && onDragSelectStart) {
      haptic("selection");
      onDragSelectStart(photo);
      onToggle?.(photo, { range: false });
      toggledOnPointerDown.current = true;
      return;
    }
    if (!onLongPress || e.button > 0) return;
    longTimer.current = setTimeout(() => {
      longTimer.current = null;
      fireLongPress();
    }, LONG_PRESS_MS);
  }

  function handleClick(e) {
    if (longFired.current) {
      longFired.current = false;
      return;
    }
    if (getSelectMode() || e.shiftKey) {
      if (toggledOnPointerDown.current) {
        toggledOnPointerDown.current = false;
        return;
      }
      haptic("selection");
      onToggle?.(photo, { range: e.shiftKey });
      return;
    }
    haptic("medium");
    // A pointer click focuses this cell. Closing the viewer with Escape
    // then paints the keyboard focus ring on it. Only a keyboard open
    // should leave focus here.
    if (e.detail > 0) e.currentTarget.blur();
    onOpen?.(photo, e.currentTarget);
  }

  const matchLabel = photoMatchLabel(photo.match);
  const snippetParts = Array.isArray(photo.snippet)
    ? photo.snippet
    : typeof photo.snippet === "string"
      ? [{ text: photo.snippet, hit: false }]
      : null;

  // A photo sinks deeper the longer it is held, capped at 90% (m-press-photo).
  return (
    <button
      type="button"
      onClick={handleClick}
      onPointerDown={startLong}
      onPointerUp={clearLong}
      onPointerLeave={clearLong}
      onPointerCancel={clearLong}
      onPointerEnter={() => {
        if (getSelectMode()) onDragSelectEnter?.(photo);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        // A touch long-press emits the browser context menu after the timer
        // (or before it on some platforms); count the press once, and only
        // when a drag-select toggle did not already handle it.
        if (toggledOnPointerDown.current || longFired.current) return;
        if (pressWasTouch.current || longTimer.current !== null) {
          fireLongPress();
          return;
        }
        // Mouse right-click or the keyboard menu key: toggle once and let the
        // next ordinary click through.
        haptic("rigid");
        onLongPress?.(photo);
      }}
      style={style}
      // The mode is not a prop, so a selected cell announces itself; an
      // unselected one is a plain button in both modes.
      aria-pressed={selected || undefined}
      className={`group relative block w-full aspect-square overflow-hidden surface-secondary m-press-photo hover:opacity-95 outline-none no-focus-outline focus-visible:ring-2 focus-visible:ring-accent ${
 selected ? "ring-2 ring-accent" : ""
 }`}
      aria-label={[photo.name, matchLabel, photo.private && "private", photo.favorited && "favorite"].filter(Boolean).join(", ")}
    >
      <ThumbImage photo={displayPhoto} srcSet={srcSet} sizes={sizes} gated={gated} />
      {matchLabel && !selected ? (
        <span
          data-testid="photo-match-reason"
          className="pointer-events-none absolute left-2 top-2 z-10 flex max-w-[calc(100%-1rem)] flex-col items-start gap-1"
        >
          <span className="max-w-full truncate rounded-chip surface-primary px-2 py-0.5 text-xs font-mono">
            {matchLabel}
          </span>
          {snippetParts?.length ? (
            <span
              data-testid="photo-match-snippet"
              className="line-clamp-2 max-w-full rounded-large-element surface-primary px-2 py-1 text-left text-xs"
            >
              {snippetParts.map((part, i) =>
                part.hit ? (
                  <span
                    key={i}
                    className="underline decoration-accent decoration-2 underline-offset-2"
                  >
                    {part.text}
                  </span>
                ) : (
                  <span key={i}>{part.text}</span>
                ),
              )}
            </span>
          ) : null}
        </span>
      ) : null}
      {photo.kind === "video" && (
        <span className="absolute bottom-2 left-2 flex h-7 w-7 items-center justify-center rounded-pill surface-primary">
          <Play size={14} fill="currentColor" aria-hidden="true" />
        </span>
      )}
      {photo.private && (
        <span className="absolute top-2 right-2 flex h-6 w-6 items-center justify-center rounded-pill surface-primary">
          <PrivateBadge size={12} />
        </span>
      )}
      {photo.favorited && (
        <span
          data-testid="photo-favorite-badge"
          className="absolute bottom-2 right-2 flex h-6 w-6 items-center justify-center rounded-pill surface-primary"
          aria-hidden="true"
        >
          <Heart size={12} fill="currentColor" />
        </span>
      )}
      <span
        data-testid="photo-selected-badge"
        data-checked={selected ? "true" : "false"}
        className="m-check pointer-events-none absolute top-2 left-2 flex h-6 w-6 items-center justify-center rounded-pill surface-secondary ring-2 ring-primary"
        aria-hidden="true"
      >
        <Check size={14} strokeWidth={3} />
      </span>
    </button>
  );
}

export default memo(PhotoThumb);

PhotoThumb.propTypes = {
  photo: PropTypes.shape({
    name: PropTypes.string,
    thumb: PropTypes.string,
    kind: PropTypes.string,
    private: PropTypes.bool,
    favorited: PropTypes.bool,
  }).isRequired,
  onOpen: PropTypes.func,
  onToggle: PropTypes.func,
  onLongPress: PropTypes.func,
  onDragSelectStart: PropTypes.func,
  onDragSelectEnter: PropTypes.func,
  selected: PropTypes.bool,
  style: PropTypes.object,
  sizes: PropTypes.string,
};

PhotoThumb.defaultProps = {
  onOpen: undefined,
  onToggle: undefined,
  onLongPress: undefined,
  onDragSelectStart: undefined,
  onDragSelectEnter: undefined,
  selected: false,
  style: undefined,
  sizes: undefined,
};

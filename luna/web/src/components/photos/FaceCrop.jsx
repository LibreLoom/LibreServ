import { useState } from "react";
import PropTypes from "prop-types";
import { Users } from "lucide-react";
import { cn } from "@libreloom/ui/lib/utils.js";

/** How much of the circle the face box fills in a computed crop. */
const CROP_FILL = 0.82;

const COVER_SHAPE = PropTypes.shape({
  thumb: PropTypes.string,
  x1: PropTypes.number,
  y1: PropTypes.number,
  x2: PropTypes.number,
  y2: PropTypes.number,
  width: PropTypes.number,
  height: PropTypes.number,
  face: PropTypes.string,
});

/**
 * @typedef {{
 *   thumb: string,
 *   x1: number,
 *   y1: number,
 *   x2: number,
 *   y2: number,
 *   width?: number,
 *   height?: number,
 *   face?: string,
 * }} FaceCover
 */

/**
 * Build the inline placement that zooms the thumbnail so its stored face box
 * fills the circle with a little padding. Returns null when image dimensions
 * are missing, in which case the caller falls back to centered cover.
 * @param {FaceCover|null|undefined} cover
 * @returns {import("react").CSSProperties | null}
 */
function cropStyleFor(cover) {
  if (!cover) return null;
  const { x1, y1, x2, y2, width, height } = cover;
  const boxValid =
    Number.isFinite(x1) &&
    Number.isFinite(y1) &&
    Number.isFinite(x2) &&
    Number.isFinite(y2) &&
    x2 > x1 &&
    y2 > y1;
  const dimsValid =
    Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
  if (!boxValid || !dimsValid) return null;
  const faceWidth = (x2 - x1) * width;
  const faceHeight = (y2 - y1) * height;
  const face = Math.max(faceWidth, faceHeight);
  if (!(face > 0)) return null;
  const imageWidth = (CROP_FILL * width * 100) / face;
  const imageHeight = (CROP_FILL * height * 100) / face;
  const centerX = (x1 + x2) / 2;
  const centerY = (y1 + y2) / 2;
  return {
    position: "absolute",
    width: `${imageWidth}%`,
    height: `${imageHeight}%`,
    left: `${50 - centerX * imageWidth}%`,
    top: `${50 - centerY * imageHeight}%`,
    maxWidth: "none",
  };
}

/**
 * Circular face crop drawn from an existing photo thumbnail and the stored
 * normalized face box. Uses an <img> so loading and alt text behave normally.
 * When the image dimensions are unknown it falls back to a centered cover
 * crop; when there is no thumbnail (or it fails) it shows a quiet Users glyph.
 *
 * `fill` lets a parent size the circle with CSS (for responsive sizes); `size`
 * still controls the placeholder glyph scale.
 *
 * @param {{
 *   cover?: FaceCover|null,
 *   size?: number,
 *   className?: string,
 *   alt?: string,
 *   fill?: boolean,
 * }} props
 */
export default function FaceCrop({
  cover = null,
  size = 40,
  className = "",
  alt = "",
  fill = false,
}) {
  const [failedSrc, setFailedSrc] = useState("");
  const src = typeof cover?.thumb === "string" ? cover.thumb : "";
  const failed = !src || failedSrc === src;
  const cropStyle = cropStyleFor(cover);
  const base = typeof size === "number" && Number.isFinite(size) && size > 0 ? size : 40;
  const iconSize = Math.max(14, Math.round(base * 0.42));

  return (
    <div
      className={cn(
        "relative shrink-0 overflow-hidden rounded-full surface-primary text-secondary",
        fill && "h-full w-full",
        className,
      )}
      style={fill ? undefined : { width: base, height: base }}
    >
      {failed ? (
        <span className="flex h-full w-full items-center justify-center">
          <Users size={iconSize} aria-hidden="true" />
        </span>
      ) : cropStyle ? (
        <img
          src={src}
          alt={alt}
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailedSrc(src)}
          style={cropStyle}
        />
      ) : (
        <img
          src={src}
          alt={alt}
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailedSrc(src)}
          className="h-full w-full object-cover"
        />
      )}
    </div>
  );
}

FaceCrop.propTypes = {
  cover: COVER_SHAPE,
  size: PropTypes.number,
  className: PropTypes.string,
  alt: PropTypes.string,
  fill: PropTypes.bool,
};

/**
 * Decorative stack of face circles for an unnamed group: two quiet circles
 * behind the cover suggest more faces without needing more cover data.
 * Purely decorative, so it stays hidden from assistive tech.
 *
 * @param {{
 *   cover?: FaceCover|null,
 *   size?: number,
 *   className?: string,
 * }} props
 */
export function FaceStack({ cover = null, size = 64, className = "" }) {
  return (
    <div className={cn("relative block shrink-0", className)} aria-hidden="true">
      <span className="absolute left-0 top-[13%] block h-[74%] w-[74%] rounded-full surface-primary border-2 border-current/20" />
      <span className="absolute right-0 top-[13%] block h-[74%] w-[74%] rounded-full surface-primary border-2 border-current/20" />
      <div className="absolute left-[8%] top-[8%] block h-[84%] w-[84%] overflow-hidden rounded-full border-2 border-current/20 p-0.5 group-hover:border-accent">
        <FaceCrop cover={cover} size={size} fill />
      </div>
    </div>
  );
}

FaceStack.propTypes = {
  cover: COVER_SHAPE,
  size: PropTypes.number,
  className: PropTypes.string,
};

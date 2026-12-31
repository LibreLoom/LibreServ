import PropTypes from "prop-types";
import { cn } from "@libreloom/ui/lib/utils.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";

const EMPTY_LIST = [];

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

/**
 * Transparent face boxes laid over the photo in the lightbox. Each box scales
 * and pans with the photo because it lives inside the same positioned pane.
 * Named faces open that person; unnamed faces start the naming sheet.
 *
 * Tolerates `{ box: { x1, y1, x2, y2 } }` and flat `{ x1, y1, x2, y2 }`.
 *
 * @param {{
 *   faces?: Array<{
 *     id?: string,
 *     face_uid?: string,
 *     box?: { x1: number, y1: number, x2: number, y2: number },
 *     x1?: number,
 *     y1?: number,
 *     x2?: number,
 *     y2?: number,
 *     person?: { id?: string, name?: string|null }|null,
 *     can_edit?: boolean,
 *   }>,
 *   onSelect?: (face: object) => void,
 *   className?: string,
 * }} props
 */
export default function FaceOverlay({
  faces = EMPTY_LIST,
  onSelect,
  className = "",
}) {
  /** @type {Array<{ key: string|number, face: object, style: import("react").CSSProperties, name: string }>} */
  const boxes = [];
  faces.forEach((face, index) => {
    if (!face) return;
    const box = face.box && typeof face.box === "object" ? face.box : face;
    const x1 = Number(box.x1);
    const y1 = Number(box.y1);
    const x2 = Number(box.x2);
    const y2 = Number(box.y2);
    if (![x1, y1, x2, y2].every(Number.isFinite)) return;
    const left = clamp01(x1);
    const top = clamp01(y1);
    const right = clamp01(x2);
    const bottom = clamp01(y2);
    if (right <= left || bottom <= top) return;
    boxes.push({
      key: face.id ?? face.face_uid ?? `face-${index}`,
      face,
      style: {
        left: `${left * 100}%`,
        top: `${top * 100}%`,
        width: `${(right - left) * 100}%`,
        height: `${(bottom - top) * 100}%`,
      },
      name: face.person?.name || "",
    });
  });

  if (boxes.length === 0) return null;

  return (
    <div
      className={cn("pointer-events-none absolute inset-0", className)}
      data-slot="face-overlay"
    >
      {boxes.map(({ key, face, style, name }) => (
        <button
          key={key}
          type="button"
          style={style}
          aria-label={name ? `${name}, in this photo` : "Name this face"}
          onClick={() => {
            haptic("selection");
            onSelect?.(face);
          }}
          className="pointer-events-auto absolute flex cursor-pointer items-end justify-center rounded-chip bg-transparent p-1 ring-2 ring-accent m-state m-press"
        >
          <span className="pointer-events-none block max-w-full truncate rounded-pill surface-secondary px-2 py-0.5 text-xs font-mono">
            {name || "Add name"}
          </span>
        </button>
      ))}
    </div>
  );
}

FaceOverlay.propTypes = {
  faces: PropTypes.arrayOf(PropTypes.object),
  onSelect: PropTypes.func,
  className: PropTypes.string,
};

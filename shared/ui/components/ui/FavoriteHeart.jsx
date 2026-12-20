import PropTypes from "prop-types";
import { Heart } from "lucide-react";
import { cn } from "../../lib/utils";

/** Must match the `data-phase` selectors in motion.css. */
export const FAVORITE_HEART_PHASES = [
  "rest",
  "saving",
  "removing",
  "saved",
  "removed",
  "save-rejected",
  "remove-rejected",
];

/**
 * The verified favorite heart.
 *
 * `favorited` is the state the backend last confirmed. `phase` comes from
 * `useFavoriteVerification` (or from any caller driving the same vocabulary):
 * the heart expands in two spring stages to a tilted hold and sways there
 * while `saving` / `removing`, resettles with a squashing bounce once `saved`
 * or emptied on `removed`, and recoils on the two rejection phases. It is
 * decorative: the surrounding button owns the accessible name and state.
 *
 * @param {{
 *   favorited?: boolean,
 *   phase?: "rest"|"saving"|"removing"|"saved"|"removed"|"save-rejected"|"remove-rejected",
 *   size?: number,
 *   className?: string,
 * }} props
 */
export default function FavoriteHeart({
  favorited = false,
  phase = "rest",
  size = 18,
  className = "",
}) {
  // Pending and confirmed phases show the value being asked of the backend;
  // rest and rejections fall back to what the backend has confirmed.
  const filled =
    phase === "saving" || phase === "saved"
      ? true
      : phase === "removing" || phase === "removed"
        ? false
        : Boolean(favorited);

  return (
    <span
      data-slot="favorite-heart"
      data-phase={phase}
      data-filled={filled ? "true" : "false"}
      aria-hidden="true"
      className={cn("m-favorite", className)}
      style={/** @type {any} */ ({ "--m-favorite-size": `${size}px` })}
    >
      <span className="m-favorite-glyph">
        <span className="m-favorite-swell">
          <span className="m-favorite-beat">
            <Heart
              size={size}
              strokeWidth={2.2}
              fill={filled ? "currentColor" : "none"}
              className="m-favorite-shape"
            />
          </span>
        </span>
      </span>
    </span>
  );
}

FavoriteHeart.propTypes = {
  favorited: PropTypes.bool,
  phase: PropTypes.oneOf(FAVORITE_HEART_PHASES),
  size: PropTypes.number,
  className: PropTypes.string,
};

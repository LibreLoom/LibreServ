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

const SPARKS = 8;
const ORBIT_MOONS = [0, 1, 2];
const ECHOES = [0, 1, 2];

/**
 * The verified favorite heart.
 *
 * `favorited` is the state the backend last confirmed. `phase` comes from
 * `useFavoriteVerification` (or from any caller driving the same vocabulary):
 * the heart lifts into a fluttering orbit while `saving` / `removing`, lands a
 * spring thump with a burst on `saved`, puffs away on `removed`, and recoils on
 * the two rejection phases. It is decorative: the surrounding button owns the
 * accessible name and state.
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
  const echoSize = Math.max(7, Math.round(size * 0.42));

  return (
    <span
      data-slot="favorite-heart"
      data-phase={phase}
      data-filled={filled ? "true" : "false"}
      aria-hidden="true"
      className={cn("m-favorite", className)}
      style={/** @type {any} */ ({ "--m-favorite-size": `${size}px` })}
    >
      <span className="m-favorite-ring" />
      <span className="m-favorite-burst">
        {Array.from({ length: SPARKS }, (_, i) => (
          <span
            key={i}
            className={cn(
              "m-favorite-spark",
              i % 2 === 0 ? "m-favorite-spark-dot" : "m-favorite-spark-ray",
            )}
            style={/** @type {any} */ ({ "--i": i })}
          />
        ))}
      </span>
      <span className="m-favorite-orbit">
        {ORBIT_MOONS.map((i) => (
          <span key={i} className="m-favorite-moon" style={/** @type {any} */ ({ "--i": i })} />
        ))}
      </span>
      <span className="m-favorite-echoes">
        {ECHOES.map((i) => (
          <span
            key={i}
            className="m-favorite-echo"
            style={/** @type {any} */ ({
              "--i": i,
              width: echoSize,
              height: echoSize,
              marginLeft: -echoSize / 2,
              marginTop: -echoSize / 2,
            })}
          >
            <Heart size={echoSize} strokeWidth={2.4} fill="currentColor" />
          </span>
        ))}
      </span>
      <span className="m-favorite-glyph">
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
  );
}

FavoriteHeart.propTypes = {
  favorited: PropTypes.bool,
  phase: PropTypes.oneOf(FAVORITE_HEART_PHASES),
  size: PropTypes.number,
  className: PropTypes.string,
};

import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { cn } from "@libreloom/ui/lib/utils.js";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import DotMatrixLoader from "@libreloom/ui/components/ui/DotMatrixLoader.jsx";
import StepTransition from "@libreloom/ui/components/common/StepTransition.jsx";
import { M3_TIME } from "@libreloom/ui/motion/index.js";
import { useMotionInstant } from "@libreloom/ui/hooks/useMotionPreference.js";

// Shared input style for the inverted (bg-secondary) setup card: a transparent
// field with a primary-toned border; text is primary (inverted to match the card).
// Same constant as Sol's SetupPage so the two wizards read identically.
export const WIZARD_INPUT_CLASS =
  "w-full px-5 py-3.5 rounded-pill border border-primary/20 bg-transparent text-primary font-mono text-sm focus:outline-none focus:border-primary/50 m-state";

// ─── Full-screen shell (bg-primary = page background) ────────────────────────
export function SetupShell({ children }) {
  return (
    <div data-slot="setup-page" className="min-h-screen flex flex-col items-center justify-center surface-primary px-4 py-12">
      {children}
    </div>
  );
}
SetupShell.propTypes = { children: PropTypes.node.isRequired };

// ─── Card surface (standard secondary card) ─────────────────────────────────
// All step content lives on the shared Card (surface secondary: inverted, high
// contrast, text-primary). Its measured height glides when a step changes size,
// so the card resizes smoothly instead of snapping as content comes and goes.
//
// The card itself does NOT fly in on mount — it stays in place. Step-to-step
// transitions slide the INNER content in from the right (advancing) or left
// (going back), keyed so it remounts and the slide replays within the card
// bounds (overflow-hidden clips the offset). Direction and key arrive as props
// from SetupPage.
//
// While `loading`, the card holds its (invisible) content so it is already the
// size of the first step, and a dot-matrix wave fills it. When loading ends the
// wave fades out over the content.
const LOADER_FADE_MS = M3_TIME.feedback;

/**
 * @param {{
 *   children: import("react").ReactNode,
 *   className?: string,
 *   header?: import("react").ReactNode,
 *   loading?: boolean,
 *   loadingLabel?: string,
 *   stepKey: string,
 *   direction?: "left" | "right",
 * }} props
 */
export default function SetupCard({ children, className = "", header = null, loading = false, loadingLabel = "Loading setup", stepKey, direction = "right" }) {
  const firstKey = useRef(stepKey);
  const animateStep = stepKey !== firstKey.current;
  const [loaderGone, setLoaderGone] = useState(false);
  const reducedMotion = useMotionInstant();

  // Keep the loader mounted until its fade-out has finished.
  useEffect(() => {
    if (loading || reducedMotion) return undefined;
    const id = window.setTimeout(() => setLoaderGone(true), LOADER_FADE_MS);
    return () => window.clearTimeout(id);
  }, [loading, reducedMotion]);

  return (
    <Card
      surface="secondary"
      padding={false}
      noHeightAnim={false}
      className="relative w-full max-w-md overflow-hidden"
    >
      <div
        className={cn("p-8", loading && "invisible")}
        aria-hidden={loading || undefined}
        inert={loading || undefined}
      >
        {header}
        <StepTransition
          key={stepKey}
          step={stepKey}
          className={className}
          direction={direction}
          animate={animateStep}
          oneShot
        >
          {children}
        </StepTransition>
      </div>
      {(loading || (!reducedMotion && !loaderGone)) && (
        <div
          className={cn(
            "m-fade absolute inset-0 z-10 surface-secondary",
            loading ? "opacity-100" : "opacity-0 pointer-events-none",
          )}
        >
          {/* Inset so the wave stays on the card and clear of its rounded edge. */}
          <div className="absolute inset-6">
            <DotMatrixLoader bare label={loadingLabel} decorative={!loading} />
          </div>
        </div>
      )}
    </Card>
  );
}
SetupCard.propTypes = {
  children:     PropTypes.node.isRequired,
  className:    PropTypes.string,
  header:       PropTypes.node,
  loading:      PropTypes.bool,
  loadingLabel: PropTypes.string,
  stepKey:      PropTypes.string.isRequired,
  direction:    PropTypes.oneOf(["left", "right"]),
};

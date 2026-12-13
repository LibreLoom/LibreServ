import { useRef, useCallback } from "react";
import { useLocation } from "react-router-dom";

// Animation state machine using refs to avoid setState in effects
const PHASE = {
  HIDDEN: "hidden",
  ENTERING: "entering",
  VISIBLE: "visible",
  EXITING: "exiting",
};

// The bar's lifetime, matching the m-loading-bar recipe: it flips to open a
// frame after appearing (so the rise-in transitions instead of snapping),
// stays for the navigation window, then sinks back out over EXIT_MS before
// it is hidden.
const ENTER_FRAME_MS = 10;
const SHOW_MS = 500;
/** Matches the closed-state duration of m-loading-bar. */
const EXIT_MS = 200;

const getClassName = () =>
  "m-loading-bar fixed bottom-0 left-0 right-0 z-[9999] h-1 overflow-hidden bg-[var(--color-primary)]";

export default function LoadingBar() {
  const location = useLocation();
  const barRef = useRef(null);
  const timeoutRef = useRef(null);
  const exitTimeoutRef = useRef(null);
  const enterTimeoutRef = useRef(null);
  const phaseRef = useRef(PHASE.HIDDEN);
  const prevLocationRef = useRef(location.key);

  const updatePhase = useCallback((newPhase) => {
    phaseRef.current = newPhase;
    const bar = barRef.current;
    if (!bar) return;

    // Update DOM classes directly based on phase. Only VISIBLE is open: the
    // entering frame starts closed so the flip to open transitions, and the
    // exiting frame is closed so the bar sinks and fades out.
    bar.className = getClassName();
    bar.dataset.state = newPhase === PHASE.VISIBLE ? "open" : "closed";
    bar.style.display = newPhase === PHASE.HIDDEN ? "none" : "block";
  }, []);

  // Use a callback ref to trigger animation on mount/location change
  const setBarRef = useCallback(
    (node) => {
      barRef.current = node;

      if (!node) return;

      // Only trigger if location actually changed
      if (prevLocationRef.current === location.key) return;
      prevLocationRef.current = location.key;

      // Clear any existing timeouts
      clearTimeout(timeoutRef.current);
      clearTimeout(exitTimeoutRef.current);
      clearTimeout(enterTimeoutRef.current);

      // Start animation sequence
      updatePhase(PHASE.ENTERING);

      // Transition to visible after the entering frame has painted closed
      enterTimeoutRef.current = setTimeout(() => {
        updatePhase(PHASE.VISIBLE);
      }, ENTER_FRAME_MS);

      // Start exit after delay
      timeoutRef.current = setTimeout(() => {
        updatePhase(PHASE.EXITING);
        exitTimeoutRef.current = setTimeout(() => {
          updatePhase(PHASE.HIDDEN);
        }, EXIT_MS);
      }, SHOW_MS);
    },
    [location.key, updatePhase],
  );

  return (
    <div
      ref={setBarRef}
      className={getClassName()}
      data-state="closed"
      style={{ display: "none" }}
    >
      <div className="m-progress-bar-1 m-progress-bar absolute left-0 top-0 bottom-0 h-full bg-[var(--color-accent)]" />
      <div className="m-progress-bar-2 m-progress-bar absolute left-0 top-0 bottom-0 h-full bg-[var(--color-accent)]" />
    </div>
  );
}

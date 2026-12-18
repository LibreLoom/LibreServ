import { useEffect, useState } from "react";
import { cn } from "../../lib/utils";
import { M3_TIME } from "../../motion/index.js";

/**
 * StepTransition — slides between steps of a multi-step flow on the M3 shared
 * axis X (`m-axis-x`).
 *
 * Pass the current step id and the ordered list of all step ids. When `step`
 * advances through the order, the content slides in from the right; going
 * back slides in from the left. Content is re-keyed by step, so each step
 * mounts fresh with its entrance animation (and local DOM state resets).
 *
 * A wizard that already knows its direction (SetupPage) can pass `direction`
 * instead of `order`, and `animate={false}` to keep the first step still.
 * `oneShot` drops the recipe once the entrance ends (and on a matching
 * animationend): Chrome can replay a live animation when a focused input
 * inside it changes style, so the class must not stay.
 *
 * Usage:
 *   <StepTransition step={current} order={["form", "mfa"]}>
 *     {contentForCurrentStep}
 *   </StepTransition>
 *
 * @param {{
 *   step: string,
 *   order?: string[],
 *   direction?: "left" | "right",
 *   animate?: boolean,
 *   oneShot?: boolean,
 *   children?: import("react").ReactNode,
 *   className?: string,
 * }} props
 */
export default function StepTransition({
  step,
  order,
  direction: explicitDirection,
  animate = true,
  oneShot = false,
  children,
  className = "",
}) {
  const [prevStep, setPrevStep] = useState(step);
  const [trackedDirection, setTrackedDirection] = useState(0); // 1 = forward, -1 = back, 0 = first render
  const [doneFor, setDoneFor] = useState(() => (animate && oneShot ? null : step));

  // Render-phase state adjustment (React docs pattern): when `step` changes,
  // compute the slide direction before the new step is committed.
  if (prevStep !== step) {
    if (order) {
      const prevIndex = order.indexOf(prevStep);
      const nextIndex = order.indexOf(step);
      setTrackedDirection(nextIndex > prevIndex ? 1 : -1);
    }
    setPrevStep(step);
  }

  const direction =
    explicitDirection !== undefined
      ? explicitDirection === "left" ? -1 : 1
      : trackedDirection;
  const playing = animate && direction !== 0 && (!oneShot || doneFor !== step);

  useEffect(() => {
    if (!playing || !oneShot) return undefined;
    const timer = window.setTimeout(() => setDoneFor(step), M3_TIME.page);
    return () => window.clearTimeout(timer);
  }, [playing, oneShot, step]);

  const slideStyle = playing
    ? /** @type {any} */ ({ "--m-axis-from": direction > 0 ? "16px" : "-16px" })
    : undefined;

  return (
    <div
      key={step}
      data-slot={oneShot ? "one-shot-slide" : undefined}
      data-animating={oneShot ? String(playing) : undefined}
      className={cn(playing && "m-axis-x", className)}
      style={slideStyle}
      onAnimationEnd={
        oneShot
          ? (event) => {
            if (event.target === event.currentTarget) setDoneFor(step);
          }
          : undefined
      }
    >
      {children}
    </div>
  );
}

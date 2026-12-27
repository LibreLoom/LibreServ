import PropTypes from "prop-types";
import { cn } from "../../lib/utils";

/**
 * StepDots — the shared wizard step indicator.
 *
 * A row of dots where the active one stretches into a pill on the M3 Expressive
 * spatial-fast spring (`m-dot`) and its colour changes on the effects spring,
 * followed by a `N / M` counter pushed to the right. Sits on a secondary card
 * (`surface-primary` active dot inverts against it).
 *
 * Usage:
 *   <StepDots steps={["Account", "Sign in", "Start"]} current={0} className="mb-8" />
 *   <StepDots steps={VISIBLE_STEPS} current={stepId} />  // { id, label } items
 */
export default function StepDots({ steps, current, className = "" }) {
  const items = steps.map((step) =>
    typeof step === "string" ? { id: step, label: step } : step,
  );
  const index =
    typeof current === "number"
      ? current
      : items.findIndex((item) => item.id === current);

  if (index < 0 || index >= items.length) return null;

  const label = `Step ${index + 1} of ${items.length}: ${items[index].label}`;

  return (
    <div
      role="group"
      aria-label={label}
      className={cn("flex items-center gap-2", className)}
    >
      <div className="flex items-center gap-2" aria-hidden="true">
        {items.map((item, i) => (
          <span
            key={item.id}
            className={cn(
              "m-dot rounded-pill",
              i === index
                ? "w-5 h-2 surface-primary"
                : i < index
                  ? "w-2 h-2 bg-primary/40"
                  : "w-2 h-2 bg-primary/15",
            )}
          />
        ))}
      </div>
      <span className="ml-auto text-[11px] font-mono text-primary">
        {index + 1} / {items.length}
      </span>
    </div>
  );
}

StepDots.propTypes = {
  steps: PropTypes.arrayOf(
    PropTypes.oneOfType([
      PropTypes.string,
      PropTypes.shape({ id: PropTypes.string.isRequired, label: PropTypes.string.isRequired }),
    ]),
  ).isRequired,
  current: PropTypes.oneOfType([PropTypes.number, PropTypes.string]).isRequired,
  className: PropTypes.string,
};

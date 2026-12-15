import { cn } from "../../lib/utils.js";

/**
 * A linear progress bar. Pass a number from 0 to 100 for determinate progress,
 * or omit `value` for an indeterminate bar that means "working on it".
 *
 * @param {{
 *   value?: number | null,
 *   label: string,
 *   className?: string,
 *   showValue?: boolean,
 *   valueText?: string,
 * }} props
 */
export function ProgressBar({ value, label, className = "", showValue = false, valueText }) {
  const determinate = typeof value === "number" && Number.isFinite(value);
  const percent = determinate ? Math.max(0, Math.min(100, value)) : null;
  const rounded = percent === null ? null : Math.round(percent);

  return (
    <div className={cn("space-y-1.5", className)}>
      {showValue ? (
        <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
          <span className="min-w-0 break-words">{label}</span>
          <span className="shrink-0 font-mono">{valueText ?? `${rounded}%`}</span>
        </div>
      ) : null}
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={determinate ? rounded : undefined}
        aria-valuetext={determinate && valueText ? valueText : undefined}
        className="relative h-2 w-full overflow-hidden rounded-pill bg-border"
      >
        {determinate ? (
          <div
            className="h-full rounded-pill bg-primary motion-safe:transition-[width] motion-safe:duration-200"
            style={{ width: `${percent}%` }}
          />
        ) : (
          <div className="progress-indeterminate absolute inset-y-0 left-0 w-1/2 rounded-pill bg-primary" />
        )}
      </div>
    </div>
  );
}

import { cn } from "../../lib/utils.js";
import useLabelErrorState from "../../hooks/useLabelErrorState.js";

/** @param {any} props */
export function Label({
  className = "",
  error,
  shake,
  loading = false,
  invalid,
  ...props
}) {
  const usesErrorState = invalid === undefined && (error !== undefined || shake !== undefined);
  const { labelError: hookLabelError, containerRef } = useLabelErrorState(error, shake, {
    loading,
    enabled: usesErrorState,
  });
  const labelError = invalid ?? hookLabelError;

  return (
    <label
      ref={containerRef}
      className={cn(
        "mb-1.5 block text-sm leading-none motion-safe:transition-colors",
        labelError ? "text-error" : "text-foreground",
        className,
      )}
      {...props}
    />
  );
}

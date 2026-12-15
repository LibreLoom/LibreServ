import { cn } from "../../lib/utils.js";

/**
 * @param {{ className?: string, compact?: boolean } & import("react").SelectHTMLAttributes<HTMLSelectElement>} props
 */
export function Select({ className = "", compact = false, ...props }) {
  return (
    <select
      className={cn(
        "w-full rounded-pill border border-input bg-background px-4 font-mono text-sm text-foreground outline-none no-focus-outline transition-colors focus:border-ring disabled:cursor-not-allowed disabled:opacity-50",
        compact ? "h-8" : "h-10",
        className,
      )}
      {...props}
    />
  );
}

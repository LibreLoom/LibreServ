import { CheckCircle2, Info, TriangleAlert } from "lucide-react";
import { cn } from "../../lib/utils.js";

/**
 * A short status message in the flow of a page or form.
 *
 * @param {{
 *   tone?: "success" | "warning" | "info",
 *   className?: string,
 *   children: import("react").ReactNode,
 * } & import("react").HTMLAttributes<HTMLDivElement>} props
 */
export function InlineNotice({ tone = "info", className = "", children, ...props }) {
  const Icon = tone === "success" ? CheckCircle2 : tone === "warning" ? TriangleAlert : Info;
  const iconClass = tone === "success" ? "text-success" : tone === "warning" ? "text-warning" : "text-muted-foreground";
  const boxClass =
    tone === "success"
      ? "border-success/30 bg-success/20"
      : tone === "warning"
        ? "border-warning/30 bg-warning/20"
        : "border-border bg-muted";
  return (
    <div
      role="status"
      className={cn(
        "flex items-start gap-2 rounded-large-element border px-4 py-3 text-sm text-foreground",
        boxClass,
        className,
      )}
      {...props}
    >
      <Icon className={cn("mt-0.5 size-4 shrink-0", iconClass)} aria-hidden="true" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

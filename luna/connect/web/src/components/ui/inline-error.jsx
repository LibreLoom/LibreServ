import { AlertCircle } from "lucide-react";
import { cn } from "../../lib/utils.js";

/** A short error in the flow of a page or form. @param {any} props */
export function InlineError({ className = "", children, ...props }) {
  return (
    <div
      role="alert"
      className={cn(
        "flex items-start gap-2 rounded-large-element border border-error/30 bg-error/20 px-3 py-2 text-sm text-foreground",
        className
      )}
      {...props}
    >
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-error" aria-hidden="true" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

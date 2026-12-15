import { cn } from "../../lib/utils.js";

/**
 * @param {{ className?: string } & import("react").TextareaHTMLAttributes<HTMLTextAreaElement>} props
 */
export function Textarea({ className = "", ...props }) {
  return (
    <textarea
      className={cn(
        "flex w-full resize-none rounded-large-element border border-input bg-background px-4 py-3 text-sm text-foreground outline-none no-focus-outline transition-colors focus:border-ring disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

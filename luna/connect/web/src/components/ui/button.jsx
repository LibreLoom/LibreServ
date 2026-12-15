import { cva } from "class-variance-authority";
import { Slot } from "@radix-ui/react-slot";
import { Loader2 } from "lucide-react";
import { cn } from "../../lib/utils.js";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap font-mono transition-colors active:scale-95 disabled:opacity-50 disabled:pointer-events-none",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:opacity-80",
        destructive: "bg-destructive text-destructive-foreground hover:opacity-80",
        outline: "border border-border text-foreground hover:bg-accent",
        secondary: "bg-secondary text-secondary-foreground hover:opacity-80",
        ghost: "text-foreground hover:bg-accent",
        link: "text-foreground underline-offset-4 hover:underline",
      },
      size: {
        sm: "h-8 rounded-pill px-3 text-sm",
        md: "h-10 rounded-pill px-5",
        lg: "h-12 rounded-pill px-6 text-lg",
        icon: "h-10 w-10 rounded-pill",
        "icon-sm": "h-8 w-8 rounded-pill",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "md",
    },
  }
);

/** @param {any} props */
export function Button({ className = "", variant, size, asChild = false, loading = false, disabled = false, children, ...props }) {
  const Comp = asChild ? Slot : "button";
  // Keep the label width and overlay the spinner while loading, so the button
  // does not jump when its state changes.
  const classes = cn(buttonVariants({ variant, size, className }), !asChild && loading && "relative");

  if (asChild) {
    return (
      <Comp className={classes} disabled={loading || disabled} aria-busy={loading || undefined} {...props}>
        {loading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : children}
      </Comp>
    );
  }

  return (
    <Comp
      className={classes}
      disabled={loading || disabled}
      aria-busy={loading || undefined}
      {...props}
    >
      <span className={cn("inline-flex items-center justify-center gap-2", loading && "opacity-0")}>
        {children}
      </span>
      {loading ? (
        <span className="pointer-events-none absolute inset-0 flex items-center justify-center" aria-hidden="true">
          <Loader2 className="h-4 w-4 animate-spin" />
        </span>
      ) : null}
    </Comp>
  );
}

export { buttonVariants };

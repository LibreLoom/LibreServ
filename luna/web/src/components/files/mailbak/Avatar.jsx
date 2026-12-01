import { cn } from "@libreloom/ui/lib/utils.js";
import { initials } from "./format.js";

const SIZES = {
  md: "size-9 text-xs",
  lg: "size-12 text-sm",
};

/**
 * A circle with a person's or sender's initials. Decorative: the name is
 * always beside it, so screen readers skip it. The fill is the opposite
 * surface of the one it sits on, like a Button that names its backdrop.
 *
 * @param {{
 *   name?: string | null,
 *   surface?: "primary" | "secondary",
 *   size?: "md" | "lg",
 *   className?: string,
 * }} props
 */
export default function Avatar({ name, surface = "secondary", size = "md", className = "" }) {
  const well = surface === "secondary" ? "surface-primary" : "surface-secondary";
  return (
    <span
      aria-hidden="true"
      data-slot="avatar"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-pill font-mono",
        SIZES[size] || SIZES.md,
        well,
        className,
      )}
    >
      {initials(name)}
    </span>
  );
}

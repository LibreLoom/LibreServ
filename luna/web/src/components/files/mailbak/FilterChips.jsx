import { cn } from "@libreloom/ui/lib/utils.js";

/**
 * One spacing for every view's filter row: a wrapping row of controls, with
 * `trailing` pushed to the right (dropdowns for sender, year and sort).
 *
 * @param {{
 *   children?: import("react").ReactNode,
 *   trailing?: import("react").ReactNode,
 *   className?: string,
 * }} props
 */
export default function FilterChips({ children, trailing, className = "" }) {
  return (
    <div className={cn("flex flex-wrap items-center gap-2", className)}>
      {children}
      {trailing ? <div className="ml-auto flex flex-wrap items-center gap-2">{trailing}</div> : null}
    </div>
  );
}

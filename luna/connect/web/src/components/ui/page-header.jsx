import { cn } from "../../lib/utils.js";

/**
 * Consistent page title block for every top-level page.
 *
 * @param {{
 *   title: string,
 *   description?: import("react").ReactNode,
 *   children?: import("react").ReactNode,
 *   className?: string,
 * }} props
 */
export function PageHeader({ title, description, children, className = "" }) {
  return (
    <header className={cn("mb-8 space-y-2", className)}>
      <h1 className="font-mono text-3xl leading-tight">{title}</h1>
      {description ? (
        <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">{description}</p>
      ) : null}
      {children}
    </header>
  );
}

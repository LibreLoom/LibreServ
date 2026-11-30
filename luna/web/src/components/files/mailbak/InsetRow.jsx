import { cn } from "@libreloom/ui/lib/utils.js";

/**
 * A label/value row for the inside of an inset card (`Card surface="primary"`).
 * It is SettingsRow's layout without a text colour class: the inset already
 * sets the readable one. Never use SettingsRow inside an inset.
 *
 * @param {{
 *   label: import("react").ReactNode,
 *   description?: import("react").ReactNode,
 *   children?: import("react").ReactNode,
 *   hideDivider?: boolean,
 *   className?: string,
 * }} props
 */
export default function InsetRow({
  label,
  description,
  children,
  hideDivider = false,
  className = "",
}) {
  return (
    <div
      data-slot="inset-row"
      className={cn(
        "flex items-center justify-between px-4 py-3",
        !hideDivider && "border-b border-secondary/10",
        className,
      )}
    >
      <div className="min-w-0 flex-1 pr-4">
        <div>{label}</div>
        {description ? <div className="mt-0.5 text-sm">{description}</div> : null}
      </div>
      {children ? <div className="shrink-0">{children}</div> : null}
    </div>
  );
}

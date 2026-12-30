import { cn } from "../../lib/utils.js";

/**
 * @param {{ label: any, description?: any, children: any, className?: string, hideDivider?: boolean, compact?: boolean, mono?: boolean, stack?: boolean, keywords?: string | string[] }} _
 */
export default function SettingsRow({
  label,
  description,
  children,
  className = "",
  hideDivider = false,
  compact = false,
  mono = false,
  stack = false,
  keywords,
}) {
  const searchWords = (Array.isArray(keywords) ? keywords.join(" ") : keywords || "").trim();
  return (
    <div
      data-slot="settings-row"
      data-settings-item="row"
      data-settings-keywords={searchWords || undefined}
      className={cn(
        stack
          ? "flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between"
          : "flex items-center justify-between",
        compact ? "py-1" : "py-3",
        "px-4",
        !hideDivider && "border-b border-primary/10",
        className,
      )}
    >
      <div className={stack ? "w-full lg:flex-1 lg:min-w-0 lg:pr-4" : "flex-1 min-w-0 pr-4"}>
        <div data-settings-label className={cn("text-primary", mono && "font-mono")}>{label}</div>
        {description && (
          <div data-settings-description className="text-sm mt-0.5">{description}</div>
        )}
      </div>
      <div className={stack ? "w-full min-w-0 lg:w-auto lg:flex-none" : "flex-shrink-0"}>{children}</div>
    </div>
  );
}

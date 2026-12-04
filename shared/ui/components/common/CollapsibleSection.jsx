import PropTypes from "prop-types";
import { ChevronDown } from "lucide-react";
import { useState, useId } from "react";
import { cn } from "../../lib/utils";
import { ICON_SIZE } from "../../lib/ui-tokens";
import { haptic } from "../../utils/haptics.js";

export default function CollapsibleSection({
  title,
  children,
  defaultOpen = false,
  mono = false,
  size = "sm",
  pill = false,
  surface = "secondary",
  className = "",
  onOpenChange,
}) {
  const [open, setOpen] = useState(defaultOpen);
  const contentId = useId();
  const sizeClass = size === "xs" ? "text-xs" : size === "md" ? "text-base" : "text-sm";

  // The pill's tint and text invert when it sits on the page surface.
  const onPage = surface === "primary";
  const wrapperClass = pill
    ? cn(
        "border rounded-large-element motion-safe:transition-colors motion-safe:duration-150",
        onPage
          ? cn("bg-secondary/5", open ? "border-secondary/35 bg-secondary/10" : "border-secondary/20 hover:border-secondary/35")
          : cn("bg-primary/5", open ? "border-primary/35 bg-primary/10" : "border-primary/20 hover:border-primary/35"),
        className
      )
    : className;

  return (
    <div data-slot="collapsible" className={wrapperClass}>
      <button
        type="button"
        onClick={() => {
          haptic("light");
          const next = !open;
          setOpen(next);
          onOpenChange?.(next);
        }}
        className={cn(
          "flex items-center gap-1.5 motion-safe:transition-[scale] w-full cursor-pointer active:motion-safe:scale-[0.99]",
          "focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 rounded-pill",
          sizeClass,
          pill ? cn(onPage ? "text-secondary" : "text-primary", "font-medium py-2 px-3") : "text-inherit py-1",
          mono && "font-mono"
        )}
        aria-expanded={open}
        aria-controls={contentId}
      >
        <ChevronDown
          size={size === "xs" ? ICON_SIZE.xs : size === "md" ? ICON_SIZE.lg : ICON_SIZE.sm}
          className={cn("motion-safe:transition-transform duration-200", open ? "rotate-180" : "rotate-0")}
          aria-hidden="true"
        />
        <span>{title}</span>
      </button>
      <div
        id={contentId}
        aria-hidden={!open}
        inert={!open}
        className={cn(
          "grid motion-safe:transition-[grid-template-rows,opacity] motion-safe:duration-200 motion-safe:ease-[var(--motion-easing-emphasized)]",
          open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
        )}
      >
        <div className="min-h-0 overflow-hidden">
          <div
            className={cn(
              pill ? "px-3 pb-2" : "pt-2 pl-6",
              open && "motion-safe:animate-alert-enter"
            )}
          >
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

CollapsibleSection.propTypes = {
  title: PropTypes.string.isRequired,
  children: PropTypes.node,
  defaultOpen: PropTypes.bool,
  mono: PropTypes.bool,
  size: PropTypes.oneOf(["sm", "md", "xs"]),
  pill: PropTypes.bool,
  surface: PropTypes.oneOf(["primary", "secondary"]),
  className: PropTypes.string,
  onOpenChange: PropTypes.func,
};

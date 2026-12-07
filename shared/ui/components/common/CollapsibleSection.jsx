import PropTypes from "prop-types";
import { ChevronDown } from "lucide-react";
import { useState, useId } from "react";
import { cn } from "../../lib/utils";
import { ICON_SIZE } from "../../lib/ui-tokens";
import { haptic } from "../../utils/haptics.js";

/**
 * @param {{
 *   title: any,
 *   children: any,
 *   defaultOpen?: boolean,
 *   mono?: boolean,
 *   size?: string,
 *   pill?: boolean,
 *   surface?: string,
 *   className?: string,
 *   onOpenChange?: (open: boolean) => void,
 * }} props
 */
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
        "m-state border rounded-large-element",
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
          "m-press-row flex items-center gap-1.5 w-full cursor-pointer",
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
          className="m-chevron"
          data-open={open ? "true" : "false"}
          aria-hidden="true"
        />
        <span>{title}</span>
      </button>
      <div
        id={contentId}
        aria-hidden={!open}
        inert={!open}
        className="m-expand"
        data-open={open ? "true" : "false"}
      >
        {/* `overflow: clip`, not `hidden`: the recipe clips the panel, and a
            scroll container here would be a second scroller inside every
            page's scroller (and could be scrolled by focus, shifting the
            content permanently). */}
        <div className="min-h-0 overflow-clip">
          <div className={pill ? "px-3 pb-2" : "pt-2 pl-6"}>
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

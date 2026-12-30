import PropTypes from "prop-types";
import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "../../lib/utils.js";
import { haptic } from "../../utils/haptics.js";
import { ICON_SIZE } from "../../lib/ui-tokens.js";

/**
 * @typedef {Record<string, any> & {
 *   options: { value: string, label?: string, icon?: import('react').ComponentType<any>, meta?: import('react').ReactNode, disabled?: boolean, title?: string }[],
 *   value: string,
 *   onChange: (value: string) => void,
 *   onDisabledClick?: (value: string) => void,
 *   className?: string,
 *   surface?: "default"|"primary"|"secondary",
 *   layout?: "equal"|"fit",
 *   "aria-label"?: string,
 * }} SegmentedControlProps
 *
 * @param {SegmentedControlProps} props
 * surface — backdrop the control sits on. `"default"`/`"secondary"` are
 *   cards: a primary selected pill on a primary-tinted track. `"primary"`
 *   is for sections on the page background: the track tints with the
 *   secondary color and the selected pill is solid secondary.
 * layout — `"equal"` (default) gives every segment the same width, so the
 *   indicator can be one fixed share of the track. `"fit"` sizes each
 *   segment to its label; the row then grows past a narrow screen and
 *   scrolls, and the indicator is measured to follow the selection.
 */
export default function SegmentedControl({
  options,
  value,
  onChange,
  onDisabledClick = (_value) => {},
  className = "",
  surface = "default",
  layout = "equal",
  "aria-label": ariaLabel,
}) {
  const selectedIndex = options.findIndex((o) => o.value === value);
  const onSecondary = surface === "secondary";
  const onPrimary = surface === "primary";
  // Selected pill inverts against the track: surface text color as the fill.
  const indicatorClass = onPrimary ? "surface-secondary" : "surface-primary";
  const trackClass = onPrimary ? "bg-secondary/10" : "bg-primary/10";
  const idleTextClass = onPrimary ? "text-secondary" : "text-primary";
  const selectedTextClass = onPrimary ? "text-primary" : "text-secondary";

  const fit = layout === "fit";
  const trackRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const buttonRefs = useRef(/** @type {(HTMLButtonElement|null)[]} */ ([]));
  const [box, setBox] = useState({ left: 0, width: 0 });

  // Fit segments are as wide as their labels, so the indicator is no longer
  // one equal share of the track: measure the selected segment instead. A
  // ResizeObserver catches a label or count that changes size afterwards.
  useLayoutEffect(() => {
    if (!fit) return undefined;
    const read = () => {
      const button = buttonRefs.current[selectedIndex];
      if (!button) return;
      const left = button.offsetLeft;
      const width = button.offsetWidth;
      setBox((prev) => (prev.left === left && prev.width === width ? prev : { left, width }));
    };
    read();
    const observer = new ResizeObserver(read);
    if (trackRef.current) observer.observe(trackRef.current);
    const selectedButton = buttonRefs.current[selectedIndex];
    if (selectedButton) observer.observe(selectedButton);
    window.addEventListener("resize", read);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", read);
    };
  }, [fit, selectedIndex, options.length]);

  /** The next option that can be picked, wrapping round the ends. */
  const nextEnabled = (start, step) => {
    for (let i = 1; i <= options.length; i += 1) {
      const index = (((start + step * i) % options.length) + options.length) % options.length;
      if (!options[index].disabled) return index;
    }
    return null;
  };

  /** Arrow keys move the selection, the way a radio group does. */
  const handleKeyDown = (event) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown"
      ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp"
        ? -1
        : 0;
    const current = event.target instanceof Element
      ? event.target.closest('[role="radio"]')
      : null;
    const currentIndex = current ? buttonRefs.current.indexOf(current) : -1;
    // The segment the key came from, not the selected one: a controlled parent
    // may not have applied the previous pick yet.
    const from = currentIndex >= 0 ? currentIndex : selectedIndex;
    let next = null;
    if (event.key === "Home") next = nextEnabled(-1, 1);
    else if (event.key === "End") next = nextEnabled(options.length, -1);
    else if (step !== 0) next = nextEnabled(from, step);
    if (next == null) return;
    event.preventDefault();
    // Emit unless the key both started on and lands on the selected segment:
    // an off-segment focus still moves the selection even when the parent has
    // not applied the previous controlled value yet.
    if (next !== from || next !== selectedIndex) {
      haptic("selection");
      onChange(options[next].value);
    }
    buttonRefs.current[next]?.focus();
  };

  return (
    <div
      ref={trackRef}
      data-slot="segmented-control"
      data-layout={fit ? "fit" : "equal"}
      className={cn(
        // isolate: the buttons' z-10 stays inside the control, so a loading overlay above it can cover it.
        "m-segment relative isolate rounded-pill p-[3px]",
        fit ? "inline-flex" : "inline-grid",
        trackClass,
        className
      )}
      style={fit ? undefined : { gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
      role="radiogroup"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
    >
      <div
        data-slot="segmented-control-indicator"
        className={cn(
          "absolute top-[3px] bottom-[3px]",
          fit ? "m-indicator-fit" : "m-indicator left-[3px]"
        )}
        style={fit
          ? { left: box.left, width: box.width }
          : {
            width: `calc((100% - 6px) / ${options.length})`,
            translate: `${selectedIndex * 100}% 0`,
          }}
      >
        <div className={cn("h-full w-full rounded-pill", indicatorClass)} />
      </div>
      {options.map(({ value: optValue, icon: Icon, label, meta, disabled, title }, index) => (
        <button
          key={optValue}
          ref={(node) => {
            buttonRefs.current[index] = node;
          }}
          title={title}
          onClick={() => {
            if (disabled) {
              haptic("error");
              onDisabledClick(optValue);
              return;
            }
            haptic("selection");
            onChange(optValue);
          }}
          className={cn(
            "m-state m-segment-item relative z-10 flex items-center justify-center gap-1.5 py-1.5 rounded-pill",
            fit ? "shrink-0 px-3" : "px-2 sm:px-3 min-w-0",
            "text-xs font-medium",
            disabled
              ? cn(idleTextClass, "opacity-50 cursor-not-allowed")
              : value === optValue
                ? cn(selectedTextClass, "cursor-pointer")
                : cn(idleTextClass, "cursor-pointer")
          )}
          role="radio"
          // The selected button sits on the sliding indicator, a sibling —
          // say so for the contrast check (shared/ui/test/contrast.js).
          data-contrast-surface={value === optValue && !disabled ? (onPrimary ? "secondary" : "primary") : undefined}
          aria-checked={value === optValue}
          aria-disabled={disabled || undefined}
          // A segment with a count badge keeps its content as the accessible
          // name, so the number is read out with the view's name.
          aria-label={meta ? undefined : label}
        >
          {Icon && <Icon size={ICON_SIZE.sm} className="shrink-0" />}
          <span className={cn("text-center", fit ? "whitespace-nowrap" : "truncate w-full")}>{label}</span>
          {meta ? <span className="shrink-0">{meta}</span> : null}
        </button>
      ))}
    </div>
  );
}

SegmentedControl.propTypes = {
  options: PropTypes.arrayOf(
    PropTypes.shape({
      value: PropTypes.string.isRequired,
      label: PropTypes.string.isRequired,
      icon: PropTypes.elementType,
      meta: PropTypes.node,
      disabled: PropTypes.bool,
      title: PropTypes.string,
    })
  ).isRequired,
  value: PropTypes.string.isRequired,
  onChange: PropTypes.func.isRequired,
  onDisabledClick: PropTypes.func,
  className: PropTypes.string,
  surface: PropTypes.oneOf(["default", "primary", "secondary"]),
  layout: PropTypes.oneOf(["equal", "fit"]),
  "aria-label": PropTypes.string,
};

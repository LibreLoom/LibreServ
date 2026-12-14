// One search box: a pill field with the lens inside, filled with the opposite
// surface of the one it sits on. Typing is the caller's business — the shell
// waits before a search runs, a picker filters as you type.
import { Search } from "lucide-react";
import { cn } from "@libreloom/ui/lib/utils.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/**
 * @param {{
 *   value: string,
 *   onChange: (value: string) => void,
 *   label: string,
 *   placeholder?: string,
 *   surface?: "primary" | "secondary",
 *   inputRef?: { current: HTMLInputElement | null },
 *   className?: string,
 * }} props
 */
export default function SearchField({
  value,
  onChange,
  label,
  placeholder = label,
  surface = "primary",
  inputRef,
  className = "",
}) {
  // `surface` is the backdrop, as on Button and Avatar: the field is the other
  // one, and its text and lens follow that fill.
  const onPage = surface === "primary";
  return (
    <div className={cn("relative min-w-0", className)}>
      <Search
        size={ICON_SIZE.md}
        aria-hidden="true"
        data-contrast-surface={onPage ? "secondary" : "primary"}
        className={cn(
          "pointer-events-none absolute top-1/2 left-3 -translate-y-1/2",
          onPage ? "text-primary" : "text-secondary",
        )}
      />
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-label={label}
        placeholder={placeholder}
        autoComplete="off"
        className={cn(
          "w-full rounded-pill border border-transparent py-2 pr-4 pl-10 outline-none focus:border-accent",
          onPage ? "surface-secondary" : "surface-primary",
        )}
      />
    </div>
  );
}

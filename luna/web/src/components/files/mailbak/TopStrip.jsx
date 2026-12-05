// Search, sync state and the gear: one row above every view. Typing waits a
// moment before it becomes a search, so a view does not refetch on every key;
// the shell sends the person to Mail when the search runs from another view.
import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Search, Settings } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import SyncPill from "./SyncPill.jsx";

/** How long typing waits before it becomes a search. */
const SEARCH_DELAY_MS = 250;

/**
 * @param {{
 *   status?: Record<string, any>,
 *   search?: string,
 *   onSearch?: (value: string) => void,
 *   onSettings?: () => void,
 *   inputRef?: { current: HTMLInputElement | null },
 * }} props
 */
export default function TopStrip({
  status,
  search = "",
  onSearch,
  onSettings,
  inputRef,
}) {
  const [text, setText] = useState(search);
  // The value the shell already has; typing only sends a different one.
  const sentRef = useRef(search);
  // The debounce restarts on text alone, so a new callback from the shell
  // never turns one pause into two sends.
  const onSearchRef = useRef(onSearch);
  onSearchRef.current = onSearch;

  useEffect(() => {
    if (text === sentRef.current) return undefined;
    const timer = setTimeout(() => {
      sentRef.current = text;
      onSearchRef.current?.(text);
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text]);

  return (
    <div className="flex items-center gap-2">
      <div className="relative min-w-0 flex-1">
        <Search
          size={ICON_SIZE.md}
          aria-hidden="true"
          data-contrast-surface="secondary"
          className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-primary"
        />
        <input
          ref={inputRef}
          type="text"
          value={text}
          onChange={(event) => setText(event.target.value)}
          aria-label="Search all mail"
          placeholder="Search all mail"
          autoComplete="off"
          className="w-full rounded-pill border border-transparent surface-secondary py-2 pr-4 pl-10 text-primary outline-none focus:border-accent"
        />
      </div>
      <SyncPill status={status} />
      <Button
        variant="ghost"
        surface="primary"
        size="icon"
        aria-label="Settings"
        tooltip="Settings"
        onClick={onSettings}
      >
        <Settings size={ICON_SIZE.lg} aria-hidden="true" />
      </Button>
    </div>
  );
}

TopStrip.propTypes = {
  status: PropTypes.object,
  search: PropTypes.string,
  onSearch: PropTypes.func,
  onSettings: PropTypes.func,
  inputRef: PropTypes.shape({ current: PropTypes.any }),
};

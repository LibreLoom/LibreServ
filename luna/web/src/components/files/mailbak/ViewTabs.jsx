// The seven views as one tab row. The active tab is the solid secondary fill:
// the page behind the row is primary, so a solid primary tab would vanish into
// it (the sketch draws the same card-coloured pill on the page).
import PropTypes from "prop-types";
import {
  CalendarDays,
  Ghost,
  HardDrive,
  Mail,
  Newspaper,
  Paperclip,
  Users,
} from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const VIEWS = [
  { id: "mail", label: "Mail", icon: Mail },
  { id: "people", label: "People", icon: Users },
  { id: "attachments", label: "Attachments", icon: Paperclip },
  { id: "subscriptions", label: "Subscriptions", icon: Newspaper },
  { id: "calendar", label: "Calendar", icon: CalendarDays },
  { id: "storage", label: "Storage", icon: HardDrive },
  { id: "left", label: "Left your folders", icon: Ghost },
];

/**
 * @param {{
 *   view: string,
 *   onPick?: (view: string) => void,
 *   leftCount?: number,
 * }} props
 */
export default function ViewTabs({ view, onPick, leftCount = 0 }) {
  /** Left and Right move to the next tab and put focus on it, as a tab row does. */
  const handleKeyDown = (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const current = event.target instanceof Element
      ? event.target.closest('[role="tab"]')
      : null;
    if (!current) return;
    const tabs = [...event.currentTarget.querySelectorAll('[role="tab"]')];
    const index = tabs.indexOf(current);
    if (index < 0) return;
    event.preventDefault();
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = (index + step + tabs.length) % tabs.length;
    onPick?.(VIEWS[next].id);
    tabs[next]?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label="Email backup views"
      onKeyDown={handleKeyDown}
      className="flex items-center gap-1 overflow-x-auto"
    >
      {VIEWS.map(({ id, label, icon: Icon }) => {
        const active = view === id;
        return (
          <Button
            key={id}
            role="tab"
            aria-selected={active}
            variant={active ? "secondary" : "ghost"}
            surface="primary"
            size="sm"
            className="shrink-0"
            onClick={() => onPick?.(id)}
          >
            <Icon size={ICON_SIZE.sm} aria-hidden="true" />
            {label}
            {id === "left" && leftCount > 0 ? (
              <Pill variant="muted">{leftCount.toLocaleString()}</Pill>
            ) : null}
          </Button>
        );
      })}
    </div>
  );
}

ViewTabs.propTypes = {
  view: PropTypes.string.isRequired,
  onPick: PropTypes.func,
  leftCount: PropTypes.number,
};

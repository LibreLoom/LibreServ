// The seven views as one multiselector: a single pill track with the pick
// sliding inside it, the same control the mail list uses for Conversations /
// Flat list. Segments size to their labels, so on a narrow screen the row
// scrolls instead of truncating a view's name.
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
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";

const VIEWS = [
  { id: "mail", label: "Mail", icon: Mail },
  { id: "people", label: "People", icon: Users },
  { id: "attachments", label: "Attachments", icon: Paperclip },
  { id: "subscriptions", label: "Subscriptions", icon: Newspaper },
  { id: "calendar", label: "Calendar", icon: CalendarDays },
  { id: "storage", label: "Storage", icon: HardDrive },
  { id: "left", label: "Moved or deleted", icon: Ghost },
];

/**
 * @param {{
 *   view: string,
 *   onPick?: (view: string) => void,
 *   leftCount?: number,
 * }} props
 */
export default function ViewTabs({ view, onPick, leftCount = 0 }) {
  return (
    <div className="flex items-center overflow-x-auto">
      <SegmentedControl
        layout="fit"
        surface="primary"
        aria-label="Email backup views"
        value={view}
        onChange={(next) => onPick?.(next)}
        options={VIEWS.map(({ id, label, icon }) => ({
          value: id,
          label,
          icon,
          meta: id === "left" && leftCount > 0
            ? <Pill variant="muted">{leftCount.toLocaleString()}</Pill>
            : undefined,
        }))}
      />
    </div>
  );
}

ViewTabs.propTypes = {
  view: PropTypes.string.isRequired,
  onPick: PropTypes.func,
  leftCount: PropTypes.number,
};

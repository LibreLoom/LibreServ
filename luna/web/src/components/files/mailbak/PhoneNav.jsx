// The phone's bottom bar: Mail, People, Attachments and More. Each item is a
// raw button because its label sits under its icon; the selection haptic is
// this component's to fire, once per press.
import PropTypes from "prop-types";
import { Ellipsis, Mail, Paperclip, Users } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";

const ITEMS = [
  { id: "mail", label: "Mail", icon: Mail },
  { id: "people", label: "People", icon: Users },
  { id: "attachments", label: "Attachments", icon: Paperclip },
];

/** The one item shape, active or not, so the bar never jumps between views. */
function itemClass(active) {
  return cn(
    "mx-1 my-1 flex flex-1 flex-col items-center justify-center gap-1 rounded-pill py-2 text-xs motion-safe:transition-colors",
    active && "surface-secondary",
  );
}

/**
 * @param {{
 *   view: string,
 *   onPick?: (view: string) => void,
 *   onMore?: () => void,
 *   moreActive?: boolean,
 * }} props
 */
export default function PhoneNav({ view, onPick, onMore, moreActive = false }) {
  return (
    <div className="flex border-t border-secondary/20 surface-primary">
      {ITEMS.map(({ id, label, icon: Icon }) => {
        const active = view === id;
        return (
          <button
            key={id}
            type="button"
            aria-current={active ? "page" : undefined}
            onClick={() => {
              haptic("selection");
              onPick?.(id);
            }}
            className={itemClass(active)}
          >
            <Icon size={ICON_SIZE.md} aria-hidden="true" />
            {label}
          </button>
        );
      })}
      <button
        type="button"
        aria-current={moreActive ? "page" : undefined}
        onClick={() => {
          haptic("selection");
          onMore?.();
        }}
        className={itemClass(moreActive)}
      >
        <Ellipsis size={ICON_SIZE.md} aria-hidden="true" />
        More
      </button>
    </div>
  );
}

PhoneNav.propTypes = {
  view: PropTypes.string.isRequired,
  onPick: PropTypes.func,
  onMore: PropTypes.func,
  moreActive: PropTypes.bool,
};

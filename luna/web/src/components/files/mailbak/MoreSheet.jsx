// The phone's More sheet: the four views that do not fit the bottom bar.
import PropTypes from "prop-types";
import { CalendarDays, Ghost, HardDrive, Newspaper } from "lucide-react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import ListRow from "./ListRow.jsx";

const MORE_VIEWS = [
  { id: "subscriptions", label: "Subscriptions", icon: Newspaper },
  { id: "calendar", label: "Calendar", icon: CalendarDays },
  { id: "storage", label: "Storage", icon: HardDrive },
  { id: "left", label: "Left your folders", icon: Ghost },
];

/**
 * @param {{
 *   open: boolean,
 *   onClose?: () => void,
 *   onPick?: (view: string) => void,
 *   leftCount?: number,
 * }} props
 */
export default function MoreSheet({ open, onClose, onPick, leftCount = 0 }) {
  return (
    <ModalCard
      open={open}
      onClose={onClose}
      title="More"
      mobileFullscreen={false}
      openHaptic={false}
      overlayClassName={NESTED_OVERLAY_CLASS}
    >
      {({ close }) => (
        <Card surface="primary" padding={false}>
          <div className="flex flex-col gap-1 p-2">
            {MORE_VIEWS.map(({ id, label, icon: Icon }) => (
              <ListRow
                key={id}
                leading={<Icon size={ICON_SIZE.lg} aria-hidden="true" />}
                title={label}
                trailing={id === "left" && leftCount > 0 ? (
                  <Pill variant="muted">{leftCount.toLocaleString()}</Pill>
                ) : null}
                onClick={() => {
                  onPick?.(id);
                  close();
                }}
              />
            ))}
          </div>
        </Card>
      )}
    </ModalCard>
  );
}

MoreSheet.propTypes = {
  open: PropTypes.bool.isRequired,
  onClose: PropTypes.func,
  onPick: PropTypes.func,
  leftCount: PropTypes.number,
};

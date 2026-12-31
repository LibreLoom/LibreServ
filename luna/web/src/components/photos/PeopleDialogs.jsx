import PropTypes from "prop-types";
import { Power, Trash2, X } from "lucide-react";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const EMPTY_LIST = [];

/*** @param {unknown} drive */
function driveName(drive) {
  if (typeof drive === "string") return drive;
  if (drive && typeof drive === "object") {
    const record = /** @type {{ name?: string, label?: string, path?: string }} */ (drive);
    return record.name || record.label || record.path || "";
  }
  return "";
}

/*** @param {{ drives: Array<string|object> }} props */
function PendingDrivesLine({ drives }) {
  const names = (Array.isArray(drives) ? drives : []).map(driveName).filter(Boolean);
  if (names.length === 0) return null;
  return (
    <p className="mt-2 text-sm">
      Face data will be removed from{" "}
      {names.map((name, index) => (
        <span key={`${name}-${index}`}>
          {index > 0 ? (index === names.length - 1 ? " and " : ", ") : null}
          <InlinePill>{name}</InlinePill>
        </span>
      ))}{" "}
      when next connected and unlocked.
    </p>
  );
}

PendingDrivesLine.propTypes = {
  drives: PropTypes.arrayOf(PropTypes.oneOfType([PropTypes.string, PropTypes.object])),
};

/**
 * Admin confirmation for turning People in photos off. Existing faces and
 * names stay put; turning off only stops new scans.
 *
 * @param {{
 *   open: boolean,
 *   busy?: boolean,
 *   error?: string,
 *   pendingDrives?: Array<string|object>,
 *   onClose?: () => void,
 *   onConfirm?: () => void,
 * }} props
 */
export function TurnOffPeopleDialog({
  open,
  busy = false,
  error = "",
  pendingDrives = EMPTY_LIST,
  onClose,
  onConfirm,
}) {
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      onConfirm={onConfirm}
      icon={Power}
      title="Turn off people"
      message="Luna will stop finding people in new photos. People and names already in Photos stay there."
      variant="default"
      confirmLabel="Turn off"
      confirmIcon={Power}
      loading={busy}
      error={error}
      actions={({ close }) => (
        <>
          <Button
            type="button"
            variant="outline"
            surface="secondary"
            className="flex-1"
            disabled={busy}
            onClick={close}
          >
            <X size={ICON_SIZE.sm} aria-hidden="true" />
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            surface="secondary"
            className="flex-1"
            loading={busy}
            disabled={busy}
            onClick={() => onConfirm?.()}
          >
            <Power size={ICON_SIZE.sm} aria-hidden="true" />
            Turn off
          </Button>
        </>
      )}
    >
      {pendingDrives.length > 0 ? <PendingDrivesLine drives={pendingDrives} /> : null}
    </ConfirmModal>
  );
}

TurnOffPeopleDialog.propTypes = {
  open: PropTypes.bool.isRequired,
  busy: PropTypes.bool,
  error: PropTypes.string,
  pendingDrives: PropTypes.arrayOf(PropTypes.oneOfType([PropTypes.string, PropTypes.object])),
  onClose: PropTypes.func,
  onConfirm: PropTypes.func,
};

/**
 * Admin confirmation for deleting all face data. Photos stay untouched; any
 * offline, locked or read-only drives are named as pending.
 *
 * @param {{
 *   open: boolean,
 *   busy?: boolean,
 *   error?: string,
 *   pendingDrives?: Array<string|object>,
 *   onClose?: () => void,
 *   onConfirm?: () => void,
 * }} props
 */
export function DeleteFaceDataDialog({
  open,
  busy = false,
  error = "",
  pendingDrives = EMPTY_LIST,
  onClose,
  onConfirm,
}) {
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      onConfirm={onConfirm}
      icon={Trash2}
      title="Delete face data"
      message="This removes every face and name from every drive on this Luna. Photos stay as they are."
      variant="danger"
      confirmLabel="Delete face data"
      confirmIcon={Trash2}
      loading={busy}
      error={error}
      actions={({ close }) => (
        <>
          <Button
            type="button"
            variant="outline"
            surface="secondary"
            className="flex-1"
            disabled={busy}
            onClick={close}
          >
            <X size={ICON_SIZE.sm} aria-hidden="true" />
            Cancel
          </Button>
          <Button
            type="button"
            variant="danger"
            surface="secondary"
            className="flex-1"
            loading={busy}
            disabled={busy}
            onClick={() => onConfirm?.()}
          >
            <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
            Delete face data
          </Button>
        </>
      )}
    >
      {pendingDrives.length > 0 ? <PendingDrivesLine drives={pendingDrives} /> : null}
    </ConfirmModal>
  );
}

DeleteFaceDataDialog.propTypes = {
  open: PropTypes.bool.isRequired,
  busy: PropTypes.bool,
  error: PropTypes.string,
  pendingDrives: PropTypes.arrayOf(PropTypes.oneOfType([PropTypes.string, PropTypes.object])),
  onClose: PropTypes.func,
  onConfirm: PropTypes.func,
};

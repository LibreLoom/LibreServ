import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import ModalErrorNotice from "@libreloom/ui/components/common/ModalErrorNotice.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { Check, File as FileIcon, Upload, X } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import FileBrowser from "./FileBrowser.jsx";
import { usePickerLocations } from "./usePickerLocations.js";
import { apiErrorMessage } from "../../lib/api.js";
import { filesFromFileList } from "../../lib/collectUploadFiles.js";
import { fileAcceptMatches } from "../../lib/fileAccept.js";
import { formatBytes } from "../../lib/formatBytes.js";
import { pathBasename } from "../../lib/paths.js";
import { pathContains } from "../../lib/shareTree.js";

const NO_DRIVES = [];

/**
 * Pick one file already on Luna, or one from this device.
 *
 * The browser and file rows are the shared FileBrowser picker mode; the
 * location roots come from the same access code as FolderPickerModal. A
 * device pick is staged here and handed to the caller as the File object —
 * this picker never writes an upload into the cloud folder it is browsing.
 *
 * @param {{
 *   driveId: string,
 *   initialPath?: string,
 *   drives?: Array<{ id: string, label: string, state?: string, mounted?: boolean }>,
 *   title?: string,
 *   accept?: string,
 *   blockedLabel?: string,
 *   invalidMessage?: string,
 *   note?: string,
 *   confirmLabel?: string,
 *   onPick: (picked:
 *     { source: "luna", driveId: string, path: string, name: string }
 *     | { source: "device", file: File }) => Promise<void> | void,
 *   onClose: () => void,
 * }} props
 */
export default function FilePickerModal({
  driveId,
  initialPath = "",
  drives = NO_DRIVES,
  title = "Choose a file",
  accept = "",
  blockedLabel = "Not this kind",
  invalidMessage = "That file isn't the right kind of file. Choose another one.",
  note = null,
  confirmLabel = "Use file",
  onPick,
  onClose,
}) {
  const { rooted, roots, presentDrives, guestDrives, loading } = usePickerLocations({
    open: true,
    drives,
    writable: false,
  });
  const [rootIdx, setRootIdx] = useState(/** @type {number | null} */ (rooted ? null : 0));
  const [path, setPath] = useState(initialPath);
  const [selected, setSelected] = useState(/** @type {string | null} */ (null));
  const [staged, setStaged] = useState(/** @type {File | null} */ (null));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const deviceInputRef = useRef(/** @type {HTMLInputElement | null} */ (null));

  const guestDrive = guestDrives.find((drive) => drive.id === driveId);
  const guestLabel = guestDrive?.label || "This share";
  const rootList = rooted
    ? (roots || [])
    : [{ driveId, path: "", label: guestLabel }];
  const waiting = loading || (rooted && rootIdx == null);
  const root = rootList[rootIdx ?? 0] || null;

  // A signed-in picker starts inside the folder holding the open file when
  // that folder is inside one of this person's readable roots.
  useEffect(() => {
    if (!rooted || !roots) return;
    const idx = roots.findIndex((candidate) => (
      candidate.driveId === driveId
      && (candidate.path === "" || pathContains(candidate.path, initialPath))
    ));
    const next = idx >= 0 ? idx : 0;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- opening seeds the browsed location
    setRootIdx(next);
    setPath(idx >= 0 ? initialPath : (roots[next]?.path || ""));
    setSelected(null);
    setStaged(null);
    setError("");
  }, [rooted, roots, driveId, initialPath]);

  function chooseRoot(index) {
    const next = rootList[index];
    if (!next) return;
    setRootIdx(index);
    setPath(next.path);
    setSelected(null);
    setStaged(null);
    setError("");
  }

  function chooseCloudFile(fullPath) {
    setSelected(fullPath);
    setStaged(null);
    setError("");
  }

  function changeFolder(nextPath) {
    setPath(nextPath);
    setSelected(null);
    setStaged(null);
    setError("");
  }

  function takeDeviceFile(input) {
    const files = filesFromFileList(input.files);
    input.value = "";
    const file = files[0];
    if (!file) return;
    if (!fileAcceptMatches(accept, { name: file.name, type: file.type })) {
      haptic("error");
      setError(invalidMessage);
      return;
    }
    setStaged(file);
    setSelected(null);
    setError("");
  }

  async function handOver(close) {
    if (busy) return;
    let picked;
    if (selected) {
      picked = {
        source: "luna",
        driveId: root?.driveId || driveId,
        path: selected,
        name: pathBasename(selected),
      };
    } else if (staged) {
      picked = { source: "device", file: staged };
    } else {
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onPick(picked);
      close();
    } catch (err) {
      haptic("error");
      setError(apiErrorMessage(err, "Luna couldn't add that file. Try again."));
    } finally {
      setBusy(false);
    }
  }

  const browseDriveId = rooted ? (root?.driveId || "") : driveId;
  const driveLabel = rooted
    ? (presentDrives.find((drive) => drive.id === browseDriveId)?.label
      || root?.label || "Drive")
    : guestLabel;
  const startRootIdx = rooted && roots
    ? roots.findIndex((candidate) => (
      candidate.driveId === driveId
      && (candidate.path === "" || pathContains(candidate.path, initialPath))
    ))
    : -1;
  const rootOptions = rootList.map((candidate, index) => ({
    value: String(index),
    label: `${candidate.label}${index === startRootIdx ? " (current)" : ""}`,
  }));
  const pickBlockedReason = accept
    ? ({ entry }) => (fileAcceptMatches(accept, { name: entry.name }) ? null : blockedLabel)
    : null;

  return (
    <ModalCard
      open
      title={title}
      size="lg"
      onClose={onClose}
      overlayClassName={NESTED_OVERLAY_CLASS}
    >
      {({ close }) => (
        <>
          <ModalErrorNotice error={error} className="mb-3" />

          {rooted && rootList.length > 1 ? (
            <div className="mb-3">
              <label className="block text-primary text-xs mb-1.5 font-mono">
                Location
              </label>
              <Dropdown
                options={rootOptions}
                value={String(rootIdx ?? 0)}
                onChange={(value) => chooseRoot(Number(value))}
                fullWidth
                bg="primary"
              />
            </div>
          ) : null}

          {waiting ? (
            <p className="text-primary text-sm mb-3">Loading your folders…</p>
          ) : rootList.length === 0 ? (
            <p className="text-primary text-sm mb-3">
              You don't have anywhere to open files from yet. Ask an Admin to share a folder with you.
            </p>
          ) : root ? (
            <div className="max-h-[56vh] overflow-y-auto overscroll-contain">
              <FileBrowser
                driveId={browseDriveId}
                driveLabel={driveLabel}
                path={path}
                pathFloor={rooted ? root.path : ""}
                onPathChange={changeFolder}
                pickerMode="file"
                selectedPath={selected}
                onSelect={(ctx) => chooseCloudFile(ctx.fullPath)}
                multiSelect={false}
                pickBlockedReason={pickBlockedReason}
                enableDownload={false}
                enableUploadDrop={false}
                dense
                surface="primary"
              />
            </div>
          ) : null}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              surface="secondary"
              size="sm"
              disabled={busy}
              onClick={() => {
                setError("");
                deviceInputRef.current?.click();
              }}
            >
              <Upload size={ICON_SIZE.sm} aria-hidden="true" />
              Upload from this device
            </Button>
            <input
              ref={deviceInputRef}
              data-luna-picker-input="true"
              type="file"
              accept={accept || undefined}
              className="sr-only"
              tabIndex={-1}
              aria-label="Choose a file from this device"
              onChange={(event) => takeDeviceFile(event.currentTarget)}
            />
            {staged ? (
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <FileIcon size={ICON_SIZE.sm} aria-hidden="true" />
                <span className="truncate text-sm text-primary">{staged.name}</span>
                <span className="shrink-0 text-xs text-primary">{formatBytes(staged.size)}</span>
                <Button
                  variant="ghost"
                  surface="secondary"
                  size="iconSm"
                  disabled={busy}
                  tooltip="Remove"
                  aria-label={`Remove ${staged.name}`}
                  onClick={() => {
                    setStaged(null);
                    setError("");
                  }}
                >
                  <X size={ICON_SIZE.sm} aria-hidden="true" />
                </Button>
              </div>
            ) : null}
          </div>

          {note ? <p className="mt-3 text-sm text-primary">{note}</p> : null}

          <div className="mt-4 flex flex-wrap gap-3">
            <Button
              variant="primary"
              surface="secondary"
              loading={busy}
              disabled={busy || (!selected && !staged)}
              onClick={() => handOver(close)}
            >
              <Check size={ICON_SIZE.sm} aria-hidden="true" />
              {confirmLabel}
            </Button>
            <Button variant="outline" surface="secondary" disabled={busy} onClick={close}>
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Cancel
            </Button>
          </div>
        </>
      )}
    </ModalCard>
  );
}

FilePickerModal.propTypes = {
  driveId: PropTypes.string.isRequired,
  initialPath: PropTypes.string,
  drives: PropTypes.array,
  title: PropTypes.string,
  accept: PropTypes.string,
  blockedLabel: PropTypes.string,
  invalidMessage: PropTypes.string,
  note: PropTypes.string,
  confirmLabel: PropTypes.string,
  onPick: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
};

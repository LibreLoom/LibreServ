import { useEffect, useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ModalErrorNotice from "@libreloom/ui/components/common/ModalErrorNotice.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import { M3_TIME } from "@libreloom/ui/motion/index.js";
import { usePresence } from "@libreloom/ui/motion/usePresence.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { Check, Upload, X } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import FileBrowser from "./FileBrowser.jsx";
import PickerLocationControl from "./PickerLocationControl.jsx";
import { usePickerLocations } from "./usePickerLocations.js";
import { apiErrorMessage } from "../../lib/api.js";
import { filesFromFileList } from "../../lib/collectUploadFiles.js";
import { fileAcceptMatches } from "../../lib/fileAccept.js";
import { formatBytes } from "../../lib/formatBytes.js";
import { pathBasename } from "../../lib/paths.js";
import { pathContains } from "../../lib/shareTree.js";

const NO_DRIVES = [];

/**
 * Animate the chosen-file pill without shifting neighbours mid-animation:
 * the layout move lands in the very commit that toggles `show` (in flow on
 * enter, lifted out of flow at its last coordinates on exit), and only the
 * pill's own opacity glides afterwards. The same DOM node stays mounted across
 * the exit so the transition runs, and usePresence skips the exit timer when
 * motion is off.
 */
function PickerChoicePill({ show, children }) {
  const { present } = usePresence(show, { exit: M3_TIME.feedback });
  const boxRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const lastRect = useRef({ left: 0, top: 0, width: 0 });
  const lastChildren = useRef(children);
  if (show) lastChildren.current = children;

  useLayoutEffect(() => {
    if (show && boxRef.current) {
      const el = boxRef.current;
      lastRect.current = { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth };
    }
  }, [show, children]);

  if (!present) return null;

  const rect = lastRect.current;
  return (
    <div
      ref={boxRef}
      className={show
        ? "m-late min-w-0 max-w-full"
        : "m-late pointer-events-none absolute min-w-0 max-w-full opacity-0"}
      style={show ? undefined : { left: rect.left, top: rect.top, width: rect.width }}
      // useAnimatedHeight (inside ModalCard) pins the dialog height in one step
      // instead of starting an outer height glide while a descendant carries
      // this marker, so only this pill animates and nothing shifts mid-flight.
      data-height-animating=""
      inert={show ? undefined : true}
      aria-hidden={show ? undefined : true}
    >
      {lastChildren.current}
    </div>
  );
}

PickerChoicePill.propTypes = {
  show: PropTypes.bool.isRequired,
  children: PropTypes.node,
};

/**
 * Pick one file already on Luna, or one from this device.
 *
 * One card: FileBrowser's picker header holds location, Up and the path
 * trail; the rows scroll inside the list; the modal footer holds Upload from
 * this device, the staged file (when any), and the action buttons.
 *
 * @param {{
 *   driveId: string,
 *   initialPath?: string,
 *   drives?: Array<{ id: string, label: string, state?: string, mounted?: boolean }>,
 *   title?: string,
 *   accept?: string,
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

  const rootOptions = rootList.map((candidate, index) => ({
    value: String(index),
    label: candidate.label,
  }));

  function chooseLocation(value) {
    if (!rooted) return;
    const index = Number(value);
    const next = rootList[index];
    if (!next) return;
    setRootIdx(index);
    setPath(next.path);
    setSelected(null);
    setStaged(null);
    setError("");
  }

  function chooseCloudFile(fullPath) {
    setSelected((prev) => (prev === fullPath ? null : fullPath));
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
  const selectedName = selected ? pathBasename(selected) : null;
  const pickFilter = accept
    ? (entry) => entry.kind === "dir" || fileAcceptMatches(accept, { name: entry.name })
    : null;

  const footer = ({ close }) => (
    <div className="space-y-4 border-t border-primary/15 pt-4">
      {note ? <p className="text-sm text-primary">{note}</p> : null}
      <div className="relative flex flex-wrap items-center gap-3">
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
        <PickerChoicePill show={Boolean(staged || selectedName)}>
          {staged ? (
            <Pill variant="default" className="max-w-full">
              <InlinePill className="truncate">{staged.name}</InlinePill>
              <span className="text-xs text-primary">{formatBytes(staged.size)}</span>
              <button
                type="button"
                disabled={busy}
                aria-label={`Remove ${staged.name}`}
                className="ml-0.5 rounded-pill p-0.5 text-primary hover:bg-primary/10"
                onClick={() => {
                  setStaged(null);
                  setError("");
                }}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </Pill>
          ) : selectedName ? (
            <Pill variant="default" className="max-w-full">
              <InlinePill className="truncate">{selectedName}</InlinePill>
              <button
                type="button"
                disabled={busy}
                aria-label={`Remove ${selectedName}`}
                className="ml-0.5 rounded-pill p-0.5 text-primary hover:bg-primary/10"
                onClick={() => {
                  setSelected(null);
                  setError("");
                }}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </Pill>
          ) : null}
        </PickerChoicePill>
      </div>

      <div className="flex flex-wrap items-center gap-3">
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
    </div>
  );

  return (
    <ModalCard
      open
      title={title}
      size="lg"
      onClose={onClose}
      footer={footer}
      overlayClassName={NESTED_OVERLAY_CLASS}
    >
      <div className="space-y-3">
        <ModalErrorNotice error={error} />

        {waiting ? (
          <p className="text-primary text-sm">Loading your folders…</p>
        ) : rootList.length === 0 ? (
          <p className="text-primary text-sm">
            You don't have anywhere to open files from yet. Ask an Admin to share a folder with you.
          </p>
        ) : root ? (
          <FileBrowser
            driveId={browseDriveId}
            driveLabel={driveLabel}
            path={path}
            pathFloor={rooted ? root.path : ""}
            onPathChange={changeFolder}
            pickerMode="file"
            selectedPath={selected}
            onSelect={(ctx) => chooseCloudFile(ctx.fullPath)}
            pickFilter={pickFilter}
            locationControl={rootOptions.length > 1
              ? <PickerLocationControl options={rootOptions} value={String(rootIdx ?? 0)} onChange={chooseLocation} />
              : null}
            listViewportClassName="max-h-[52vh] overflow-y-auto overscroll-contain"
            multiSelect={false}
            enableDownload={false}
            enableUploadDrop={false}
            dense
            surface="primary"
          />
        ) : null}
      </div>
    </ModalCard>
  );
}

FilePickerModal.propTypes = {
  driveId: PropTypes.string.isRequired,
  initialPath: PropTypes.string,
  drives: PropTypes.array,
  title: PropTypes.string,
  accept: PropTypes.string,
  invalidMessage: PropTypes.string,
  note: PropTypes.string,
  confirmLabel: PropTypes.string,
  onPick: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
};

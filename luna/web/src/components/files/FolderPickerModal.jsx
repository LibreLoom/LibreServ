import { useCallback, useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import { useQueryClient } from "@tanstack/react-query";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ModalErrorNotice from "@libreloom/ui/components/common/ModalErrorNotice.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import FileBrowser from "./FileBrowser.jsx";
import CreateNameModal from "./CreateNameModal.jsx";
import NewItemMenu from "./NewItemMenu.jsx";
import PickerLocationControl from "./PickerLocationControl.jsx";
import { usePickerLocations } from "./usePickerLocations.js";
import { apiErrorMessage } from "../../lib/api.js";
import { fileListKey, useFileSource } from "../../lib/fileSource.jsx";
import { parseCreateName } from "../../lib/createName.js";
import { isTrashPath, joinPath } from "../../lib/paths.js";
import { CAP } from "../../lib/access.js";
import { capsOnPath, pathContains, pathKey } from "../../lib/shareTree.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { Check, X } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const EMPTY_LIST = [];
const FOLDERS_ONLY = (entry) => entry.kind === "dir";
const UPLOAD_ONLY = (
  <p className="text-secondary text-sm">You can add files here, but you can't open this folder.</p>
);

/**
 * Pick a destination folder on a drive.
 *
 * Reuses FileBrowser's picker header for location, breadcrumbs, Up and New
 * folder, with one scrollable row list and a fixed modal footer.
 */
export default function FolderPickerModal({
  title = "Choose a folder",
  drives,
  initialDriveId,
  initialPath = "",
  confirmLabel = "Use this folder",
  onConfirm,
  onClose,
  open = true,
  busy = false,
  error = null,
  movingPaths = EMPTY_LIST,
  overlayClassName = "",
}) {
  const queryClient = useQueryClient();
  const source = useFileSource();
  const { addToast } = useToast();
  const {
    rooted,
    isAdmin,
    accessRows,
    presentDrives: memberDrives,
    guestDrives: activeDrives,
    roots,
  } = usePickerLocations({ open, drives, writable: true });

  const [rootIdx, setRootIdx] = useState(0);
  const root = rooted ? (roots?.[rootIdx] || roots?.[0] || null) : null;
  const [driveId, setDriveId] = useState(initialDriveId);
  const [path, setPath] = useState(initialPath);
  const [picked, setPicked] = useState(initialPath);
  const [creating, setCreating] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createError, setCreateError] = useState(/** @type {string|null} */ (null));
  const [createBusy, setCreateBusy] = useState(false);

  const locationOptions = useMemo(() => (
    rooted
      ? (roots || EMPTY_LIST).map((candidate, index) => ({
        value: String(index),
        label: candidate.label,
      }))
      : activeDrives.map((candidate) => ({
        value: candidate.id,
        label: candidate.label,
      }))
  ), [rooted, roots, activeDrives]);

  const locationValue = rooted ? String(rootIdx) : driveId;
  const browseDriveId = rooted ? (root?.driveId || "") : driveId;
  const drive = rooted
    ? (memberDrives.find((d) => d.id === browseDriveId) || null)
    : (activeDrives.find((d) => d.id === browseDriveId) || activeDrives[0] || drives?.[0]);

  const moved = useMemo(() => new Set(movingPaths.map(pathKey)), [movingPaths]);
  const isInsideMoved = useCallback((candidatePath) => {
    if (browseDriveId !== initialDriveId || moved.size === 0) return false;
    let current = pathKey(candidatePath);
    while (current) {
      if (moved.has(current)) return true;
      current = current.slice(0, Math.max(0, current.lastIndexOf("/")));
    }
    return moved.has("");
  }, [browseDriveId, initialDriveId, moved]);
  const pickFolder = useCallback((ctx) => {
    setPicked((prev) => (prev === ctx.fullPath ? path : ctx.fullPath));
  }, [path]);

  const capsAt = (p) => (isAdmin
    ? CAP.VIEW | CAP.UPLOAD | CAP.EDIT | CAP.SHARE
    : capsOnPath(accessRows, browseDriveId, p));
  const canWriteAt = (p) => (capsAt(p) & (CAP.UPLOAD | CAP.EDIT)) !== 0;

  useEffect(() => {
    if (!open) return;
    if (rooted) {
      if (!roots) return;
      const idx = roots.findIndex((r) => (
        r.driveId === initialDriveId
        && (r.path === "" || pathContains(r.path, initialPath))
      ));
      const next = roots[idx >= 0 ? idx : 0];
      // eslint-disable-next-line react-hooks/set-state-in-effect -- open resets the selected root
      setRootIdx(idx >= 0 ? idx : 0);
      const seed = idx >= 0 ? initialPath : (next?.path || "");
      setPath(seed);
      setPicked(seed);
      setCreating(false);
      setCreateError(null);
      return;
    }
    const nextId = activeDrives.some((d) => d.id === initialDriveId)
      ? initialDriveId
      : (activeDrives[0]?.id || initialDriveId);
    setDriveId(nextId);
    const keepPath = nextId === initialDriveId;
    setPath(keepPath ? initialPath : "");
    setPicked(keepPath ? initialPath : "");
    setCreating(false);
    setCreateError(null);
  }, [open, initialDriveId, initialPath, activeDrives, rooted, roots]);

  function changeLocation(value) {
    if (rooted) {
      const index = Number(value);
      const next = roots?.[index];
      if (!next) return;
      setRootIdx(index);
      setPath(next.path);
      setPicked(next.path);
      return;
    }
    setDriveId(value);
    setPath("");
    setPicked("");
  }

  async function submitCreateFolder() {
    const parsed = parseCreateName(createName);
    if (parsed.error) {
      setCreateError(parsed.error);
      throw new Error(parsed.error);
    }
    if (!drive) {
      setCreateError("Choose a drive first.");
      throw new Error("no drive");
    }
    setCreateBusy(true);
    setCreateError(null);
    try {
      const fullPath = joinPath(path, parsed.name);
      await source.mkdir(drive.id, fullPath);
      await queryClient.invalidateQueries({ queryKey: fileListKey(source, drive.id, path) });
      addToast({ type: "success", message: "Folder created." });
    } catch (err) {
      haptic("error");
      setCreateError(apiErrorMessage(err, "Couldn't create that folder. Try again."));
      throw err;
    } finally {
      setCreateBusy(false);
    }
  }

  const openCreateFolder = useCallback(() => {
    setCreateError(null);
    setCreateName("");
    setCreating(true);
  }, []);
  const canCreateFolder = !isTrashPath(path) && (!rooted || canWriteAt(path));
  const folderActions = useMemo(() => canCreateFolder
    ? <NewItemMenu ids={["folder"]} onPick={openCreateFolder} surface="primary" />
    : null, [canCreateFolder, openCreateFolder]);

  const loadingRoots = rooted && roots === null;
  const noRoots = rooted && roots?.length === 0;
  const canSubmit = Boolean(drive) && !loadingRoots && !noRoots
    && !isTrashPath(picked) && !isInsideMoved(picked)
    && (!rooted || canWriteAt(picked));
  const destinationLabel = drive
    ? `${drive.label}${picked ? ` / ${picked}` : ""}`
    : "";

  const footer = ({ close }) => (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-primary/15 pt-4">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-primary">
        {isInsideMoved(picked) ? (
          <span>You can't move something into itself. Choose another folder.</span>
        ) : destinationLabel ? (
          <>
            <span>Destination</span>
            <InlinePill className="block max-w-[26rem] truncate">{destinationLabel}</InlinePill>
          </>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          surface="secondary"
          loading={busy}
          disabled={!canSubmit}
          onClick={() => onConfirm({ driveId: drive.id, path: picked }, close)}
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
      open={open}
      title={title}
      size="lg"
      onClose={onClose}
      footer={footer}
      overlayClassName={overlayClassName}
    >
      <div className="space-y-3">
        <ModalErrorNotice error={error} />

        {loadingRoots ? (
          <p className="text-primary text-sm">Loading your folders…</p>
        ) : noRoots ? (
          <p className="text-primary text-sm">
            You don't have anywhere to put files yet. Ask an Admin to share a folder with you.
          </p>
        ) : drive && (!rooted || root) ? (
          <FileBrowser
            driveId={drive.id}
            driveLabel={drive.label}
            path={path}
            pathFloor={rooted ? (root?.path || "") : ""}
            forbiddenState={rooted ? UPLOAD_ONLY : null}
            onPathChange={setPath}
            pickerMode="folder"
            selectedPath={picked}
            onSelect={pickFolder}
            pickFilter={FOLDERS_ONLY}
            isPickBlocked={movingPaths.length > 0 ? isInsideMoved : undefined}
            locationControl={locationOptions.length > 1
              ? <PickerLocationControl options={locationOptions} value={locationValue} onChange={changeLocation} />
              : null}
            listViewportClassName="max-h-[52vh] overflow-y-auto overscroll-contain"
            multiSelect={false}
            enableDownload={false}
            enableUploadDrop={false}
            dense
            surface="primary"
            folderActions={folderActions}
          />
        ) : rooted && roots?.length === 0 ? null : (
          <p className="text-primary text-sm">No drives are available. Make sure a drive is plugged in. If it is, unplug it and plug it back in.</p>
        )}

        <CreateNameModal
          open={creating}
          title="New folder"
          label="Name for this folder"
          placeholder="e.g. Holiday photos"
          hint="Luna will put it in the folder you are in now."
          value={createName}
          onChange={setCreateName}
          confirmLabel="Create folder"
          busy={createBusy}
          error={createError}
          onSubmit={submitCreateFolder}
          onClose={() => {
            setCreateError(null);
            setCreating(false);
          }}
        />
      </div>
    </ModalCard>
  );
}

FolderPickerModal.propTypes = {
  title: PropTypes.string,
  drives: PropTypes.arrayOf(PropTypes.shape({
    id: PropTypes.string.isRequired,
    label: PropTypes.string.isRequired,
  })).isRequired,
  initialDriveId: PropTypes.string.isRequired,
  initialPath: PropTypes.string,
  confirmLabel: PropTypes.string,
  onConfirm: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
  open: PropTypes.bool,
  busy: PropTypes.bool,
  error: PropTypes.string,
  movingPaths: PropTypes.arrayOf(PropTypes.string),
  overlayClassName: PropTypes.string,
};

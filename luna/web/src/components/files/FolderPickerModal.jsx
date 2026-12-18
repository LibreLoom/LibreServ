import { useCallback, useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import ModalErrorNotice from "@libreloom/ui/components/common/ModalErrorNotice.jsx";
import FileBrowser from "./FileBrowser.jsx";
import CreateNameModal from "./CreateNameModal.jsx";
import NewItemMenu from "./NewItemMenu.jsx";
import { apiErrorMessage, getDrives, getJson } from "../../lib/api.js";
import { fileListKey, useFileSource } from "../../lib/fileSource.jsx";
import { parseCreateName } from "../../lib/createName.js";
import { isTrashPath, joinPath } from "../../lib/paths.js";
import { isPresentDrive, isWritableDrive } from "../../lib/drives.js";
import { CAP } from "../../lib/access.js";
import { capsOnPath, memberWritableRoots, pathContains, pathKey } from "../../lib/shareTree.js";
import { useOptionalAuth } from "../../context/AuthContext.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { Check, X } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const EMPTY_LIST = [];
const UPLOAD_ONLY = (
  <p className="text-secondary text-sm">You can add files here, but you can't open this folder.</p>
);

/**
 * Pick a destination folder on a drive — replaces typed path fields.
 *
 * @param {{
 *   title?: string,
 *   drives: Array<{ id: string, label: string, state?: string }>,
 *   initialDriveId: string,
 *   initialPath?: string,
 *   confirmLabel?: string,
 *   onConfirm: (dest: { driveId: string, path: string }, close: () => void) => void,
 *   onClose: () => void,
 *   open?: boolean,
 *   busy?: boolean,
 *   error?: string | null,
 *   movingPaths?: string[],
 *   overlayClassName?: string,
 * }} props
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
  const activeDrives = useMemo(() => {
    return (drives || []).filter((d) => (
      d.state !== "missing"
      && d.state !== "ejected"
      && d.state !== "failed"
      && d.state !== "readonly"
    ));
  }, [drives]);

  // Signed-in people pick from writable roots — every shared folder they
  // can put files in (for Admins, each drive's top level).
  // Guests keep whole drives (the caller already scoped `drives`).
  const user = useOptionalAuth()?.user;
  const rooted = Boolean(user);
  const isAdmin = user?.role === "admin";
  const access = useQuery({
    queryKey: ["my-access"],
    queryFn: ({ signal }) => getJson("/api/v1/me/access", { signal }),
    enabled: open && rooted && !isAdmin,
  });
  // Destinations live on every present drive — not just the subset
  // the caller passed.
  const drivesQuery = useQuery({
    queryKey: ["drives"],
    queryFn: getDrives,
    enabled: open && rooted,
  });
  const memberDrives = useMemo(() => (
    rooted
      ? (drivesQuery.data || []).filter(isPresentDrive)
      : []
  ), [rooted, drivesQuery.data]);
  const roots = useMemo(() => {
    if (!rooted || !(isAdmin ? drivesQuery.data : access.data)) return null;
    if (!isAdmin) {
      const labelById = new Map(memberDrives.map((drive) => [drive.id, drive.label]));
      return memberWritableRoots(access.data, (id) => labelById.has(id), (id) => labelById.get(id) || id);
    }
    return memberDrives
      .filter((d) => isWritableDrive(d))
      .map((d) => ({ driveId: d.id, path: "", label: d.label }));
  }, [rooted, isAdmin, access.data, drivesQuery.data, memberDrives]);
  const [rootIdx, setRootIdx] = useState(0);
  const root = rooted ? (roots?.[rootIdx] || roots?.[0] || null) : null;
  const rootOptions = useMemo(() => (roots || EMPTY_LIST).map((candidate, index) => ({
    value: String(index),
    label: `${candidate.label}${candidate.driveId === initialDriveId && candidate.path === initialPath ? " (current)" : ""}`,
  })), [roots, initialDriveId, initialPath]);
  const driveOptions = useMemo(() => activeDrives.map((candidate) => ({
    value: candidate.id,
    label: `${candidate.label}${candidate.id === initialDriveId ? " (current)" : ""}`,
  })), [activeDrives, initialDriveId]);

  const [driveId, setDriveId] = useState(initialDriveId);
  const [path, setPath] = useState(initialPath);
  const [picked, setPicked] = useState(initialPath);
  const [creating, setCreating] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createError, setCreateError] = useState(/** @type {string|null} */ (null));
  const [createBusy, setCreateBusy] = useState(false);
  const browseDriveId = rooted ? (root?.driveId || "") : driveId;
  const drive = rooted
    ? (memberDrives.find((d) => d.id === browseDriveId) || null)
    : (activeDrives.find((d) => d.id === browseDriveId) || activeDrives[0] || drives[0]);

  // Moving a folder into itself can't work: nothing at or below the items
  // being moved (on their own drive) is offered as a destination.
  const moved = useMemo(() => new Set(movingPaths.map(pathKey)), [movingPaths]);
  const isInsideMoved = useCallback((path) => {
    if (browseDriveId !== initialDriveId || moved.size === 0) return false;
    let candidate = pathKey(path);
    while (candidate) {
      if (moved.has(candidate)) return true;
      candidate = candidate.slice(0, Math.max(0, candidate.lastIndexOf("/")));
    }
    return moved.has("");
  }, [browseDriveId, initialDriveId, moved]);
  const pickFolder = useCallback((ctx) => setPicked(ctx.fullPath), []);

  /** Capability bits for `p` on the browsed drive (member mode only). */
  const capsAt = (p) => (isAdmin
    ? CAP.VIEW | CAP.UPLOAD | CAP.EDIT | CAP.SHARE
    : capsOnPath(access.data, browseDriveId, p));
  const canWriteAt = (p) => (capsAt(p) & (CAP.UPLOAD | CAP.EDIT)) !== 0;

  useEffect(() => {
    if (!open) return;
    if (rooted) {
      // Seed on the writable root containing the initial path, or the
      // first root. An unwritable origin folder is never a
      // destination, so nothing below it is pre-picked.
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

  return (
    <ModalCard
      open={open}
      title={title}
      size="lg"
      onClose={onClose}
      overlayClassName={overlayClassName}
    >
      {({ close }) => (
        <>
          <ModalErrorNotice error={error} className="mb-3" />
          {rooted ? (
            roots === null ? (
              <p className="text-primary text-sm mb-3">Loading your folders…</p>
            ) : roots.length === 0 ? (
              <p className="text-primary text-sm mb-3">
                You don't have anywhere to put files yet. Ask an Admin to share a folder with you.
              </p>
            ) : roots.length > 1 ? (
              <div className="mb-3">
                <label className="block text-primary text-xs mb-1.5 font-mono">
                  Destination
                </label>
                <Dropdown
                  options={rootOptions}
                  value={String(root === roots[rootIdx] ? rootIdx : 0)}
                  onChange={(v) => {
                    const next = roots[Number(v)];
                    if (!next) return;
                    setRootIdx(Number(v));
                    setPath(next.path);
                    setPicked(next.path);
                  }}
                  fullWidth
                  bg="primary"
                />
              </div>
            ) : null
          ) : activeDrives.length > 1 && (
            <div className="mb-3">
              <label className="block text-primary text-xs mb-1.5 font-mono">
                Destination drive
              </label>
              <Dropdown
                options={driveOptions}
                value={driveId}
                onChange={(id) => {
                  setDriveId(id);
                  setPath("");
                  setPicked("");
                }}
                fullWidth
                bg="primary"
              />
            </div>
          )}

          {drive && (!rooted || root) ? (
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
              multiSelect={false}
              enableDownload={false}
              enableUploadDrop={false}
              dense
              surface="primary"
              isPickBlocked={movingPaths.length > 0 ? isInsideMoved : undefined}
              folderActions={folderActions}
            />
          ) : rooted && roots && roots.length === 0 ? null : (
            <p className="text-primary text-sm">No drives are available. Make sure a drive is plugged in. If it is, unplug it and plug it back in.</p>
          )}

          {isInsideMoved(path) ? (
            <p className="mt-3 text-primary text-sm" data-slot="move-into-itself">
              You can't move something into itself. Choose another folder.
            </p>
          ) : null}

          <div className="mt-4 flex flex-wrap gap-3">
            <Button
              variant="primary"
              surface="secondary"
              loading={busy}
              disabled={!drive || isTrashPath(picked) || isInsideMoved(picked)
                || (rooted && (!root || !canWriteAt(picked)))}
              onClick={() => onConfirm({ driveId: drive.id, path: picked }, close)}
            >
              <Check size={ICON_SIZE.sm} aria-hidden="true" />
              {confirmLabel}
            </Button>
            <Button variant="outline" surface="secondary" onClick={close}>
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Cancel
            </Button>
          </div>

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
        </>
      )}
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

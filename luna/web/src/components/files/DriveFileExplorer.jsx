import { memo, Suspense, useCallback, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Check, Copy, Download, FolderInput, HardDrive, Lock, Pencil, RotateCcw, Shield, Trash2, X } from "lucide-react";
import Share from "@libreloom/ui/components/common/ShareIcon.jsx";
import PropTypes from "prop-types";
import FileBrowser from "./FileBrowser.jsx";
import { BackupRowActions, VersionsModal } from "./backupsView.jsx";
import { backupSegmentLabel, backupSource } from "./backupsSource.js";
import NewItemMenu from "./NewItemMenu.jsx";
import lazyWithPreload from "../../lib/lazyWithPreload.js";
import useCanProtect from "../../hooks/useCanProtect.js";
import useDriveMove from "../../hooks/useDriveMove.js";
import useStrandedErrorToast from "../../hooks/useStrandedErrorToast.js";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import RowActionMenu, { RowActionSheet } from "@libreloom/ui/components/ui/RowActionMenu.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import IconActions from "@libreloom/ui/components/ui/IconActions.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import ModalErrorNotice from "@libreloom/ui/components/common/ModalErrorNotice.jsx";
import HoldsPrivateNotice from "./HoldsPrivateNotice.jsx";
import { holdsPrivateOf } from "../../lib/holdsPrivate.js";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import ShakeTarget from "@libreloom/ui/components/ui/ShakeTarget.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import {
  apiErrorMessage,
  getDrives,
  getJson,
  postJson,
} from "../../lib/api.js";
import { FileSourceProvider, fileListKey, fileSourceScope, useFileSource } from "../../lib/fileSource.jsx";
import { useIsSmUp } from "./fileRowUtils.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { useToneColor } from "@libreloom/ui/lib/iconImage.js";
import {
  CAP,
  capsOnPath,
  hasCapOnDrive,
  memberFileHref,
  memberPathFloor,
} from "../../lib/shareTree.js";
import { CAP_MANAGE, canSeeLinks, capsBits } from "../../lib/access.js";
import { isPresentDrive, isWritableDrive } from "../../lib/drives.js";
import { useFileOps } from "../../context/FileOpsContext.jsx";
import { parseCreateName } from "../../lib/createName.js";
import { recordCreateUse } from "../../lib/createUsage.js";
import { renameExtensionWarning } from "../../lib/renameExtension.js";
import { isLightboxMedia, openableKind } from "../../lib/fileKinds.js";
import {
  fileHref as defaultFileHref,
  folderHref as defaultFolderHref,
  BACKUPS_PATH,
  isBackupsPath,
  isTrashPath,
  joinPath,
  parentPath,
  pathBasename,
  trashDisplayName,
  TRASH_PATH,
} from "../../lib/paths.js";

/**
 * FileBrowser is the listing. Its props are kept referentially stable below so
 * this memo holds across every re-render that does not change the listing
 * (viewer, dialogs, protect sheet, file task card): a new `path`, access data,
 * or one of the memoized chrome pieces is what actually changes it.
 */
const MemoFileBrowser = memo(FileBrowser);

/** Shared empty list so a closed viewer keeps the same prop identity. */
const NO_MEDIA_ITEMS = [];
/** Shared empty list for a closed folder picker. */
const EMPTY_PATHS = [];
/** Shared no-op for a closed overlay's handlers. */
const noop = () => {};

// Heavy overlays, sheets, and editors stay out of the initial folder bundle.
// Each mounts once it is first opened so ModalCard and fullscreen close
// animations still play smoothly.
const FileViewer = lazyWithPreload(() => import("./FileViewer.jsx"));
const FolderPickerModal = lazyWithPreload(() => import("./FolderPickerModal.jsx"));
const CreateNameModal = lazyWithPreload(() => import("./CreateNameModal.jsx"));
const ShareSheet = lazyWithPreload(() => import("../share/ShareSheet.jsx"));
const ProtectSheet = lazyWithPreload(() => import("./ProtectSheet.jsx"));
const UploadFilesPanel = lazyWithPreload(() => import("./UploadFilesPanel.jsx"));

const sheetFallback = (
  <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center">
    <Spinner decorative />
  </div>
);
const nestedSheetFallback = (
  <div className={`pointer-events-none fixed inset-0 ${NESTED_OVERLAY_CLASS} grid place-items-center`}>
    <Spinner decorative />
  </div>
);

/**
 * Full file explorer used by the Files page.
 * Same core, same actions; page adds URL sync via linkNavigation.
 *
 * @param {{
 *   driveId: string,
 *   driveLabel: string,
 *   drives?: any[],
 *   path?: string,
 *   onPathChange?: (next: string) => void,
 *   selectPath?: string | null,
 *   onSelectPathApplied?: () => void,
 *   linkNavigation?: boolean,
 *   folderHref?: (driveId: string, folderPath: string) => string,
 *   fileHref?: (driveId: string, filePath: string) => string,
 *   isAdmin?: boolean,
 *   showTrashLink?: boolean,
 *   dense?: boolean,
 *   headerExtra?: import("react").ReactNode,
 *   viewerPath?: string | null,
 *   onViewerPathChange?: (next: string | null) => void,
 *   initialMessageId?: number | null,
 *   emptyTitle?: string,
 * }} props
 */
export default function DriveFileExplorer({
  driveId,
  driveLabel,
  drives: propDrives,
  path: controlledPath,
  onPathChange,
  selectPath = null,
  onSelectPathApplied,
  linkNavigation = false,
  folderHref = defaultFolderHref,
  fileHref = defaultFileHref,
  isAdmin = false,
  showTrashLink = true,
  dense = false,
  headerExtra = null,
  viewerPath: controlledViewerPath,
  onViewerPathChange,
  initialMessageId = null,
}) {
  const source = useFileSource();
  // Link guests run this same explorer over /s/{token} — the source carries
  // the link's caps; drive-only surfaces (share, protect, copy, trash, jobs,
  // cross-drive pickers) hide, everything else is identical.
  const guest = source.guest === true;
  const guestCaps = source.capsBits || 0;
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const fileOps = useFileOps();
  // Private items belong to a signed-in person; link guests never make them.
  const allowPrivate = !guest;
  const [innerPath, setInnerPath] = useState("");
  const path = controlledPath !== undefined ? controlledPath : innerPath;

  const [actionError, setActionErrorText] = useState(/** @type {string|null} */ (null));
  // A delete refused because private items sit inside has its own wording.
  const [actionHold, setActionHold] = useState(/** @type {ReturnType<typeof holdsPrivateOf>} */ (null));
  const setActionError = (/** @type {string|null} */ text) => {
    setActionErrorText(text);
    setActionHold(null);
  };
  // Only create/rename/restore failures (and create's local parse check) may
  // shake a name field; other action errors stay on the page/toast surface.
  const [nameError, setNameErrorText] = useState(/** @type {string|null} */ (null));
  const setNameError = (/** @type {string|null} */ text) => {
    setNameErrorText(text);
    setActionError(text);
  };
  const [deletePaths, setDeletePaths] = useState(/** @type {string[]|null} */ (null));
  const [renameTarget, setRenameTarget] = useState(/** @type {{ fullPath: string, name: string, isDir: boolean }|null} */ (null));
  const [renameValue, setRenameValue] = useState("");
  const [renameWarning, setRenameWarning] = useState(/** @type {ReturnType<typeof renameExtensionWarning>} */ (null));
  const [transfer, setTransfer] = useState(/** @type {null|{ kind: "copy"|"move", paths: string[], label?: string }} */ (null));
  const [broadenRetry, setBroadenRetry] = useState(/** @type {null|{ retry: () => Promise<unknown> }} */ (null));
  const [innerViewerPath, setInnerViewerPath] = useState(/** @type {string|null} */ (null));
  const viewerPath = controlledViewerPath !== undefined ? controlledViewerPath : innerViewerPath;

  function setViewerPath(next) {
    if (controlledViewerPath === undefined) setInnerViewerPath(next);
    onViewerPathChange?.(next);
  }
  const [accessTarget, setAccessTarget] = useState(/** @type {null|{ path: string }} */ (null));
  const [protectTarget, setProtectTarget] = useState(/** @type {null|{ path: string }} */ (null));
  const [createKind, setCreateKind] = useState(/** @type {import("../../lib/createKinds.js").CreateKind|null} */ (null));
  const [createName, setCreateName] = useState("");
  const [viewerMounted, setViewerMounted] = useState(false);
  const [folderPickerMounted, setFolderPickerMounted] = useState(false);
  const [createModalMounted, setCreateModalMounted] = useState(false);
  const [renameModalMounted, setRenameModalMounted] = useState(false);
  const [shareSheetMounted, setShareSheetMounted] = useState(false);
  const [protectSheetMounted, setProtectSheetMounted] = useState(false);
  if (viewerPath != null && !viewerMounted) setViewerMounted(true);
  if (transfer != null && !folderPickerMounted) setFolderPickerMounted(true);
  if (createKind != null && !createModalMounted) setCreateModalMounted(true);
  if (renameTarget != null && !renameModalMounted) setRenameModalMounted(true);
  if (accessTarget != null && !shareSheetMounted) setShareSheetMounted(true);
  if (protectTarget != null && !protectSheetMounted) setProtectSheetMounted(true);
  const isSmUp = useIsSmUp();
  const selectedRef = useRef(/** @type {string[]} */ ([]));
  const [restoreTarget, setRestoreTarget] = useState(/** @type {null|{ fullPath: string, displayName: string, originalPath: string, isDir?: boolean }} */ (null));
  const [restoreName, setRestoreName] = useState("");
  const restoreCloseRef = useRef(/** @type {null|(() => void)} */ (null));
  const [restoreWarning, setRestoreWarning] = useState(/** @type {ReturnType<typeof renameExtensionWarning>} */ (null));
  const [purgeTarget, setPurgeTarget] = useState(/** @type {null|{ paths: string[], label: string }} */ (null));
  const [emptyTrashOpen, setEmptyTrashOpen] = useState(false);
  const backupsList = useQuery({
    queryKey: ["drive-backups", driveId],
    queryFn: ({ signal }) => getJson(`/api/v1/drives/${driveId}/backups`, { signal }),
    enabled: !guest && !!driveId,
  });
  const backupsAvailable = Array.isArray(backupsList.data) && backupsList.data.length > 0;
  // Backups browse like Trash: a virtual folder in the same path, listed through its own source.
  const inBackups = !guest && isBackupsPath(path);
  const bSource = useMemo(() => backupSource(driveId), [driveId]);
  const [versionsFile, setVersionsFile] = useState(/** @type {null|{ backup: object, rel: string, name: string }} */ (null));
  const drivesQuery = useQuery({ queryKey: ["drives"], queryFn: getDrives, enabled: !guest });
  const availableDrives = useMemo(() => {
    const data = guest ? (propDrives || []) : (drivesQuery.data || propDrives || []);
    return data.filter(isPresentDrive);
  }, [guest, propDrives, drivesQuery.data]);
  // Once lunad reports the drive as unplugged, a 403 from an in-flight request
  // is a gone drive, not a permission wall (lunad checks permissions first).
  const driveGone = useMemo(() => {
    const rows = guest ? (propDrives || []) : (drivesQuery.data || propDrives || []);
    const drive = rows.find((d) => d.id === driveId);
    return Boolean(drive && (drive.state === "missing" || drive.state === "ejected"));
  }, [guest, propDrives, drivesQuery.data, driveId]);
  const writableDrives = useMemo(() => availableDrives.filter(isWritableDrive), [availableDrives]);

  const access = useQuery({
    queryKey: ["my-access"],
    queryFn: ({ signal }) => getJson("/api/v1/me/access", { signal }),
    enabled: !guest && !isAdmin,
  });
  const protectAvailable = useCanProtect(!guest);
  // Read on a folder is enough to back it up; a whole drive needs Admin.
  const showProtect = !guest && protectAvailable;
  // Trash browses like a normal folder — same chrome, same actions. The
  // only affordances that stay off are the ones that would put NEW things
  // inside it (upload, create): items reach trash by being deleted.
  const inTrash = !guest && isTrashPath(path);
  /** Capability bits for `p`: the union of the member's grants. */
  const capsForPath = (p) => capsOnPath(access.data, driveId, p);
  const myFolderCaps = guest
    ? guestCaps
    : inBackups
      ? CAP.VIEW
    : isAdmin
      ? CAP_MANAGE
      : capsForPath(path);
  const trashVisible = !guest && (isAdmin || hasCapOnDrive(access.data, driveId, CAP.EDIT));
  const folderCanUpload = !inTrash && (myFolderCaps & CAP.UPLOAD) !== 0;
  const folderCanEdit = inTrash ? trashVisible : (myFolderCaps & CAP.EDIT) !== 0;
  // Read opens the share sheet (it shows the item's links); the sheet gates changes.
  const folderCanShare = !inTrash && canSeeLinks(myFolderCaps);
  const backupsHref = backupsAvailable && !inTrash && path === "" ? folderHref(driveId, BACKUPS_PATH) : null;
  // Upload-only links can write but never read — downloads stay hidden.
  const canView = inTrash ? trashVisible : (myFolderCaps & CAP.VIEW) !== 0;

  // Member grants are virtual roots: the shallowest row containing `path`
  // is the top of the member's world (ancestors of a grant 403), so the
  // browser never offers a crumb, Up, or drop target above it. Trash has
  // its own scoped paths — no floor there.
  const memberRows = !guest && !isAdmin && Array.isArray(access.data)
    ? access.data
    : null;
  const pathFloor = inTrash
    ? ""
    : memberRows
      ? memberPathFloor(memberRows, driveId, path)
      : "";
  // A file whose parent folder isn't browsable for this member is itself
  // the root: `?path=<file>` gets the one-entry listing, `?file=` opens it.
  const memberRowFileHref = useCallback(
    (/** @type {string} */ d, /** @type {string} */ p) => memberFileHref(memberRows, d, p),
    [memberRows],
  );
  // Same identity across renders, so memoized rows don't re-render with the explorer.
  const rowFileHref = memberRows ? memberRowFileHref : fileHref;

  // The crumb trail inside trash reads "Trash / <where it was>" — the stat
  // endpoint reports the folder's pre-trash path ("" at the trash root).
  const trashStat = useQuery({
    queryKey: ["file-stat", fileSourceScope(source, driveId), path],
    queryFn: ({ signal }) => /** @type {Promise<import("./FileBrowser.jsx").FileStat>} */ (source.stat(driveId, path, signal)),
    enabled: inTrash,
  });
  const trashedFrom = trashStat.data?.trashed_from;
  // Memoized so the browser's chrome keeps its prop identity; inside trash the
  // labels follow the item's pre-trash path.
  const segmentLabel = useMemo(() => {
    if (!inTrash) return undefined;
    const origin = String(trashedFrom || "");
    const labels = ["Trash", ...origin.split("/").filter(Boolean)];
    return (/** @type {string} */ segment, /** @type {number} */ i) => labels[i] ?? segment;
  }, [inTrash, trashedFrom]);

  // The trash listing — same query key as FileBrowser's, so this shares the
  // cache rather than refetching. Drives "Empty trash" being disabled when
  // there's nothing to remove.
  const trashListing = useQuery({
    queryKey: fileListKey(source, driveId, TRASH_PATH),
    queryFn: ({ signal }) => source.listDir(driveId, TRASH_PATH, signal),
    enabled: inTrash && path === TRASH_PATH,
  });

  /** The query keys a change to `paths` (and the folder in view) makes stale. */
  function staleKeys(paths = [path]) {
    // FileBrowser keys its listing on the source scope: a share token for
    // guests, the drive id signed in. Both sides invalidate the same key.
    const folders = new Set(paths.map((p) => {
      const idx = p.lastIndexOf("/");
      return idx < 0 ? "" : p.slice(0, idx);
    }));
    folders.add(path);
    const keys = [...folders].map((folder) => fileListKey(source, driveId, folder));
    // Trash is its own listing (`["files", <scope>, ".luna-trash"]`), not the
    // parent of the path that changed — deleting `Documents` changes the
    // drive root and `Documents`, never the trash dir. Name it explicitly or
    // Trash keeps serving the rows it cached before the delete for the whole
    // staleTime, and the folder that was just trashed looks permanently gone.
    // Photos lists the same files, so a trash or restore here changes it too.
    // Only lists on screen refetch; the rest just go stale until opened.
    if (!guest) keys.push(fileListKey(source, driveId, TRASH_PATH), ["jobs"], ["recents"], ["photos"]);
    return keys;
  }

  function invalidate(paths = [path]) {
    for (const queryKey of staleKeys(paths)) queryClient.invalidateQueries({ queryKey });
  }

  // Latest values for the stable viewer callbacks below. They only run from
  // events, so reading through a ref keeps their identity across renders and
  // lets the closed viewer skip re-rendering when the folder changes (W4/W5).
  const viewerLive = useRef(/** @type {any} */ ({}));
  viewerLive.current = { invalidate, setViewerPath, viewerPath };
  const viewerClose = useCallback(() => viewerLive.current.setViewerPath(null), []);
  const viewerNavigate = useCallback((next) => viewerLive.current.setViewerPath(next), []);
  const viewerSaved = useCallback(() => {
    const live = viewerLive.current;
    if (live.viewerPath) live.invalidate([live.viewerPath]);
  }, []);
  const viewerOpenPath = useCallback((next) => {
    const live = viewerLive.current;
    live.invalidate([next]);
    live.setViewerPath(next);
  }, []);
  const viewerShare = useCallback((targetPath) => {
    setAccessTarget({ path: targetPath || viewerLive.current.viewerPath });
  }, []);
  const viewerTrash = useCallback((targetPath) => {
    setDeletePaths([targetPath]);
  }, []);

  /**
   * Hand an upload to the file task store. It keeps running (and showing in the
   * dock) if this page goes away, and it owns every error and the success toast.
   * @param {{ dropped: import("../../lib/collectUploadFiles.js").DroppedItems } | { files: File[] }} input
   * @param {string} [destFolder]
   */
  function uploadFiles(input, destFolder) {
    const folder = destFolder || "";
    fileOps.startUpload({
      source,
      driveId,
      destFolder: folder,
      destLabel: folder ? pathBasename(folder) : driveLabel,
      ...input,
    });
  }

  const viewerIsMedia = viewerPath != null && isLightboxMedia(pathBasename(viewerPath));
  const viewerFolder = viewerPath != null ? (parentPath(viewerPath) ?? "") : path;
  const viewerListing = useQuery({
    queryKey: fileListKey(source, driveId, viewerFolder),
    queryFn: ({ signal }) => /** @type {Promise<import("./FileBrowser.jsx").FileEntry[]>} */ (source.listDir(driveId, viewerFolder, signal)),
    enabled: viewerIsMedia && Boolean(driveId) && !source.isFile,
  });
  const viewerMediaItems = useMemo(() => {
    if (!viewerIsMedia || !Array.isArray(viewerListing.data)) return NO_MEDIA_ITEMS;
    const viewerInTrash = isTrashPath(viewerFolder);
    /** @type {Array<{ path: string, name: string, kind: "image"|"video", size?: number, modified?: number }>} */
    const items = [];
    for (const entry of viewerListing.data) {
      if (!entry || entry.kind === "dir") continue;
      const displayName = viewerInTrash ? trashDisplayName(entry.name) : entry.name;
      const kind = openableKind(displayName);
      if (kind !== "image" && kind !== "video") continue;
      items.push({
        path: joinPath(viewerFolder, entry.name),
        name: displayName,
        kind,
        size: entry.size,
        modified: entry.modified,
      });
    }
    items.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    return items;
  }, [viewerIsMedia, viewerListing.data, viewerFolder]);

  // One item moves to Trash with a toast and (on failure) an error in its modal.
  // More than one goes to the file task card, which carries on past failures.
  const removeMutation = useMutation({
    mutationFn: async (/** @type {string[]} */ paths) => {
      for (const p of paths) {
        await source.remove(driveId, p);
      }
    },
    // Modal dismisses via ModalCard close() so exit animation can play.
    onSuccess: (_d, paths) => {
      addToast({ type: "success", message: "Moved to Trash." });
      invalidate(paths);
      if (viewerPath && paths.includes(viewerPath)) {
        const deleted = new Set(paths);
        const curIdx = viewerMediaItems.findIndex((item) => item.path === viewerPath);
        const remaining = viewerMediaItems.filter((item) => !deleted.has(item.path));
        if (remaining.length > 0 && curIdx >= 0) {
          const next = remaining[Math.min(curIdx, remaining.length - 1)];
          setViewerPath(next.path);
        } else {
          setViewerPath(null);
        }
      }
    },
    onError: (err) => {
      haptic("error");
      setActionError(apiErrorMessage(err, "Couldn't move that to Trash. Try again."));
      setActionHold(holdsPrivateOf(err));
    },
  });

  function trashPaths(/** @type {string[]} */ paths) {
    fileOps.startRequest({
      kind: "trash",
      source,
      driveId,
      destLabel: driveLabel,
      items: paths.map((p) => ({ name: pathBasename(p), run: () => source.remove(driveId, p) })),
      successToast: (done) => (done === 1 ? "Moved to Trash." : `Moved ${done} items to Trash.`),
      invalidateKeys: staleKeys(paths),
    });
  }

  const mkdirMutation = useMutation({
    mutationFn: (
      /** @type {{ fullPath: string, kind: import("../../lib/createKinds.js").CreateKind }} */ {
        fullPath,
        kind,
      },
    ) => source.mkdir(driveId, fullPath, kind.private ? { private: true } : undefined),
    onSuccess: (_data, { kind }) => {
      recordCreateUse(kind.id);
      addToast({ type: "success", message: kind.private ? "Private folder created." : "Folder created." });
      invalidate();
    },
    onError: (err) => {
      haptic("error");
      setNameError(apiErrorMessage(err, "Couldn't create that folder. Try again."));
    },
  });

  const createFileMutation = useMutation({
    mutationFn: async (
      /** @type {{ fullPath: string, kind: import("../../lib/createKinds.js").CreateKind }} */ {
        fullPath,
        kind,
      },
    ) => {
      if (kind.stub || kind.initialContent || kind.initialBytes) {
        const folder = fullPath.includes("/")
          ? fullPath.slice(0, fullPath.lastIndexOf("/"))
          : "";
        const name = fullPath.split("/").pop() || fullPath;
        let blob;
        if (kind.initialBytes) {
          blob = new Blob([new Uint8Array(kind.initialBytes())], {
            type: "application/vnd.sqlite3",
          });
        } else if (kind.initialContent) {
          blob = new Blob([kind.initialContent()], { type: "application/json" });
        } else {
          const { blankOfficeStub } = await import("../../lib/officeStubs.js");
          blob = blankOfficeStub(kind.stub);
        }
        const file = new File([blob], name, { type: blob.type || "application/octet-stream" });
        await source.uploadFile(driveId, file, folder, name);
        return fullPath;
      }
      await source.createFile(driveId, fullPath);
      return fullPath;
    },
    onSuccess: (_data, { fullPath, kind }) => {
      recordCreateUse(kind.id);
      addToast({ type: "success", message: "File created." });
      invalidate();
      if (kind.openAfter === "text" || kind.openAfter === "viewer") {
        setViewerPath(fullPath);
      }
    },
    onError: (err) => {
      haptic("error");
      setNameError(apiErrorMessage(err, "Couldn't create that file. Try again."));
    },
  });

  // Stable: the folder toolbar keeps its element identity across renders, so
  // its New menu must not be handed a fresh callback every time.
  const openCreate = useCallback((kind) => {
    setActionErrorText(null);
    setNameErrorText(null);
    setActionHold(null);
    setCreateName(kind.defaultName || "");
    setCreateKind(kind);
  }, []);

  function submitCreate() {
    setNameErrorText(null);
    if (!createKind) return Promise.reject(new Error("Choose what to create."));
    const parsed = parseCreateName(
      createName,
      createKind.stub || createKind.initialContent || createKind.initialBytes
        ? { forceExt: createKind.defaultExt || `.${createKind.stub}` }
        : createKind.defaultExt
          ? { defaultExt: createKind.defaultExt }
          : {},
    );
    if (parsed.error) {
      setNameError(parsed.error);
      return Promise.reject(new Error(parsed.error));
    }
    const fullPath = joinPath(path, parsed.name);
    const mutation = createKind.action === "create-file" ? createFileMutation : mkdirMutation;
    return mutation.mutateAsync({ fullPath, kind: createKind }).then(() => undefined);
  }

  const renameMutation = useMutation({
    mutationFn: (/** @type {{ fullPath: string, newName: string }} */ { fullPath, newName }) =>
      source.rename(driveId, fullPath, newName),
    onSuccess: () => {
      addToast({ type: "success", message: "Renamed." });
      invalidate();
    },
    onError: (err) => {
      haptic("error");
      setNameError(apiErrorMessage(err, "Couldn't rename that. Try again."));
    },
  });

  // A link guest moves files synchronously inside the link. Luna's own copy and
  // move jobs go to the file task card instead.
  const guestTransferMutation = useMutation({
    mutationFn: (/** @type {{ paths: string[], dest: string }} */ { paths, dest }) =>
      source.move(driveId, paths, dest),
    onSuccess: () => {
      addToast({ type: "success", message: "Moved." });
      invalidate();
    },
    onError: (err) => {
      haptic("error");
      setActionError(apiErrorMessage(err, "Couldn't move those files. Try again."));
    },
  });

  /** Send the picked items to the file task card as copy or move jobs. */
  function startTransfer(/** @type {{ driveId: string, path: string }} */ dest) {
    if (!transfer) return;
    const toDrive = dest.driveId || driveId;
    const toLabel = dest.path
      ? pathBasename(dest.path)
      : toDrive === driveId
        ? driveLabel
        : availableDrives.find((d) => d.id === toDrive)?.label || "";
    fileOps.startJobs({
      kind: transfer.kind,
      fromDrive: driveId,
      items: transfer.paths.map((p) => ({
        path: p,
        name: isTrashPath(p) ? trashDisplayName(p) : pathBasename(p),
      })),
      toDrive,
      toPath: dest.path,
      toLabel,
    });
  }

  const internalMoveMutation = useDriveMove({ driveId, driveLabel });

  const shareMoveMutation = useMutation({
    mutationFn: (/** @type {{ paths: string[], dest: string }} */ { paths, dest }) =>
      source.move(driveId, paths, dest),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: fileListKey(source, driveId) });
      addToast({ type: "success", message: "Files moved." });
    },
    onError: (err) =>
      setActionError(apiErrorMessage(err, "Couldn't move those files. Try again.")),
  });

  // Trash's two writes: restore a whole entry, or delete it permanently.
  // Both stay top-level — the API only accepts `{trash}/{entry}` paths.
  // One restore from the name dialog stays in its dialog (a name clash is fixed
  // there). Restoring a selection goes to the file task card.
  const restoreMutation = useMutation({
    mutationFn: (/** @type {{ path: string, dest: string, confirm_broaden?: boolean }} */ item) =>
      postJson(`/api/v1/drives/${driveId}/files/restore`, item),
    onSuccess: (_d, item) => {
      addToast({ type: "success", message: "Restored." });
      invalidate([item.dest, item.path]);
    },
    onError: (err, item) => {
      invalidate([item.dest, item.path]);
      if ("code" in err && err.code === "broadens_access") {
        setBroadenRetry({ retry: () => restoreMutation.mutateAsync({ ...item, confirm_broaden: true }) });
        return;
      }
      setNameError(apiErrorMessage(err, "Couldn't restore that. Try again."));
    },
  });

  /** Send the restore under the typed name; the folder above may be gone, lunad re-creates it. */
  function startRestore(/** @type {() => void} */ close) {
    setNameErrorText(null);
    if (!restoreTarget) return Promise.resolve();
    return restoreMutation.mutateAsync({
      path: restoreTarget.fullPath,
      dest: joinPath(restoreDestFolder, restoreName.trim()),
    })
      .then(() => close())
      .catch(() => {});
  }

  function restoreMany(/** @type {{ path: string, dest: string, name: string }[]} */ items) {
    fileOps.startRequest({
      kind: "restore-trash",
      source,
      driveId,
      destLabel: driveLabel,
      items: items.map((item) => ({
        name: item.name,
        run: ({ confirmBroaden } = {}) =>
          postJson(`/api/v1/drives/${driveId}/files/restore`, {
            path: item.path,
            dest: item.dest,
            ...(confirmBroaden ? { confirm_broaden: true } : {}),
          }),
      })),
      successToast: (done) => (done === 1 ? "Restored." : `Restored ${done} items.`),
      invalidateKeys: staleKeys(items.flatMap((i) => [i.dest, i.path])),
    });
  }

  /** Delete permanently runs on Luna, slowly for big folders, so it goes to the card. */
  function purgePaths(/** @type {string[]} */ paths) {
    fileOps.startRequest({
      kind: "purge",
      source,
      driveId,
      destLabel: driveLabel,
      items: paths.map((p) => ({
        name: trashDisplayName(p),
        run: () => postJson(`/api/v1/drives/${driveId}/files/purge`, { path: p }),
      })),
      successToast: (done) => (done === 1 ? "Deleted permanently." : `Deleted ${done} items permanently.`),
      invalidateKeys: staleKeys(paths),
    });
  }

  /** Purge the whole trash. The API removes every entry the caller can see. */
  function emptyTrash() {
    fileOps.startRequest({
      kind: "empty-trash",
      source,
      driveId,
      title: driveLabel,
      destLabel: driveLabel,
      run: () => postJson(`/api/v1/drives/${driveId}/files/purge`, { path: TRASH_PATH }),
      successToast: "Trash emptied.",
      invalidateKeys: staleKeys([TRASH_PATH]),
    });
  }

  const restoreDestFolder = restoreTarget
    ? parentPath(restoreTarget.originalPath) || ""
    : "";

  const deleteSnapRef = useRef(/** @type {string[]|null} */ (null));
  if (deletePaths) deleteSnapRef.current = deletePaths;
  const shownDeletePaths = deletePaths ?? deleteSnapRef.current;
  const deleteLabel = shownDeletePaths?.length === 1
    ? pathBasename(shownDeletePaths[0])
    : `${shownDeletePaths?.length || 0} items`;

  const renameSnapRef = useRef(/** @type {{ fullPath: string, name: string, isDir: boolean }|null} */ (null));
  if (renameTarget) renameSnapRef.current = renameTarget;
  const shownRename = renameTarget ?? renameSnapRef.current;
  const nameModalOpen = createKind != null || renameTarget != null;
  const actionModalOpen =
    deletePaths != null || transfer != null || nameModalOpen
    || restoreTarget != null || purgeTarget != null || emptyTrashOpen;
  useStrandedErrorToast(
    actionError,
    actionModalOpen || (!canView && folderCanUpload),
    () => setActionError(null),
  );

  // Read the backups through a ref: the query hands back a new array on every
  // refetch, and a new callback here would invalidate the two row-action
  // callbacks below and re-render the whole browser behind an unrelated
  // surface (the viewer, a dialog). The callback only runs from a click.
  const backupsDataRef = useRef(backupsList.data);
  backupsDataRef.current = backupsList.data;
  const openVersions = useCallback((/** @type {{ fullPath: string, displayName: string }} */ ctx) => {
    const rest = ctx.fullPath.slice(BACKUPS_PATH.length + 1);
    const slash = rest.indexOf("/");
    const backup = (backupsDataRef.current || []).find((b) => b.id === rest.slice(0, slash));
    if (backup) setVersionsFile({ backup, rel: rest.slice(slash + 1), name: ctx.displayName });
  }, []);

  // Stable identity so FileBrowser's memoized rows only re-render when one of
  // these inputs changes, not on every explorer render.
  //
  // One action list, rendered two ways: icon buttons in the row on wider
  // screens, and labeled cards in the phone sheet. A phone row that tried to
  // show every icon squeezed the file name to nothing.
  const rowActionsFor = useCallback((ctx) => {
    if (inBackups) return null;
    // Same action row as any folder, with trash deltas. The Trash row
    // itself (the drive-root entry that opens trash) behaves like a
    // folder: share, protect, download, copy, properties. Items INSIDE
    // trash lose share/protect/rename, top-level entries gain Restore,
    // and delete becomes Delete permanently (there is nowhere deeper
    // to move things to). The API maps trash paths to the item's
    // original location for permission checks.
    const trashRoot = ctx.fullPath === TRASH_PATH;
    const trashChild = isTrashPath(ctx.fullPath) && !trashRoot;
    const capPath = trashChild ? (ctx.entry.original_path || ctx.fullPath) : ctx.fullPath;
    // The server stamps each entry's caps — fall back to the grant
    // union for rows that arrive without them (guest listings).
    const rowCaps = ctx.entry.caps != null
      ? capsBits(ctx.entry.caps)
      : isAdmin
        ? CAP_MANAGE
        : capsOnPath(access.data, driveId, capPath);
    const rowCanEdit = guest
      ? (guestCaps & CAP.EDIT) !== 0 && !source.isFile
      : (rowCaps & CAP.EDIT) !== 0;
    const rowCanShare = !guest && !trashChild && canSeeLinks(rowCaps);

    /**
     * `label` is the visible card text on the phone sheet; `aria` is the
     * button's accessible name in the row, which is not always the same words
     * (the share button reads "Sharing for X", the trash buttons put the verb
     * on the name). Both are user-facing copy and both are asserted by tests.
     * @type {{ key: string, label: string, aria: string, icon: any, danger?: boolean, href?: string, run: () => void }[]}
     */
    const actions = [];
    if (rowCanShare) {
      actions.push({
        key: "share",
        label: "Share",
        aria: `Sharing for ${ctx.displayName}`,
        icon: Share,
        run: () => setAccessTarget({ path: ctx.fullPath }),
      });
    }
    if (showProtect && ctx.entry.kind === "dir" && !trashChild) {
      actions.push({
        key: "protect",
        label: "Back up",
        aria: `Back up ${ctx.displayName}`,
        icon: Shield,
        run: () => setProtectTarget({ path: ctx.fullPath }),
      });
    }
    if (canView) {
      actions.push({
        key: "download",
        label: "Download",
        aria: `Download ${ctx.displayName}`,
        icon: Download,
        // A download is a navigation, not an action: keep it a real link so
        // middle-click, "Save link as", and the browser's own download UI all
        // work. Everything else here is a button.
        href: source.downloadHref(driveId, ctx.fullPath, ctx.entry.kind),
        run: () => window.location.assign(source.downloadHref(driveId, ctx.fullPath, ctx.entry.kind)),
      });
    }
    if (trashChild && ctx.path === TRASH_PATH) {
      actions.push({
        key: "restore",
        label: "Restore",
        aria: `Restore ${ctx.displayName}`,
        icon: RotateCcw,
        run: () => {
          setActionError(null);
          setNameErrorText(null);
          setRestoreTarget({
            fullPath: ctx.fullPath,
            displayName: ctx.displayName,
            originalPath: ctx.entry.original_path || "",
            isDir: ctx.entry.kind === "dir",
          });
          setRestoreName(ctx.displayName);
        },
      });
    }
    if (!guest) {
      actions.push({
        key: "copy",
        label: "Copy",
        aria: `Copy ${ctx.displayName}`,
        icon: Copy,
        run: () => setTransfer({ kind: "copy", paths: [ctx.fullPath], label: ctx.displayName }),
      });
    }
    if (rowCanEdit && !trashRoot) {
      actions.push({
        key: "move",
        label: "Move",
        aria: `Move ${ctx.displayName}`,
        icon: FolderInput,
        run: () => setTransfer({ kind: "move", paths: [ctx.fullPath], label: ctx.displayName }),
      });
      if (!trashChild) {
        actions.push({
          key: "rename",
          label: "Rename",
          aria: `Rename ${ctx.displayName}`,
          icon: Pencil,
          run: () => {
            setActionError(null);
            setNameErrorText(null);
            setRenameTarget({ fullPath: ctx.fullPath, name: ctx.displayName, isDir: ctx.entry.kind === "dir" });
            setRenameValue(ctx.displayName);
          },
        });
      }
      actions.push({
        key: "delete",
        label: trashChild ? "Delete permanently" : "Move to trash",
        aria: trashChild
          ? `Delete ${ctx.displayName} permanently`
          : `Move ${ctx.displayName} to trash`,
        icon: Trash2,
        danger: true,
        run: () => (trashChild
          ? setPurgeTarget({ paths: [ctx.fullPath], label: ctx.displayName })
          : setDeletePaths([ctx.fullPath])),
      });
    }
    return actions;
  }, [access.data, driveId, guest, guestCaps, source, isAdmin, showProtect, canView, inBackups]);

  // One theme subscription for the whole listing, passed down to every row's
  // IconActions instead of one subscription per row (W4/W6).
  const iconColor = useToneColor("primary");
  const renderRowActions = useCallback((ctx, extraActions = []) => {
    // Keyed by file: long folders recycle row elements, and a restore error
    // must not carry over to the next file that takes the row.
    if (inBackups) {
      return (
        <>
          <BackupRowActions key={ctx.fullPath} driveId={driveId} ctx={ctx} onVersions={openVersions} />
          {extraActions.length ? (
            <IconActions
              key={`${ctx.fullPath}-extra`}
              actions={extraActions}
              surface="secondary"
              iconSize={ICON_SIZE.sm}
              color={iconColor}
            />
          ) : null}
        </>
      );
    }
    const actions = rowActionsFor(ctx);
    if (!actions) return null;
    // One shared tooltip and plain buttons: every row carries these (W4/W6).
    // `extraActions` is the row's own Properties button, kept in the same
    // group so a row mounts one IconActions, not two.
    return (
      <IconActions
        actions={[...actions, ...extraActions]}
        surface="secondary"
        iconSize={ICON_SIZE.sm}
        color={iconColor}
      />
    );
  }, [rowActionsFor, inBackups, driveId, openVersions, iconColor]);

  // The phone sheet: the same actions as labeled rows, in the shared shape.
  const renderRowSheetActions = useCallback((ctx, close) => {
    if (inBackups) return <BackupRowActions driveId={driveId} ctx={ctx} onVersions={openVersions} />;
    const actions = rowActionsFor(ctx);
    if (!actions) return null;
    return <RowActionSheet actions={actions} close={close} />;
  }, [rowActionsFor, inBackups, driveId, openVersions]);


  // Restore only works on whole top-level trash entries: a mixed or nested
  // selection gets no Restore at all. Returns the click handler, or null.
  const openEmptyTrash = useCallback(() => {
    setActionErrorText(null);
    setActionHold(null);
    setEmptyTrashOpen(true);
  }, []);

  function restoreSelectionFor(/** @type {string[]} */ paths, /** @type {any[]} */ rows) {
    if (paths.length === 0 || !paths.every((p) => parentPath(p) === TRASH_PATH)) return null;
    const rowsByPath = new Map(rows.map((r) => [r.fullPath, r]));
    return () => {
      setActionError(null);
      const items = paths.map((p) => {
        const row = rowsByPath.get(p);
        const origin = row?.entry.original_path || "";
        const name = row?.displayName || pathBasename(p);
        return { path: p, dest: joinPath(parentPath(origin), name), name };
      });
      if (items.length === 1) {
        const [only] = items;
        restoreMutation.mutateAsync({ path: only.path, dest: only.dest }).catch(() => {});
      } else {
        restoreMany(items);
      }
    };
  }

  // The trash selection actions used to be inline functions on MemoFileBrowser,
  // so opening a viewer or dialog in Trash re-rendered the whole listing (W4/W5).
  const restoreSelectionRef = useRef(restoreSelectionFor);
  restoreSelectionRef.current = restoreSelectionFor;
  const browserRenderSelectionActions = useCallback((paths, rows) => {
    const restore = restoreSelectionRef.current(paths, rows);
    if (!restore) return null;
    return (
      <Button
        variant="outline"
        surface="secondary"
        size="sm"
        className="shrink-0"
        onClick={restore}
      >
        <RotateCcw size={14} aria-hidden="true" />
        Restore
      </Button>
    );
  }, []);
  const browserSelectionSheetActions = useCallback((paths, rows) => {
    const restore = restoreSelectionRef.current(paths, rows);
    return restore ? [{ key: "restore", label: "Restore", icon: RotateCcw, run: restore }] : null;
  }, []);

  // ---------------------------------------------------------------------
  // Stable props for the browser
  //
  // FileBrowser is memoized below: opening the viewer, a dialog, the protect
  // sheet or the file task card re-renders this component, and none of that
  // changes the listing. Every callback the browser receives must keep its
  // identity across those renders, or memo is defeated and the whole list is
  // committed again behind a modal. Handlers read this render's latest values
  // from `current`; they only ever run from an event, so the ref is fresh.
  // ---------------------------------------------------------------------
  const current = useRef(/** @type {any} */ ({}));
  current.current = {
    controlledPath,
    path,
    onPathChange,
    onSelectPathApplied,
    uploadFiles,
    openVersions,
    setViewerPath,
    setAccessTarget,
    setProtectTarget,
    setTransfer,
    setRenameTarget,
    setRenameValue,
    setPurgeTarget,
    setActionError,
    inBackups,
    guest,
    shareMove: (paths, destFolder) => shareMoveMutation.mutate({ paths, dest: destFolder }),
    internalMove: (paths, destFolder, destDriveId, sourceDriveId) =>
      internalMoveMutation.mutate({ paths, destFolder, destDriveId, fromDriveId: sourceDriveId }),
  };

  const browserPathChange = useCallback((next) => {
    if (current.current.controlledPath === undefined) setInnerPath(next);
    current.current.onPathChange?.(next);
  }, []);
  const browserSelectedPathsChange = useCallback((paths) => {
    selectedRef.current = paths;
  }, []);
  const browserSelectApplied = useCallback(() => {
    current.current.onSelectPathApplied?.();
  }, []);
  const browserUpload = useCallback((input) => {
    current.current.uploadFiles(input, current.current.path);
  }, []);
  const browserInternalMove = useCallback((paths, destFolder, destDriveId, sourceDriveId) => {
    const s = current.current;
    if (s.guest) s.shareMove(paths, destFolder);
    else s.internalMove(paths, destFolder, destDriveId, sourceDriveId);
  }, []);
  const browserOpenFile = useCallback((ctx) => {
    const s = current.current;
    if (s.inBackups) s.openVersions(ctx);
    else s.setViewerPath(ctx.fullPath);
  }, []);
  const browserShare = useCallback((ctx) => {
    current.current.setAccessTarget({ path: ctx.fullPath });
  }, []);
  const browserCopy = useCallback((paths) => {
    current.current.setTransfer({ kind: "copy", paths });
  }, []);
  const browserMove = useCallback((paths) => {
    current.current.setTransfer({ kind: "move", paths });
  }, []);
  const browserRename = useCallback((ctx) => {
    const s = current.current;
    s.setActionError(null);
    s.setRenameTarget({ fullPath: ctx.fullPath, name: ctx.displayName, isDir: ctx.entry.kind === "dir" });
    s.setRenameValue(ctx.displayName);
  }, []);
  const browserPurge = useCallback((paths) => {
    current.current.setPurgeTarget({
      paths,
      label: paths.length === 1 ? trashDisplayName(paths[0]) : `${paths.length} items`,
    });
  }, []);

  // Panel and chrome JSX, memoized on what each actually shows.
  const forbiddenState = useMemo(() => (
    !guest && !isAdmin ? (
      <EmptyState
        icon={Lock}
        title="You don't have access to this folder"
        description="Open items shared with you from Shared instead."
        action={(
          <Button size="sm" variant="primary" asChild>
            <Link to="/shared">Open Shared <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" /></Link>
          </Button>
        )}
      />
    ) : null
  ), [guest, isAdmin]);

  const folderActions = useMemo(() => (
    folderCanUpload && !source.isFile
      ? <NewItemMenu onPick={openCreate} allowPrivate={allowPrivate} />
      : null
  ), [folderCanUpload, source.isFile, openCreate, allowPrivate]);

  const breadcrumbActions = useMemo(() => {
    if (inBackups) return null;
    // Same actions a folder's row carries — the label just reads "Trash" /
    // the item's original name instead of the generated on-disk name.
    // Share/protect stay on the Trash root itself but not on folders inside
    // it (they're trash children). The browser adds Properties last and
    // collapses the list on a phone.
    const label = inTrash
      ? (path === TRASH_PATH ? "Trash" : trashDisplayName(path))
      : (path || driveLabel || "this folder");
    const trashChildFolder = inTrash && path !== TRASH_PATH;
    const actions = [];
    if (!guest && !trashChildFolder && folderCanShare) {
      actions.push({
        key: "share",
        label: "Share",
        aria: `Sharing for ${label}`,
        icon: Share,
        run: () => setAccessTarget({ path }),
      });
    }
    if (canView && !source.isFile) {
      const href = source.downloadHref(driveId, path, "dir");
      actions.push({
        key: "download",
        label: "Download",
        aria: `Download ${label}`,
        icon: Download,
        href,
        run: () => window.location.assign(href),
      });
    }
    if (showProtect && !trashChildFolder && (path !== "" || isAdmin)) {
      actions.push({
        key: "protect",
        label: "Back up",
        aria: `Back up ${label}`,
        icon: Shield,
        run: () => setProtectTarget({ path }),
      });
    }
    return actions;
  }, [inBackups, inTrash, path, driveLabel, guest, folderCanShare, canView, source, driveId, showProtect, isAdmin]);

  const headerExtraResolved = useMemo(() => {
    if (!(inTrash && path === TRASH_PATH)) return headerExtra;
    return (
      <>
        {isSmUp ? (
          <Button
            variant="outline"
            surface="secondary"
            size="sm"
            disabled={!trashListing.data?.length}
            onClick={openEmptyTrash}
          >
            <Trash2 size={14} aria-hidden="true" />
            Empty trash
          </Button>
        ) : trashListing.data?.length ? (
          <RowActionMenu
            label="Trash"
            size="sm"
            actions={[{ key: "empty", label: "Empty trash", icon: Trash2, danger: true, run: openEmptyTrash }]}
          />
        ) : null}
        {headerExtra}
      </>
    );
  }, [inTrash, path, isSmUp, trashListing.data, openEmptyTrash, headerExtra]);

  // The closed sheet is part of the page for its whole life. Build its element
  // once per open state so a folder change behind it (a new `path` prop, a new
  // listing) leaves it untouched instead of re-running its hooks and body.
  const closeProtect = useCallback(() => {
    setProtectTarget(null);
    queryClient.invalidateQueries({ queryKey: ["private-backups-mine"] });
  }, [queryClient]);
  const protectSheet = useMemo(
    () => (
      <ProtectSheet
        open={protectTarget != null}
        driveId={driveId}
        path={protectTarget?.path || ""}
        onClose={closeProtect}
      />
    ),
    [protectTarget, driveId, closeProtect],
  );


  const resolvedSegmentLabel = useMemo(
    () => (inBackups ? backupSegmentLabel(backupsList.data || [], path) : segmentLabel),
    [inBackups, backupsList.data, path, segmentLabel],
  );

  const trashHref = showTrashLink && trashVisible && !inTrash ? folderHref(driveId, TRASH_PATH) : null;
  const canEditRows = folderCanEdit && !source.isFile;

  // Closed overlays keep one element identity across folder changes, so React
  // skips their hooks and bodies on every navigation (W4/W5). They swap to the
  // real element when opened; each overlay is only cleared after its exit
  // animation finishes, so the closed element never replaces an exiting one.
  const pickerDrives = useMemo(
    () => (writableDrives.length > 0 ? writableDrives : [{ id: driveId, label: driveLabel }]),
    [writableDrives, driveId, driveLabel],
  );
  const closedFolderPicker = useMemo(
    () => (
      <FolderPickerModal
        open={false}
        title="Copy 0 items"
        drives={pickerDrives}
        initialDriveId={driveId}
        initialPath=""
        movingPaths={EMPTY_PATHS}
        confirmLabel="Start copying"
        busy={false}
        error={null}
        onClose={noop}
        onConfirm={noop}
      />
    ),
    [pickerDrives, driveId],
  );
  const closedDeleteModal = useMemo(
    () => <ModalCard open={false} title="Move to trash?" overlayClassName={NESTED_OVERLAY_CLASS} onClose={noop} />,
    [],
  );
  const closedRestoreModal = useMemo(
    () => <ModalCard open={false} title="Restore this?" onClose={noop} />,
    [],
  );
  const closedPurgeModal = useMemo(
    () => <ModalCard open={false} title="Delete permanently?" onClose={noop} />,
    [],
  );
  const closedEmptyTrashModal = useMemo(
    () => <ModalCard open={false} title="Empty trash?" onClose={noop} />,
    [],
  );
  const closedCreateModal = useMemo(
    () => <CreateNameModal open={false} title="New" label="Name" value="" confirmLabel="Create" onSubmit={noop} onClose={noop} onChange={noop} />,
    [],
  );
  const closedRenameModal = useMemo(
    () => <CreateNameModal open={false} title="Rename" label="New name" value="" confirmLabel="Rename" onSubmit={noop} onClose={noop} onChange={noop} />,
    [],
  );
  const closedConfirmModal = useMemo(
    () => <ConfirmModal open={false} variant="warning" title="" overlayClassName={NESTED_OVERLAY_CLASS} onClose={noop} onConfirm={noop} />,
    [],
  );
  const closedShareSheet = useMemo(
    () => <ShareSheet open={false} overlayClassName={NESTED_OVERLAY_CLASS} subject={null} onClose={noop} />,
    [],
  );

  const viewerOpen = viewerPath != null;
  const viewerName = viewerPath === "" && source.isFile ? driveLabel : undefined;
  const viewerCanWrite = !inTrash && (guest
    ? (guestCaps & CAP.EDIT) !== 0
    : isAdmin || (capsForPath(viewerPath || "") & CAP.EDIT) !== 0);
  const viewerCanShare = Boolean(
    !guest && !inTrash && viewerPath && (isAdmin || canSeeLinks(capsForPath(viewerPath))),
  );
  const viewerCanTrash = !guest && !inTrash && canEditRows;
  const fileViewer = useMemo(
    () => (
      <FileViewer
        open={viewerOpen}
        driveId={driveId}
        path={viewerPath || ""}
        name={viewerName}
        initialMessageId={initialMessageId}
        mediaItems={viewerMediaItems}
        canWrite={viewerCanWrite}
        onShare={viewerCanShare ? viewerShare : undefined}
        onTrash={viewerCanTrash ? viewerTrash : undefined}
        onClose={viewerClose}
        onSaved={viewerSaved}
        onNavigateMedia={viewerNavigate}
        onOpenPath={viewerOpenPath}
      />
    ),
    [
      viewerOpen,
      driveId,
      viewerPath,
      viewerName,
      initialMessageId,
      viewerMediaItems,
      viewerCanWrite,
      viewerCanShare,
      viewerCanTrash,
      viewerShare,
      viewerTrash,
      viewerClose,
      viewerSaved,
      viewerNavigate,
      viewerOpenPath,
    ],
  );

  return (
    <>
      {!guest && !isAdmin && access.isPending ? (
        <div className="m-late flex justify-center py-16">
          <Spinner size="sm" decorative />
        </div>
      ) : !canView && folderCanUpload ? (
        <div className="m-late">
        <Suspense fallback={<div className="flex justify-center py-16"><Spinner size="sm" decorative /></div>}>
        <UploadFilesPanel
          onUploadFiles={(input) => uploadFiles(input, path)}
          onMovePaths={
            // Guests never hold EDIT under an upload-only link, so the only
            // in-Luna drags that can land here come from a signed-in window.
            !guest && !source.isFile
              ? (paths, sourceDriveId) => {
                  const sameDrive = !sourceDriveId || sourceDriveId === driveId;
                  const filtered = paths.filter((p) => {
                    if (!p) return false;
                    if (!sameDrive) return true;
                    if (p === path || path.startsWith(`${p}/`)) return false;
                    if (parentPath(p) === path) return false;
                    return true;
                  });
                  if (filtered.length) {
                    internalMoveMutation.mutate({
                      paths: filtered,
                      destFolder: path,
                      destDriveId: driveId,
                      fromDriveId: sourceDriveId,
                    });
                  }
                }
              : undefined
          }
          error={actionError}
        />
        </Suspense>
        </div>
      ) : (
      <FileSourceProvider source={inBackups ? bSource : source}>
      <MemoFileBrowser
        driveId={driveId}
        driveLabel={driveLabel}
        driveGone={driveGone}
        path={path}
        pathFloor={pathFloor}
        forbiddenState={forbiddenState}
        onPathChange={browserPathChange}
        linkNavigation={linkNavigation}
        fileOpensViewer={!inBackups}
        folderHref={folderHref}
        fileHref={rowFileHref}
        enableDownload={canView}
        enableUploadDrop={!inTrash && folderCanUpload}
        dense={dense}
        multiSelect
        selectPath={selectPath}
        onSelectPathApplied={browserSelectApplied}
        onSelectedPathsChange={browserSelectedPathsChange}
        onUploadFiles={folderCanUpload ? browserUpload : undefined}
        onInternalMove={canEditRows ? browserInternalMove : undefined}
        onOpenFile={browserOpenFile}
        onShare={guest || inTrash ? undefined : browserShare}
        onCopy={guest ? undefined : browserCopy}
        onMove={canEditRows ? browserMove : undefined}
        onRename={canEditRows ? browserRename : undefined}
        onDelete={canEditRows ? (inTrash ? browserPurge : setDeletePaths) : undefined}
        backupsHref={backupsHref}
        trashHref={trashHref}
        segmentLabel={resolvedSegmentLabel}
        folderActions={folderActions}
        emptyTitle={inTrash ? "Trash is empty" : inBackups ? "No backups on this drive" : undefined}
        breadcrumbActions={breadcrumbActions}
        headerExtra={headerExtraResolved}
        renderSelectionActions={inTrash ? browserRenderSelectionActions : undefined}
        selectionSheetActions={inTrash ? browserSelectionSheetActions : undefined}
        renderRowActions={renderRowActions}
        renderRowSheetActions={renderRowSheetActions}
      />
      </FileSourceProvider>
      )}

      {versionsFile && (
        <VersionsModal
          driveId={driveId}
          backup={versionsFile.backup}
          file={versionsFile}
          onClose={() => setVersionsFile(null)}
        />
      )}

      {viewerMounted && (
        <Suspense fallback={sheetFallback}>
          {fileViewer}
        </Suspense>
      )}

      {folderPickerMounted && (
        <Suspense fallback={sheetFallback}>
          {transfer != null ? (
            <FolderPickerModal
              open
              title={(() => {
                // The modal names what is being moved — trash paths show the
                // display name, never the `{nonce}-` storage name.
                const one = transfer.paths.length === 1
                  ? (transfer.label
                      || (isTrashPath(transfer.paths[0])
                        ? trashDisplayName(transfer.paths[0])
                        : pathBasename(transfer.paths[0])))
                  : `${transfer.paths.length} items`;
                return transfer.kind === "move" ? `Move ${one}` : `Copy ${one}`;
              })()}
              drives={pickerDrives}
              initialDriveId={driveId}
              initialPath={inTrash ? "" : path}
              movingPaths={transfer.kind === "move" ? transfer.paths : EMPTY_PATHS}
              confirmLabel={transfer.kind === "move" ? "Start moving" : "Start copying"}
              busy={guestTransferMutation.isPending}
              error={actionError}
              onClose={() => {
                setActionError(null);
                setTransfer(null);
              }}
              onConfirm={(dest, close) => {
                if (guest) {
                  guestTransferMutation.mutateAsync({ paths: transfer.paths || [], dest: dest.path })
                    .then(() => close())
                    .catch(() => {});
                  return;
                }
                // The file task card owns the copy or move from here, so the picker closes.
                startTransfer(dest);
                close();
              }}
            />
          ) : closedFolderPicker}
        </Suspense>
      )}

      {broadenRetry != null ? (
        <ConfirmModal
          open
          variant="warning"
          title="Restore outside the private folder?"
          message="Everyone with access to the destination can open it."
          confirmLabel="Restore anyway"
          loading={restoreMutation.isPending}
          overlayClassName={NESTED_OVERLAY_CLASS}
          onClose={() => setBroadenRetry(null)}
          onConfirm={() => {
            if (!broadenRetry) return;
            broadenRetry.retry()
              .then(() => {
                setBroadenRetry(null);
                setRestoreTarget(null);
              })
              .catch(() => setBroadenRetry(null));
          }}
        />
      ) : closedConfirmModal}

      {deletePaths != null ? (
        <ModalCard
          open
          title="Move to trash?"
          overlayClassName={NESTED_OVERLAY_CLASS}
          onClose={() => {
            setActionError(null);
            setDeletePaths(null);
          }}
        >
          {({ close }) => (
            <>
              <p className="text-primary text-sm">
                <InlinePill>{deleteLabel}</InlinePill> will move to
                Luna&apos;s trash on this drive. You can get it back later from Trash.
              </p>
              {actionHold
                ? <HoldsPrivateNotice hold={actionHold} />
                : <ModalErrorNotice error={actionError} />}
              <div className="mt-4 flex gap-3">
                <Button
                  variant="danger"
                  loading={removeMutation.isPending}
                  onClick={() => {
                    if (!deletePaths) return;
                    if (deletePaths.length > 1) {
                      // The card shows the progress and any item that fails.
                      trashPaths(deletePaths);
                      close();
                      return;
                    }
                    removeMutation.mutateAsync(deletePaths)
                      .then(() => close())
                      .catch(() => {});
                  }}
                >
                  <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                  Move to trash
                </Button>
                <Button variant="outline" onClick={close}><Check size={ICON_SIZE.sm} aria-hidden="true" /> Keep it</Button>
              </div>
            </>
          )}
        </ModalCard>
      ) : closedDeleteModal}

      {restoreTarget != null ? (
        <ModalCard
          open
          title="Restore this?"
          onClose={() => {
            setActionError(null);
            setNameErrorText(null);
            setRestoreTarget(null);
          }}
        >
          {({ close }) => (
            <>
              <p className="text-primary text-sm">
                Luna moves it out of Trash to{" "}
                {restoreDestFolder ? <InlinePill>{restoreDestFolder}</InlinePill> : <>the top of <InlinePill>{driveLabel}</InlinePill></>}.
                Choose a name for it.
              </p>
              <ShakeTarget shake={nameError}>
                <input
                  className="mt-3 w-full rounded-pill surface-primary border-2 border-secondary/30 px-4 py-2 text-sm outline-none focus:border-accent"
                  value={restoreName}
                  maxLength={255}
                  placeholder="File name"
                  onChange={(e) => {
                    setRestoreName(e.target.value);
                    setNameErrorText(null);
                  }}
                  aria-label="Restored file name"
                />
              </ShakeTarget>
              <ModalErrorNotice error={nameError} />
              <div className="mt-4 flex gap-3">
                <Button
                  variant="primary"
                  loading={restoreMutation.isPending}
                  onClick={() => {
                    if (!restoreTarget) return;
                    // Same ending check as rename; the name dialog stays open behind it.
                    const warning = renameExtensionWarning(
                      restoreTarget.displayName,
                      restoreName,
                      restoreTarget.isDir,
                    );
                    if (warning) {
                      setRestoreWarning({ ...warning, confirmLabel: "Restore" });
                      restoreCloseRef.current = close;
                      return;
                    }
                    startRestore(close);
                  }}
                >
                  <RotateCcw size={ICON_SIZE.sm} aria-hidden="true" />
                  Restore
                </Button>
                <Button variant="outline" onClick={close}><X size={ICON_SIZE.sm} aria-hidden="true" /> Not now</Button>
              </div>
            </>
          )}
        </ModalCard>
      ) : closedRestoreModal}

      {restoreWarning != null ? (
        <ConfirmModal
          open
          variant="warning"
          title={restoreWarning.title ?? ""}
          message={restoreWarning.message}
          confirmLabel={restoreWarning.confirmLabel ?? "Restore"}
          loading={restoreMutation.isPending}
          overlayClassName={NESTED_OVERLAY_CLASS}
          onClose={() => !restoreMutation.isPending && setRestoreWarning(null)}
          onConfirm={() => {
            const close = restoreCloseRef.current ?? (() => setRestoreTarget(null));
            startRestore(close).finally(() => setRestoreWarning(null));
          }}
        />
      ) : closedConfirmModal}

      {purgeTarget != null ? (
        <ModalCard
          open
          title="Delete permanently?"
          onClose={() => {
            setActionError(null);
            setPurgeTarget(null);
          }}
        >
          {({ close }) => (
            <>
              <p className="text-primary text-sm">
                <InlinePill>{purgeTarget.label}</InlinePill> will be
                deleted permanently. Luna cannot get it back after this.
              </p>
              <div className="mt-4 flex gap-3">
                <Button
                  variant="danger"
                  onClick={() => {
                    if (!purgeTarget) return;
                    purgePaths(purgeTarget.paths);
                    close();
                  }}
                >
                  <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                  Delete permanently
                </Button>
                <Button variant="outline" onClick={close}><Check size={ICON_SIZE.sm} aria-hidden="true" /> Keep in trash</Button>
              </div>
            </>
          )}
        </ModalCard>
      ) : closedPurgeModal}

      {emptyTrashOpen ? (
        <ModalCard
          open
          title="Empty trash?"
          onClose={() => {
            setActionError(null);
            setEmptyTrashOpen(false);
          }}
        >
          {({ close }) => (
            <>
              <p className="text-primary text-sm">
                Everything in Trash will be deleted permanently. Luna cannot get
                any of it back after this.
              </p>
              <div className="mt-4 flex gap-3">
                <Button
                  variant="danger"
                  onClick={() => {
                    emptyTrash();
                    close();
                  }}
                >
                  <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                  Empty trash
                </Button>
                <Button variant="outline" onClick={close}><Check size={ICON_SIZE.sm} aria-hidden="true" /> Keep it all</Button>
              </div>
            </>
          )}
        </ModalCard>
      ) : closedEmptyTrashModal}

      {createModalMounted && (
        <Suspense fallback={sheetFallback}>
          {createKind != null ? (
            <CreateNameModal
              open
              title={createKind.title || "New"}
              label={createKind.nameLabel || "Name"}
              placeholder={createKind.placeholder}
              hint={createKind.private ? (
                <>
                  A private folder is only visible to you and the people you share it with, no matter who can open the folder it&apos;s in.
                  <InfoHint
                    label="About private folders"
                    content="With physical access to a drive, somebody could read the files inside a private folder."
                  />
                </>
              ) : "Luna will put it in the folder you are in now."}
              value={createName}
              onChange={(value) => {
                setCreateName(value);
                setNameErrorText(null);
              }}
              confirmLabel={createKind.confirmLabel || "Create"}
              busy={mkdirMutation.isPending || createFileMutation.isPending}
              error={nameError}
              onSubmit={submitCreate}
              onClose={() => {
                setActionError(null);
                setNameErrorText(null);
                setCreateKind(null);
              }}
            />
          ) : closedCreateModal}
        </Suspense>
      )}

      {renameModalMounted && (
        <Suspense fallback={sheetFallback}>
          {renameTarget != null ? (
            <CreateNameModal
              open
              title={`Rename ${shownRename?.name || ""}`}
              label="New name"
              value={renameValue}
              onChange={(value) => {
                setRenameValue(value);
                setNameErrorText(null);
              }}
              keepExtension={!shownRename?.isDir}
              confirmLabel="Rename"
              busy={renameMutation.isPending}
              error={nameError}
              onSubmit={() => {
                setNameErrorText(null);
                if (!renameTarget) return Promise.reject(new Error("Nothing to rename."));
                const warning = renameExtensionWarning(renameTarget.name, renameValue, renameTarget.isDir);
                if (warning) {
                  // Keep the name dialog open behind the confirm; Cancel returns to it.
                  setRenameWarning(warning);
                  return Promise.reject(new Error("Confirm the new ending first."));
                }
                return renameMutation.mutateAsync({
                  fullPath: renameTarget.fullPath,
                  newName: renameValue,
                }).then(() => undefined);
              }}
              onClose={() => {
                setActionError(null);
                setNameErrorText(null);
                setRenameTarget(null);
                setRenameWarning(null);
              }}
            />
          ) : closedRenameModal}
        </Suspense>
      )}

      {renameWarning != null ? (
        <ConfirmModal
          open
          variant="warning"
          title={renameWarning.title ?? ""}
          message={renameWarning.message}
          confirmLabel={renameWarning.confirmLabel ?? "Rename"}
          loading={renameMutation.isPending}
          overlayClassName={NESTED_OVERLAY_CLASS}
          onClose={() => !renameMutation.isPending && setRenameWarning(null)}
          onConfirm={() => {
            if (!renameTarget) return;
            renameMutation
              .mutateAsync({ fullPath: renameTarget.fullPath, newName: renameValue })
              .then(() => {
                setRenameWarning(null);
                setRenameTarget(null);
              })
              .catch(() => setRenameWarning(null));
          }}
        />
      ) : closedConfirmModal}

      {!guest && (
        <>
          {shareSheetMounted && (
            <Suspense fallback={nestedSheetFallback}>
              {accessTarget != null ? (
                <ShareSheet
                  open
                  overlayClassName={NESTED_OVERLAY_CLASS}
                  subject={{ kind: "path", driveId, path: accessTarget.path || "" }}
                  onClose={() => setAccessTarget(null)}
                />
              ) : closedShareSheet}
            </Suspense>
          )}
          {protectSheetMounted && (
            <Suspense fallback={sheetFallback}>
              {protectSheet}
            </Suspense>
          )}
        </>
      )}
    </>
  );
}

DriveFileExplorer.propTypes = {
  driveId: PropTypes.string.isRequired,
  driveLabel: PropTypes.string.isRequired,
  drives: PropTypes.array,
  path: PropTypes.string,
  onPathChange: PropTypes.func,
  selectPath: PropTypes.string,
  onSelectPathApplied: PropTypes.func,
  linkNavigation: PropTypes.bool,
  folderHref: PropTypes.func,
  fileHref: PropTypes.func,
  isAdmin: PropTypes.bool,
  showTrashLink: PropTypes.bool,
  dense: PropTypes.bool,
  headerExtra: PropTypes.node,
  viewerPath: PropTypes.string,
  onViewerPathChange: PropTypes.func,
};

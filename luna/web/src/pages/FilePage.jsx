import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, HardDrive, RefreshCw, Trash2 } from "lucide-react";
import Page from "@libreloom/ui/components/ui/Page.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import useDriveHealth from "../hooks/useDriveHealth.js";
import { describeDriveHealth } from "../lib/driveHealth.js";
import FileSearchButton from "../components/files/FileSearchButton.jsx";
import DriveFileExplorer from "../components/files/DriveFileExplorer";
import DriveMenu from "../components/files/DriveMenu";
import useDriveMove from "../hooks/useDriveMove";
import { apiErrorMessage, getDrives, getJson } from "../lib/api";
import { folderHref, isTrashPath, pathBasename, TRASH_PATH, trashDisplayName } from "../lib/paths";
import useFileNavigation from "../hooks/useFileNavigation.js";
import useMovedLinkForwarding from "../hooks/useMovedLinkForwarding.js";
import usePageTitle from "../hooks/usePageTitle.js";
import useRecentItemsTracker from "../hooks/useRecentItemsTracker.js";
import { useAuth } from "../context/AuthContext";
import { CAP, hasCapOnDrive, memberWritableRoots } from "../lib/shareTree.js";
import { isPresentDrive, isUnopenable } from "../lib/drives.js";
import { recordRecentDrive } from "../lib/predictiveFileCache.js";
import { DRIVE_POLL_MS } from "../hooks/detectedDrives.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

export default function FilePage() {
  useRecentItemsTracker();
  const { id } = useParams();
  const {
    path,
    selectPath,
    viewerPath,
    messageId,
    onPathChange,
    onViewerPathChange,
    clearSelectParam,
  } = useFileNavigation();

  const { user } = useAuth();
  const isAdmin = user?.role === "admin";

  // Keep pace with the Files page so a lock from another tab or sheet turns
  // this page into the drive's state card instead of a file error.
  const drives = useQuery({
    queryKey: ["drives"],
    queryFn: getDrives,
    refetchInterval: DRIVE_POLL_MS,
  });
  const drive = useMemo(
    () => (drives.data || []).find((d) => d.id === id),
    [drives.data, id],
  );
  const access = useQuery({
    queryKey: ["my-access"],
    queryFn: () => getJson("/api/v1/me/access"),
    enabled: !isAdmin,
  });
  // Trash browses like a folder but keeps its access rule: write somewhere
  // on the drive, or the explorer never mounts.
  const inTrash = isTrashPath(path);
  const canOpenTrash = isAdmin || hasCapOnDrive(access.data, id, CAP.EDIT);

  // Header drive-menu drops: move dragged files to the top of that drive. The
  // file task store sends the jobs and shows how they go.
  const moveFilesMutation = useDriveMove({ driveId: id, driveLabel: drive?.label });

  const unopenable = drive != null && (isUnopenable(drive) || drive.state === "failed");
  // A disconnected (closed encrypted included), ejected or failed drive has its
  // own state; the file explorer never mounts for it.
  const browsable = drive != null && isPresentDrive(drive) && !unopenable;

  // Remember which drives this person opens so /files prioritizes their roots
  // in its predictive cache.
  const username = user?.username;
  useEffect(() => {
    if (!browsable || !id || !username) return;
    recordRecentDrive(username, id);
  }, [browsable, id, username]);

  // Only an Admin sees a drive's health; a failing or worn drive still browses.
  const emptyDrive = useMemo(() => ({ id: id ?? "" }), [id]);
  const health = useDriveHealth(drive ?? emptyDrive, isAdmin && drive != null);
  const healthCopy = useMemo(
    () => (health.data ? describeDriveHealth(health.data) : null),
    [health.data],
  );
  const healthNotice = healthCopy?.needsYou ?? null;

  // A bookmark or recent from before a move or rename follows the item.
  useMovedLinkForwarding({
    driveId: id,
    path,
    viewerPath,
    selectPath,
    enabled: browsable,
  });

  // Same conditions the explorer used for the in-list strip: only when the
  // file browser itself can render and more than one drive is ready.
  const presentDriveCount = useMemo(
    () => (drives.data || []).filter(isPresentDrive).length,
    [drives.data],
  );

  // Members don't get a raw drive picker — their destinations are the
  // shared roots they can put files in. Equity with the admin selector, not
  // equality: the menu looks the same but holds different things.
  const userId = user?.id;
  const memberDests = useMemo(() => {
    if (isAdmin || !userId) return null;
    const present = new Set();
    const labels = new Map();
    for (const d of drives.data || []) {
      if (isPresentDrive(d)) present.add(d.id);
      labels.set(d.id, d.label);
    }
    const labelOf = (id) => labels.get(id);
    return memberWritableRoots(access.data, (id) => present.has(id), labelOf)
      .map((r) => ({
        driveId: r.driveId,
        path: r.path,
        label: r.label,
        sub: labelOf(r.driveId),
        icon: /** @type {"folder"|"drive"} */ (r.path ? "folder" : "drive"),
        writable: true,
      }));
  }, [isAdmin, userId, drives.data, access.data]);

  const showDriveMenu = browsable
    && (isAdmin ? presentDriveCount > 1 : (memberDests?.length || 0) > 0);

  // Trigger shows the browsed place: admins get the drive label, members
  // the folder they're inside (their roots are folder-shaped, not drives).
  const currentLabel = isAdmin
    ? undefined
    : (path ? pathBasename(path) : drive?.label);

  // The most specific thing open: the file, else the folder, else the drive.
  const openName = viewerPath ?? path;
  const openLabel = inTrash
    ? (openName === TRASH_PATH ? "Trash" : trashDisplayName(openName))
    : pathBasename(openName);
  usePageTitle(openLabel || drive?.label || "Files");

  // A folder change re-renders this page, but the header does not describe the
  // folder: its title is the drive and an Admin's Places picker always reads
  // the drive's root. Keep both elements referentially stable so HeaderCard's
  // measure/FLIP effect does not re-run (and force a layout of the page behind
  // the listing) on every path change. A Member's picker names the folder, so
  // their `path` is still a dependency.
  const menuPath = isAdmin ? "" : path;
  const moveDrop = moveFilesMutation.mutate;
  const driveMenu = useMemo(
    () => (showDriveMenu ? (
      <DriveMenu
        drives={isAdmin ? drives.data : undefined}
        destinations={isAdmin ? undefined : memberDests}
        currentDriveId={id}
        currentPath={menuPath}
        currentLabel={currentLabel}
        onDropPaths={(destDriveId, destPath, paths, sourceDriveId) =>
          moveDrop({ paths, destFolder: destPath, destDriveId, fromDriveId: sourceDriveId })}
      />
    ) : undefined),
    [showDriveMenu, isAdmin, drives.data, memberDests, id, menuPath, currentLabel, moveDrop],
  );
  const searchButton = useMemo(() => <FileSearchButton />, []);

  return (
    <Page
      title={inTrash ? "Trash" : (drive ? drive.label : "Files")}
      titleId="files-title"
      leftContent={driveMenu}
      rightContent={searchButton}
    >
      {drives.isError && !drive && (
        <EmptyState
          className="mt-4"
          icon={HardDrive}
          title="Luna couldn't load your drives"
          description={apiErrorMessage(drives.error, "Try again in a moment.")}
          action={
            <Button size="sm" variant="primary" loading={drives.isFetching} onClick={() => drives.refetch()}>
              <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
              Try again
            </Button>
          }
        />
      )}

      {drives.isSuccess && !drive && (
        <EmptyState
          className="mt-4"
          icon={HardDrive}
          title="Drive not found"
          description={
            isAdmin
              ? "Luna has no drive at this link. Someone may have removed it from Luna."
              : "Luna couldn't open this drive. Ask an Admin if you still need access."
          }
          action={
            <Button size="sm" variant="primary" asChild>
              <Link to="/files">
                {isAdmin ? <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" /> : <ArrowLeft size={ICON_SIZE.sm} aria-hidden="true" />}
                {isAdmin ? "Go to Files" : "Back to Files"}
              </Link>
            </Button>
          }
        />
      )}

      {drive && drive.state === "missing" && (
        <EmptyState
          className="mt-4"
          icon={HardDrive}
          title="Drive unplugged"
          description={
            isAdmin
              ? (drive.encrypted
                ? "Not connected. Plug it in and unlock it on the Files page under Locked drives."
                : "Plug it in to open its files. If it is already plugged in, unplug it and plug it in again.")
              : (drive.encrypted
                ? "This drive is not connected. Ask an Admin to plug it in or unlock it."
                : "This drive is unplugged. Ask an Admin, or wait until it's plugged back in.")
          }
          action={
            <Button size="sm" variant="primary" asChild>
              <Link to="/files">
                {isAdmin ? <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" /> : <ArrowLeft size={ICON_SIZE.sm} aria-hidden="true" />}
                {isAdmin ? "Go to Files" : "Back to Files"}
              </Link>
            </Button>
          }
        />
      )}

      {drive && drive.state === "ejected" && (
        <EmptyState
          className="mt-4"
          icon={HardDrive}
          title="Drive ejected"
          description={
            isAdmin
              ? (drive.encrypted
                ? "To use its files again, unplug it and plug it back in, then unlock it with its password."
                : "To use its files again, unplug it and plug it back in.")
              : "This drive is ejected. Ask an Admin to plug it back in."
          }
          action={
            <Button size="sm" variant="primary" asChild>
              <Link to="/files">
                {isAdmin ? <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" /> : <ArrowLeft size={ICON_SIZE.sm} aria-hidden="true" />}
                {isAdmin ? "Go to Files" : "Back to Files"}
              </Link>
            </Button>
          }
        />
      )}

      {drive && unopenable && (
        <EmptyState
          className="mt-4"
          icon={HardDrive}
          title="Luna can't open this drive"
          description={
            isAdmin
              ? "Unplug it and plug it back in, then try again."
              : "Ask an Admin to check it."
          }
          action={
            <Button size="sm" variant="primary" asChild>
              <Link to="/files">
                {isAdmin ? <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" /> : <ArrowLeft size={ICON_SIZE.sm} aria-hidden="true" />}
                {isAdmin ? "Go to Files" : "Back to Files"}
              </Link>
            </Button>
          }
        />
      )}

      {drive && browsable && healthNotice && (
        <PageNotice variant={healthNotice.tone === "problem" ? "error" : "warning"} className="mb-4">
          <p>
            <InlinePill>{drive.label}</InlinePill>
            {healthNotice.title}
            {". "}
            <Link to={`/files#drive-${drive.id}`} className="underline decoration-accent underline-offset-2">
              See what&apos;s wrong
            </Link>
            .
          </p>
        </PageNotice>
      )}

      {drive && browsable && inTrash && !canOpenTrash && !access.isLoading && (
        <EmptyState
          className="mt-4"
          icon={Trash2}
          title="Trash isn't available here"
          description="You need Write access somewhere on this drive to open Trash."
          action={
            <Button size="sm" variant="primary" asChild>
              <Link to={folderHref(id, "")}><ArrowLeft size={ICON_SIZE.sm} aria-hidden="true" /> Back to files</Link>
            </Button>
          }
        />
      )}

      {drive && browsable && !(inTrash && !canOpenTrash) && (
        <DriveFileExplorer
          driveId={id}
          driveLabel={drive.label}
          drives={drives.data}
          path={path}
          onPathChange={onPathChange}
          viewerPath={viewerPath}
          onViewerPathChange={onViewerPathChange}
          selectPath={selectPath || null}
          onSelectPathApplied={clearSelectParam}
          initialMessageId={messageId}
          linkNavigation
          folderHref={folderHref}
          isAdmin={isAdmin}
          showTrashLink={canOpenTrash}
        />
      )}
    </Page>
  );
}

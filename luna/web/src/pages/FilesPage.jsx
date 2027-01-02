/* eslint-disable react-refresh/only-export-components -- page exports helpers used by tests */
import { memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Check, Eject, Ellipsis, FolderOpen, HardDrive, Lock, PlugZap, RefreshCw, Shield, Trash2, Unplug, X } from "lucide-react";
import Share from "@libreloom/ui/components/common/ShareIcon.jsx";
import Page from "@libreloom/ui/components/ui/Page.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import Callout from "@libreloom/ui/components/common/Callout.jsx";
import DriveStatusPill from "../components/common/DriveStatusPill.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { RowActionSheet } from "@libreloom/ui/components/ui/RowActionMenu.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import ModalErrorNotice from "@libreloom/ui/components/common/ModalErrorNotice.jsx";
import CollapsibleSection from "@libreloom/ui/components/common/CollapsibleSection.jsx";
import ValueDisplay from "@libreloom/ui/components/common/ValueDisplay.jsx";
import InspectModal from "../components/files/InspectModal.jsx";
import UnlockPrompt from "../components/drives/UnlockPrompt.jsx";
import DriveCard from "../components/drives/DriveCard.jsx";
import DriveStorageBar from "../components/drives/DriveStorageBar.jsx";
import useCanProtect from "../hooks/useCanProtect";
import useNavigationIntent from "../hooks/useNavigationIntent.js";
import FileSearchButton from "../components/files/FileSearchButton.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { InfoHint, TermHint, Tooltip } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import lazyWithPreload from "../lib/lazyWithPreload.js";
import { useAuth } from "../context/AuthContext";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import useStrandedErrorToast from "../hooks/useStrandedErrorToast";
import usePageTitle from "../hooks/usePageTitle.js";
import useReleaseInspectedDrive from "../hooks/useReleaseInspectedDrive.js";
import { apiErrorMessage, getDrives, getJson, postJson } from "../lib/api";
import { withDevMockDetected, isMockUnknownDrive, mockInspectResult } from "../lib/devMockDrives.js";
import { DRIVE_POLL_MS, detectedDrivesQueryOptions } from "../hooks/detectedDrives.js";
import { describeDriveHealth } from "../lib/driveHealth";
import { formatBytes } from "../lib/formatBytes.js";
import { isEncryptedDrive, isPresentDrive, isUnopenable, notAddedDrives } from "../lib/drives.js";
import useDriveHealth from "../hooks/useDriveHealth.js";
import DriveHealthDetails from "../components/files/DriveHealthDetails.jsx";
import { ROOT_TERM_HINT } from "../lib/rootTerm.js";
import { KIND_ALBUM, canSeeLinks, capsHint, capsLabel, sharedItemAction, sharedItemHref } from "../lib/access.js";
import { memberAccessRoots } from "../lib/shareTree.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import { afterPageReady } from "../lib/afterPageReady.js";
import { preloadFilePage } from "../lib/filePageLazy.js";
import { driveSource, fileListKey } from "../lib/fileSource.jsx";
import { recentsQuery } from "../lib/homeData.js";
import {
  prefetchDriveRoot,
  prefetchTargetsSequentially,
  rankDrivesForPrefetch,
  rankGrantsForPrefetch,
  savesData,
} from "../lib/predictiveFileCache.js";

// These sheets own large trees (the share roster, the protect flow, the format
// preview) that nobody needs until they open them. Keep each mounted once it has
// opened, so its animated close still plays.
const ShareSheet = lazyWithPreload(() => import("../components/share/ShareSheet.jsx"));
const ProtectSheet = lazyWithPreload(() => import("../components/files/ProtectSheet.jsx"));
const FormatDriveFlow = lazyWithPreload(() => import("../components/drives/FormatDriveFlow.jsx"));
const DriveEncryptionSheet = lazyWithPreload(() => import("../components/drives/DriveEncryptionSheet.jsx"));

const sheetFallback = (
  <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center"><Spinner /></div>
);

/** The Share action on a member's shared-item card, without the sheet's code. */
function MemberShareButton({ label, onClick }) {
  return (
    <Tooltip content="Share">
      <Button
        variant="ghost"
        surface="secondary"
        size="iconSm"
        aria-label={`Sharing for ${label}`}
        onClick={onClick}
      >
        <Share size={ICON_SIZE.sm} />
      </Button>
    </Tooltip>
  );
}

/** @param {number} n @param {string} one @param {string} many */
function pluralCount(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Plain-language count line for the add-drive preview (singular/plural).
 * @param {number} folders
 * @param {number} files
 * @param {number} [unreadable]
 */
export function inspectCountLine(folders, files, unreadable = 0) {
  const folderBit = pluralCount(folders, "folder", "folders");
  const fileBit = pluralCount(files, "file", "files");
  let line = `We found ${folderBit} and ${fileBit} on this drive`;
  if (unreadable > 0) {
    line += ` (${pluralCount(unreadable, "item", "items")} could not be read)`;
  }
  return `${line}.`;
}

function PermissionPill({ caps, file = false }) {
  const variant = caps === "full" ? "success" : caps === "upload" ? "warning" : "info";
  const label = capsLabel(caps, { file });
  const hint = capsHint(caps, { file });
  return (
    <Pill variant={variant}>
      {hint ? <TermHint content={hint}>{label}</TermHint> : label}
    </Pill>
  );
}

/** @param {string | undefined | null} fs */
function prettyFsType(fs) {
  if (!fs) return "";
  const key = String(fs).toLowerCase();
  const names = {
    exfat: "exFAT",
    vfat: "FAT",
    fat: "FAT",
    fat32: "FAT32",
    msdos: "FAT",
    ext2: "ext2",
    ext3: "ext3",
    ext4: "ext4",
    ntfs: "NTFS",
    ntfs3: "NTFS",
    xfs: "XFS",
    btrfs: "Btrfs",
    iso9660: "ISO disc image",
  };
  return names[key] || fs;
}

/**
 * Identity of a detected drive's media. Includes the size so a different card
 * or disk put into the same slot gets a fresh peek.
 * @param {{ name: string, model?: string, size_bytes?: number }} drive
 */
function detectedDriveKey(drive) {
  return `${drive.name}|${drive.model || ""}|${drive.size_bytes || 0}`;
}

/**
 * Collapsible tech details for a ready/read-only adopted drive.
 * Card-style CollapsibleSection (pill) + ValueDisplay rows — same pattern as
 * Sol settings disclosures / UserDetailPage profile table.
 * Storage lives outside (DriveStorageBar); this covers fs / partitions / connection.
 */
function AdoptedDriveDetails({ drive }) {
  const fsLabel = prettyFsType(drive.fs_type) || "Unknown";
  const device = drive.device ? String(drive.device) : "";

  const partitionsValue = device
    ? (drive.fs_type ? `${device} · ${fsLabel}` : device)
    : (drive.fs_type ? `One volume · ${fsLabel}` : "One volume");
  const connectionValue = device || "Plugged in";

  return (
    <CollapsibleSection title="Drive details" size="sm" mono pill surface="primary">
      <div className="flex flex-col gap-2" role="list" aria-label="Drive detail values">
        <ValueDisplay
          surface="primary"
          label={(
            <TermHint content="Scrambles everything on the drive so it can only be read with the password." surface="primary">
              Encryption
            </TermHint>
          )}
          value={drive.encrypted ? "Password protected" : "Off"}
        />
        <ValueDisplay
          surface="primary"
          label={(
            <TermHint content="How files are arranged on this drive. Most USB sticks use exFAT so phones, Macs, and PCs can all open them." surface="primary">
              File system
            </TermHint>
          )}
          value={fsLabel}
        />
        <ValueDisplay
          surface="primary"
          label={(
            <TermHint content="Sections of the drive that hold files. Many USB sticks have just one." surface="primary">
              Partitions
            </TermHint>
          )}
          value={partitionsValue}
        />
        <ValueDisplay
          surface="primary"
          label={(
            <TermHint content="The name the system gives this drive while it is plugged in, such as sda1. It can change when you plug the drive in again." surface="primary">
              Device connection
            </TermHint>
          )}
          value={connectionValue}
        />
      </div>
    </CollapsibleSection>
  );
}

/**
 * What the peek found, as card rows a person can act on.
 * `note` only appears when there's something to do about it.
 * @param {{ readable: boolean, encrypted?: boolean, needs_setup?: boolean, has_marker?: boolean, folders: number, files: number, sample?: { name: string }[] }} peek
 * @returns {{ value: string, includes: string, history: string, note: string }}
 */
export function describePeek(peek) {
  if (peek.encrypted) {
    return {
      value: "Protected with a password",
      includes: "",
      history: "",
      note: "Add drive asks for the password.",
    };
  }
  if (!peek.readable && peek.needs_setup) {
    return {
      value: "Blank, or a format Luna can't read",
      includes: "",
      history: "",
      note: "Using it with Luna erases what's on it.",
    };
  }
  if (!peek.readable) {
    return {
      value: "Can't read it",
      includes: "",
      history: "",
      note: "It may be blank or damaged. Using it with Luna erases what's on it.",
    };
  }
  if (peek.needs_setup) {
    return {
      value: "Installer disk",
      includes: "",
      history: "",
      note: "Using it with Luna erases what's on it.",
    };
  }
  const history = peek.has_marker ? "Used with Luna before" : "";
  const total = peek.folders + peek.files;
  if (total === 0) return { value: "Empty", includes: "", history, note: "" };
  const names = (peek.sample || []).map((e) => e.name);
  const more = total - names.length;
  return {
    value: `${pluralCount(peek.folders, "folder", "folders")}, ${pluralCount(peek.files, "file", "files")}`,
    includes: names.length > 0 ? `${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}` : "",
    history,
    note: "",
  };
}

/**
 * Facts for a drive that hasn't been added yet, as table rows.
 * `note` only appears when there's something to do about it.
 * @param {{ isPending: boolean, isError: boolean, data?: any }} peek
 * @returns {{ rows: { label: string, value: string }[], note: string }}
 */
function detectedFacts(peek) {
  if (peek.isPending) {
    return {
      rows: [{ label: "On the drive", value: "Looking inside…" }],
      note: "",
    };
  }
  // A failed look says nothing about the drive itself (Add drive can still
  // open it), so show nothing rather than guess; the query retries below.
  if (peek.isError || !peek.data) return { rows: [], note: "" };
  const info = describePeek(peek.data);
  return {
    rows: [
      { label: "On the drive", value: info.value },
      ...(info.history ? [{ label: "History", value: info.history }] : []),
    ],
    note: info.note,
  };
}

/**
 * Facts for a drive, as the same label/value rows the Drive details use.
 */
function DriveFacts({ rows }) {
  if (rows.length === 0) return null;
  return (
    <div className="flex flex-col gap-2" role="list" aria-label="Drive facts">
      {rows.map((row) => (
        <ValueDisplay
          key={row.label}
          surface="primary"
          label={row.label}
          value={row.value}
        />
      ))}
    </div>
  );
}

/**
 * A drive Luna hasn't added. "Add drive" opens the Add-drive window, which is
 * where a drive that has to be erased first hands off to FormatDriveFlow; the
 * card itself never offers to erase. `onShowProgress` reopens a running erase.
 */
const DetectedCard = memo(
/** @param {{ drive: any, onOpen: (drive: any) => void, onShowProgress?: (drive: any) => void }} props */
function DetectedCard({ drive, onOpen, onShowProgress }) {
  // A card reader with nothing in it reports a size of 0.
  const empty = !drive.size_bytes;
  const title = drive.model || "New drive";
  const fs = prettyFsType(drive.fs_type);
  const kind = drive.usb ? "USB drive" : drive.removable ? "Removable drive" : "Built-in drive";
  // A read-only look inside (lunad mounts it read-only and lets go again).
  const queryFn = () => {
    if (isMockUnknownDrive(drive.name)) {
      const mock = mockInspectResult();
      return Promise.resolve({ ...mock, sample: mock.entries });
    }
    return getJson(`/api/v1/drives/${encodeURIComponent(drive.name)}/peek`);
  };
  const peek = useQuery({
    queryKey: ["drive-peek", detectedDriveKey(drive)],
    queryFn,
    enabled: !empty && !drive.formatting,
    // A good answer is kept for as long as this media stays in; a failed one
    // is tried again so one hiccup doesn't stick until the page reloads.
    staleTime: Infinity,
    retry: 1,
    refetchInterval: (query) => (query.state.status === "error" ? 15_000 : false),
    refetchOnWindowFocus: false,
  });
  // The shelf is the card's one action: add it, or reopen the erase that is
  // already running. Members never see this card; only an Admin gets the id.
  const action = drive.formatting
    ? drive.format_id && onShowProgress
      ? { label: "Show progress", onClick: () => onShowProgress(drive) }
      : null
    : { label: "Add drive", onClick: () => onOpen(drive), disabled: empty };

  const facts = empty || drive.formatting
    ? { rows: [], note: "" }
    : detectedFacts(peek);

  return (
    <DriveCard icon={<HardDrive size={ICON_SIZE.lg} />} title={title} action={action} className="max-w-3xl">
      <div className="flex flex-col gap-2">
        <DriveFacts
          rows={[
            { label: "Size", value: empty ? "Nothing inserted" : formatBytes(drive.size_bytes) },
            ...facts.rows,
          ]}
        />
        {drive.formatting ? (
          <p className="text-sm">Being erased and set up. This drive is unavailable until that finishes.</p>
        ) : null}
        {facts.note ? <Callout tone="warning" surface="primary">{facts.note}</Callout> : null}
        {drive.read_only ? (
          <Callout tone="warning" surface="primary">Read-only: Luna can&apos;t save files to this drive.</Callout>
        ) : null}
        <CollapsibleSection title="Drive details" size="sm" mono pill surface="primary">
          <div className="flex flex-col gap-2" role="list" aria-label="Drive detail values">
            <ValueDisplay surface="primary" label="Kind" value={kind} />
            <ValueDisplay
              surface="primary"
              label={(
                <TermHint content="How files are arranged on this drive. Most USB sticks use exFAT so phones, Macs, and PCs can all open them." surface="primary">
                  File system
                </TermHint>
              )}
              value={fs || "Unknown"}
            />
          </div>
        </CollapsibleSection>
      </div>
    </DriveCard>
  );
});

/**
 * A physical LUKS drive whose container is closed. We only know the hardware:
 * no drive label from Luna, no storage bar, no files. Its password opens it.
 * "Add drive" opens the inspect window, which still lets someone erase a drive
 * whose password is lost.
 */
const LockedPhysicalCard = memo(
  /** @param {{ drive: any, onOpen: (drive: any) => void }} props */
  function LockedPhysicalCard({ drive, onOpen }) {
    const title = drive.model || "Encrypted drive";
    const action = drive.size_bytes ? { label: "Details and erase", onClick: () => onOpen(drive) } : null;
    return (
      <DriveCard
        icon={<HardDrive size={ICON_SIZE.lg} />}
        title={title}
        status={(
          <Pill variant="warning">
            <Lock size={ICON_SIZE.xs} aria-hidden="true" /> Locked
          </Pill>
        )}
        action={action}
        className="max-w-3xl"
      >
        <div className="flex flex-col gap-2">
          <ValueDisplay
            surface="primary"
            label="Size"
            value={drive.size_bytes ? formatBytes(drive.size_bytes) : "Unknown"}
          />
        </div>
        <div className="mt-3">
          <UnlockPrompt deviceName={drive.name} surface="primary" />
        </div>
      </DriveCard>
    );
  },
);

const ERASING_MESSAGE =
  "Being erased and set up. This drive is unavailable until that finishes.";
const CANT_OPEN_HINT =
  "Unplug the drive, wait a few seconds, and plug it back in. If Luna still cannot open it, the drive may be damaged.";

/**
 * The drive's status pill, plus the sheet its trailing segment opens. The open
 * state lives here, not in the card: a sheet is a portal, so it can be mounted
 * from inside the pill, and opening it then re-renders the pill and the sheet
 * instead of the whole card and its storage bar behind the overlay.
 *
 * @param {{
 *   drive: { id: string, state: string, label?: string, mounted?: boolean, encrypted?: boolean },
 *   health: import("../lib/driveHealth.js").DriveHealthReport | null | undefined,
 *   actions: import("@libreloom/ui/components/ui/RowActionMenu.jsx").RowAction[],
 * }} props
 */
function DriveStatusSheet({ drive, health, actions }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <DriveStatusPill
        drive={drive}
        health={health}
        onActions={actions.length > 0 ? () => setOpen(true) : undefined}
      />
      <ModalCard open={open} title={drive.label} size="sm" onClose={() => setOpen(false)}>
        {({ close }) => <RowActionSheet actions={actions} close={close} />}
      </ModalCard>
    </>
  );
}

const AdoptedCard = memo(
/**
 * @param {{
 *   drive: any,
 *   showHealth: boolean,
 *   onEject: (drive: any) => void,
 *   onRemove: (drive: any) => void,
 *   onShare?: (drive: any) => void,
 *   onProtect?: (drive: any) => void,
 *   onShowProgress?: (drive: any) => void,
 *   onEncryption?: (drive: any) => void,
 *   onRescan?: (drive: any) => void,
 *   onPrefetch?: (driveId: string, immediate: boolean) => void,
 *   onCancelPrefetch?: () => void,
 * }} props
 */
function AdoptedCard({
  drive,
  showHealth,
  onEject,
  onRemove,
  onShare,
  onProtect,
  onShowProgress,
  onEncryption,
  onRescan,
  onPrefetch,
  onCancelPrefetch,
}) {
  const location = useLocation();
  const cardRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const unopenable = isUnopenable(drive);
  // Ready means Luna can open it: the storage bar, Browse and the other drive
  // actions apply.
  const erasing = drive.formatting === true;
  const ready = (drive.state === "as_is" || drive.state === "readonly") && !unopenable && !erasing;
  const health = useDriveHealth(drive, !!showHealth);
  const summary = useQuery({
    queryKey: ["drive-summary", drive.id],
    queryFn: () => getJson(`/api/v1/drives/${drive.id}/summary`),
    enabled: ready,
    staleTime: 30_000,
    refetchInterval: ready ? 60_000 : false,
  });
  // The status pill's trailing segment opens this drive's rare actions.
  const copy = showHealth && health.data ? describeDriveHealth(health.data) : null;
  const alert = driveStatusAlert(drive, copy);
  const [actionsOpen, setActionsOpen] = useState(false);
  const hashId = `drive-${drive.id}`;
  const targeted = location.hash === `#${hashId}`;
  /** @type {import("@libreloom/ui/components/ui/RowActionMenu.jsx").RowAction[]} */
  const actions = [
    onShare && ready && { key: "share", label: "Share", icon: Share, run: () => onShare(drive) },
    onProtect && ready && { key: "backup", label: "Back up", icon: Shield, run: () => onProtect(drive) },
    // A disconnected encrypted drive may be a closed LUKS container, so the
    // sheet opens to explain it and its actions stay off.
    onEncryption && (ready || (drive.state === "missing" && isEncryptedDrive(drive))) && { key: "encryption", label: "Encryption", icon: Lock, run: () => onEncryption(drive) },
    onRescan && ready && drive.state === "as_is" && { key: "rescan", label: "Rescan", icon: RefreshCw, run: () => onRescan(drive) },
    showHealth && ready && { key: "eject", label: "Eject safely", icon: Unplug, run: () => onEject(drive) },
    showHealth && { key: "remove", label: "Remove", icon: Trash2, danger: true, run: () => onRemove(drive) },
  ].filter(Boolean);

  // Home links to #drive-{id}. The drives load after the page does, so the
  // browser's own hash scrolling can't find the card; do it once it shows.
  const scrolledFor = useRef("");
  useEffect(() => {
    if (!targeted || scrolledFor.current === location.key || !cardRef.current) return;
    scrolledFor.current = location.key;
    cardRef.current.scrollIntoView?.({
      behavior: motionIsInstant() ? "auto" : "smooth",
      block: "start",
    });
  }, [targeted, location.key]);

  // The shelf is the card's one action: open the drive, or reopen the erase
  // that is already running. No Erase button — erasing is never an action of
  // its own, only a step inside a flow that needs it (FormatDriveFlow).
  const shelf = erasing
    ? drive.format_id && onShowProgress
      ? { label: "Show progress", onClick: () => onShowProgress(drive) }
      : null
    : ready
      ? {
        label: "Open",
        to: `/files/${drive.id}`,
        ...(onPrefetch ? {
          onMouseEnter: () => onPrefetch(drive.id, false),
          onMouseLeave: onCancelPrefetch,
          onFocus: () => onPrefetch(drive.id, true),
          onPointerDown: () => onPrefetch(drive.id, true),
        } : {}),
      }
      : null;

  return (
    <div id={hashId} ref={cardRef} className="scroll-mt-4">
      <DriveCard
        icon={<HardDrive size={ICON_SIZE.lg} />}
        title={drive.label}
        status={
          alert ? undefined : (
            /* One LayeredPill: the drive's status, with its rare actions as the
               pill's trailing segment. It sits in the panel's top-right corner;
               the arrow disc on the tray opens the drive. */
            <DriveStatusSheet drive={drive} health={health.data} actions={actions} />
          )
        }
        action={shelf}
        className="max-w-3xl"
      >
        {alert ? (
          /* One structured alert replaces the corner pill for problem states:
             mono title, tone icon, explanation, and the actions button. */
          <Callout
            tone={alert.tone}
            surface="primary"
            title={alert.title}
            action={actions.length > 0 ? (
              <Button
                type="button"
                size="iconSm"
                variant="outline"
                surface="primary"
                tooltip={`Actions for ${drive.label || "this drive"}`}
                onClick={() => setActionsOpen(true)}
              >
                <Ellipsis size={ICON_SIZE.sm} aria-hidden="true" />
              </Button>
            ) : null}
          >
            {alert.body}
            {alert.hint ? <> <InfoHint content={alert.hint} surface="primary" /></> : null}
          </Callout>
        ) : null}
        {ready ? (
          <div className={alert ? "mt-3 space-y-3" : "space-y-3"}>
            <DriveStorageBar summary={summary} />
            {copy ? <DriveHealthDetails health={health.data} defaultOpen={targeted} surface="primary" /> : null}
            <AdoptedDriveDetails drive={drive} />
          </div>
        ) : null}
      </DriveCard>
      {alert ? (
        <ModalCard open={actionsOpen} title={drive.label} size="sm" onClose={() => setActionsOpen(false)}>
          {({ close }) => <RowActionSheet actions={actions} close={close} />}
        </ModalCard>
      ) : null}
    </div>
  );
});

/**
 * Why Remove leaves the drive database on the drive, or "" when Remove deletes
 * it. Mirrors DriveManager::remove: a missing, ejected or read-only drive
 * can't be written, so lunad only forgets it.
 * @param {{ state?: string }} drive
 */
function removeKeepsDriveDatabase(drive) {
  if (drive.state === "missing") return "unplugged";
  if (drive.state === "ejected") return "ejected";
  if (drive.state === "readonly") return "read only";
  return "";
}

/**
 * One structured alert for a drive that needs attention, or null when it's
 * fine. The title names the state; the body gives the one thing to do or know.
 * @param {any} drive
 * @param {ReturnType<typeof describeDriveHealth>} copy
 * @returns {{ title: string, tone: "warning" | "error", body: string, hint?: string } | null}
 */
function driveStatusAlert(drive, copy) {
  if (drive.state === "missing") {
    return {
      title: drive.encrypted ? "Not connected" : "Unplugged",
      tone: "warning",
      body: drive.encrypted
        ? "Plug it in and unlock it from Locked drives on the Files page."
        : "Plug it in. If it is already plugged in, unplug it and plug it in again.",
    };
  }
  if (drive.state === "ejected") {
    return {
      title: "Ejected",
      tone: "warning",
      body: drive.encrypted
        ? "Unplug it and plug it back in, then unlock it with its password."
        : "To use its files again, unplug it and plug it back in.",
    };
  }
  if (drive.formatting) {
    return {
      title: "Being erased and set up",
      tone: "warning",
      body: ERASING_MESSAGE.replace("Being erased and set up. ", ""),
    };
  }
  if (isUnopenable(drive)) {
    return {
      title: "Can't open",
      tone: "error",
      body: "Its files and free space aren't available.",
      hint: CANT_OPEN_HINT,
    };
  }
  if (copy && copy.verdict === "failing") {
    return {
      title: copy.pill.label,
      tone: "error",
      body: copy.summary.replace(/^This drive is failing\.\s*/, ""),
      hint: copy.hint,
    };
  }
  if (copy && copy.verdict === "watch") {
    return {
      title: copy.pill.label,
      tone: "warning",
      body: copy.summary,
      hint: copy.hint,
    };
  }
  if (drive.state === "readonly") {
    return {
      title: "Read only",
      tone: "warning",
      body: "Luna tried to save a test file here and could not. A write-lock switch on the drive or a file system error can cause this.",
    };
  }
  return null;
}

/**
 * A titled group of drive cards under the main grid. The heading carries the id
 * Home links to, so the page can scroll to the group once its drives
 * have loaded.
 *
 * @param {{
 *   id: string,
 *   title: string,
 *   hint: string,
 *   headingRef?: { current: HTMLDivElement | null },
 *   children: React.ReactNode,
 * }} props
 */
function DriveGroup({ id, title, hint, headingRef, children }) {
  const titleId = `${id}-title`;
  return (
    <section aria-labelledby={titleId} className="mt-10">
      <div id={id} ref={headingRef} className="mb-4 flex items-center gap-2 scroll-mt-6">
        <h2 id={titleId} className="font-mono text-sm text-secondary">{title}</h2>
        <InfoHint surface="primary" content={hint} />
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 md:grid-cols-[repeat(auto-fit,minmax(min(100%,28rem),1fr))]">
        {children}
      </div>
    </section>
  );
}

export default function FilesPage() {
  usePageTitle("Files");
  const { addToast } = useToast();
  const releaseInspectedDrive = useReleaseInspectedDrive();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const drives = useQuery({
    queryKey: ["drives"],
    queryFn: getDrives,
    // Keep pace with detected reconcile so Ejected sticks after umount/reconcile.
    refetchInterval: DRIVE_POLL_MS,
  });
  const detected = useQuery(detectedDrivesQueryOptions(isAdmin));
  const [inspectFor, setInspectFor] = useState(null);
  const [ejectTarget, setEjectTarget] = useState(null);
  const [removeTarget, setRemoveTarget] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [sharingDrive, setSharingDrive] = useState(null);
  const [shareSheetMounted, setShareSheetMounted] = useState(false);
  const [protectingDrive, setProtectingDrive] = useState(null);
  const [protectSheetMounted, setProtectSheetMounted] = useState(false);
  // The one erase window. `device` is the disk to look at; `format_id` reopens a run in progress.
  const [eraseDevice, setEraseDevice] = useState(null);
  const [eraseOpen, setEraseOpen] = useState(false);
  const [eraseSession, setEraseSession] = useState(0);
  // Set only when the erase is a Protect: the flow turns it into an encrypted drive.
  const [erasePassword, setErasePassword] = useState(/** @type {string | undefined} */ (undefined));
  // Keep the id, not a drive snapshot: the encryption sheet follows live polls
  // when the drive is locked, unlocked, unplugged or erased while it is open.
  const [encryptionDriveId, setEncryptionDriveId] = useState(null);
  const [encryptionSheetMounted, setEncryptionSheetMounted] = useState(false);
  const encryptionDrive = useMemo(
    () => (drives.data || []).find((drive) => drive.id === encryptionDriveId) || null,
    [drives.data, encryptionDriveId],
  );
  const openErase = useCallback((device, password = undefined) => {
    setErasePassword(password);
    setEraseDevice(device);
    setEraseSession((n) => n + 1);
    setEraseOpen(true);
  }, []);
  // Sheets stay mounted after their first open so ModalCard's close animation plays.
  const closeErase = () => { setEraseOpen(false); setErasePassword(undefined); };
  const openShare = useCallback((target) => {
    setShareSheetMounted(true);
    setSharingDrive(target);
  }, []);
  const protectAvailable = useCanProtect(isAdmin);
  const unknownDrives = useMemo(
    () => notAddedDrives(withDevMockDetected(detected.data), drives.data),
    [detected.data, drives.data],
  );
  // Home's "New drive detected" card links to #unrecognized-drives. The drives load after
  // the page does, so the browser's own hash scrolling can't find the section; do it once it shows.
  const location = useLocation();
  const unrecognizedRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const scrolledFor = useRef("");
  const waitingCount = unknownDrives.length;
  useEffect(() => {
    if (location.hash !== "#unrecognized-drives" || waitingCount === 0) return;
    if (scrolledFor.current === location.key || !unrecognizedRef.current) return;
    scrolledFor.current = location.key;
    unrecognizedRef.current.scrollIntoView({
      behavior: motionIsInstant() ? "auto" : "smooth",
      block: "start",
    });
  }, [location.hash, location.key, waitingCount]);
  const access = useQuery({
    queryKey: ["my-access"],
    queryFn: () => getJson("/api/v1/me/access"),
    enabled: user?.role === "user",
  });

  const inspect = useMutation({
    mutationFn: (/** @type {any} */ drive) => {
      // Frontend-only review fixture: no real block device, so skip lunad.
      if (
        isMockUnknownDrive(drive?.name)
        && !detected.data?.some((real) => real.name === drive.name)
      ) {
        return Promise.resolve(mockInspectResult());
      }
      return postJson(`/api/v1/drives/${drive.name}/inspect`, {});
    },
  });

  const adopt = useMutation({
    mutationFn: (/** @type {{ drive: any, label: string }} */ { drive, label }) =>
      postJson(`/api/v1/drives/${drive.name}/adopt`, { label }),
    onSuccess: () => {
      // InspectModal closes via ModalCard's animated close (not an instant unmount).
      addToast({ type: "success", message: "Drive added." });
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: ["drives"] });
      queryClient.invalidateQueries({ queryKey: ["drives-detected"] });
    },
    onError: () => {
      haptic("error");
    },
  });
  const { mutate: inspectDrive, reset: resetInspect } = inspect;
  const { reset: resetAdopt } = adopt;
  const openDetectedDrive = useCallback((drive) => {
    resetInspect();
    resetAdopt();
    setInspectFor(drive);
    inspectDrive(drive);
  }, [resetInspect, resetAdopt, inspectDrive]);
  // Home's single-drive "Add drive" button asks for the window straight away, once.
  const { pending: openAddDrive, consume: consumeOpenAddDrive } = useNavigationIntent("openAddDrive");
  useEffect(() => {
    if (!openAddDrive) return;
    const ready = unknownDrives.filter((d) => !d.formatting && d.size_bytes);
    if (unknownDrives.length !== 1 || ready.length !== 1) return;
    consumeOpenAddDrive();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- opens the window Home asked for
    openDetectedDrive(ready[0]);
  }, [openAddDrive, consumeOpenAddDrive, unknownDrives, openDetectedDrive]);
  const showDetectedProgress = useCallback((drive) => {
    openErase({ name: drive.name, model: drive.model, label: drive.model || "", format_id: drive.format_id });
  }, [openErase]);
  const showAdoptedProgress = useCallback((drive) => {
    openErase({ name: drive.device, label: drive.label, format_id: drive.format_id });
  }, [openErase]);
  // Looking at a drive takes its lock, so let go of the read-only look before
  // the erase window opens. A failed release has no inline home here, so toast it.
  const startEraseHandoff = async (d, password) => {
    try {
      await releaseInspectedDrive(d);
    } catch (err) {
      addToast({
        type: "error",
        message: apiErrorMessage(err, "Luna couldn't let go of this drive. Try again."),
      });
      return;
    }
    setInspectFor(null);
    inspect.reset();
    adopt.reset();
    openErase({ name: d.name, model: d.model, label: d.model || "", format_id: d.format_id }, password);
  };
  const shareDrive = useCallback((drive) => openShare({ id: drive.id, path: "" }), [openShare]);
  const protectDrive = useCallback((drive) => {
    setProtectSheetMounted(true);
    setProtectingDrive({ id: drive.id, path: "" });
  }, []);
  const openEncryption = useCallback((drive) => {
    setEncryptionSheetMounted(true);
    setEncryptionDriveId(drive.id);
  }, []);
  const grants = useMemo(() => memberAccessRoots(access.data).filter((grant) => grant.kind !== KIND_ALBUM), [access.data]);
  const driveById = useMemo(
    () => new Map((drives.data || []).map((drive) => [drive.id, drive])),
    [drives.data],
  );
  // Registered drives stay registered, disconnected rows included (closed
  // encrypted drives have state "missing"). A drive being erased stays in the
  // main list, where its progress shows.
  const otherDrives = useMemo(() => drives.data || [], [drives.data]);
  // Predictive root caching: warm the FilePage chunk and the top 3 recent
  // (then display-order) drive roots once /files settles, plus hover/press
  // intent on every ready drive or shared folder card.
  const hoverPrefetchTimer = useRef(0);
  const cancelHoverPrefetch = useCallback(() => {
    window.clearTimeout(hoverPrefetchTimer.current);
    hoverPrefetchTimer.current = 0;
  }, []);
  const scheduleIntentPrefetch = useCallback((driveId, path = "", immediate = false) => {
    if (!driveId || savesData()) return;
    cancelHoverPrefetch();
    const run = () => {
      preloadFilePage();
      void prefetchDriveRoot(queryClient, driveId, path);
    };
    if (immediate) run();
    else hoverPrefetchTimer.current = window.setTimeout(run, 60);
  }, [cancelHoverPrefetch, queryClient]);
  useEffect(() => cancelHoverPrefetch, [cancelHoverPrefetch]);
  const prefetchAdminDrive = useCallback(
    (driveId, immediate) => scheduleIntentPrefetch(driveId, "", immediate),
    [scheduleIntentPrefetch],
  );

  // Subscribe reactively to server recents populated by AuthProvider/Home
  // without issuing an extra /api/v1/me/recents request from /files itself.
  const recents = useQuery({ ...recentsQuery(user?.username), enabled: false });
  const serverRecents = recents.data;
  const topPrefetchKey = useMemo(() => {
    if (!user) return "";
    if (user.role === "user") {
      const ranked = rankGrantsForPrefetch(grants, driveById, {
        username: user.username,
        serverRecents: Array.isArray(serverRecents) ? serverRecents : undefined,
      });
      return ranked.length > 0
        ? JSON.stringify(ranked.map((grant) => ({ driveId: grant.drive_id, path: grant.path || "" })))
        : "";
    }
    const ranked = rankDrivesForPrefetch(otherDrives, {
      username: user.username,
      serverRecents: Array.isArray(serverRecents) ? serverRecents : undefined,
    });
    return ranked.length > 0
      ? JSON.stringify(ranked.map((drive) => ({ driveId: drive.id, path: "" })))
      : "";
  }, [user, grants, driveById, otherDrives, serverRecents]);

  useEffect(() => {
    if (!topPrefetchKey || savesData()) return undefined;
    /** @type {Array<{ driveId: string, path: string }>} */
    const targets = JSON.parse(topPrefetchKey);
    const controller = new AbortController();
    const cancelIdle = afterPageReady(
      queryClient,
      () => {
        void prefetchTargetsSequentially(queryClient, targets, { signal: controller.signal });
      },
      { quietMs: 250, timeout: 1200 },
    );
    return () => {
      cancelIdle();
      controller.abort();
    };
  }, [topPrefetchKey, queryClient]);
  // Physical LUKS sticks whose container is closed: what we know is hardware,
  // not a drive label or whether the drive was added before.
  const lockedPhysical = useMemo(
    () => (detected.data || []).filter((drive) => drive.locked === true),
    [detected.data],
  );
  // Drives Luna has not added enter the add-drive flow. Encrypted physical
  // devices are not listed as unrecognized; closed ones are under Locked drives.
  const unrecognizedDrives = unknownDrives;

  const eject = useMutation({
    mutationFn: (/** @type {any} */ drive) => postJson(`/api/v1/drives/${drive.id}/eject`, {}),
    onSuccess: (_data, drive) => {
      addToast({ type: "success", message: "Drive ejected. You can unplug it now." });
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: ["drives"] });
      queryClient.invalidateQueries({ queryKey: ["drives-detected"] });
      if (drive?.id) queryClient.invalidateQueries({ queryKey: fileListKey(driveSource, drive.id) });
    },
    onError: (err) => {
      haptic("error");
      setActionError(apiErrorMessage(err, "Luna couldn't eject this drive safely."));
    },
  });

  const remove = useMutation({
    mutationFn: (/** @type {any} */ drive) => postJson(`/api/v1/drives/${drive.id}/remove`, {}),
    onSuccess: (_data, drive) => {
      addToast({ type: "success", message: "Drive removed." });
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: ["drives"] });
      queryClient.invalidateQueries({ queryKey: ["drives-detected"] });
      if (drive?.id) queryClient.invalidateQueries({ queryKey: fileListKey(driveSource, drive.id) });
    },
    onError: (err) => {
      haptic("error");
      setActionError(apiErrorMessage(err, "Luna couldn't remove this drive."));
    },
  });

  const rescan = useMutation({
    mutationFn: (/** @type {any} */ drive) => postJson(`/api/v1/drives/${drive.id}/rescan`, {}),
    onSuccess: () => {
      // The sheet closes when the action starts; Photos' status shows the
      // background work and reports completion there.
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: ["photos-status"] });
      queryClient.invalidateQueries({ queryKey: ["photos"] });
      queryClient.invalidateQueries({ queryKey: ["photos-places"] });
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
    },
    onError: (err) => {
      haptic("error");
      addToast({
        type: "error",
        message: apiErrorMessage(err, "Luna couldn't rescan this drive. Try again."),
      });
    },
  });

  const adoptError = adopt.isError
    ? apiErrorMessage(adopt.error, "Luna couldn't add this drive. Try again.")
    : null;

  const actionModalOpen = ejectTarget != null || removeTarget != null || inspectFor != null;
  useStrandedErrorToast(actionError, actionModalOpen, () => setActionError(null));

  if (user?.role === "user") {
    return (
      <Page title="Files" titleId="files-title" rightContent={<FileSearchButton />}>
        <div className="m-late grid grid-cols-[minmax(0,1fr)] items-start gap-4 md:grid-cols-2">
          {grants.map((grant) => {
            // Browse and share only when the drive is connected and open.
            const drive = driveById.get(grant.drive_id);
            const present = drive != null && isPresentDrive(drive);
            const unavailable = drive != null && !present
              && (drive.state === "missing" || drive.state === "ejected");
            return (
            <Card key={grant.id} icon={FolderOpen} title={grant.name || grant.drive_label} noHeightAnim={false}>
              <p className="text-primary text-sm">
                {grant.path ? <InlinePill>{`${grant.drive_label} · ${grant.path}`}</InlinePill> : "Whole drive"}
              </p>
              {unavailable && (
                <p className="text-primary text-sm mt-3">
                  {drive.state === "missing"
                    ? (drive.encrypted
                      ? "This drive is not connected. Ask an Admin to plug it in or unlock it."
                      : "This drive is unplugged. Ask an Admin to plug it in.")
                    : "This drive is ejected. Ask an Admin to plug it back in."}
                </p>
              )}
              <div className="mt-3 flex items-center justify-between gap-3">
                <PermissionPill caps={grant.caps} file={grant.is_file === true} />
                <div className="flex items-center gap-2">
                  {present && (
                  <Button size="sm" variant="primary" asChild>
                    <Link
                      to={sharedItemHref(grant)}
                      onMouseEnter={grant.is_file ? undefined : () => scheduleIntentPrefetch(grant.drive_id, grant.path || "", false)}
                      onMouseLeave={grant.is_file ? undefined : cancelHoverPrefetch}
                      onFocus={grant.is_file ? undefined : () => scheduleIntentPrefetch(grant.drive_id, grant.path || "", true)}
                      onPointerDown={grant.is_file ? undefined : () => scheduleIntentPrefetch(grant.drive_id, grant.path || "", true)}
                    >
                      {sharedItemAction(grant)} <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" />
                    </Link>
                  </Button>
                  )}
                  {present && canSeeLinks(grant.caps) && (
                    <MemberShareButton
                      label={grant.path || grant.drive_label}
                      onClick={() => openShare({ id: grant.drive_id, path: grant.path || "" })}
                    />
                  )}
                </div>
              </div>
            </Card>
            );
          })}
        </div>
        {access.isError && (
          <EmptyState
            icon={FolderOpen}
            title="Luna couldn't load what is shared with you"
            description={apiErrorMessage(access.error, "Try again in a moment.")}
            action={
              <Button size="sm" variant="primary" loading={access.isFetching} onClick={() => access.refetch()}>
                <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                Try again
              </Button>
            }
          />
        )}
        {access.isSuccess && grants.length === 0 && (
          <EmptyState
            icon={FolderOpen}
            title="Nothing shared with you yet"
            description="Ask an Admin to share a folder, drive, or file with you."
          />
        )}
        {shareSheetMounted && (
          <Suspense fallback={sheetFallback}>
            <ShareSheet
              open={sharingDrive != null}
              subject={
                sharingDrive
                  ? { kind: "path", driveId: sharingDrive.id, path: sharingDrive.path || "" }
                  : null
              }
              onClose={() => setSharingDrive(null)}
            />
          </Suspense>
        )}
      </Page>
    );
  }

  const renderDrive = (/** @type {any} */ drive) => (
    <AdoptedCard
      key={drive.id}
      drive={drive}
      showHealth
      onEject={setEjectTarget}
      onRemove={setRemoveTarget}
      onShare={shareDrive}
      onProtect={protectAvailable ? protectDrive : undefined}
      onShowProgress={isAdmin ? showAdoptedProgress : undefined}
      onEncryption={isAdmin ? openEncryption : undefined}
      onRescan={isAdmin ? rescan.mutate : undefined}
      onPrefetch={prefetchAdminDrive}
      onCancelPrefetch={cancelHoverPrefetch}
    />
  );

  const renderDetected = (/** @type {any} */ drive) => (
    <DetectedCard
      key={drive.name}
      drive={drive}
      onShowProgress={showDetectedProgress}
      onOpen={openDetectedDrive}
    />
  );

  const renderLockedPhysical = (/** @type {any} */ drive) => (
    <LockedPhysicalCard key={drive.name} drive={drive} onOpen={openDetectedDrive} />
  );

  return (
    <Page title="Files" titleId="files-title" rightContent={<FileSearchButton />}>
      {drives.isError && !drives.data && (
        <Card icon={HardDrive} title="Luna couldn't load your drives" className="m-late mb-6">
          <p className="text-primary text-sm">
            {apiErrorMessage(drives.error, "Try again in a moment.")}
          </p>
          <Button size="sm" variant="primary" className="mt-3" loading={drives.isFetching} onClick={() => drives.refetch()}>
            <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
            Try again
          </Button>
        </Card>
      )}

      {drives.isSuccess && (drives.data || []).length === 0 && (
        <Card icon={PlugZap} title="No drives yet" className="m-late mb-6">
          <p className="text-primary text-sm">
            Plug a USB drive into Luna to get started.
          </p>
        </Card>
      )}

      {otherDrives.length > 0 && (
        <div className="m-late grid grid-cols-[minmax(0,1fr)] items-start gap-5 md:grid-cols-[repeat(auto-fit,minmax(min(100%,28rem),1fr))] mb-6">
          {otherDrives.map(renderDrive)}
        </div>
      )}

      {isAdmin && lockedPhysical.length > 0 && (
        <div className="m-late"><DriveGroup
          id="locked-drives"
          title="Locked drives"
          hint="Enter the password for a drive to open it and see what it is."
        >
          {lockedPhysical.map(renderLockedPhysical)}
        </DriveGroup></div>
      )}

      {isAdmin && unrecognizedDrives.length > 0 && (
        <div className="m-late"><DriveGroup
          id="unrecognized-drives"
          title="Unrecognized drives"
          hint="Luna shows what's on a drive before adding it, and changes nothing until you confirm."
          headingRef={unrecognizedRef}
        >
          {unrecognizedDrives.map(renderDetected)}
        </DriveGroup></div>
      )}

      {shareSheetMounted && (
        <Suspense fallback={sheetFallback}>
          <ShareSheet
            open={sharingDrive != null}
            subject={
              sharingDrive
                ? { kind: "path", driveId: sharingDrive.id, path: sharingDrive.path || "" }
                : null
            }
            onClose={() => setSharingDrive(null)}
          />
        </Suspense>
      )}
      {protectSheetMounted && (
        <Suspense fallback={sheetFallback}>
          <ProtectSheet
            open={protectingDrive != null}
            driveId={protectingDrive?.id || ""}
            path={protectingDrive?.path || ""}
            onClose={() => setProtectingDrive(null)}
          />
        </Suspense>
      )}
      <ModalCard
        open={ejectTarget != null}
        title="Eject this drive safely?"
        onClose={() => {
          setActionError(null);
          setEjectTarget(null);
        }}
      >
        {({ close }) => (
          <>
            <p className="text-primary text-sm">
              Luna finishes saving files to{" "}
              <InlinePill>{ejectTarget?.label}</InlinePill>, then closes it. To
              use it again, unplug it and plug it back in.
            </p>
            <ModalErrorNotice error={actionError} />
            <div className="mt-4 flex gap-3">
              <Button
                variant="accent"
                loading={eject.isPending}
                onClick={() => {
                  if (!ejectTarget) return;
                  eject.mutateAsync(ejectTarget)
                    .then(() => close())
                    .catch(() => {});
                }}
              >
                <Eject size={ICON_SIZE.sm} aria-hidden="true" />
                Eject safely
              </Button>
              <Button variant="outline" onClick={close}><X size={ICON_SIZE.sm} aria-hidden="true" /> Cancel</Button>
            </div>
          </>
        )}
      </ModalCard>
      <ModalCard
        open={removeTarget != null}
        title="Remove this drive?"
        onClose={() => {
          setActionError(null);
          setRemoveTarget(null);
        }}
      >
        {({ close }) => (
          <>
            <p className="text-primary text-sm">
              {removeTarget && removeKeepsDriveDatabase(removeTarget) ? (
                <>
                  Luna stops using{" "}
                  <InlinePill>{removeTarget.label}</InlinePill>. Its drive
                  database stays on the drive because the drive is{" "}
                  {removeKeepsDriveDatabase(removeTarget)}. Your files stay on
                  the drive, but shares and links to it stop working.
                </>
              ) : (
                <>
                  Luna stops using{" "}
                  <InlinePill>{removeTarget?.label}</InlinePill> and deletes its
                  drive database from the drive. This deletes the albums and
                  favorites for this drive, and hides its private items from
                  everyone. Your files stay on the drive, but shares and links
                  to it stop working.
                </>
              )}
            </p>
            <ModalErrorNotice error={actionError} />
            <div className="mt-4 flex gap-3">
              <Button
                variant="accent"
                loading={remove.isPending}
                onClick={() => {
                  if (!removeTarget) return;
                  remove.mutateAsync(removeTarget)
                    .then(() => close())
                    .catch(() => {});
                }}
              >
                <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                Remove
              </Button>
              <Button variant="outline" onClick={close}><Check size={ICON_SIZE.sm} aria-hidden="true" /> Keep it</Button>
            </div>
          </>
        )}
      </ModalCard>

      {encryptionSheetMounted && (
        <Suspense fallback={sheetFallback}>
          <DriveEncryptionSheet
            open={encryptionDrive != null}
            drive={encryptionDrive}
            onClose={() => setEncryptionDriveId(null)}
            // Protect and Remove protection both erase, so they open the one erase window.
            onProtect={(d, password) => openErase({ name: d.device, label: d.label }, password)}
            onRemove={(d) => openErase({ name: d.device, label: d.label })}
          />
        </Suspense>
      )}
      {eraseDevice && (
        <Suspense fallback={sheetFallback}>
          <FormatDriveFlow
            key={eraseSession}
            device={eraseDevice}
            password={erasePassword}
            open={eraseOpen}
            onCancel={closeErase}
            onDone={(driveId) => { closeErase(); navigate(`/files/${driveId}`); }}
          />
        </Suspense>
      )}
      <InspectModal
        open={inspectFor != null}
        drive={inspectFor}
        result={inspect.data}
        error={inspect.isError ? apiErrorMessage(inspect.error, "Luna couldn't look at this drive safely. Make sure it's plugged in and try again.") : null}
        onClose={() => { releaseInspectedDrive(inspectFor).catch(() => {}); setInspectFor(null); inspect.reset(); adopt.reset(); }}
        onAdopt={(label) => adopt.mutateAsync({ drive: inspectFor, label })}
        // The dev review drive isn't a real disk, so there is nothing to erase.
        onErase={isMockUnknownDrive(inspectFor?.name) ? undefined : (d) => startEraseHandoff(d, undefined)}
        // "Erase & Encrypt" collects the password before opening the erase window.
        onProtect={isMockUnknownDrive(inspectFor?.name) ? undefined : (d, password) => startEraseHandoff(d, password)}
        onBeforeUnlock={() => releaseInspectedDrive(inspectFor)}
        adoptError={adoptError}
        adopting={adopt.isPending}
      />
    </Page>
  );
}


import { Suspense, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Lock, Play, Shield, Trash2, Upload } from "lucide-react";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { apiErrorMessage, deleteJson, getJson, postJson } from "../../lib/api";
import {
  backupIsRunning,
  backupWaitingReason,
  groupByCreator,
  needsALook,
  privateGroups,
} from "../../lib/backupRows.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { MovingNote } from "../offsite/RecoveryPhraseCard.jsx";
import BackupItem from "../protect/BackupItem.jsx";
import { BACKUPS_PATH, folderHref } from "../../lib/paths.js";
import lazyWithPreload from "../../lib/lazyWithPreload.js";

// Only opened from a row's Details button, so keep its code (and the phrase
// dialog it owns) out of the backup list's own chunk.
const ProtectSheet = lazyWithPreload(() => import("../files/ProtectSheet.jsx"));

const CONNECT_BACKUPS_URL = "https://connect.luna.libreloom.org/backups";

const FILTERS = [
  { value: "all", label: "All" },
  { value: "needs", label: "Needs attention" },
  { value: "offsite", label: "Offsite" },
  { value: "drives", label: "Drives" },
];

function filterBackups(list, filter) {
  if (filter === "needs") return list.filter((row) => needsALook(row));
  if (filter === "offsite") return list.filter((b) => b.kind === "offsite");
  if (filter === "drives") return list.filter((b) => b.kind === "drive");
  return list;
}

function emptyStateCopy(filter, hasAnyBackups) {
  if (!hasAnyBackups) {
    return {
      title: "No backups yet",
      description: "To make one, open Files, choose a drive or folder, then select Back up.",
    };
  }
  if (filter === "needs") {
    return {
      title: "No issues found",
      description: "No backup needs your attention right now.",
    };
  }
  if (filter === "offsite") {
    return {
      title: "No offsite backups",
      description: "To make one, open Files, choose a drive or folder, then select Back up and Back up offsite.",
    };
  }
  if (filter === "drives") {
    return {
      title: "No drive backups",
      description: "Plug in another drive, then open Files, choose a drive or folder, and select Back up.",
    };
  }
  return {
    title: "No backups yet",
    description: "To make one, open Files, choose a drive or folder, then select Back up.",
  };
}

const linkClass =
  "text-secondary underline decoration-accent underline-offset-4 rounded-pill focus-visible:ring-2 focus-visible:ring-accent outline-none";

/** Where the copies of a stopped backup live, as a link. */
function CopiesLink({ backup }) {
  if (backup.kind === "offsite") {
    return (
      <a
        href={CONNECT_BACKUPS_URL}
        target="_blank"
        rel="noreferrer"
        className={linkClass}
        onClick={() => haptic("selection")}
      >
        Open Luna Connect
      </a>
    );
  }
  return (
    <Link
      to={folderHref(backup.target_drive, BACKUPS_PATH)}
      className={linkClass}
      onClick={() => haptic("selection")}
    >
      Open the Backups folder on <InlinePill>{backup.destination || backup.target_drive_name}</InlinePill>
    </Link>
  );
}

function BackupRow({ backup, onOpen, onRun, running, onResume, resuming, member = false }) {
  const active = backup.status === "active";
  // Paused (came back from a drive): its copies are fine, it waits for a Resume.
  const paused = backup.status === "paused";
  const ended = !active && !paused;
  // A copy in flight holds the backup; pressing Back up now would only be told it is busy.
  const backingUp = backupIsRunning(backup);
  const busy = running || backingUp;
  return (
    <li>
      <BackupItem
        backup={backup}
        surface="primary"
        note={
          (ended || backup.moving) && (
            <>
              {backup.moving && <MovingNote moving={backup.moving} member={member} surface="primary" />}
              {ended && backup.stop_reason && <p>{backup.stop_reason}</p>}
              {ended && (
                <p>
                  <CopiesLink backup={backup} />
                </p>
              )}
            </>
          )
        }
      >
        {paused && backup.can_resume && (
          <Button
            variant="outline"
            surface="primary"
            size="sm"
            loading={resuming}
            disabled={resuming}
            aria-label={`Resume ${backup.source_name}`}
            onClick={() => onResume(backup)}
          >
            <Play size={ICON_SIZE.sm} aria-hidden="true" />
            Resume
          </Button>
        )}
        {active && (
          <Button
            variant="outline"
            surface="primary"
            size="sm"
            loading={running}
            disabled={busy}
            onClick={() => onRun(backup)}
          >
            <Upload size={ICON_SIZE.sm} aria-hidden="true" />
            {backingUp ? "Backing up" : "Back up now"}
          </Button>
        )}
        {(active || paused) && (
          <Button
            variant="outline"
            surface="primary"
            size="sm"
            aria-label={`Details for ${backup.source_name}`}
            onClick={() => onOpen(backup)}
          >
            Details
            <ChevronRight size={ICON_SIZE.sm} aria-hidden="true" />
          </Button>
        )}
      </BackupItem>
    </li>
  );
}

/** One row per owner's private items: a combined status, never item names. */
function PrivateItemsRow({ owner, isYours, isAdmin, onRemove }) {
  const title = owner.deleted ? "Private items · deleted user" : "Private items";
  let line = null;
  if (isYours) line = "Yours. To see each backup, open the private folder and select Back up.";
  else if (!owner.deleted) line = `Only ${owner.name} can open these items.`;
  // The summary says only whether any of these backups needs attention, not how many.
  const status =
    owner.needsLook > 0
      ? { label: "Needs attention", variant: "warning" }
      : { label: "All backed up", variant: "success" };
  return (
    <li>
      <div className="surface-primary rounded-large-element p-4 space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="flex items-center gap-2 text-xl font-mono font-normal leading-tight break-words">
              <Lock size={ICON_SIZE.md} className="shrink-0" aria-hidden="true" />
              {title}
            </p>
          </div>
          <Pill variant={/** @type {any} */ (status.variant)} className="shrink-0">
            {status.label}
          </Pill>
        </div>
        {line && <p className="text-sm">{line}</p>}
        {owner.deleted && isAdmin && (
          <div>
            <Button variant="accent" surface="primary" size="sm" onClick={() => onRemove(owner)}>
              <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
              Remove
            </Button>
          </div>
        )}
      </div>
    </li>
  );
}

/**
 * Every backup Luna knows about, grouped by who made it, plus one private items row per owner.
 * @param {{ open: boolean, onClose: () => void, backups: any[] }} props
 */
export default function AllBackupsModal({ open, onClose, backups = [] }) {
  const [filter, setFilter] = useState("all");
  const [sheet, setSheet] = useState(null);
  const [removing, setRemoving] = useState(null);
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const queryClient = useQueryClient();
  const toast = useToast();
  // Members may not be allowed to list users; then names fall back to "Someone".
  const users = useQuery({
    queryKey: ["users"],
    queryFn: () => getJson("/api/v1/users"),
    retry: false,
  });
  // Private items are a summary only; a member may not get it, so it stays quiet then.
  const summary = useQuery({
    queryKey: ["private-backups-summary"],
    queryFn: () => getJson("/api/v1/private-backups/summary"),
    retry: false,
  });
  const owners = privateGroups(summary.data, users.data);

  const remove = useMutation({
    mutationFn: (ownerId) => deleteJson(`/api/v1/private-backups/owners/${ownerId}`),
    onSuccess: (res) => {
      const n = res?.removed ?? 0;
      toast.addToast({
        type: "success",
        message: `Removed ${n} ${n === 1 ? "backup" : "backups"}`,
      });
      queryClient.invalidateQueries({ queryKey: ["private-backups-summary"] });
      queryClient.invalidateQueries({ queryKey: ["backups"] });
      queryClient.invalidateQueries({ queryKey: ["offsite-backups"] });
    },
    onError: (err) => {
      toast.addToast({
        type: "error",
        message: "Could not remove the backups",
        description: apiErrorMessage(err, "Try again in a moment."),
      });
    },
  });

  // Same endpoints as the protection sheet's "Back up now".
  const runNow = useMutation({
    mutationFn: (/** @type {{ backup: any }} */ { backup }) =>
      postJson(
        backup.kind === "offsite" ? `/api/v1/offsite/backups/${backup.id}/run` : `/api/v1/backups/${backup.id}/run`,
        {},
      ),
    onSuccess: (res, { backup }) => {
      const what = backup.kind === "offsite" ? "Offsite backup" : "Backup";
      if (res?.problem) {
        if (backupWaitingReason({ kind: backup.kind, last_error: res.problem })) return;
        // The problem can come before the copy starts (busy, drive not connected) or partway.
        toast.addToast({
          type: "error",
          message: backup.kind === "offsite" ? "Luna couldn't make the offsite backup" : "Luna couldn't make the backup",
          description: res.problem,
        });
        return;
      }
      toast.addToast({
        type: "success",
        message: res?.done ? `${what} is up to date.` : "Luna is still copying. The status updates when it finishes.",
      });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["backups"] });
      queryClient.invalidateQueries({ queryKey: ["offsite-backups"] });
    },
    onError: (err) => {
      toast.addToast({
        type: "error",
        message: "Could not start the backup",
        description: apiErrorMessage(err, "Try again in a moment."),
      });
    },
  });

  const resume = useMutation({
    mutationFn: (/** @type {{ backup: any }} */ { backup }) => postJson(`/api/v1/backups/${backup.id}/resume`, {}),
    onSuccess: () => {
      toast.addToast({ type: "success", message: "Backup resumed. It runs again on its schedule." });
      queryClient.invalidateQueries({ queryKey: ["backups"] });
    },
    onError: (err) => {
      toast.addToast({
        type: "error",
        message: "Could not resume the backup",
        description: apiErrorMessage(err, "Try again in a moment."),
      });
    },
  });

  // Sections by creator; each owner's private items row joins the section of its owner.
  const sections = groupByCreator(filterBackups(backups, filter), users.data).map((g) => ({
    ...g,
    ownerId: g.items[0]?.created_by,
    privateOwner: null,
  }));
  for (const owner of owners) {
    const shown = filter === "all" || (filter === "needs" && owner.needsLook > 0);
    if (!shown) continue;
    const section = sections.find((s) => s.ownerId === owner.ownerId);
    if (section) section.privateOwner = owner;
    else
      sections.push({
        name: owner.name || "Deleted user",
        ownerId: owner.ownerId,
        items: [],
        privateOwner: owner,
      });
  }
  const isYours = (ownerId) => !!user && ownerId === user.id;
  const emptyCopy = emptyStateCopy(filter, backups.length > 0 || owners.length > 0);

  return (
    <>
      <ModalCard open={open} onClose={onClose} title="All backups">
        <div className="flex flex-col gap-4">
          <SegmentedControl
            aria-label="Filter backups"
            options={FILTERS}
            value={filter}
            onChange={setFilter}
          />
          {sections.length === 0 && (
            <EmptyState
              surface="primary"
              icon={Shield}
              title={emptyCopy.title}
              description={emptyCopy.description}
            />
          )}
          {sections.map((group) => (
            <section key={group.ownerId ?? group.name} className="flex flex-col gap-3">
              <h3 className="text-sm font-mono">{isYours(group.ownerId) ? "You" : group.name}</h3>
              <ul className="flex flex-col gap-3">
                {group.privateOwner && (
                  <PrivateItemsRow
                    owner={group.privateOwner}
                    isYours={isYours(group.privateOwner.ownerId)}
                    isAdmin={isAdmin}
                    onRemove={setRemoving}
                  />
                )}
                {group.items.map((b) => (
                  <BackupRow
                    member={!isAdmin}
                    key={b.id}
                    backup={b}
                    onOpen={setSheet}
                    onRun={(backup) => runNow.mutate({ backup })}
                    running={runNow.isPending && runNow.variables?.backup.id === b.id}
                    onResume={(backup) => resume.mutate({ backup })}
                    resuming={resume.isPending && resume.variables?.backup.id === b.id}
                  />
                ))}
              </ul>
            </section>
          ))}
        </div>
      </ModalCard>
      <ConfirmModal
        open={!!removing}
        onClose={() => setRemoving(null)}
        onConfirm={() => {
          const owner = removing;
          setRemoving(null);
          remove.mutate(owner.ownerId);
        }}
        title="Remove a deleted user's private backups?"
        variant="danger"
        confirmLabel="Remove backups"
      >
        <p>Removes every backup of their private items, on drives and offsite.</p>
      </ConfirmModal>
      {sheet && (
        <Suspense fallback={null}>
          <ProtectSheet
            driveId={sheet.source_drive}
            path={sheet.source_path}
            onClose={() => setSheet(null)}
          />
        </Suspense>
      )}
    </>
  );
}

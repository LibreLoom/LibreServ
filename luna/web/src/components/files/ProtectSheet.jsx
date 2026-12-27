import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cloud, CloudUpload, HardDrive, Play, Shield, Trash2 } from "lucide-react";
import PathTrail from "@libreloom/ui/components/common/PathTrail.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import LayeredPill from "@libreloom/ui/components/ui/LayeredPill.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import IconCircle from "@libreloom/ui/components/ui/IconCircle.jsx";
import { InfoHint, Tooltip } from "@libreloom/ui/components/ui/Tooltip.jsx";
import BackupNotes from "../protect/BackupNotes.jsx";
import PausedByLockNote from "../protect/PausedByLockNote.jsx";
import { deleteJson, getDrives, getJson, postJson, apiErrorMessage } from "../../lib/api";
import { getPhraseStatus, PHRASE_QUERY_KEY } from "../../lib/cloudPhrase";
import { formatRecentAgo } from "../../lib/recentItems.js";
import { backupIsRunning, backupWaitingReason, PAUSED_FROM_DRIVE_HINT } from "../../lib/backupRows.js";
import { useAnimatedHeight } from "@libreloom/ui/hooks/useAnimatedHeight.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import BackupStatusNotice from "../common/BackupStatusNotice.jsx";
import PhraseSetupModal from "../cloud/PhraseSetupModal.jsx";

function pathKey(value) {
  return value || "";
}

/** Last-resort path compare: folder paths match without leading or trailing slashes. */
function trimSlashes(value) {
  return (value || "").replace(/^\/+|\/+$/g, "");
}

/** Headline for a backup that is working: when it last finished, or that it hasn't yet. */
function backupHeadline(backup) {
  if (backup.state === "in_progress") return "First backup in progress";
  // A copy in flight says so instead of looking like nothing has ever run.
  if (backup.running && backup.state !== "failing") {
    return backup.last_ok_at ? "Backing up" : "First backup in progress";
  }
  // A late or failed backup says so here; the notice under it gives the age ("Last backed up 2 days ago.").
  if (backup.state === "stale") return "Out of date";
  if (backup.state === "failing") return "Last backup failed";
  if (backup.last_ok_at) {
    const ago = formatRecentAgo(backup.last_ok_at * 1000);
    return `Backed up ${ago === "Just now" ? "just now" : ago}`;
  }
  if (backup.first_done === false && !backup.last_error) return "First backup in progress";
  return "Not backed up yet";
}

/** Says a bigger folder's backup already holds this one, and that this one resumes if that backup goes. */
function CoveredNotice({ parent, thing }) {
  return (
    <p className="text-primary text-sm">
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <span>
          Included in the backup of <InlinePill>{parent.name}</InlinePill>
        </span>
        <InfoHint
          surface="secondary"
          label="Why this backup is paused"
          content={`That backup already copies this ${thing}. If it is stopped or deleted, this one starts again by itself.`}
        />
      </span>
    </p>
  );
}

/** Absolute calendar date for a unix time in seconds, e.g. "3 March 2026" in the viewer's language. */
function formatOnDate(unixSeconds) {
  return new Date(unixSeconds * 1000).toLocaleDateString(undefined, {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

/** Shield that opens Protect. */
export function ProtectButton({ label, onClick }) {
  return (
    <Tooltip content="Back up">
      <Button
        variant="ghost"
        surface="secondary"
        size="iconSm"
        aria-label={`Back up ${label}`}
        onClick={onClick}
      >
        <Shield size={ICON_SIZE.sm} />
      </Button>
    </Tooltip>
  );
}

/** Heading for one place copies can go: icon, name, whether it is on, and a one-line explanation. */
/**
 * `paused` is for a destination that has a backup but can't run it right now: it must not read "On".
 * @param {{ icon: any, title: string, hint?: any, on: boolean, paused?: boolean, waiting?: boolean, children?: any }} props
 */
function DestinationHeader({ icon: Icon, title, hint = null, on, paused = false, waiting = false, children }) {
  return (
    <div className="flex items-start gap-3">
      <IconCircle icon={Icon} size="sm" variant="secondary" className="shrink-0" />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-base font-mono font-normal inline-flex items-center gap-1.5">
            {title}
            {hint}
          </h3>
          <Pill variant={paused || waiting ? "warning" : on ? "success" : "default"} className="shrink-0">
            {paused ? "Paused" : waiting ? "Waiting" : on ? "On" : "Off"}
          </Pill>
        </div>
        {children}
      </div>
    </div>
  );
}

/**
 * Back up a folder (or whole drive) onto other Luna drives and/or in the
 * cloud (Luna Connect). Not sharing.
 */
export default function ProtectSheet({ driveId, path = "", onClose, open = true }) {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const [error, setError] = useState(null);
  const [targetDrive, setTargetDrive] = useState("");
  const [deleting, setDeleting] = useState(null);
  const [deletingCloud, setDeletingCloud] = useState(null);
  const [confirmingOldCopies, setConfirmingOldCopies] = useState(false);
  // Open while "Back up to the cloud" waits for a recovery phrase the person doesn't have yet.
  const [settingUpPhrase, setSettingUpPhrase] = useState(false);
  const objectPath = pathKey(path);

  const { outerRef: cloudOuterRef, innerRef: cloudInnerRef } = useAnimatedHeight();

  const drives = useQuery({ queryKey: ["drives"], queryFn: getDrives });
  // Folder pages keep this sheet mounted while it is closed: it asks Luna
  // nothing (and polls nothing) until it opens.
  const backups = useQuery({
    queryKey: ["backups", driveId, objectPath],
    queryFn: () =>
      getJson(
        `/api/v1/backups?drive=${encodeURIComponent(driveId)}&path=${encodeURIComponent(objectPath)}`,
      ),
    enabled: open,
    // A long "Back up now" keeps copying after it answers; its row updates here.
    refetchInterval: open ? 30_000 : false,
  });
  const connect = useQuery({
    queryKey: ["connect-status"],
    queryFn: () => getJson("/api/v1/connect/status", { cache: "no-store" }),
    enabled: open,
  });
  const cloudQuery = useQuery({
    queryKey: ["cloud-backups"],
    queryFn: () => getJson("/api/v1/cloud/backups"),
    enabled: open,
    refetchInterval: open ? 30_000 : false,
  });
  // A cloud backup is sealed to the caller's phrase, so "Back up to the cloud" asks for one
  // first when there isn't one yet. Only a clear "not set" opens the dialog: while the status
  // is still loading (or failed) the backup is tried, and a 409 needs_phrase opens it instead.
  const phraseQuery = useQuery({
    queryKey: PHRASE_QUERY_KEY,
    queryFn: getPhraseStatus,
    retry: false,
    enabled: open,
  });
  const noPhrase = phraseQuery.data?.set === false;

  const privateItemQuery = useQuery({
    queryKey: ["private-item", driveId, objectPath],
    queryFn: () =>
      getJson(
        `/api/v1/private-backups/item?drive=${encodeURIComponent(driveId)}&path=${encodeURIComponent(objectPath)}`,
      ),
    enabled: open,
  });
  const privateItem = privateItemQuery.data;
  // Bigger folders whose backup already holds this one, per backup drive or the cloud.
  const coveredQuery = useQuery({
    queryKey: ["backups", "covered", driveId, objectPath],
    queryFn: () =>
      getJson(
        `/api/v1/backups/covered?drive=${encodeURIComponent(driveId)}&path=${encodeURIComponent(objectPath)}`,
      ),
    enabled: open,
  });
  // Only drive backups belong here; a cloud backup keeps its own row and state below.
  const matchingBackups = (backups.data || []).filter((b) => b.kind !== "cloud");
  const driveList = drives.data || [];
  const covers = coveredQuery.data || [];
  const driveCovers = covers.filter((c) => c.kind === "drive");
  const cloudCover = covers.find((c) => c.kind === "cloud");
  // A cover on a drive that already has its own backup row shows on that row instead.
  const ownTargetIds = new Set(matchingBackups.map((b) => b.target_drive));
  const strayDriveCovers = driveCovers.filter((c) => !ownTargetIds.has(c.target_drive));
  const usedTargetIds = new Set([...ownTargetIds, ...driveCovers.map((c) => c.target_drive)]);
  const availableTargets = driveList.filter((d) => d.id !== driveId && !usedTargetIds.has(d.id));
  const tooFewDrives = driveList.length < 2;
  const hasBackups = matchingBackups.length > 0 || driveCovers.length > 0;
  const cloudConnected = Boolean(connect.data?.connect_active);
  // Linked is not enough: Luna Connect stores nothing until the account has an active payment card.
  const needsPayment = cloudConnected && connect.data?.cloud_backup === "no_payment";
  const cloudReady = connect.data?.cloud_backup === "ready";
  // Why a cloud backup can't run right now, in plain words; null when nothing stops it.
  const cloudPrerequisite = !connect.isSuccess
    ? null
    : !cloudConnected
    ? (
        <>
          An Admin can pair this Luna with its device token in{" "}
          <PathTrail steps={["Settings", "About", "Advanced", "Device token"]} />.
        </>
      )
    : needsPayment
      ? "Luna Connect needs a payment card."
      : null;
  const cloudBackup = (cloudQuery.data || []).find(
    (b) => b.source_drive === driveId && trimSlashes(b.source_path) === trimSlashes(objectPath),
  );
  const cloudWaiting = cloudBackup?.status === "active" && !cloudBackup.covered_by
    ? cloudPrerequisite || backupWaitingReason({ ...cloudBackup, kind: "cloud" })
    : null;
  const driveWaiting = (backup) => backupWaitingReason({ ...backup, kind: "drive" });
  const activeDriveBackups = matchingBackups.filter((b) => b.status === "active" && !b.covered_by);
  const drivesOn = driveCovers.length > 0 || matchingBackups.some((b) => b.status === "active" && b.covered_by)
    || activeDriveBackups.some((b) => b.paused !== "locked" && !driveWaiting(b));
  const drivesWaiting = !drivesOn && activeDriveBackups.some((b) => driveWaiting(b));
  const drivesPaused = !drivesOn && !drivesWaiting && matchingBackups.some(
    (b) => b.status === "paused" || (b.status === "active" && b.paused === "locked"),
  );
  // Someone else's private item: only its owner can back it up, and its cloud copies are theirs alone.
  const isOthersPrivate = privateItem?.private === true && privateItem?.mine !== true;
  // The owner's own private item: keeps every control.
  const isOwnPrivate = privateItem?.private === true && privateItem?.mine === true;
  const blockedCreate = isOthersPrivate;
  const showCloudSection = !isOthersPrivate;

  // The "Private items" row in See all backups and the private item list show these,
  // so a change made from this sheet must refresh them too.
  const refreshPrivateSummary = () => {
    queryClient.invalidateQueries({ queryKey: ["private-backups-summary"] });
    queryClient.invalidateQueries({ queryKey: ["private-backups-mine"] });
  };

  const createBackup = useMutation({
    mutationFn: () =>
      postJson("/api/v1/backups", {
        source_drive_id: driveId,
        source_path: objectPath,
        target_drive_id: targetDrive,
      }),
    onSuccess: () => {
      addToast({ type: "success", message: "Backup started." });
      queryClient.invalidateQueries({ queryKey: ["backups"] });
      refreshPrivateSummary();
      setError(null);
      setTargetDrive("");
    },
    onError: (err) => {
      haptic("error");
      setError(apiErrorMessage(err));
    },
  });
  const runBackup = useMutation({
    mutationFn: (/** @type {{ id: string, allowMassDelete?: boolean }} */ { id, allowMassDelete }) =>
      postJson(`/api/v1/backups/${id}/run`, allowMassDelete ? { allow_mass_delete: true } : {}),
    onSuccess: (res) => {
      // A problem stays on this sheet, next to the backup, not in a success toast.
      if (res?.problem) {
        if (backupWaitingReason({ kind: "drive", last_error: res.problem })) {
          setError(null);
          return;
        }
        haptic("error");
        setError(res.problem);
        return;
      }
      if (res?.done) {
        addToast({ type: "success", message: "Backup is up to date." });
      } else {
        addToast({
          type: "success",
          message: "Luna is still copying. The status updates when it finishes.",
        });
      }
      setError(null);
    },
    onError: (err) => {
      haptic("error");
      setError(apiErrorMessage(err));
    },
    // Success or failure, the row's status changed.
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["backups"] });
      refreshPrivateSummary();
    },
  });
  const resumeBackup = useMutation({
    mutationFn: (/** @type {string} */ id) => postJson(`/api/v1/backups/${id}/resume`, {}),
    onSuccess: () => {
      addToast({ type: "success", message: "Backup resumed. It runs again on its schedule." });
      setError(null);
    },
    onError: (err) => {
      haptic("error");
      setError(apiErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["backups"] });
      refreshPrivateSummary();
    },
  });
  const deleteBackup = useMutation({
    mutationFn: (/** @type {string} */ id) => deleteJson(`/api/v1/backups/${id}`),
    onSuccess: () => {
      addToast({ type: "success", message: "Backup deleted." });
      setDeleting(null);
      queryClient.invalidateQueries({ queryKey: ["backups"] });
      refreshPrivateSummary();
    },
    onError: (err) => {
      haptic("error");
      setDeleting(null);
      setError(apiErrorMessage(err));
    },
  });

  const createCloud = useMutation({
    mutationFn: () =>
      postJson("/api/v1/cloud/backups", { source_drive_id: driveId, source_path: objectPath }),
    onSuccess: () => {
      addToast({ type: "success", message: "Cloud backup started." });
      setError(null);
      queryClient.invalidateQueries({ queryKey: ["backups"] });
      queryClient.invalidateQueries({ queryKey: ["cloud-backups"] });
      refreshPrivateSummary();
    },
    onError: (err) => {
      haptic("error");
      // No phrase yet (409 needs_phrase): ask for one here rather than sending the person elsewhere.
      if (/** @type {any} */ (err)?.code === "needs_phrase") {
        setSettingUpPhrase(true);
        return;
      }
      setError(apiErrorMessage(err));
    },
  });
  const runCloud = useMutation({
    mutationFn: (/** @type {{id: string}} */ { id }) =>
      postJson(`/api/v1/cloud/backups/${id}/run`, {}),
    onSuccess: (res) => {
      // A problem stays on this sheet, next to the backup, not in a success toast.
      if (res?.problem) {
        if (backupWaitingReason({ kind: "cloud", last_error: res.problem })) {
          setError(null);
          return;
        }
        haptic("error");
        setError(res.problem);
        return;
      }
      addToast({
        type: "success",
        message: res?.done
          ? "Cloud backup is up to date."
          : "Luna is still copying. The status updates when it finishes.",
      });
      setError(null);
    },
    onError: (err) => {
      haptic("error");
      setError(apiErrorMessage(err));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["cloud-backups"] });
      refreshPrivateSummary();
    },
  });
  const deleteCloud = useMutation({
    mutationFn: (/** @type {string} */ id) => deleteJson(`/api/v1/cloud/backups/${id}`),
    onSuccess: () => {
      addToast({ type: "success", message: "Cloud backup deleted." });
      setDeletingCloud(null);
      queryClient.invalidateQueries({ queryKey: ["backups"] });
      queryClient.invalidateQueries({ queryKey: ["cloud-backups"] });
      refreshPrivateSummary();
    },
    onError: (err) => {
      haptic("error");
      setDeletingCloud(null);
      setError(apiErrorMessage(err));
    },
  });

  const removeOldCopies = useMutation({
    mutationFn: () => deleteJson("/api/v1/private-backups/old-copies"),
    onSuccess: () => {
      addToast({ type: "success", message: "Luna will remove the older versions." });
      setConfirmingOldCopies(false);
      setError(null);
      queryClient.invalidateQueries({ queryKey: ["cloud-backups"] });
    },
    onError: () => {
      setConfirmingOldCopies(false);
      setError("Could not remove the older versions. Try again.");
    },
  });

  const thingLabel = objectPath ? "folder" : "drive";
  const isRunning = (id, allowMassDelete) =>
    runBackup.isPending && runBackup.variables?.id === id && runBackup.variables?.allowMassDelete === allowMassDelete;

  // The sheet lives in the page for its whole life (its queries are disabled
  // until it opens), but it is only visible while open. ModalCard builds its
  // children eagerly, so without this early return every path change in the
  // browser behind it rebuilt this whole body - sections, buttons and the
  // nested confirms - for a dialog nobody had opened. A closed sheet owes the
  // page nothing but "not present"; the exit still plays because the parent
  // only clears `open` after ModalCard has finished closing.
  if (!open) {
    return <ModalCard open={false} onClose={onClose} />;
  }

  return (
    <>
      <ModalCard
        open={open}
        title={
          <span className="inline-flex items-center gap-2">
            Back up
            <InfoHint content="Luna keeps deleted files for 30 days on backup drives and in the cloud. That time pauses while Luna can't reach the original files." />
          </span>
        }
        onClose={onClose}
      >
        {error && (
          <div className="mb-3 rounded-large-element surface-primary p-4">
            <InlineError surface="primary">{error}</InlineError>
          </div>
        )}

        <div className="mb-5 space-y-1">
          {isOthersPrivate ? (
            <p className="text-primary text-sm">
              {privateItem.owner_name ? (
                <>Only <InlinePill>{privateItem.owner_name}</InlinePill> can back up this item.</>
              ) : (
                "Only the owner can back up this item."
              )}
            </p>
          ) : isOwnPrivate ? (
            <>
              <p className="text-primary text-sm">This {thingLabel} is private, so only you can back it up.</p>
              {cloudConnected && (
                <p className="text-primary text-sm">
                  Its cloud copy opens only with your recovery phrase. Without the phrase, it can't be restored.
                </p>
              )}
            </>
          ) : (
            <>
              <p className="text-primary text-sm">
                Copy this {thingLabel} to other drives plugged into Luna{cloudConnected ? " and to the cloud" : ""}, so you still have it if this drive stops working or is lost.
              </p>
              <p className="text-primary text-sm">
                Private items inside aren't backed up here. Each owner backs up their own.
                <InfoHint content="Private items are ones someone has locked so only they can open them." />
              </p>
            </>
          )}
        </div>

        <div className="space-y-3">
          <section className="rounded-large-element surface-primary p-4 space-y-3 m-state ">
            <DestinationHeader icon={HardDrive} title="On other drives" on={drivesOn} paused={drivesPaused} waiting={drivesWaiting}>
              <p className="text-sm">Copies this {thingLabel} onto other drives plugged into Luna.</p>
            </DestinationHeader>

            {tooFewDrives && !blockedCreate && !hasBackups ? (
              <Pill variant="default" className="self-start">Plug in another drive to turn this on</Pill>
            ) : (
              <>
                {matchingBackups.map((b) => (
                  <div
                    key={b.id}
                    className="m-late rounded-large-element surface-secondary p-4 space-y-3"
                  >
                    {b.status === "active" && b.covered_by ? (
                      <>
                        <LayeredPill actionLabel={b.target_drive_name}>Included in a bigger backup</LayeredPill>
                        <CoveredNotice parent={b.covered_by} thing={thingLabel} />
                      </>
                    ) : b.status === "active" ? (
                      <>
                        <LayeredPill actionLabel={b.target_drive_name}>{driveWaiting(b) ? "Waiting" : b.paused === "locked" ? "Paused" : backupHeadline(b)}</LayeredPill>
                        {driveWaiting(b) ? (
                          <p className="text-sm break-words">{driveWaiting(b)}</p>
                        ) : b.paused === "locked" ? (
                          <PausedByLockNote backup={b} />
                        ) : (
                          <BackupStatusNotice
                            state={b.state}
                            lastError={b.last_error}
                            lastOkAt={b.last_ok_at}
                          />
                        )}
                      </>
                    ) : b.status === "paused" ? (
                      <span className="flex items-center gap-1.5">
                        <LayeredPill actionLabel={b.target_drive_name}>Paused</LayeredPill>
                        <InfoHint content={PAUSED_FROM_DRIVE_HINT} label="Why this backup is paused" />
                      </span>
                    ) : (
                      <>
                        <LayeredPill actionLabel={b.target_drive_name}>
                          {b.status === "source_gone" ? "Original is gone" : "Stopped"}
                        </LayeredPill>
                        <p className="text-primary text-sm">
                          {b.stop_reason || "This backup has stopped."}
                        </p>
                      </>
                    )}
                    <BackupNotes notes={b.notes} />
                    <div className="flex flex-wrap gap-2">
                      {b.status === "paused" && b.can_resume && (
                        <Button
                          size="sm"
                          variant="outline"
                          surface="secondary"
                          loading={resumeBackup.isPending && resumeBackup.variables === b.id}
                          onClick={() => resumeBackup.mutate(b.id)}
                        >
                          <Play size={ICON_SIZE.sm} aria-hidden="true" />
                          Resume
                        </Button>
                      )}
                      {b.status === "active" && !b.covered_by && (!isOthersPrivate || b.can_delete) && (
                        <Button
                          size="sm"
                          variant="outline"
                          surface="secondary"
                          loading={isRunning(b.id, false)}
                          disabled={isRunning(b.id, false) || backupIsRunning(b)}
                          onClick={() => runBackup.mutate({ id: b.id, allowMassDelete: false })}
                        >
                          <CloudUpload size={ICON_SIZE.sm} aria-hidden="true" />
                          {backupIsRunning(b) ? "Backing up" : "Back up now"}
                        </Button>
                      )}
                      {b.source_missing === true && b.can_delete && (
                        <span className="inline-flex items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="accent"
                            surface="secondary"
                            loading={isRunning(b.id, true)}
                            disabled={isRunning(b.id, true) || backupIsRunning(b)}
                            onClick={() => runBackup.mutate({ id: b.id, allowMassDelete: true })}
                          >
                            <CloudUpload size={ICON_SIZE.sm} aria-hidden="true" />
                            {backupIsRunning(b) ? "Backing up" : "Back up anyway"}
                          </Button>
                          <InfoHint
                            label="What Back up anyway does"
                            content="Applies the deletions and keeps the removed files for 30 days."
                          />
                        </span>
                      )}
                      {b.can_delete && (
                        <Button
                          size="sm"
                          variant="danger"
                          surface="secondary"
                          onClick={() => setDeleting(b)}
                        >
                          <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                          Delete backup
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
                {strayDriveCovers.map((c) => (
                  <div key={c.target_drive} className="m-late rounded-large-element surface-secondary p-4 space-y-3">
                    <LayeredPill actionLabel={driveList.find((d) => d.id === c.target_drive)?.label || "Another drive"}>
                      Included in a bigger backup
                    </LayeredPill>
                    <CoveredNotice parent={c} thing={thingLabel} />
                  </div>
                ))}
                {!blockedCreate && availableTargets.length > 0 && (
                  <div className="space-y-3">
                    <Dropdown
                      options={availableTargets.map((d) => ({ value: d.id, label: d.label }))}
                      value={targetDrive}
                      onChange={setTargetDrive}
                      placeholder="Choose a drive"
                      fullWidth
                      bg="secondary"
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      surface="primary"
                      fullWidth
                      loading={createBackup.isPending}
                      disabled={!targetDrive}
                      onClick={() => createBackup.mutate()}
                    >
                      <CloudUpload size={ICON_SIZE.sm} aria-hidden="true" />
                      {hasBackups ? "Add another drive" : "Back up"}
                    </Button>
                  </div>
                )}
              </>
            )}
          </section>

          {showCloudSection && (
          <section
            ref={cloudOuterRef}
            className="overflow-hidden rounded-large-element surface-primary"
          >
            <div ref={cloudInnerRef} className="p-4 space-y-3">
              <DestinationHeader
                icon={Cloud}
                title="In the cloud"
                on={(cloudBackup?.status === "active" || Boolean(cloudCover)) && !cloudWaiting}
                waiting={Boolean(cloudWaiting)}
                hint={
                  <InfoHint
                    surface="primary"
                    label="What cloud backup means"
                    content="Luna Connect keeps older copies from the last 7 days, 4 weeks, and 3 months. Cloud backup costs $8 per terabyte each month."
                  />
                }
              >
                {!cloudConnected ? (
                  <p className="text-sm">
                    Connect this Luna in <PathTrail steps={["Settings", "Luna Connect"]} />. Then you can back up a folder or a whole drive to the cloud.
                  </p>
                ) : (
                  <>
                    <p className="text-sm">
                      {cloudBackup
                        ? `Luna copies changes from this ${thingLabel} to the cloud every 6 hours.`
                        : `Copy the latest files from this ${thingLabel} to the cloud. After that, Luna copies changes every 6 hours.`}
                    </p>
                    {needsPayment && (
                      <p className="text-sm">
                        Add a payment card at Luna Connect: <InlinePill>connect.luna.libreloom.org</InlinePill>.{" "}
                        {cloudBackup ? "Backups wait until then." : "Cloud backup can start after that."}
                      </p>
                    )}
                  </>
                )}
              </DestinationHeader>

              {cloudBackup && (
                <div className="m-late rounded-large-element surface-secondary p-4 space-y-3">
                  {cloudBackup.status === "active" && cloudBackup.covered_by ? (
                    <>
                      <LayeredPill actionLabel="Luna Connect">Included in a bigger backup</LayeredPill>
                      <CoveredNotice parent={cloudBackup.covered_by} thing={thingLabel} />
                    </>
                  ) : cloudBackup.status === "active" ? (
                    <>
                      <LayeredPill actionLabel="Luna Connect">
                        {cloudWaiting ? "Waiting" : backupHeadline(cloudBackup)}
                      </LayeredPill>
                      {cloudWaiting && <p className="text-sm break-words">{cloudWaiting}</p>}
                      {!cloudWaiting && (
                        <BackupStatusNotice
                          state={cloudBackup.state}
                          lastError={cloudBackup.last_error}
                          lastOkAt={cloudBackup.last_ok_at}
                          staleText="Luna tries again every 6 hours."
                        />
                      )}
                    </>
                  ) : (
                    <>
                      <LayeredPill actionLabel="Luna Connect">
                        {cloudBackup.status === "source_gone" ? "Original is gone" : "Stopped"}
                      </LayeredPill>
                      <p className="text-primary text-sm">
                        {cloudBackup.stop_reason || "This cloud backup has stopped."}
                      </p>
                    </>
                  )}
                  {cloudBackup.old_phrase_copies && (
                    <p className="text-primary text-sm">
                      <span className="inline-flex flex-wrap items-center gap-1.5">
                        Older versions made with your old recovery phrase
                        {cloudBackup.old_phrase_copies.removed_at
                          ? ` · removed ${formatOnDate(cloudBackup.old_phrase_copies.removed_at)}`
                          : ""}
                        <InfoHint content="These were made before you got a new recovery phrase. They open only with the old phrase." />
                      </span>
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    {cloudBackup.status === "active" && !cloudBackup.covered_by && cloudPrerequisite == null && (
                      <Button
                        size="sm"
                        variant="outline"
                        surface="secondary"
                        loading={runCloud.isPending}
                        disabled={runCloud.isPending || backupIsRunning(cloudBackup)}
                        onClick={() => runCloud.mutate({ id: cloudBackup.id })}
                      >
                        <CloudUpload size={ICON_SIZE.sm} aria-hidden="true" />
                        {backupIsRunning(cloudBackup) ? "Backing up" : "Back up now"}
                      </Button>
                    )}
                    {cloudBackup.old_phrase_copies && (
                      <Button
                        size="sm"
                        variant="accent"
                        surface="secondary"
                        onClick={() => setConfirmingOldCopies(true)}
                      >
                        <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                        Remove now
                      </Button>
                    )}
                    {cloudBackup.can_delete && (
                      <Button
                        size="sm"
                        variant="danger"
                        surface="secondary"
                        onClick={() => setDeletingCloud(cloudBackup)}
                      >
                        <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                        Delete cloud backup
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {cloudConnected && !cloudBackup && cloudCover && (
                <div className="rounded-large-element surface-secondary p-4">
                  <CoveredNotice parent={cloudCover} thing={thingLabel} />
                </div>
              )}

              {cloudConnected && !cloudBackup && !cloudCover && !blockedCreate && (
                <Button
                  size="sm"
                  variant="secondary"
                  surface="primary"
                  fullWidth
                  loading={createCloud.isPending}
                  disabled={createCloud.isPending || !cloudReady}
                  onClick={() => (noPhrase ? setSettingUpPhrase(true) : createCloud.mutate())}
                >
                  <CloudUpload size={ICON_SIZE.sm} aria-hidden="true" />
                  Back up to the cloud
                </Button>
              )}
            </div>
          </section>
          )}
        </div>
      </ModalCard>

      {settingUpPhrase && (
        <PhraseSetupModal
          open
          overlayClassName={NESTED_OVERLAY_CLASS}
          onClose={() => setSettingUpPhrase(false)}
          // The phrase is saved, so the backup the person asked for can start now.
          onSaved={() => {
            setSettingUpPhrase(false);
            createCloud.mutate();
          }}
        />
      )}

      <ConfirmModal
        open={deleting != null}
        variant="danger"
        title="Delete backup?"
        confirmLabel="Delete backup"
        loading={deleteBackup.isPending}
        onClose={() => setDeleting(null)}
        onConfirm={() => deleteBackup.mutate(deleting.id)}
      >
        {deleting && (
          <p className="text-primary text-sm">
            Deletes the backup and every saved copy on <InlinePill>{deleting.target_drive_name}</InlinePill>. The original files stay.
          </p>
        )}
      </ConfirmModal>

      <ConfirmModal
        open={deletingCloud != null}
        variant="danger"
        title="Delete cloud backup?"
        confirmLabel="Delete cloud backup"
        loading={deleteCloud.isPending}
        onClose={() => setDeletingCloud(null)}
        onConfirm={() => deleteCloud.mutate(deletingCloud.id)}
      >
        {deletingCloud && (
          <p className="text-primary text-sm">
            Deletes the copies of this {thingLabel} stored in the cloud, including all earlier versions. Everyone with access to this backup loses it. The original files stay.
          </p>
        )}
      </ConfirmModal>

      <ConfirmModal
        open={confirmingOldCopies}
        variant="danger"
        title="Remove older cloud versions?"
        confirmLabel="Remove"
        loading={removeOldCopies.isPending}
        onClose={() => setConfirmingOldCopies(false)}
        onConfirm={() => removeOldCopies.mutate()}
      >
        <p className="text-primary text-sm">
          Earlier versions and deleted files that only exist in these older versions will be gone.
        </p>
      </ConfirmModal>
    </>
  );
}

import { memo, useCallback, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Cloud, CloudUpload, FolderOpen, RefreshCw, Trash2 } from "lucide-react";
import { Link } from "react-router-dom";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import { useFlipList } from "@libreloom/ui/motion/useFlip.js";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { apiErrorMessage, deleteJson, getJson, postJson } from "../../../lib/api";
import { backupIsRunning, backupWaitingReason, withConnectLinkReason } from "../../../lib/backupRows.js";
import { formatBytes } from "../../../lib/formatBytes.js";
import useConnectActive from "../../../hooks/useConnectActive";
import BackupItem from "../../protect/BackupItem.jsx";
import BackupStatusNotice from "../../common/BackupStatusNotice.jsx";
import RecoveryPhraseCard from "../../cloud/RecoveryPhraseCard.jsx";

/**
 * One cloud backup, memoized: a row only redraws when its own data, its own
 * pending state or the payment note changes. Before this, opening the delete
 * confirm, a row's check flag or the refetch re-rendered every row.
 *
 * @param {{
 *   backup: any,
 *   needsPayment: boolean,
 *   onRun: (backup: any) => void,
 *   onCheck: (backup: any) => void,
 *   onDelete: (backup: any) => void,
 *   pending: string | null,
 * }} props
 */
function CloudBackupRowBase({ backup, needsPayment, onRun, onCheck, onDelete, pending }) {
  const active = backup.status === "active";
  const covered = Boolean(backup.covered_by);
  const item = {
    ...backup,
    kind: "cloud",
    last_error: needsPayment
      ? "Add a payment card for this Luna at connect.luna.libreloom.org to store your cloud backup."
      : backup.last_error,
    destination: "Cloud",
    source_name: backup.source_name || backup.source_path || "Whole drive",
  };
  const size = formatBytes(backup.size);
  // Each button shows only its own work. One backup running must not put a
  // spinner on every other row's buttons.
  const running = pending === "run";
  const checking = pending === "check";
  const busy = running || checking;
  const backingUp = backupIsRunning(backup);
  return (
    <BackupItem
      backup={item}
      surface="primary"
      note={
        <>
          <p>
            {backup.source_drive_name ? `On ${backup.source_drive_name}` : "Whole drive"}
            {size ? ` · ${size} in the cloud` : ""}
          </p>
          {active || covered ? (
            !backupWaitingReason(item) && !backup.covered_by && (
              <BackupStatusNotice
                state={backup.state}
                lastError={backup.last_error}
                lastOkAt={backup.last_ok_at}
                surface="secondary"
                staleText="Luna tries again every 6 hours."
              />
            )
          ) : (
            <p>{backup.stop_reason || "This cloud backup has stopped."}</p>
          )}
        </>
      }
    >
      {active && (
        <Button
          size="sm"
          variant="outline"
          surface="primary"
          loading={running}
          disabled={busy || backingUp}
          onClick={() => onRun(backup)}
        >
          <CloudUpload size={ICON_SIZE.sm} aria-hidden="true" />
          {backingUp ? "Backing up" : "Back up now"}
        </Button>
      )}
      {active && (
        <Button
          size="sm"
          variant="outline"
          surface="primary"
          loading={checking}
          disabled={busy || backingUp}
          onClick={() => onCheck(backup)}
        >
          <Check size={ICON_SIZE.sm} aria-hidden="true" />
          Check
        </Button>
      )}
      {backup.can_delete && (
        <Button size="sm" variant="danger" surface="primary" onClick={() => onDelete(backup)}>
          <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
          Delete
        </Button>
      )}
    </BackupItem>
  );
}

const CloudBackupRow = memo(CloudBackupRowBase);

/**
 * The recovery phrase card takes no props and reads nothing from the backup
 * list, so keep it out of the list's re-renders (a delete or a row's pending
 * state re-rendered it with everything else before).
 */
const PhraseCard = memo(function PhraseCard() {
  return <RecoveryPhraseCard />;
});

/**
 * Pairing and the public address live in RemoteCategory above and are not
 * repeated here. This card holds the recovery phrase and the cloud backups,
 * which people start from Files -> Back up -> Back up to the cloud, and runs,
 * checks, or deletes them.
 */
export default function CloudBackupCategory() {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const [error, setError] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const listRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  // Which button on which backup is working: `{ [backupId]: "run" | "check" }`.
  // Keeping it per backup means one click never spins every button in the card.
  const [pending, setPending] = useState(/** @type {Record<string, string>} */ ({}));

  // Pairing instructions and links live in RemoteCategory above; this card
  // only needs to know whether cloud backups are available.
  const connected = useConnectActive();
  const connect = useQuery({
    queryKey: ["connect-status"],
    queryFn: () => getJson("/api/v1/connect/status", { cache: "no-store" }),
    retry: false,
  });
  const cloudQuery = useQuery({
    queryKey: ["cloud-backups"],
    queryFn: () => getJson("/api/v1/cloud/backups"),
    refetchInterval: 30_000,
    enabled: connected,
  });

  // Linked is not enough: Luna Connect stores nothing until the account has an active payment card.
  const needsPayment = connected && connect.data?.cloud_backup === "no_payment";
  const backups = cloudQuery.data || [];
  useFlipList(listRef, backups.map((b) => b.id).join("\u0000"));

  const runBackup = useMutation({
    mutationFn: (/** @type {{id: string}} */ { id }) =>
      postJson(`/api/v1/cloud/backups/${id}/run`, {}),
    onSuccess: (res) => {
      // A problem stays on this card, next to the backup, not in a success toast.
      if (res?.problem) {
        if (backupWaitingReason({ kind: "cloud", last_error: res.problem })) {
          setError(null);
          return;
        }
        haptic("error");
        setError(res.problem);
        return;
      }
      setError(null);
      addToast({
        type: "success",
        message: res?.done
          ? "Cloud backup is up to date."
          : "Luna is still copying. The status updates when it finishes.",
      });
    },
    onError: (err) => {
      haptic("error");
      setError(apiErrorMessage(err, "Couldn't start the cloud backup. Try again."));
    },
    onSettled: (_data, _err, { id }) => {
      setPending((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      queryClient.invalidateQueries({ queryKey: ["cloud-backups"] });
    },
  });

  const checkBackup = useMutation({
    mutationFn: (/** @type {string} */ id) => postJson(`/api/v1/cloud/backups/${id}/check`, {}),
    onSuccess: (res) => {
      if (res?.problem) {
        haptic("error");
        setError(res.problem);
        return;
      }
      setError(null);
      addToast({ type: "success", message: "Cloud backup check passed." });
    },
    onError: (err) => {
      haptic("error");
      setError(apiErrorMessage(err, "Couldn't check the cloud backup. Try again."));
    },
    onSettled: (_data, _err, id) => {
      setPending((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      queryClient.invalidateQueries({ queryKey: ["cloud-backups"] });
    },
  });

  const deleteBackup = useMutation({
    mutationFn: (/** @type {string} */ id) => deleteJson(`/api/v1/cloud/backups/${id}`),
    onSuccess: () => {
      addToast({ type: "success", message: "Cloud backup deleted." });
      setDeleting(null);
      queryClient.invalidateQueries({ queryKey: ["cloud-backups"] });
    },
    onError: (err) => {
      haptic("error");
      setDeleting(null);
      setError(apiErrorMessage(err, "Couldn't delete the cloud backup. Try again."));
    },
  });

  // `mutate` is stable across renders; the mutation object it hangs off is
  // not, and using the object would rebuild these callbacks every render and
  // defeat the memo on the rows.
  const handleRun = useCallback((b) => {
    setPending((prev) => ({ ...prev, [b.id]: "run" }));
    runBackup.mutate({ id: b.id });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stable `mutate`
  }, [runBackup.mutate]);
  const handleCheck = useCallback((b) => {
    setPending((prev) => ({ ...prev, [b.id]: "check" }));
    checkBackup.mutate(b.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stable `mutate`
  }, [checkBackup.mutate]);
  const handleDelete = useCallback((b) => setDeleting(b), []);

  return (
    <>
      <div className="space-y-4" data-slot="cloud-backup-category">
        <PhraseCard />

        <SettingsCard
          icon={Cloud}
          title="Cloud backup"
          noHeightAnim={false}
          keywords={["backup", "backups", "cloud", "storage", "remote backup", "copies", "sync", "files"]}
          headerActions={
            <InfoHint
              label="What cloud backup means"
              content="A copy of your files kept by Luna Connect, away from this Luna. It keeps older copies from the last 7 days, 4 weeks, and 3 months."
            />
          }
        >
          {error && <PageNotice variant="error" className="mb-3">{error}</PageNotice>}

          {!connected ? (
            <p className="m-late text-primary text-sm">
              Cloud backups start once this Luna is paired with Luna Connect.
            </p>
          ) : cloudQuery.isPending ? (
            <p className="m-late" role="status">Loading cloud backups…</p>
          ) : cloudQuery.isError ? (
            <PageNotice variant="error">
              <p>Luna couldn't load your cloud backups.</p>
              <Button variant="outline" surface="primary" size="sm" onClick={() => cloudQuery.refetch()}><RefreshCw size={ICON_SIZE.sm} aria-hidden="true" /> Try again</Button>
            </PageNotice>
          ) : backups.length === 0 ? (
            <div className="m-late space-y-3">
              {needsPayment && (
                <p className="text-primary text-sm">
                  Add a payment card for this Luna at Luna Connect: <InlinePill>connect.luna.libreloom.org</InlinePill>. Cloud backup can start after that.
                </p>
              )}
              <p className="text-primary text-sm">
                No cloud backups yet. To make one, open Files, choose a drive or folder, then select Back up and Back up to the cloud.
              </p>
              <Button variant="outline" surface="secondary" size="sm" asChild>
                <Link to="/files">
                  <FolderOpen size={ICON_SIZE.sm} aria-hidden="true" />
                  Open Files
                </Link>
              </Button>
            </div>
          ) : (
            <div ref={listRef} className="m-late space-y-3">
              {needsPayment && (
                <p className="text-primary text-sm">
                  Add a payment card for this Luna at Luna Connect: <InlinePill>connect.luna.libreloom.org</InlinePill>. Backups wait until then.
                </p>
              )}
              <p className="text-primary text-sm">
                Luna copies changes to the cloud every 6 hours.
              </p>
              {backups.map((row) => {
                const backup = withConnectLinkReason(row, connect.data);
                return (
                  // The FLIP hook moves the container's own children, so the
                  // key has to sit on a real element: passing `data-flip-key`
                  // to CloudBackupRow dropped it (the component does not spread
                  // its props), and the list never glided. The wrapper is that
                  // element and carries the row's spacing.
                  <div key={backup.id} data-flip-key={backup.id}>
                    <CloudBackupRow
                      backup={backup}
                      needsPayment={needsPayment}
                      pending={pending[backup.id] ?? null}
                      onRun={handleRun}
                      onCheck={handleCheck}
                      onDelete={handleDelete}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </SettingsCard>

      </div>

      <ConfirmModal
        open={deleting != null}
        variant="danger"
        title="Delete cloud backup?"
        confirmLabel="Delete cloud backup"
        loading={deleteBackup.isPending}
        onClose={() => setDeleting(null)}
        onConfirm={() => deleteBackup.mutate(deleting.id)}
      >
        {deleting && (
          <p className="text-primary text-sm">
            Deletes the copies of <InlinePill>{deleting.source_name || deleting.source_path || "this drive"}</InlinePill> stored in the cloud, including all earlier versions. Everyone with access to this backup loses it. The original files stay.
          </p>
        )}
      </ConfirmModal>
    </>
  );
}

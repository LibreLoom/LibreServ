import { memo, useCallback, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Cloud, CloudUpload, RefreshCw, Trash2 } from "lucide-react";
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
import { backupIsRunning, backupWaitingReason, connectLinkGone, LINK_AGAIN_REASON, withConnectLinkReason } from "../../../lib/backupRows.js";
import { connectState } from "../../../lib/connectState.js";
import { DEVICE_TOKEN_HREF, DEVICE_TOKEN_STATE } from "../../../lib/deviceTokenLink.js";
import { formatBytes } from "../../../lib/formatBytes.js";
import { useOptionalAuth } from "../../../context/AuthContext";
import useConnectActive from "../../../hooks/useConnectActive";
import BackupItem from "../../protect/BackupItem.jsx";
import BackupStatusNotice from "../../common/BackupStatusNotice.jsx";
import RecoveryPhraseCard from "../../cloud/RecoveryPhraseCard.jsx";

const LUNA_CONNECT_URL = "https://connect.luna.libreloom.org";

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
          {active ? (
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
 * Cloud backups are started from the shield (Back up) button on a drive or folder,
 * then Back up to the cloud. This card lists them and runs, checks, or deletes them.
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

  const auth = useOptionalAuth();
  const isAdmin = auth?.user?.role === "admin";
  // The public status carries the state needed to explain the revoked
  // Cloud backup hint; it never carries the device token.
  const connected = useConnectActive();
  const connect = useQuery({
    queryKey: ["connect-status"],
    queryFn: () => getJson("/api/v1/connect/status", { cache: "no-store" }),
    retry: false,
  });
  const state = connectState(connect.data);
  // Connect still has this Luna's device token but no longer links it: only the website can
  // relink it, so never send the person to enter a token they already have.
  const linkGone = connectLinkGone(connect.data);
  const tokenSet = Boolean(connect.data?.device_token_set);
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
          headerActions={
            <InfoHint
              label="What cloud backup means"
              content="An off-site copy of your files, kept by Luna Connect. It keeps older copies from the last 7 days, 4 weeks, and 3 months."
            />
          }
        >
          {error && <PageNotice variant="error" className="mb-3">{error}</PageNotice>}

          {!connected ? (
            <div className="m-late space-y-2">
              <p className="text-primary text-sm">
                {state === "loading"
                  ? "Checking Luna Connect…"
                  : state === "revoked"
                    ? "Reconnect this Luna on the Luna Connect website to turn on cloud backup."
                    : state === "pairing"
                      ? "Luna Connect is waiting for Luna to finish pairing."
                      : linkGone
                        ? LINK_AGAIN_REASON
                        : isAdmin
                          ? tokenSet
                            ? "Cloud backup needs Luna Connect. Pair this Luna on the Luna Connect website."
                            : "Cloud backup needs Luna Connect. Pair this Luna with its device token."
                          : "Cloud backup needs Luna Connect. An Admin can pair this Luna."}
              </p>
              {isAdmin && state !== "pairing" && (
                <Button variant="outline" surface="secondary" size="sm" asChild>
                  {state === "unbound" && !tokenSet ? (
                    <Link to={DEVICE_TOKEN_HREF} state={DEVICE_TOKEN_STATE}>
                      <span>Open Device token</span>
                      <ChevronRight size={ICON_SIZE.md} aria-hidden="true" />
                    </Link>
                  ) : (
                    <a href={LUNA_CONNECT_URL} target="_blank" rel="noopener noreferrer">
                      <span>Open Luna Connect</span>
                      <ChevronRight size={ICON_SIZE.md} aria-hidden="true" />
                    </a>
                  )}
                </Button>
              )}
            </div>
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
                Nothing is backed up to the cloud yet. Open a drive or folder, press the shield (Back up) button, then use Back up to the cloud.
              </p>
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

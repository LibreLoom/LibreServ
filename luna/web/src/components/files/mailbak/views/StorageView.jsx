// Storage view: what takes up space in this file, grouped by sender, year,
// folder or the single largest messages. A sender goes through the bulk
// confirmation; one large message stages at once. Nothing leaves the file
// until the frame's Save runs, so the banner is the place to undo.
import { useState } from "react";
import PropTypes from "prop-types";
import { Eraser, HardDrive, RefreshCw, Trash2 } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import LinearProgress from "@libreloom/ui/components/common/LinearProgress.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";
import { apiErrorMessage } from "../../../../lib/api.js";
import DeleteConfirm from "../DeleteConfirm.jsx";
import PendingBanner from "../PendingBanner.jsx";
import ViewHeader from "../ViewHeader.jsx";
import { formatBytes } from "../format.js";
import {
  useCompact,
  useDeletes,
  useStageDeletes,
  useUnstageDeletes,
  useStorage,
} from "../queries.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const GROUPINGS = [
  { value: "sender", label: "By sender" },
  { value: "year", label: "By year" },
  { value: "folder", label: "By folder" },
  { value: "largest", label: "Largest messages" },
];

/**
 * @typedef {{
 *   key: string,
 *   label: string,
 *   count: number,
 *   bytes: number,
 *   pending_delete: boolean,
 * }} StorageRow
 */

/**
 * The Storage view: the file's total at the top, then one grouping of what
 * fills it. A sender row can be deleted in bulk after a confirmation; one of
 * the largest messages opens in Mail, and its Delete stages that message at
 * once. The frame's Save commits what the banner counts.
 *
 * @param {{
 *   file: { driveId: string, path: string },
 *   canWrite?: boolean,
 *   goTo?: (view: string, params?: Record<string, any>) => void,
 * }} props
 */
export default function StorageView({ file, canWrite = false, goTo }) {
  const { addToast } = useToast();
  const [by, setBy] = useState("sender");
  const [confirmRow, setConfirmRow] = useState(/** @type {StorageRow | null} */ (null));

  const storageQuery = useStorage(file, by);
  const deletesQuery = useDeletes(file);
  const stageDelete = useStageDeletes(file);
  const unstageDelete = useUnstageDeletes(file);
  const compact = useCompact(file);

  if (storageQuery.isPending) {
    return (
      <div className="flex min-h-[30vh] flex-1 items-center justify-center">
        <Spinner size="md" decorative />
      </div>
    );
  }

  if (storageQuery.isError) {
    return (
      <PageNotice variant="error">
        <p>{apiErrorMessage(storageQuery.error, "Couldn't load the storage breakdown.")}</p>
        <Button
          variant="outline"
          size="sm"
          surface="primary"
          onClick={() => storageQuery.refetch()}
        >
          <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
          Retry
        </Button>
      </PageNotice>
    );
  }

  const storage = storageQuery.data || {};
  const rows = /** @type {StorageRow[]} */ (Array.isArray(storage.rows) ? storage.rows : []);
  if (rows.length === 0) {
    return (
      <EmptyState
        icon={HardDrive}
        title="Nothing to show"
        description="Sizes appear once mail is backed up."
      />
    );
  }

  const reclaimable = Number(storage.reclaimable_bytes) || 0;
  const maxBytes = Math.max(...rows.map((row) => Number(row.bytes) || 0), 1);
  // A grouping change replaces every key, so the list is keyed on the answer it
  // shows: the old rows stay put while the new grouping loads, then the new
  // list fades in once. A refetch of the same grouping keeps its key and both
  // changes in place.
  const groupingKey = `${by}:${rows[0]?.key ?? ""}`;
  const pendingCount = Number(deletesQuery.data?.count) || 0;
  const stagedRows = rows.filter((row) => row.pending_delete);
  const singleStaged = stagedRows.length === 1 ? stagedRows[0] : null;
  // Only name the sender when the banner's number is exactly what Undo takes
  // back; otherwise the plain sentence and no Undo say the truth.
  const stagedSender =
    by === "sender" && singleStaged && Number(singleStaged.count) === pendingCount
      ? singleStaged
      : null;
  const stagedMessage =
    by === "largest" && singleStaged && pendingCount === 1 ? singleStaged : null;

  const bannerUndo = stagedSender
    ? () => unstageDelete.mutate({ sender: stagedSender.key })
    : stagedMessage
      ? () => unstageDelete.mutate({ message_ids: [Number(stagedMessage.key)] })
      : undefined;

  const bannerLabel = stagedSender ? (
    <>
      {(Number(stagedSender.count) || 0).toLocaleString()} message
      {Number(stagedSender.count) === 1 ? "" : "s"} from{" "}
      <InlinePill>{stagedSender.label}</InlinePill> ({formatBytes(stagedSender.bytes)}) will be
      deleted when you save. The space is reclaimed then, or with Free up space.
    </>
  ) : undefined;

  const freeUp = () => {
    compact.mutate(undefined, {
      onSuccess: (answer) => {
        addToast({
          type: "success",
          message: "Free up space finished.",
          description: `Freed ${formatBytes(answer?.freed_bytes) || "0 B"}.`,
        });
      },
      onError: (err) => {
        addToast({
          type: "error",
          message: "Could not free up space.",
          description: apiErrorMessage(err, "Try again."),
        });
      },
    });
  };

  const stageSender = (row) => {
    stageDelete.mutate(
      { sender: row.key },
      {
        onSuccess: () => setConfirmRow(null),
        onError: (err) => {
          addToast({
            type: "error",
            message: "Could not delete these messages.",
            description: apiErrorMessage(err, "Try again."),
          });
        },
      },
    );
  };

  const deleteMessage = (row) => {
    stageDelete.mutate(
      { message_ids: [Number(row.key)] },
      {
        onError: (err) => {
          addToast({
            type: "error",
            message: "Could not delete this message.",
            description: apiErrorMessage(err, "Try again."),
          });
        },
      },
    );
  };

  const canDeleteGroup = canWrite && (by === "sender" || by === "largest");

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto surface-primary">
      <div className="flex w-full max-w-4xl flex-col gap-4">
        <ViewHeader
          title={`${formatBytes(storage.file_bytes)} used`}
          subtitle={`${(Number(storage.messages) || 0).toLocaleString()} messages and ${(
            Number(storage.attachments) || 0
          ).toLocaleString()} attachments in this file`}
          actions={
            reclaimable > 0 ? (
              <>
                <p className="text-sm">
                  Deleted messages still take up {formatBytes(reclaimable)} until you free up space.
                </p>
                {canWrite ? (
                  <Button
                    variant="outline"
                    size="sm"
                    surface="secondary"
                    loading={compact.isPending}
                    onClick={freeUp}
                  >
                    <Eraser size={ICON_SIZE.sm} aria-hidden="true" />
                    Free up space
                  </Button>
                ) : null}
              </>
            ) : undefined
          }
        />

        <PendingBanner count={pendingCount} label={bannerLabel} onUndo={bannerUndo} />

        <SegmentedControl
          aria-label="Group storage by"
          options={GROUPINGS}
          value={by}
          onChange={setBy}
          surface="primary"
          className="max-w-lg self-start"
        />

        <Card surface="primary" padding={false}>
          <div key={groupingKey} className="m-late divide-y divide-secondary/10">
            {rows.map((row) => {
              const struck = row.pending_delete;
              const labelClass = cn(
                "w-32 shrink-0 truncate sm:w-44",
                struck && "line-through",
              );
              return (
                <div
                  key={row.key}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5"
                >
                  {by === "largest" && goTo ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      surface="primary"
                      title={row.label}
                      className={cn(
                        "w-32 shrink-0 justify-start truncate px-0 text-left sm:w-44",
                        struck && "line-through",
                      )}
                      onClick={() => goTo("mail", { messageId: Number(row.key) })}
                    >
                      {row.label}
                    </Button>
                  ) : (
                    <span className={labelClass} title={row.label}>
                      {row.label}
                    </span>
                  )}
                  <LinearProgress
                    value={((Number(row.bytes) || 0) / maxBytes) * 100}
                    label={`${row.label} share of the file`}
                    surface="primary"
                    className="min-w-16 flex-1"
                  />
                  <span className="w-16 shrink-0 text-right text-sm">
                    {formatBytes(row.bytes)}
                  </span>
                  {canDeleteGroup ? (
                    <Button
                      variant="outline"
                      size="sm"
                      surface="primary"
                      onClick={() => (by === "largest" ? deleteMessage(row) : setConfirmRow(row))}
                    >
                      <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                      Delete
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </Card>

        <p className="text-sm">
          Deleting here removes the copy in this backup only. It never touches the email account.
        </p>
      </div>

      <DeleteConfirm
        open={confirmRow != null}
        loading={stageDelete.isPending}
        onClose={() => setConfirmRow(null)}
        onConfirm={() => {
          if (confirmRow) stageSender(confirmRow);
        }}
        title="Delete from backup?"
      >
        {confirmRow ? (
          <>
            All {(Number(confirmRow.count) || 0).toLocaleString()} message
            {Number(confirmRow.count) === 1 ? "" : "s"} from{" "}
            <InlinePill>{confirmRow.label}</InlinePill> ({formatBytes(confirmRow.bytes)}) will be
            deleted from this backup when you save. Your email account is not touched.
          </>
        ) : null}
      </DeleteConfirm>
    </div>
  );
}

StorageView.propTypes = {
  file: PropTypes.shape({
    driveId: PropTypes.string.isRequired,
    path: PropTypes.string.isRequired,
  }).isRequired,
  canWrite: PropTypes.bool,
  goTo: PropTypes.func,
};

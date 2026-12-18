// Moved or deleted: mail that was moved or deleted on the server after it was
// backed up. Nothing here is lost, and none of it is removed until Save. A row
// opens the stored message in a dialog so the list keeps its full width.
import { useMemo, useState } from "react";
import { ChevronDown, Download, FileText, Ghost, RefreshCw, Trash2 } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { apiErrorMessage } from "../../../../lib/api.js";
import FolderPickerModal from "../../FolderPickerModal.jsx";
import { attachmentUrl, rawUrl, saveAttachment } from "../api.js";
import DeleteConfirm from "../DeleteConfirm.jsx";
import FilterChips from "../FilterChips.jsx";
import ListRow from "../ListRow.jsx";
import PendingBanner from "../PendingBanner.jsx";
import ViewHeader from "../ViewHeader.jsx";
import { formatBytes, formatWhen } from "../format.js";
import {
  useDeletes,
  useFolders,
  useLeft,
  useMessage,
  useStageDeletes,
  useUnstageDeletes,
} from "../queries.js";
import Avatar from "../Avatar.jsx";
import MessageBody from "./MessageBody.jsx";

// The years the filter offers. Newer first, the way the dates read; anything
// older stays reachable under "any".
const THIS_YEAR = new Date().getFullYear();
const YEAR_OPTIONS = [
  { value: "", label: "any" },
  ...Array.from({ length: 10 }, (_, index) => {
    const year = THIS_YEAR - index;
    return { value: String(year), label: String(year) };
  }),
];

/**
 * @typedef {{
 *   id: number,
 *   from_name: string,
 *   from_addr: string,
 *   subject: string,
 *   folder: string,
 *   left_at: number,
 *   pending_delete: boolean,
 * }} LeftRow
 */

/**
 * Moved or deleted: the messages sync noticed leaving a folder it backs up.
 * The summary deletes the whole list in one staged action; each row opens the
 * stored message, where one message can be saved, exported or deleted alone.
 *
 * @param {{
 *   file: { driveId: string, path: string },
 *   canWrite?: boolean,
 * }} props
 */
export default function LeftView({ file, canWrite = false }) {
  const { addToast } = useToast();
  const [folder, setFolder] = useState("");
  const [year, setYear] = useState("");
  const [selectedId, setSelectedId] = useState(/** @type {number|null} */ (null));
  const [deleteAllOpen, setDeleteAllOpen] = useState(false);

  const query = useLeft(file, { folder, year });
  const foldersQuery = useFolders(file);
  const deletesQuery = useDeletes(file);
  const stage = useStageDeletes(file);
  const unstage = useUnstageDeletes(file);

  const items = useMemo(
    () => (query.data?.pages || []).flatMap((page) => page?.items || []),
    [query.data],
  );
  const total = Number(query.data?.pages?.[0]?.total) || 0;
  const folderOptions = useMemo(() => {
    const folders = Array.isArray(foldersQuery.data) ? foldersQuery.data : [];
    return [
      { value: "", label: "any" },
      ...folders.map((entry) => ({ value: entry.name, label: entry.name })),
    ];
  }, [foldersQuery.data]);

  // Everything this view stages is a "left" delete, so the banner shows while
  // one of its rows is struck; Undo takes the whole set out in one call.
  const pendingHere = items.some((item) => item.pending_delete);
  const pendingCount = Number(deletesQuery.data?.count) || 0;

  const undo = () => {
    unstage.mutate({ left: true }, {
      onError: () => addToast({
        type: "error",
        message: "Couldn't undo the delete.",
        description: "Try again.",
      }),
    });
  };

  const deleteAll = () => {
    stage.mutate(
      { left: true, folder, year: year ? Number(year) : 0 },
      {
        onSuccess: () => setDeleteAllOpen(false),
        onError: () => addToast({
          type: "error",
          message: "Couldn't delete the messages from the backup.",
          description: "Try again.",
        }),
      },
    );
  };

  // The header and filters render for every state, so a filter change keeps
  // its place while the list swaps underneath it.
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto surface-primary">
      <ViewHeader
        title={query.isPending
          ? "Moved or deleted"
          : `${total.toLocaleString()} message${total === 1 ? "" : "s"} moved or deleted`}
        subtitle="Removed from a folder on the server. They are safe here."
        actions={canWrite && total > 0 ? (
          <Button variant="outline" size="sm" onClick={() => setDeleteAllOpen(true)}>
            <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
            {folder || year ? "Delete all in this view" : "Delete all from backup"}
          </Button>
        ) : null}
      />

      {pendingHere ? (
        <PendingBanner count={pendingCount} onUndo={canWrite ? undo : undefined} />
      ) : null}

      <FilterChips>
        <Dropdown
          label="Folder:"
          aria-label="Folder"
          options={folderOptions}
          value={folder}
          onChange={setFolder}
        />
        <Dropdown
          label="Year:"
          aria-label="Year"
          options={YEAR_OPTIONS}
          value={year}
          onChange={setYear}
        />
      </FilterChips>

      {query.isPending ? (
        <div className="flex min-h-[30vh] items-center justify-center">
          <Spinner size="md" decorative />
        </div>
      ) : query.isError ? (
        <PageNotice variant="error">
          <div className="flex flex-wrap items-center gap-3">
            <p className="min-w-0 flex-1">
              {apiErrorMessage(query.error, "Couldn't load messages that moved or were deleted.")}
            </p>
            <Button variant="outline" surface="primary" size="sm" onClick={() => query.refetch()}>
              <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
              Retry
            </Button>
          </div>
        </PageNotice>
      ) : (
        <>
          {items.length === 0 ? (
            <EmptyState
              icon={Ghost}
              title={folder || year ? "Nothing moved or deleted in this view" : "Nothing moved or deleted"}
              description={
                folder || year
                  ? "Try another folder or year."
                  : "Mail you move or delete on the server shows up here."
              }
            />
          ) : (
            <div className="flex flex-col gap-2">
              {items.map((item) => (
                <ListRow
                  key={item.id}
                  selected={item.id === selectedId}
                  onClick={() => setSelectedId(item.id)}
                  leading={<Avatar name={item.from_name || item.from_addr} />}
                  title={item.from_name || item.from_addr}
                  subtitle={item.subject}
                  meta={(
                    <Pill variant="warning">
                      <Ghost size={ICON_SIZE.xs} aria-hidden="true" />
                      Moved or deleted {formatWhen(item.left_at)}
                    </Pill>
                  )}
                  trailing={<span className="text-sm">{item.folder}</span>}
                  struck={item.pending_delete}
                />
              ))}
            </div>
          )}

          {query.hasNextPage ? (
            <div className="flex justify-center">
              <Button
                variant="outline"
                surface="primary"
                loading={query.isFetchingNextPage}
                onClick={() => query.fetchNextPage()}
              >
                <ChevronDown size={ICON_SIZE.sm} aria-hidden="true" />
                Load more
              </Button>
            </div>
          ) : null}

          <p className="text-sm">
            Pick a message to read it. Deleting from backup asks first, and sync will not bring it
            back even if the server still has it.
          </p>
        </>
      )}

      <DeleteConfirm
        open={deleteAllOpen}
        onClose={() => setDeleteAllOpen(false)}
        onConfirm={deleteAll}
        loading={stage.isPending}
        title="Delete from backup?"
      >
        All {total.toLocaleString()} messages{folder || year ? " in this view" : ""} will be deleted
        from this backup when you save. Your email account is not touched.
      </DeleteConfirm>

      <MessageDialog
        file={file}
        id={selectedId}
        canWrite={canWrite}
        onClose={() => setSelectedId(null)}
      />
    </div>
  );
}

/**
 * One stored message, opened from the list. It keeps the reading pane's
 * actions: attachments save into Files, the original exports as `.eml`, and
 * Delete from backup stages this one message after asking.
 *
 * @param {{
 *   file: { driveId: string, path: string },
 *   id: number | null,
 *   canWrite: boolean,
 *   onClose: () => void,
 * }} props
 */
function MessageDialog({ file, id, canWrite, onClose }) {
  const { addToast } = useToast();
  const query = useMessage(file, id);
  const stage = useStageDeletes(file);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const message = query.data;
  const attachments = message?.attachments || [];
  const senderName = message?.from?.name || message?.from?.addr || "";

  const close = () => {
    setConfirmOpen(false);
    setPickerOpen(false);
    onClose();
  };

  const deleteMessage = () => {
    if (!message) return;
    stage.mutate(
      { message_ids: [message.id] },
      {
        onSuccess: () => {
          setConfirmOpen(false);
          onClose();
        },
        onError: () => addToast({
          type: "error",
          message: "Couldn't delete the message from the backup.",
          description: "Try again.",
        }),
      },
    );
  };

  const saveAll = async (dest, closePicker) => {
    setSaving(true);
    try {
      for (const attachment of attachments) {
        await saveAttachment(file, {
          id: attachment.id,
          dest_drive_id: dest.driveId,
          dest_dir: dest.path,
        });
      }
      addToast({ type: "success", message: "Saved to Files." });
      closePicker?.();
    } catch {
      addToast({
        type: "error",
        message: "Couldn't save the attachment.",
        description: "Try again.",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <ModalCard
        open={id != null}
        size="xl"
        title={message?.subject || "Message"}
        onClose={close}
        overlayClassName={NESTED_OVERLAY_CLASS}
      >
        {query.isPending ? (
          <div className="flex min-h-[30vh] items-center justify-center">
            <Spinner size="md" decorative />
          </div>
        ) : query.isError ? (
          <PageNotice variant="error">
            <div className="flex flex-wrap items-center gap-3">
              <p className="min-w-0 flex-1">
                {apiErrorMessage(query.error, "Couldn't load this message.")}
              </p>
              <Button variant="outline" surface="primary" size="sm" onClick={() => query.refetch()}>
                <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                Retry
              </Button>
            </div>
          </PageNotice>
        ) : message ? (
          <div className="space-y-3">
            <Card surface="primary" padding={false}>
              <div className="flex items-start gap-3 p-3">
                <Avatar name={senderName} surface="primary" size="lg" />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="truncate">{senderName}</div>
                  <div className="truncate text-sm">
                    to you, {formatWhen(message.date)}, {message.folder}
                  </div>
                  {message.left_folder ? (
                    <Pill variant="warning">
                      <Ghost size={ICON_SIZE.xs} aria-hidden="true" />
                      Left {message.left_folder.folder} {formatWhen(message.left_folder.at)}
                    </Pill>
                  ) : null}
                </div>
              </div>
            </Card>

            <Card surface="primary">
              <MessageBody html={message.html} text={message.text} />
            </Card>

            {attachments.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {attachments.map((attachment) => (
                  <Button key={attachment.id} asChild variant="outline" size="sm">
                    <a href={attachmentUrl(file, attachment.id)} download>
                      <FileText size={ICON_SIZE.sm} aria-hidden="true" />
                      {attachment.name}, {formatBytes(attachment.size)}
                    </a>
                  </Button>
                ))}
              </div>
            ) : null}

            <div className="flex flex-wrap gap-2">
              {attachments.length > 0 ? (
                <Button variant="outline" size="sm" onClick={() => setPickerOpen(true)}>
                  <Download size={ICON_SIZE.sm} aria-hidden="true" />
                  Save to Files
                </Button>
              ) : null}
              <Button asChild variant="outline" size="sm">
                <a href={rawUrl(file, message.id)}><Download size={ICON_SIZE.sm} aria-hidden="true" /> Export .eml</a>
              </Button>
              {canWrite ? (
                <Button
                  variant="outline"
                  size="sm"
                  loading={stage.isPending}
                  onClick={() => setConfirmOpen(true)}
                >
                  <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                  Delete from backup
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </ModalCard>

      <DeleteConfirm
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={deleteMessage}
        loading={stage.isPending}
        title="Delete from backup?"
      >
        This message will be deleted from this backup when you save. Your email account is not
        touched.
      </DeleteConfirm>

      <FolderPickerModal
        open={pickerOpen}
        drives={[]}
        initialDriveId={file.driveId}
        confirmLabel="Save to Files"
        busy={saving}
        overlayClassName={NESTED_OVERLAY_CLASS}
        onClose={() => setPickerOpen(false)}
        onConfirm={(dest, closePicker) => {
          void saveAll(dest, closePicker);
        }}
      />
    </>
  );
}

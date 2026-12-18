import { useState } from "react";
import { Download, FileText, Filter, Mail, RefreshCw, Trash2 } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import CollapsibleSection from "@libreloom/ui/components/common/CollapsibleSection.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { apiErrorMessage } from "../../../../lib/api.js";
import { useTimeFormat } from "../../../../hooks/useTimeFormat.jsx";
import { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import FolderPickerModal from "../../FolderPickerModal.jsx";
import { attachmentUrl, rawUrl, saveAttachment } from "../api.js";
import { formatBytes, formatWhen } from "../format.js";
import { useMessage, useStageDeletes } from "../queries.js";
import Avatar from "../Avatar.jsx";
import MessageBody from "./MessageBody.jsx";

/**
 * A stored date with its time, for the message header: `Nov 27, 09:14` or
 * `Nov 27, 9:14 AM`. The day part reuses the shared short date so a message
 * from another year keeps its year.
 * @param {number} unix seconds
 * @param {(date: Date) => string} formatTime
 * @returns {string}
 */
function formatWithTime(unix, formatTime) {
  const seconds = Number(unix) || 0;
  if (seconds <= 0) return "";
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "";
  return `${formatWhen(seconds)}, ${formatTime(date)}`;
}

/**
 * Attachment buttons for one message. Each opens the stored bytes, which
 * the server sends as a download. The file name and size are the button.
 *
 * @param {{
 *   file: { driveId: string, path: string },
 *   attachments?: Array<{ id: number, name: string, size: number }> | null,
 *   surface?: "primary" | "secondary",
 * }} props
 */
function AttachmentLinks({ file, attachments, surface = "secondary" }) {
  if (!attachments?.length) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {attachments.map((attachment) => (
        <Button key={attachment.id} asChild variant="outline" size="sm" surface={surface}>
          <a href={attachmentUrl(file, attachment.id)} download>
            <FileText size={ICON_SIZE.sm} aria-hidden="true" />
            {attachment.name}, {formatBytes(attachment.size)}
          </a>
        </Button>
      ))}
    </div>
  );
}

/**
 * An older message in the same conversation. Its header is already in the
 * selected message, so the folded line needs no request; the body loads only
 * when the person opens the fold.
 *
 * @param {{
 *   file: { driveId: string, path: string },
 *   header: { id: number, from?: { name?: string, addr?: string }, date?: number },
 * }} props
 */
function ThreadMessage({ file, header }) {
  const [open, setOpen] = useState(false);
  const { formatTime } = useTimeFormat();
  const q = useMessage(file, open ? header.id : null);
  const sender = header.from?.name || header.from?.addr || "Older message";
  const title = header.date ? `${sender}, ${formatWithTime(header.date, formatTime)}` : sender;

  let body = null;
  if (open && q.isPending) {
    body = (
      <div className="flex justify-center py-4">
        <Spinner size="sm" decorative />
      </div>
    );
  } else if (open && q.isError) {
    body = (
      <PageNotice variant="error" surface="primary">
        {apiErrorMessage(q.error, "Couldn't load this message in the conversation.")}
      </PageNotice>
    );
  } else if (open && q.data) {
    const attachments = (q.data.attachments || []).filter(
      (attachment) => attachment.inline !== true,
    );
    body = (
      <div className="space-y-2">
        <MessageBody html={q.data.html} text={q.data.text} />
        <AttachmentLinks file={file} attachments={attachments} surface="primary" />
      </div>
    );
  }

  return (
    <Card surface="primary" padding={false}>
      <div className="p-3">
        <CollapsibleSection title={title} onOpenChange={setOpen}>
          {body}
        </CollapsibleSection>
      </div>
    </Card>
  );
}

/**
 * The reading pane: the selected conversation, newest message first. The
 * header names the sender (a door to People), the body sits in its own inset,
 * and the actions save attachments, export the original or stage the
 * conversation for deletion. Older messages fold open below.
 *
 * @param {{
 *   file: { driveId: string, path: string },
 *   id?: number | null,
 *   canWrite?: boolean,
 *   onOpenPerson?: (addr: string) => void,
 *   onFilters?: (patch: Record<string, unknown>) => void,
 * }} props
 */
export default function ReadingPane({ file, id = null, canWrite = false, onOpenPerson, onFilters }) {
  const q = useMessage(file, id);
  const { formatTime } = useTimeFormat();
  const stage = useStageDeletes(file);
  const { addToast } = useToast();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  if (id == null) {
    return (
      <EmptyState
        icon={Mail}
        title="Pick a message"
        description="Choose a conversation to read it."
      />
    );
  }

  if (q.isPending) {
    return (
      <div className="flex min-h-[30vh] items-center justify-center">
        <Spinner size="md" decorative />
      </div>
    );
  }

  if (q.isError) {
    return (
      <PageNotice variant="error">
        <div className="flex flex-wrap items-center gap-3">
          <span>{apiErrorMessage(q.error, "Couldn't load the message.")}</span>
          <Button size="sm" variant="outline" surface="primary" onClick={() => q.refetch()}>
            <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
            Retry
          </Button>
        </div>
      </PageNotice>
    );
  }

  const message = q.data;
  const sender = message.from || {};
  const senderName = sender.name || sender.addr || "";
  // Inline images belong to the message body, not the attachment list. The
  // virtual tree and the Attachments view already leave them out.
  const attachments = (message.attachments || []).filter(
    (attachment) => attachment.inline !== true,
  );
  const threadIds = Array.isArray(message.thread_ids) ? message.thread_ids : [];
  const thread = Array.isArray(message.thread)
    ? message.thread
    : threadIds.map((id) => ({ id }));
  const older = thread.filter((header) => header.id !== message.id);

  const stageConversation = () => {
    const ids = threadIds.length ? threadIds : [message.id];
    stage.mutate(
      { message_ids: ids },
      {
        onError: () => addToast({
          type: "error",
          message: "Couldn't delete the message from the backup.",
          description: "Try again.",
        }),
      },
    );
  };

  const saveAll = async (dest, close) => {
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
      close?.();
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

  const recipients = [...(message.to || []), ...(message.cc || [])]
    .map((person) => person?.name || person?.addr)
    .filter(Boolean);
  const sentByMe = String(message.folder || "").toLowerCase().includes("sent");
  const recipientLine =
    sentByMe && recipients.length ? `to ${recipients.join(", ")}` : "to you";

  return (
    <>
      <Card padding={false} late noHeightAnim>
        <div className="flex flex-col gap-3 p-4">
          <h3 className="font-mono text-lg">{message.subject}</h3>

          <Card surface="primary" padding={false}>
            <div className="flex items-start gap-3 p-3">
              <Avatar name={senderName} surface="primary" size="lg" />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1">
                  {/* The sender reads like a file name in the explorer: mono,
                      a link that underlines on hover, no pill around it. */}
                  <button
                    type="button"
                    className="max-w-full truncate rounded-pill text-left font-mono text-sm underline-offset-4 decoration-accent hover:underline"
                    onClick={() => {
                      haptic("medium");
                      onOpenPerson?.(sender.addr || "");
                    }}
                  >
                    {senderName}
                  </button>
                  {onFilters ? (
                    <Button
                      variant="ghost"
                      size="iconSm"
                      surface="primary"
                      tooltip="Show only this sender"
                      onClick={() => onFilters({
                        from: sender.addr || "",
                        from_name: sender.name || "",
                      })}
                    >
                      <Filter size={ICON_SIZE.sm} aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
                <div className="text-sm">
                  {recipientLine}, {formatWithTime(message.date, formatTime)}, {message.folder}
                </div>
                {message.left_folder ? (
                  <Pill variant="warning">
                    Left {message.left_folder.folder} {formatWhen(message.left_folder.at)}
                  </Pill>
                ) : null}
              </div>
            </div>
          </Card>

          <Card surface="primary">
            <MessageBody html={message.html} text={message.text} />
          </Card>

          <AttachmentLinks file={file} attachments={attachments} />

          <div className="flex flex-wrap gap-2">
            {attachments.length ? (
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
                onClick={stageConversation}
              >
                <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                Delete from backup
              </Button>
            ) : null}
          </div>

          {older.map((header) => (
            <ThreadMessage key={header.id} file={file} header={header} />
          ))}
        </div>
      </Card>

      <FolderPickerModal
        open={pickerOpen}
        drives={[]}
        initialDriveId={file.driveId}
        confirmLabel="Save to Files"
        busy={saving}
        overlayClassName={NESTED_OVERLAY_CLASS}
        onClose={() => setPickerOpen(false)}
        onConfirm={(dest, close) => {
          void saveAll(dest, close);
        }}
      />
    </>
  );
}

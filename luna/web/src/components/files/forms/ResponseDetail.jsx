import PropTypes from "prop-types";
import { ChevronLeft, ChevronRight, Trash2 } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { useShortcut } from "@libreloom/ui/context/ShortcutsContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { responseSentAt } from "../../../lib/formDocument.js";
import { formatAnswer } from "./questionTypes.js";

/**
 * One response, one label/value row per question. Presentational: the parent
 * owns which response is open, paging, deleting, and how files are shown.
 *
 * @param {object} props
 * @param {{ id?: string, sent_at?: number, at?: number, answers?: Record<string, any> } | null} props.response
 * @param {{ id: string, label: string, question?: any }[]} props.columns
 * @param {(name: string, question: any) => import("react").ReactNode} [props.renderFile]
 * @param {() => void} [props.onPrev]
 * @param {() => void} [props.onNext]
 * @param {boolean} [props.hasPrev]
 * @param {boolean} [props.hasNext]
 * @param {() => void} [props.onDelete]
 * @param {boolean} [props.canDelete]
 * @param {() => void} props.onClose
 * @param {string} [props.position] For example "3 of 40".
 */
export default function ResponseDetail({
  response,
  columns,
  renderFile,
  onPrev,
  onNext,
  hasPrev = false,
  hasNext = false,
  onDelete,
  canDelete = false,
  onClose,
  position,
}) {
  const open = response != null;
  useShortcut("Left", () => (hasPrev ? onPrev?.() : false), {
    label: "Previous answer",
    group: "Files",
    allowInModal: true,
    enabled: open,
  });
  useShortcut("Right", () => (hasNext ? onNext?.() : false), {
    label: "Next answer",
    group: "Files",
    allowInModal: true,
    enabled: open,
  });

  const sent = response ? responseSentAt(response) : 0;
  return (
    <ModalCard open={open} title="Response" onClose={onClose} overlayClassName={NESTED_OVERLAY_CLASS}>
      {response ? (
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <p className="flex items-center gap-1 text-sm text-primary">
              {sent ? `Sent ${new Date(sent * 1000).toLocaleString()}` : "Sent earlier"}
              {response.id ? <InfoHint surface="secondary" content={`Response ID: ${response.id}`} /> : null}
            </p>
            <div className="flex items-center gap-2">
              {position ? <span className="font-mono text-xs text-primary">{position}</span> : null}
              <Button
                variant="outline"
                surface="secondary"
                size="sm"
                aria-label="Previous answer"
                disabled={!hasPrev}
                onClick={() => onPrev?.()}
              >
                <ChevronLeft size={ICON_SIZE.sm} aria-hidden="true" />
              </Button>
              <Button
                variant="outline"
                surface="secondary"
                size="sm"
                aria-label="Next answer"
                disabled={!hasNext}
                onClick={() => onNext?.()}
              >
                <ChevronRight size={ICON_SIZE.sm} aria-hidden="true" />
              </Button>
            </div>
          </div>
          <dl className="max-h-[60vh] space-y-3 overflow-y-auto">
            {columns.map((col) => {
              const value = response.answers?.[col.id];
              const isFile = col.question?.type === "file" && typeof value === "string" && value !== "";
              const text = formatAnswer(col.question, value, "\n");
              return (
                <div key={col.id} className="rounded-large-element surface-primary p-3">
                  <dt className="font-mono text-xs font-normal text-secondary">{col.label}</dt>
                  <dd className="mt-1 whitespace-pre-wrap break-words text-sm text-secondary">
                    {isFile && renderFile ? renderFile(value, col.question) : text || "No answer"}
                  </dd>
                </div>
              );
            })}
          </dl>
          {canDelete && onDelete ? (
            <div className="flex justify-end">
              <Button variant="danger" surface="secondary" size="sm" onClick={() => onDelete()}>
                <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                Delete this response
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </ModalCard>
  );
}

ResponseDetail.propTypes = {
  response: PropTypes.object,
  columns: PropTypes.array.isRequired,
  renderFile: PropTypes.func,
  onPrev: PropTypes.func,
  onNext: PropTypes.func,
  hasPrev: PropTypes.bool,
  hasNext: PropTypes.bool,
  onDelete: PropTypes.func,
  canDelete: PropTypes.bool,
  onClose: PropTypes.func.isRequired,
  position: PropTypes.string,
};

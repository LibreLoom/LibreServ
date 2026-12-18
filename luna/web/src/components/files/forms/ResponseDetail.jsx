import PropTypes from "prop-types";
import { ChevronLeft, ChevronRight, Trash2 } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { useShortcut } from "@libreloom/ui/context/ShortcutsContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { responseSentAt } from "../../../lib/formDocument.js";
import { useTimeFormat } from "../../../hooks/useTimeFormat.jsx";
import { formatAnswer } from "./questionTypes.js";

/**
 * One response, one label/value row per question. Presentational: the parent
 * owns which response is open, paging, deleting, and how files are shown.
 *
 * @param {object} props
 * @param {{ id?: string, sent_at?: number, at?: number, answers?: Record<string, any> } | null} props.response
 * @param {{ id: string, label: string, question?: any }[]} props.columns
 * @param {(name: string, question: any, index: number) => import("react").ReactNode} [props.renderFile]
 *   Shows one attached file. Called once per name for a file, a signature
 *   (one name) and a multiple-file question (a list of names).
 * @param {() => void} [props.onPrev]
 * @param {() => void} [props.onNext]
 * @param {boolean} [props.hasPrev]
 * @param {boolean} [props.hasNext]
 * @param {() => void} [props.onDelete]
 * @param {boolean} [props.canDelete]
 * @param {() => void} props.onClose
 * @param {string} [props.position] For example "3 of 40".
 */
/** The attached file names in an answer: one for a file or signature, a list for multi_file, otherwise none. */
function attachedNames(question, value) {
  const type = question?.type;
  if ((type === "file" || type === "signature") && typeof value === "string" && value !== "") return [value];
  if (type === "multi_file" && Array.isArray(value)) {
    return value.filter((name) => typeof name === "string" && name !== "");
  }
  return [];
}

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
  const { formatDateTime } = useTimeFormat();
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
              {sent ? `Sent ${formatDateTime(sent * 1000)}` : "Sent earlier"}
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
              const files = renderFile ? attachedNames(col.question, value) : [];
              const text = formatAnswer(col.question, value, "\n");
              return (
                <div key={col.id} className="rounded-large-element surface-primary p-3">
                  <dt className="font-mono text-xs font-normal text-secondary">{col.label}</dt>
                  <dd className="mt-1 whitespace-pre-wrap break-words text-sm text-secondary">
                    {files.length === 1 && col.question?.type !== "multi_file" ? (
                      renderFile(files[0], col.question, 0)
                    ) : files.length > 0 ? (
                      <ul className="space-y-1">
                        {files.map((name, i) => (
                          <li key={`${name}-${i}`}>{renderFile(name, col.question, i)}</li>
                        ))}
                      </ul>
                    ) : (
                      text || "No answer"
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
          {canDelete && onDelete ? (
            <div className="flex justify-end">
              {/* The confirm prompt that opens next buzzes once, so the button stays quiet. */}
              <Button variant="danger" surface="secondary" size="sm" haptic={false} onClick={() => onDelete()}>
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

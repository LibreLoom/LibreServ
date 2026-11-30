import { memo, useCallback, useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import { motion as Motion } from "motion/react";
import { ChevronLeft, ChevronRight, Database, Download, Eye, Inbox, RefreshCw, Trash2 } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import Table from "@libreloom/ui/components/common/Table.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import {
  answerOptions,
  booleanLabels,
  formatAnswer,
  isAllowedUploadName,
  isInputType,
  rankedRows,
  scaleRange,
  typeInfo,
} from "./questionTypes.js";
import { SummaryBody } from "./ResponseSummaries.jsx";
import { apiErrorMessage } from "../../../lib/api.js";
import { responseSentAt, responsesToCsv } from "../../../lib/formDocument.js";
import { useFileSource } from "../../../lib/fileSource.jsx";
import { pathBasename } from "../../../lib/paths.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";

/** @typedef {import("./questionTypes.js").FormQuestion} FormQuestion */
/** @typedef {import("../../../lib/formDocument.js").FormResponse} FormResponse */
/** @typedef {import("../../../lib/fileSource.jsx").FormSummary} FormSummary */
/** @typedef {import("../../../lib/fileSource.jsx").FormSummaryQuestion} FormSummaryQuestion */

/**
 * A table column: a current question, or a removed one that still has answers.
 * @typedef {{
 *   id: string,
 *   label: string,
 *   type: string,
 *   question: FormQuestion | null,
 * }} ResponseColumn
 */

const ResponsesTable = memo(/**
 * @param {{ columns: ResponseColumn[], responses: FormResponse[], onOpen: (record: FormResponse) => void }} props
 */ function ResponsesTable({ columns, responses, onOpen }) {
  const sent = useMemo(() => new Map(responses.map((rec) => [rec, formatSent(rec)])), [responses]);
  return (
    <div className="overflow-x-auto">
      <Table
        rowKey="id"
        mobileCards
        data={responses}
        onRowClick={onOpen}
        columns={[
          {
            key: "sent",
            label: "Sent",
            render: (rec) => <span className="whitespace-nowrap">{sent.get(rec)}</span>,
          },
          ...columns.map((col) => ({
            key: col.id,
            label: col.label,
            render: (rec) => (
              <span className="block max-w-64 truncate">
                {formatAnswer(col.question, rec.answers?.[col.id])}
              </span>
            ),
          })),
          {
            key: "open",
            label: "Open",
            srOnly: true,
            render: (rec) => (
              <Button
                variant="ghost"
                surface="secondary"
                size="iconSm"
                aria-label={`View response sent ${sent.get(rec)}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onOpen(rec);
                }}
              >
                <Eye size={ICON_SIZE.sm} aria-hidden="true" />
              </Button>
            ),
          },
        ]}
      />
    </div>
  );
});

/**
 * The builder's Responses tab: a server-paged table where a row opens every
 * answer in full, per-question totals from the summary route, and a CSV
 * download built by the server. Only one page is in the browser at a time,
 * so a form with tens of thousands of answers opens as fast as a small one.
 *
 * Deleted questions keep their column — answers key on question id, so a
 * label rename never orphans data.
 *
 * @param {{
 *   driveId?: string,
 *   formPath: string,
 *   questions: FormQuestion[],
 *   responses: FormResponse[],
 *   total?: number,
 *   offset?: number,
 *   pageSize?: number,
 *   nextOffset?: number | null,
 *   summary?: FormSummary | null,
 *   summaryLoading?: boolean,
 *   summaryError?: string,
 *   notice?: string,
 *   loading?: boolean,
 *   paging?: boolean,
 *   error?: string | null,
 *   canDelete?: boolean,
 *   canOpenDatabase?: boolean,
 *   openingDatabase?: boolean,
 *   onOpenDatabase?: () => void,
 *   onPageChange?: (offset: number) => void,
 *   onRefresh?: () => void,
 *   onDeleteResponse?: (id: string) => Promise<unknown>,
 *   onClearResponses?: (() => Promise<unknown>) | null,
 * }} props
 */
export default function FormResponses({
  driveId = "",
  formPath,
  questions,
  responses,
  total = 0,
  offset = 0,
  pageSize = 100,
  nextOffset = null,
  summary = null,
  summaryLoading = false,
  summaryError = "",
  notice = "",
  loading = false,
  paging = false,
  error = null,
  canDelete = false,
  canOpenDatabase = false,
  openingDatabase = false,
  onOpenDatabase,
  onPageChange,
  onRefresh,
  onDeleteResponse,
  onClearResponses,
}) {
  const source = useFileSource();
  const { addToast } = useToast();
  const [openId, setOpenId] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState("");

  function fileHref(name) {
    if (!driveId || typeof name !== "string" || !isAllowedUploadName(name)) return "";
    return source.formFileHref(driveId, formPath, name);
  }

  // File, signature and multi-file answers hold attachment names. Each name
  // opens through the same file route; names the route refuses are left out.
  function attachmentHrefs(question, value) {
    if (!question) return [];
    let names = [];
    if (question.type === "multi_file") names = Array.isArray(value) ? value : [];
    else if (question.type === "file" || question.type === "signature") names = [value];
    return names.map((name) => fileHref(name)).filter(Boolean);
  }

  // Deleted questions keep a column even when their last answer sits on a
  // page that isn't loaded — the summary knows every answered id.
  const columns = useMemo(() => {
    const knownIds = new Set(questions.map((q) => q.id));
    /** @type {Set<string>} */
    const orphanIds = new Set();
    for (const { id } of summary?.questions || []) {
      if (!knownIds.has(id)) orphanIds.add(id);
    }
    for (const rec of responses) {
      const answers = rec && typeof rec.answers === "object" ? rec.answers : null;
      for (const id of Object.keys(answers || {})) {
        if (!knownIds.has(id)) orphanIds.add(id);
      }
    }
    /** @type {ResponseColumn[]} */
    const next = [
      // Headings, sections and other layout items take no answer, so they get no column.
      ...questions.filter((q) => isInputType(q.type)).map((q) => ({
        id: q.id,
        label: q.label || "Untitled question",
        type: q.type,
        question: q,
      })),
      ...Array.from(orphanIds, (id, i) => ({
        id,
        label: orphanIds.size === 1 ? "Removed question" : `Removed question ${i + 1}`,
        type: "",
        question: null,
      })),
    ];
    return next;
  }, [questions, responses, summary?.questions]);
  const summaryById = useMemo(
    () => new Map((summary?.questions || []).map((entry) => [entry.id, entry])),
    [summary?.questions],
  );
  const openResponse = openId ? responses.find((r) => r.id === openId) || null : null;
  const openRow = useCallback((rec) => {
    setDeleteError("");
    setOpenId(rec.id);
  }, []);

  // Deleting the last row on a page leaves an offset past the end. Step back
  // once the new total arrives instead of showing an empty table.
  useEffect(() => {
    if (loading || paging || total <= 0 || offset <= 0 || responses.length > 0) return;
    onPageChange?.(Math.max(0, offset - pageSize));
  }, [loading, paging, total, offset, pageSize, responses.length, onPageChange]);

  const stem = (pathBasename(formPath) || "form").replace(/\.lunaform$/i, "");
  const exportHref =
    typeof source.formExportUrl === "function" ? source.formExportUrl(driveId, formPath) : "";
  // A source without a server export route still needs a way out: download
  // the rows already loaded, and say so when that isn't everything.
  const partialExport = !exportHref && responses.length < total;

  function exportCsv() {
    const csv = responsesToCsv(columns, responses, (col, value) =>
      // A download is the owner's own data, so passwords stay readable (the
      // server CSV does the same); the screen masks them.
      formatAnswer(/** @type {ResponseColumn} */ (col).question, value, "\n", { reveal: true }),
    );
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${stem}-responses.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Firefox starts the download after the click returns; revoking in the
    // same tick can cancel it.
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    addToast({
      type: "success",
      message: partialExport ? "Page downloaded" : "CSV downloaded",
      description: "Open it with a spreadsheet app like LibreOffice Calc, Excel, or Numbers.",
    });
  }

  async function deleteOpen() {
    if (!openResponse || !onDeleteResponse) return;
    setDeleting(true);
    setDeleteError("");
    try {
      await onDeleteResponse(openResponse.id);
      setConfirmDelete(false);
      setOpenId("");
      addToast({ type: "success", message: "Response deleted" });
    } catch (err) {
      setConfirmDelete(false);
      setDeleteError(apiErrorMessage(err, "Luna couldn't delete that response. Reload the page and try again."));
    } finally {
      setDeleting(false);
    }
  }

  async function clearAll() {
    if (!onClearResponses) return;
    setClearing(true);
    setClearError("");
    try {
      await onClearResponses();
      setConfirmClear(false);
      addToast({ type: "success", message: "All answers deleted" });
    } catch (err) {
      setClearError(
        apiErrorMessage(err, "Luna couldn't delete the answers. Try again."),
      );
    } finally {
      setClearing(false);
    }
  }

  if (loading) {
    return (
      <div className="flex h-full min-h-64 items-center justify-center" role="status" aria-label="Loading answers">
        <div className="flex items-center gap-3 text-secondary">
          <p className="font-mono text-sm">Loading…</p>
          <Spinner size="md" decorative />
        </div>
      </div>
    );
  }

  const firstShown = total > 0 ? Math.min(offset + 1, total) : 0;
  const lastShown = Math.min(offset + responses.length, total);
  const fallbackNext = lastShown < total ? lastShown : null;
  const nextPage = typeof nextOffset === "number" ? nextOffset : fallbackNext;
  const hasNext = typeof nextPage === "number" && nextPage > offset;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4 p-4 sm:p-6">
      {error && <PageNotice variant="error">{error}</PageNotice>}
      {notice && <PageNotice variant="warning">{notice}</PageNotice>}
      {summaryError && <PageNotice variant="warning">{summaryError}</PageNotice>}

      <div className="flex flex-wrap items-center gap-3">
        <h2 className="font-mono text-lg text-secondary">
          {error && total === 0
            ? "Responses"
            : total === 1
              ? "1 response"
              : `${formatCount(total)} responses`}
        </h2>
        <div className="min-w-0 flex-1" />
        {onRefresh && (
          <Button
            variant="ghost"
            surface="primary"
            size="iconSm"
            aria-label="Reload answers"
            tooltip="Reload answers"
            onClick={onRefresh}
          >
            <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
          </Button>
        )}
        {canOpenDatabase && onOpenDatabase ? (
          <Button
            variant="outline"
            surface="primary"
            size="sm"
            disabled={openingDatabase || total === 0}
            tooltip={total === 0 ? "No answers to open yet" : undefined}
            onClick={onOpenDatabase}
          >
            <Database size={ICON_SIZE.sm} aria-hidden="true" />
            {openingDatabase ? "Opening…" : "Open database"}
          </Button>
        ) : null}
        {total === 0 ? (
          <Button variant="outline" surface="primary" size="sm" disabled>
            <Download size={ICON_SIZE.sm} aria-hidden="true" />
            Download CSV
          </Button>
        ) : exportHref ? (
          <Button asChild variant="outline" surface="primary" size="sm">
            <a href={exportHref} download={`${stem}-responses.csv`}>
              <Download size={ICON_SIZE.sm} aria-hidden="true" />
              Download CSV
            </a>
          </Button>
        ) : (
          <Button variant="outline" surface="primary" size="sm" onClick={exportCsv}>
            <Download size={ICON_SIZE.sm} aria-hidden="true" />
            {partialExport ? "Download this page (CSV)" : "Download CSV"}
          </Button>
        )}
      </div>

      {total === 0 ? (
        error ? null : (
          <EmptyState
            icon={Inbox}
            title="No responses yet"
            description={
              canDelete
                ? "Share a link to the form. Responses show here when people send them."
                : "Responses show here when people send them."
            }
          />
        )
      ) : (
        <>
          {/* Per-question summaries — totals from the whole answers file,
              never from just the page on screen. */}
          <div className="space-y-3">
            {questions.filter((question) => isInputType(question.type)).map((question) => {
              // The summary only lists questions that have answers; show the
              // rest as zero once it has loaded.
              const entry =
                summaryById.get(question.id) ||
                (summary ? { id: question.id, answered: 0, values: [] } : null);
              const info = typeInfo(question.type);
              const InfoIcon = info.icon;
              return (
                <div
                  key={question.id}
                  className="rounded-large-element surface-secondary p-4 space-y-2"
                >
                  <div className="flex items-center gap-2">
                    <InfoIcon size={ICON_SIZE.sm} aria-hidden="true" />
                    <p className="min-w-0 flex-1 truncate text-sm text-primary">
                      {question.label || "Untitled question"}
                    </p>
                    <span className="font-mono text-xs">
                      {entry
                        ? `${formatCount(entry.answered)} answered`
                        : summaryLoading
                          ? "Loading…"
                          : ""}
                    </span>
                  </div>
                  {info.summary === "bars" ? (
                    <BarSummary question={question} entry={entry} />
                  ) : STRUCTURED_SUMMARIES.has(info.summary) ? (
                    <StructuredSummary question={question} entry={entry} />
                  ) : (
                    <p className="text-sm">
                      {entry && entry.answered === 0
                        ? "No answers yet."
                        : "Answers are in the table below."}
                    </p>
                  )}
                </div>
              );
            })}
          </div>

          {/* Individual responses — a row opens every answer in full. The
              pager sits above the rows so a phone doesn't scroll a whole page
              of cards before it can move on. */}
          <nav
            aria-label="Response pages"
            className="flex flex-wrap items-center justify-between gap-2"
          >
            <p className="text-sm text-secondary">
              {total > 0
                ? `Showing ${formatCount(firstShown)}–${formatCount(lastShown)} of ${formatCount(total)}`
                : ""}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                surface="primary"
                size="sm"
                disabled={offset === 0 || paging}
                onClick={() => onPageChange?.(Math.max(0, offset - pageSize))}
              >
                <ChevronLeft size={ICON_SIZE.sm} aria-hidden="true" />
                Previous page
              </Button>
              <Button
                variant="outline"
                surface="primary"
                size="sm"
                disabled={!hasNext || paging}
                onClick={() => {
                  if (typeof nextPage === "number") onPageChange?.(nextPage);
                }}
              >
                Next page
                <ChevronRight size={ICON_SIZE.sm} aria-hidden="true" />
              </Button>
            </div>
          </nav>

          <ResponsesTable columns={columns} responses={responses} onOpen={openRow} />

          {/* The top pager is far away once a phone has scrolled a page of
              cards. A second one sits after the rows for the same reason. */}
          <nav
            aria-label="Response pages"
            className="flex items-center justify-end gap-2"
          >
            <Button
              variant="outline"
              surface="primary"
              size="sm"
              disabled={offset === 0 || paging}
              onClick={() => onPageChange?.(Math.max(0, offset - pageSize))}
            >
              <ChevronLeft size={ICON_SIZE.sm} aria-hidden="true" />
              Previous page
            </Button>
            <Button
              variant="outline"
              surface="primary"
              size="sm"
              disabled={!hasNext || paging}
              onClick={() => {
                if (typeof nextPage === "number") onPageChange?.(nextPage);
              }}
            >
              Next page
              <ChevronRight size={ICON_SIZE.sm} aria-hidden="true" />
            </Button>
          </nav>
        </>
      )}

      <ModalCard
        open={openResponse != null}
        title="Response"
        onClose={() => setOpenId("")}
        overlayClassName={NESTED_OVERLAY_CLASS}
      >
        {openResponse ? (
          <div className="space-y-4">
            <p className="text-sm text-primary">
              Sent {formatSent(openResponse)}
              {Number(openResponse.at) > responseSentAt(openResponse)
                ? ` · changed ${formatTime(Number(openResponse.at))}`
                : ""}
            </p>
            <dl className="max-h-[60vh] space-y-3 overflow-y-auto">
              {columns.map((col) => {
                const value = openResponse.answers?.[col.id];
                const text = formatAnswer(col.question, value);
                const hrefs = attachmentHrefs(col.question, value);
                return (
                  <div key={col.id} className="rounded-large-element surface-primary p-3">
                    <dt className="font-mono text-xs font-normal text-secondary">
                      {col.label}
                    </dt>
                    <dd className={cn("mt-1 whitespace-pre-wrap break-words text-sm", "text-secondary")}>
                      {hrefs.length > 0 ? (
                        <span className="flex flex-col items-start gap-1">
                          {hrefs.map((href, i) => (
                            <a key={href} href={href} className="text-secondary underline" target="_blank" rel="noreferrer">
                              {hrefs.length === 1 ? "Open the attached file" : `Open attached file ${i + 1}`}
                            </a>
                          ))}
                        </span>
                      ) : text || "No answer"}
                    </dd>
                  </div>
                );
              })}
            </dl>
            <ModalErrorText error={deleteError} />
            {canDelete && onDeleteResponse ? (
              <div className="flex justify-end">
                <Button
                  variant="danger"
                  surface="secondary"
                  size="sm"
                  // The confirm prompt buzzes as it opens.
                  haptic={false}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                  Delete this response
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </ModalCard>

      <ConfirmModal
        open={confirmDelete}
        variant="danger"
        title="Delete this response?"
        message="Luna removes it from the results and the CSV, and deletes its attached files. You can't undo this."
        confirmLabel="Delete"
        loading={deleting}
        overlayClassName={NESTED_OVERLAY_CLASS}
        onClose={() => !deleting && setConfirmDelete(false)}
        onConfirm={deleteOpen}
      />

      {canDelete && onClearResponses && total > 0 ? (
        <div className="flex justify-end border-t border-secondary/15 pt-4">
          <Button
            variant="danger"
            surface="primary"
            size="sm"
            haptic={false}
            onClick={() => {
              setClearError("");
              setConfirmClear(true);
            }}
          >
            <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
            Clear all answers
          </Button>
        </div>
      ) : null}

      <ConfirmModal
        open={confirmClear}
        variant="danger"
        title="Clear all answers?"
        message="Luna deletes every answer and every respondent attachment. Pictures on the questions stay. You can't undo this."
        confirmLabel="Clear all"
        loading={clearing}
        error={clearError || null}
        overlayClassName={NESTED_OVERLAY_CLASS}
        onClose={() => !clearing && setConfirmClear(false)}
        onConfirm={clearAll}
      />
    </div>
  );
}

FormResponses.propTypes = {
  driveId: PropTypes.string,
  formPath: PropTypes.string.isRequired,
  questions: PropTypes.array.isRequired,
  responses: PropTypes.array.isRequired,
  total: PropTypes.number,
  offset: PropTypes.number,
  pageSize: PropTypes.number,
  nextOffset: PropTypes.number,
  summary: PropTypes.object,
  summaryLoading: PropTypes.bool,
  summaryError: PropTypes.string,
  notice: PropTypes.string,
  loading: PropTypes.bool,
  paging: PropTypes.bool,
  error: PropTypes.string,
  canDelete: PropTypes.bool,
  onPageChange: PropTypes.func,
  canOpenDatabase: PropTypes.bool,
  openingDatabase: PropTypes.bool,
  onOpenDatabase: PropTypes.func,
  onRefresh: PropTypes.func,
  onDeleteResponse: PropTypes.func,
  onClearResponses: PropTypes.func,
};

/** Summary kinds drawn by the shared bodies in ResponseSummaries.jsx. */
const STRUCTURED_SUMMARIES = new Set(["number", "rating", "matrix", "ranking"]);

/**
 * A number from a stored answer, or null when it isn't one.
 * @param {unknown} value
 * @returns {number | null}
 */
function numericValue(value) {
  if (value == null || (typeof value === "string" && value.trim() === "")) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Rating totals for the shared summary body: the average, then how many
 * people picked each point on the scale (the scale's range, or the shared
 * defaults for anything left empty).
 *
 * @param {FormQuestion} question
 * @param {FormSummaryQuestion} entry
 */
function ratingTotals(question, entry) {
  const { min, max } = scaleRange(question);
  const counts = new Map();
  if (max - min <= 20) for (let n = min; n <= max; n += 1) counts.set(n, 0);
  let total = 0;
  let answers = 0;
  for (const item of entry.values) {
    const n = numericValue(item.value);
    if (n == null) continue;
    counts.set(n, (counts.get(n) || 0) + item.count);
    total += n * item.count;
    answers += item.count;
  }
  const distribution = [...counts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([value, count]) => ({ value, count }));
  return {
    kind: "rating",
    average: answers > 0 ? total / answers : null,
    answered: entry.answered,
    distribution,
  };
}

/**
 * Number totals for the shared summary body: count, total, average, the
 * lowest and highest value, and the middle value (the median).
 *
 * @param {FormSummaryQuestion} entry
 */
function numberTotals(entry) {
  /** @type {Array<[number, number]>} */
  const points = [];
  let total = 0;
  let count = 0;
  for (const item of entry.values) {
    const n = numericValue(item.value);
    if (n == null || !(item.count > 0)) continue;
    points.push([n, item.count]);
    total += n * item.count;
    count += item.count;
  }
  points.sort((a, b) => a[0] - b[0]);
  // The value at a 0-based position in the sorted answers.
  const valueAt = (index) => {
    let seen = 0;
    for (const [n, c] of points) {
      seen += c;
      if (index < seen) return n;
    }
    return null;
  };
  let median = null;
  if (count > 0) {
    const low = valueAt(Math.floor((count - 1) / 2));
    const high = valueAt(Math.floor(count / 2));
    if (low != null && high != null) median = (low + high) / 2;
  }
  return {
    kind: "number",
    answered: entry.answered,
    count,
    total,
    average: count > 0 ? total / count : null,
    min: points.length ? points[0][0] : null,
    max: points.length ? points[points.length - 1][0] : null,
    median,
  };
}

/**
 * The summary body for one question, or null when its kind has no structured
 * summary (bars and the text list are drawn in this file).
 *
 * @param {FormQuestion} question
 * @param {FormSummaryQuestion} entry
 * @returns {any}
 */
function structuredSummary(question, entry) {
  const kind = typeInfo(question.type).summary;
  if (kind === "rating") return ratingTotals(question, entry);
  if (kind === "number") return numberTotals(entry);
  // lunad folds every answer into totals (a count per row and column, a
  // position total per option), so nothing here grows with the responses.
  if (kind === "matrix" && entry.matrix) {
    return { kind: "matrix", ...entry.matrix, answered: entry.answered };
  }
  if (kind === "ranking" && entry.ranking) {
    return { kind: "ranking", rows: rankedRows(entry.ranking.rows), answered: entry.answered };
  }
  return null;
}

/**
 * Number, rating, matrix and ranking answers, drawn by `SummaryBody`.
 * @param {{ question: FormQuestion, entry: FormSummaryQuestion | null }} props
 */
function StructuredSummary({ question, entry }) {
  const summary = useMemo(() => (entry ? structuredSummary(question, entry) : null), [question, entry]);
  if (!entry) return null;
  if (!summary || !summary.answered) return <p className="text-sm">No answers yet.</p>;
  return <SummaryBody summary={summary} />;
}

StructuredSummary.propTypes = { question: PropTypes.object.isRequired, entry: PropTypes.object };

/**
 * Bars for choice-ish questions. Every option the question offers keeps its
 * row even at zero; values outside the current option list still show so
 * removed options don't lose their answers.
 *
 * @param {{ question: FormQuestion, entry: FormSummaryQuestion | null }} props
 */
function BarSummary({ question, entry }) {
  if (!entry) return null;
  const rows = new Map();
  // A checkbox or switch always shows both of its answers, even at zero.
  const words = booleanLabels(question.type);
  if (words) {
    rows.set(words.yes, 0);
    rows.set(words.no, 0);
  }
  for (const option of answerOptions(question)) rows.set(option, 0);
  for (const item of entry.values) {
    const picks = Array.isArray(item.value)
      ? item.value
      : item.value == null || (typeof item.value === "string" && item.value.trim() === "")
        ? []
        : [item.value];
    for (const pick of picks) {
      const label = formatAnswer(question, pick) || "(blank)";
      rows.set(label, (rows.get(label) || 0) + item.count);
    }
  }
  return <BarRows rows={[...rows.entries()]} answered={entry.answered} />;
}

BarSummary.propTypes = { question: PropTypes.object.isRequired, entry: PropTypes.object };

/**
 * One bar per row: a label, a bar sized by share, and the count with its percentage.
 * @param {{ rows: Array<[string, number]>, answered: number }} props
 */
function BarRows({ rows, answered }) {
  return (
    <div className="space-y-1.5">
      {rows.map(([label, count]) => {
        // Share of people who answered this question. With checkboxes the
        // shares can add up past 100%.
        const share = answered ? count / answered : 0;
        return (
          <div key={label} className="flex items-center gap-2 text-sm">
            <span className="w-32 shrink-0 truncate text-primary" title={label}>{label}</span>
            <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-pill bg-primary/10 p-px">
              <Motion.div
                className="h-full rounded-pill surface-primary"
                initial={{ width: 0 }}
                animate={{ width: `${Math.round(share * 100)}%` }}
                transition={{ type: "spring", stiffness: 180, damping: 26 }}
              />
            </div>
            <span className="w-20 shrink-0 text-right font-mono text-xs font-normal text-primary">
              {formatCount(count)} · {Math.round(share * 100)}%
            </span>
          </div>
        );
      })}
    </div>
  );
}

BarRows.propTypes = {
  rows: PropTypes.arrayOf(PropTypes.array).isRequired,
  answered: PropTypes.number,
};

/** Inline error inside the open response — the modal owns it, no toast. */
function ModalErrorText({ error }) {
  if (!error) return null;
  return <PageNotice variant="error">{error}</PageNotice>;
}

ModalErrorText.propTypes = { error: PropTypes.string };

function formatTime(unix) {
  return unix ? new Date(unix * 1000).toLocaleString() : "";
}

function formatSent(rec) {
  return formatTime(responseSentAt(rec)) || "earlier";
}

function formatCount(n) {
  return Number(n).toLocaleString();
}

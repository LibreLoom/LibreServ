import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { motion as Motion } from "motion/react";
import { ChevronDown, ChevronLeft, ChevronRight, Database, Download, Eye, Inbox, RefreshCw, Search, Trash2, X } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import Table from "@libreloom/ui/components/common/Table.jsx";
import AnimatedCheckbox from "@libreloom/ui/components/ui/AnimatedCheckbox.jsx";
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
import ResponsesToolbar from "./ResponsesToolbar.jsx";
import ResponseDetail from "./ResponseDetail.jsx";
import { apiErrorMessage } from "../../../lib/api.js";
import { responseSentAt, responsesToCsv } from "../../../lib/formDocument.js";
import { useFileSource } from "../../../lib/fileSource.jsx";
import { pathBasename } from "../../../lib/paths.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/** @typedef {import("./questionTypes.js").FormQuestion} FormQuestion */
/** @typedef {import("../../../lib/formDocument.js").FormResponse} FormResponse */
/** @typedef {import("../../../lib/fileSource.jsx").FormSummary} FormSummary */
/** @typedef {import("../../../lib/fileSource.jsx").FormSummaryQuestion} FormSummaryQuestion */
/** @typedef {import("../../../lib/fileSource.jsx").FormAnswersPage} FormAnswersPage */

/**
 * A table column: a current question, or a removed one that still has answers.
 * @typedef {{
 *   id: string,
 *   label: string,
 *   type: string,
 *   question: FormQuestion | null,
 * }} ResponseColumn
 */

/**
 * One filter row in the toolbar. A row without a question is not sent.
 * @typedef {{ id: string, questionId: string, op: "contains" | "is", text: string }} SearchFilter
 */

/**
 * The search the server last answered: the trimmed query, the filters that
 * have a question, and the date range.
 * @typedef {{
 *   q: string,
 *   filters: Array<{ questionId: string, op: string, text: string }>,
 *   from: string,
 *   to: string,
 * }} SearchCriteria
 */

const SEARCH_DEBOUNCE_MS = 300;
/** Rows of answers mounted at once; more mount when the reader asks. */
const RESPONSES_ROWS_PER_PAGE = 15;
const NO_SEARCH = /** @type {SearchCriteria} */ ({ q: "", filters: [], from: "", to: "" });
const NO_ROWS = /** @type {FormResponse[]} */ ([]);

const ResponsesTable = memo(/**
 * @param {{
 *   columns: ResponseColumn[],
 *   responses: FormResponse[],
 *   onOpen: (record: FormResponse) => void,
 *   selected?: Set<string> | null,
 *   onToggle?: (id: string, on: boolean) => void,
 * }} props
 */ function ResponsesTable({ columns, responses, onOpen, selected = null, onToggle }) {
  const sent = useMemo(() => new Map(responses.map((rec) => [rec, formatSent(rec)])), [responses]);
  // A page of answers can be up to 100 rows, six cells each; mounting them all
  // in the commit that opens the tab was a 117ms task. Twenty-five mount with
  // the page and the rest arrive a page at a time on request — pagination, not
  // a timer, so nothing shifts under the reader.
  const [visibleRows, setVisibleRows] = useState(RESPONSES_ROWS_PER_PAGE);
  const rowsKey = `${responses.length}:${responses[0]?.id ?? ""}:${responses[responses.length - 1]?.id ?? ""}`;
  const [paintedKey, setPaintedKey] = useState(rowsKey);
  if (paintedKey !== rowsKey) {
    setPaintedKey(rowsKey);
    setVisibleRows(RESPONSES_ROWS_PER_PAGE);
  }
  const rows = visibleRows >= responses.length ? responses : responses.slice(0, visibleRows);
  // The chrome (headers, the Show more control) paints with the tab; the
  // rows join one painted frame later. Together they were one commit of
  // style recalculation for fifteen six-cell rows on top of the page.
  const [rowsShown, setRowsShown] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setRowsShown(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <div className="overflow-x-auto">
      <Table
        rowKey="id"
        mobileCards
        data={rowsShown ? rows : NO_ROWS}
        onRowClick={onOpen}
        columns={[
          ...(selected && onToggle
            ? [
                {
                  key: "select",
                  label: "Select",
                  srOnly: true,
                  render: (/** @type {FormResponse} */ rec) => (
                    // The click stops here so ticking a box doesn't open the row.
                    <span onClick={(event) => event.stopPropagation()}>
                      <AnimatedCheckbox
                        surface="secondary"
                        checked={selected.has(rec.id)}
                        aria-label={`Select response sent ${sent.get(rec)}`}
                        onChange={(on) => onToggle(rec.id, on)}
                      />
                    </span>
                  ),
                },
              ]
            : []),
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
                smoothResize={false}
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
      {rowsShown && visibleRows < responses.length && (
        <div className="flex justify-center pt-3">
          <Button
            type="button"
            variant="ghost"
            surface="secondary"
            size="sm"
            onClick={() => setVisibleRows((count) => count + RESPONSES_ROWS_PER_PAGE)}
          >
            <ChevronDown size={ICON_SIZE.sm} aria-hidden="true" />
            {`Show ${Math.min(responses.length - visibleRows, RESPONSES_ROWS_PER_PAGE)} more`}
          </Button>
        </div>
      )}
    </div>
  );
});

/**
 * The builder's Responses tab: a server-paged table where a row opens every
 * answer in full, per-question totals from the summary route, and a CSV
 * download built by the server. Only one page is in the browser at a time,
 * so a form with tens of thousands of answers opens as fast as a small one.
 *
 * A search, filter or date range asks Luna for the matching answers. The
 * table then shows that filtered list, while the summaries keep every answer.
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
 *   refreshRound?: number,
 *   onDeleteResponse?: (id: string) => Promise<unknown>,
 *   onDeleteResponses?: ((ids: string[]) => Promise<{ deleted?: number }>) | null,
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
  refreshRound = 0,
  onDeleteResponse,
  onDeleteResponses = null,
  onClearResponses,
}) {
  const source = useFileSource();
  const { addToast } = useToast();
  const [openId, setOpenId] = useState("");
  // The summaries are the second half of the tab's opening commit; they join
  // once the table has painted.
  const [summariesShown, setSummariesShown] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setSummariesShown(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState("");
  // Ticked rows on the page on screen, and the confirm prompt for deleting them.
  const [selected, setSelected] = useState(/** @type {Set<string>} */ (new Set()));
  const [confirmBulk, setConfirmBulk] = useState(false);
  // The ids the open bulk prompt will delete, fixed when it opens, so a
  // refetch that clears the ticks can't leave a prompt that deletes nothing.
  const [bulkIds, setBulkIds] = useState(/** @type {string[]} */ ([]));
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkError, setBulkError] = useState("");
  // Answers deleted on this screen. The server no longer returns them, but a
  // page that hasn't reloaded yet still lists them, so they are hidden at once.
  const [removedIds, setRemovedIds] = useState(/** @type {Set<string>} */ (new Set()));

  // What the person has typed or picked in the toolbar.
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState(/** @type {SearchFilter[]} */ ([]));
  const [dateRange, setDateRange] = useState({ from: "", to: "" });
  // The search that is applied to the server, after the typing pause.
  const [applied, setApplied] = useState(NO_SEARCH);
  const [searchOffset, setSearchOffset] = useState(0);
  // Each answer is tagged with the request it came from, so "still loading"
  // and "failed" are read from the tags instead of set inside an effect.
  const [searchPage, setSearchPage] = useState(
    /** @type {{ key: string, page: FormAnswersPage } | null} */ (null),
  );
  const [searchFailure, setSearchFailure] = useState(
    /** @type {{ key: string, message: string } | null} */ (null),
  );
  // Bumped after a delete or clear so a filtered list is fetched again.
  const [searchRound, setSearchRound] = useState(0);
  const filterSeq = useRef(0);
  const requestSeq = useRef(0);

  const criteria = useMemo(
    () => ({
      q: query.trim(),
      filters: filters
        .filter((f) => f.questionId && f.op)
        .map((f) => ({ questionId: f.questionId, op: f.op, text: f.text ?? "" })),
      from: dateRange.from || "",
      to: dateRange.to || "",
    }),
    [query, filters, dateRange],
  );
  const criteriaKey = JSON.stringify(criteria);

  // Typing and date edits wait for a short pause before the search goes out.
  // Any change to the search starts again from the first page.
  useEffect(() => {
    const timer = setTimeout(() => {
      setApplied((prev) => (JSON.stringify(prev) === criteriaKey ? prev : JSON.parse(criteriaKey)));
      setSearchOffset(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [criteriaKey]);

  const searchActive =
    Boolean(applied.q) || applied.filters.length > 0 || Boolean(applied.from || applied.to);

  // Identifies the search this render is showing. Answers and failures carry
  // the key of the request that produced them.
  const requestKey = searchActive
    ? JSON.stringify({
        ...applied,
        offset: searchOffset,
        round: searchRound,
        refresh: refreshRound,
      })
    : "";

  // Fetch the filtered page whenever the applied search, the page or a
  // delete changes. Stale answers are dropped by the request counter.
  useEffect(() => {
    if (!searchActive) return;
    const seq = ++requestSeq.current;
    source
      .formAnswers(driveId, formPath, { ...applied, offset: searchOffset, limit: pageSize })
      .then((page) => {
        if (seq !== requestSeq.current) return;
        setSearchPage({ key: requestKey, page });
      })
      .catch((err) => {
        if (seq !== requestSeq.current) return;
        setSearchFailure({
          key: requestKey,
          message: apiErrorMessage(err, "Luna couldn't search the answers. Try again."),
        });
      });
  }, [searchActive, applied, searchOffset, searchRound, refreshRound, requestKey, source, driveId, formPath, pageSize]);

  // The filtered page for exactly this search, page and round. A page from
  // an earlier search is never shown for a newer one.
  const searchData = searchActive && searchPage?.key === requestKey ? searchPage.page : null;
  const searching =
    searchActive && searchPage?.key !== requestKey && searchFailure?.key !== requestKey;
  const searchError = searchActive && searchFailure?.key === requestKey ? searchFailure.message : "";

  // The rows and totals on screen: the filtered page while a search is
  // applied, otherwise the page the parent loaded.
  const pageRows = useMemo(
    () => (searchActive ? (searchData?.responses ?? NO_ROWS) : responses),
    [searchActive, searchData, responses],
  );
  const shownResponses = useMemo(
    () => (removedIds.size === 0 ? pageRows : pageRows.filter((rec) => !removedIds.has(rec.id))),
    [pageRows, removedIds],
  );
  const shownTotal = searchActive ? (searchData?.total ?? 0) : total;
  const shownOffset = searchActive ? searchOffset : offset;
  const shownNextOffset = searchActive ? (searchData?.next_offset ?? null) : nextOffset;
  const pagerBusy = paging || searching;
  const noMatches = searchData !== null && searchData.total === 0;
  const canBulkDelete = canDelete && typeof onDeleteResponses === "function";

  // A selection belongs to the page it was made on.
  const rowsKey = `${searchActive ? requestKey : ""}|${offset}`;
  const [selectionKey, setSelectionKey] = useState(rowsKey);
  if (selectionKey !== rowsKey) {
    setSelectionKey(rowsKey);
    setSelected(new Set());
  }

  // Deleting the last row of a filtered page leaves an offset past the end.
  // Once the refetch says so, move to the last page that has rows.
  if (
    searchData &&
    searchData.responses.length === 0 &&
    searchData.total > 0 &&
    searchOffset > 0
  ) {
    const lastPageStart = Math.floor((searchData.total - 1) / pageSize) * pageSize;
    setSearchOffset(Math.min(lastPageStart, Math.max(0, searchOffset - pageSize)));
  }

  const toggleSelected = useCallback((id, on) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  // The header checkbox ticks every row on the loaded page, or clears them all.
  const allOnPageSelected = shownResponses.length > 0 && shownResponses.every((rec) => selected.has(rec.id));
  function toggleAllOnPage(on) {
    setSelected(on ? new Set(shownResponses.map((rec) => rec.id)) : new Set());
  }

  // Hides deleted answers and drops them from the selection.
  function markRemoved(ids) {
    setRemovedIds((prev) => new Set([...prev, ...ids]));
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.delete(id);
      return next;
    });
  }

  function changePage(next) {
    if (searchActive) setSearchOffset(next);
    else onPageChange?.(next);
  }

  function resetSearch() {
    setQuery("");
    setFilters([]);
    setDateRange({ from: "", to: "" });
    setApplied(NO_SEARCH);
    setSearchOffset(0);
  }

  function addFilter() {
    filterSeq.current += 1;
    const id = `filter-${filterSeq.current}`;
    setFilters((list) => [...list, { id, questionId: "", op: "contains", text: "" }]);
  }

  function changeFilter(id, patch) {
    setFilters((list) => list.map((f) => (f.id === id ? { ...f, ...patch } : f)));
  }

  function removeFilter(id) {
    setFilters((list) => list.filter((f) => f.id !== id));
  }

  function fileHref(name) {
    if (!driveId || typeof name !== "string" || !isAllowedUploadName(name)) return "";
    return source.formFileHref(driveId, formPath, name);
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
    for (const rec of shownResponses) {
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
  }, [questions, shownResponses, summary?.questions]);
  const summaryById = useMemo(
    () => new Map((summary?.questions || []).map((entry) => [entry.id, entry])),
    [summary?.questions],
  );
  const openResponse = openId ? shownResponses.find((r) => r.id === openId) || null : null;
  const openRow = useCallback((rec) => {
    setDeleteError("");
    setOpenId(rec.id);
  }, []);
  // Previous and next walk the loaded rows only; another page is one click away.
  const openIndex = openResponse ? shownResponses.indexOf(openResponse) : -1;
  const prevResponse = openIndex > 0 ? shownResponses[openIndex - 1] : null;
  const nextResponse =
    openIndex >= 0 && openIndex < shownResponses.length - 1 ? shownResponses[openIndex + 1] : null;

  // Deleting the last row on a page leaves an offset past the end. Step back
  // once the new total arrives instead of showing an empty table. A filtered
  // list pages on its own, so this only applies to the unfiltered list.
  useEffect(() => {
    if (searchActive || loading || paging || total <= 0 || offset <= 0 || responses.length > 0) return;
    onPageChange?.(Math.max(0, offset - pageSize));
  }, [searchActive, loading, paging, total, offset, pageSize, responses.length, onPageChange]);

  const stem = (pathBasename(formPath) || "form").replace(/\.lunaform$/i, "");
  // The download follows the table: an applied search, filter or date range
  // narrows the CSV and the Excel file the same way.
  const exportSearch = searchActive ? applied : undefined;
  const exportHref =
    typeof source.formExportUrl === "function"
      ? source.formExportUrl(driveId, formPath, exportSearch)
      : "";
  const xlsxHref = exportHref
    ? source.formExportUrl(driveId, formPath, { ...(exportSearch ?? {}), format: "xlsx" })
    : "";
  // A source without a server export route still needs a way out: download
  // the rows already loaded, and say so when that isn't everything.
  const partialExport = !exportHref && shownResponses.length < shownTotal;
  const exportLabel = searchActive ? "Download matching answers (CSV)" : "Download CSV";
  const exportSection = searchActive ? "Download what you see" : "Download";

  function exportCsv() {
    const csv = responsesToCsv(columns, shownResponses, (col, value) =>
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
    const id = openResponse.id;
    try {
      await onDeleteResponse(id);
      setConfirmDelete(false);
      setOpenId("");
      markRemoved([id]);
      if (searchActive) setSearchRound((n) => n + 1);
      addToast({ type: "success", message: "Response deleted" });
    } catch (err) {
      // The confirm prompt stays open and shows the error, so the person can retry.
      setDeleteError(apiErrorMessage(err, "Luna couldn't delete that response. Reload the page and try again."));
    } finally {
      setDeleting(false);
    }
  }

  async function deleteSelected() {
    if (!onDeleteResponses || bulkIds.length === 0) return;
    setBulkDeleting(true);
    setBulkError("");
    const ids = bulkIds;
    try {
      const result = await onDeleteResponses(ids);
      const deleted = Number(result?.deleted ?? ids.length);
      setConfirmBulk(false);
      setBulkIds([]);
      markRemoved(ids);
      if (searchActive) setSearchRound((n) => n + 1);
      addToast({
        type: "success",
        message: deleted === 1 ? "Response deleted" : `${deleted} responses deleted`,
      });
    } catch (err) {
      setBulkError(apiErrorMessage(err, "Luna couldn't delete those responses. Try again."));
    } finally {
      setBulkDeleting(false);
    }
  }

  async function clearAll() {
    if (!onClearResponses) return;
    setClearing(true);
    setClearError("");
    try {
      await onClearResponses();
      setConfirmClear(false);
      if (searchActive) setSearchRound((n) => n + 1);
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

  const firstShown = shownTotal > 0 ? Math.min(shownOffset + 1, shownTotal) : 0;
  const lastShown = Math.min(shownOffset + shownResponses.length, shownTotal);
  const fallbackNext = lastShown < shownTotal ? lastShown : null;
  const nextPage = typeof shownNextOffset === "number" ? shownNextOffset : fallbackNext;
  const hasNext = typeof nextPage === "number" && nextPage > shownOffset;

  return (
    <div className="m-late mx-auto w-full max-w-3xl space-y-4 p-4 sm:p-6">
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
        {total === 0 || (searchActive && (noMatches || searching)) ? (
          <Button variant="outline" surface="primary" size="sm" disabled>
            <Download size={ICON_SIZE.sm} aria-hidden="true" />
            {exportLabel}
          </Button>
        ) : exportHref ? (
          <div role="group" aria-label={exportSection} className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-secondary">{exportSection}</span>
            <Button asChild variant="outline" surface="primary" size="sm">
              <a href={exportHref} download={`${stem}-responses.csv`}>
                <Download size={ICON_SIZE.sm} aria-hidden="true" />
                {exportLabel}
              </a>
            </Button>
            <Button asChild variant="outline" surface="primary" size="sm">
              <a href={xlsxHref} download={`${stem}-responses.xlsx`}>
                <Download size={ICON_SIZE.sm} aria-hidden="true" />
                Excel (.xlsx)
              </a>
            </Button>
          </div>
        ) : (
          <Button variant="outline" surface="primary" size="sm" onClick={exportCsv}>
            <Download size={ICON_SIZE.sm} aria-hidden="true" />
            {partialExport ? "Download this page (CSV)" : exportLabel}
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
              never from just the page on screen or the current search. They
              mount one painted frame after the table: together, the table and
              the summaries were a single 80ms commit when the tab opened. */}
          {summariesShown ? (
            <ResponseSummaryCards
              questions={questions}
              summary={summary}
              summaryById={summaryById}
              summaryLoading={summaryLoading}
            />
          ) : null}

          <ResponsesToolbar
            query={query}
            onQuery={setQuery}
            filters={filters}
            columns={columns}
            onAddFilter={addFilter}
            onChangeFilter={changeFilter}
            onRemoveFilter={removeFilter}
            onClearAll={resetSearch}
            dateRange={dateRange}
            onDateRange={setDateRange}
            total={total}
            filteredTotal={searching ? null : searchActive ? shownTotal : total}
            selectedCount={selected.size}
            onClearSelection={() => setSelected(new Set())}
            onDeleteSelected={() => {
              setBulkError("");
              setBulkIds(Array.from(selected));
              setConfirmBulk(true);
            }}
            canDelete={canBulkDelete}
          />
          {searchError ? <PageNotice variant="error">{searchError}</PageNotice> : null}

          {noMatches ? (
            <div className="space-y-3">
              <EmptyState
                icon={Search}
                title="No answers match."
                description="Try another search, or clear the filters to see every answer."
              />
              <div className="flex justify-center">
                <Button variant="outline" surface="primary" size="sm" onClick={resetSearch}>
                  <X size={ICON_SIZE.sm} aria-hidden="true" />
                  Clear filters
                </Button>
              </div>
            </div>
          ) : searching ? (
            <div
              className="flex min-h-32 items-center justify-center gap-3 text-secondary"
              role="status"
              aria-label="Searching answers"
            >
              <p className="font-mono text-sm">Searching…</p>
              <Spinner size="md" decorative />
            </div>
          ) : (
            <>
              {/* Individual responses — a row opens every answer in full. The
                  pager sits above the rows so a phone doesn't scroll a whole page
                  of cards before it can move on. */}
              <nav
                aria-label="Response pages"
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <p className="text-sm text-secondary">
                  {shownTotal > 0
                    ? `Showing ${formatCount(firstShown)}–${formatCount(lastShown)} of ${formatCount(shownTotal)}`
                    : ""}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    surface="primary"
                    size="sm"
                    disabled={shownOffset === 0 || pagerBusy}
                    onClick={() => changePage(Math.max(0, shownOffset - pageSize))}
                  >
                    <ChevronLeft size={ICON_SIZE.sm} aria-hidden="true" />
                    Previous page
                  </Button>
                  <Button
                    variant="outline"
                    surface="primary"
                    size="sm"
                    disabled={!hasNext || pagerBusy}
                    onClick={() => {
                      if (typeof nextPage === "number") changePage(nextPage);
                    }}
                  >
                    Next page
                    <ChevronRight size={ICON_SIZE.sm} aria-hidden="true" />
                  </Button>
                </div>
              </nav>

              {canBulkDelete ? (
                <AnimatedCheckbox
                  surface="primary"
                  checked={allOnPageSelected}
                  aria-label="Select all answers on this page"
                  onChange={toggleAllOnPage}
                >
                  <span className="text-sm text-primary">Select all on this page</span>
                </AnimatedCheckbox>
              ) : null}

              <ResponsesTable
                columns={columns}
                responses={shownResponses}
                onOpen={openRow}
                selected={canBulkDelete ? selected : null}
                onToggle={toggleSelected}
              />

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
                  disabled={shownOffset === 0 || pagerBusy}
                  onClick={() => changePage(Math.max(0, shownOffset - pageSize))}
                >
                  <ChevronLeft size={ICON_SIZE.sm} aria-hidden="true" />
                  Previous page
                </Button>
                <Button
                  variant="outline"
                  surface="primary"
                  size="sm"
                  disabled={!hasNext || pagerBusy}
                  onClick={() => {
                    if (typeof nextPage === "number") changePage(nextPage);
                  }}
                >
                  Next page
                  <ChevronRight size={ICON_SIZE.sm} aria-hidden="true" />
                </Button>
              </nav>
            </>
          )}
        </>
      )}

      {/* One response in full. Previous and next walk the loaded rows. */}
      <ResponseDetail
        response={openResponse}
        columns={columns}
        renderFile={(name, question, index = 0) => {
          const href = fileHref(name);
          const linkText =
            question?.type === "signature"
              ? "Open the signature"
              : question?.type === "multi_file"
                ? `Open file ${index + 1}`
                : "Open the attached file";
          return href ? (
            <a href={href} className="text-secondary underline" target="_blank" rel="noreferrer">
              {linkText}
            </a>
          ) : (
            name
          );
        }}
        onPrev={() => {
          if (prevResponse) setOpenId(prevResponse.id);
        }}
        onNext={() => {
          if (nextResponse) setOpenId(nextResponse.id);
        }}
        hasPrev={prevResponse !== null}
        hasNext={nextResponse !== null}
        position={openIndex >= 0 ? `${openIndex + 1} of ${shownResponses.length}` : undefined}
        canDelete={canDelete && Boolean(onDeleteResponse)}
        onDelete={() => {
          setDeleteError("");
          setConfirmDelete(true);
        }}
        onClose={() => setOpenId("")}
      />

      <ConfirmModal
        open={confirmDelete}
        variant="danger"
        title="Delete this response?"
        message="Luna removes it from the results and the CSV, and deletes its attached files. You can't undo this."
        confirmLabel="Delete"
        loading={deleting}
        error={deleteError || null}
        overlayClassName={NESTED_OVERLAY_CLASS}
        onClose={() => !deleting && setConfirmDelete(false)}
        onConfirm={deleteOpen}
      />

      <ConfirmModal
        open={confirmBulk}
        variant="danger"
        title={bulkIds.length === 1 ? "Delete this response?" : `Delete ${bulkIds.length} responses?`}
        message="Luna removes them from the results and the CSV, and deletes their attached files. You can't undo this."
        confirmLabel="Delete"
        loading={bulkDeleting}
        error={bulkError || null}
        onClose={() => !bulkDeleting && setConfirmBulk(false)}
        onConfirm={deleteSelected}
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

/**
 * The per-question summary cards. They only change when the answers' totals or
 * the questions do, so they are their own memoized component: typing in the
 * search box or ticking a row would otherwise rebuild all of them.
 *
 * @param {{
 *   questions: FormQuestion[],
 *   summary: FormSummary | null,
 *   summaryById: Map<string, FormSummaryQuestion>,
 *   summaryLoading: boolean,
 * }} props
 */
/** @type {import("react").NamedExoticComponent<{ questions: any[], summary: any, summaryById: Map<string, any>, summaryLoading: boolean }>} */
const ResponseSummaryCards = memo(function ResponseSummaryCards({
  questions,
  summary,
  summaryById,
  summaryLoading,
}) {
  return (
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
  );
});

/** @type {any} */ (ResponseSummaryCards).propTypes = {
  questions: PropTypes.array.isRequired,
  summary: PropTypes.object,
  summaryById: PropTypes.instanceOf(Map).isRequired,
  summaryLoading: PropTypes.bool,
};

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
  refreshRound: PropTypes.number,
  onDeleteResponse: PropTypes.func,
  onDeleteResponses: PropTypes.func,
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
  if (!summary) {
    return <p className="text-sm">{entry.answered > 0 ? "Answers are in the table below." : "No answers yet."}</p>;
  }
  if (!summary.answered) return <p className="text-sm">No answers yet.</p>;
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
            {/* scaleX, not width: a width animation re-lays out the card on
                every frame of the 300ms grow. */}
            <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-pill bg-primary/10 p-px">
              <Motion.div
                className="h-full w-full origin-left rounded-pill surface-primary"
                initial={{ scaleX: 0 }}
                animate={{ scaleX: share }}
                transition={{ duration: 0.3, ease: [0.2, 0, 0, 1] }}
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

function formatTime(unix) {
  return unix ? new Date(unix * 1000).toLocaleString() : "";
}

function formatSent(rec) {
  return formatTime(responseSentAt(rec)) || "earlier";
}

function formatCount(n) {
  return Number(n).toLocaleString();
}

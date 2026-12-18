import { useState } from "react";
import PropTypes from "prop-types";
import { CalendarRange, Filter, Search, Trash2, X } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { usePresence } from "@libreloom/ui/motion/usePresence.js";
import { M3_EXIT } from "@libreloom/ui/motion/index.js";

const FIELD =
  "rounded-pill border border-accent bg-transparent px-5 py-1.5 text-sm outline-none focus:border-accent";

/**
 * Search, filters, date range and selection bar above the responses table.
 * Presentational: the caller owns every value and does any debouncing.
 *
 * @param {object} props
 * @param {string} props.query
 * @param {(value: string) => void} props.onQuery
 * @param {Array<{ id: string, questionId: string, op: "contains"|"is", text: string }>} props.filters
 * @param {Array<{ id: string, label: string }>} props.columns
 * @param {() => void} props.onAddFilter
 * @param {(id: string, patch: object) => void} props.onChangeFilter
 * @param {(id: string) => void} props.onRemoveFilter
 * @param {() => void} props.onClearAll
 * @param {{ from?: string, to?: string }} [props.dateRange]
 * @param {(range: { from: string, to: string }) => void} props.onDateRange
 * @param {number} props.total
 * @param {number | null} props.filteredTotal  null while a search is still loading
 * @param {number} props.selectedCount
 * @param {() => void} props.onClearSelection
 * @param {() => void} props.onDeleteSelected
 * @param {boolean} [props.canDelete]
 * @param {import("react").ReactNode} [props.exportMenu]
 */
export default function ResponsesToolbar({
  query,
  onQuery,
  filters,
  columns,
  onAddFilter,
  onChangeFilter,
  onRemoveFilter,
  onClearAll,
  dateRange,
  onDateRange,
  total,
  filteredTotal,
  selectedCount,
  onClearSelection,
  onDeleteSelected,
  canDelete = true,
  exportMenu = null,
}) {
  const [dateOpen, setDateOpen] = useState(false);
  const dateMenu = usePresence(dateOpen, { exit: M3_EXIT.menu });
  const from = dateRange?.from || "";
  const to = dateRange?.to || "";
  const hasDates = Boolean(from || to);
  const active = Boolean(query) || filters.length > 0 || hasDates;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-48 grow sm:max-w-sm">
          <Search
            size={ICON_SIZE.sm}
            aria-hidden="true"
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2"
          />
          <input
            type="text"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            placeholder="Search answers"
            aria-label="Search answers"
            className={`${FIELD} w-full pl-9 pr-9`}
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => onQuery("")}
              className="m-late absolute right-2 top-1/2 -translate-y-1/2 rounded-pill p-1 outline-none no-focus-outline focus-visible:ring-2 focus-visible:ring-accent cursor-pointer"
            >
              <X size={ICON_SIZE.sm} aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <Button variant="outline" surface="primary" size="sm" onClick={onAddFilter}>
          <Filter size={ICON_SIZE.sm} aria-hidden="true" />
          Add filter
        </Button>

        <div className="relative">
          <Button
            variant="outline"
            surface="primary"
            size="sm"
            aria-expanded={dateOpen}
            aria-controls="responses-date-range"
            onClick={() => setDateOpen((v) => !v)}
          >
            <CalendarRange size={ICON_SIZE.sm} aria-hidden="true" />
            {hasDates ? "Dates set" : "Date range"}
          </Button>
          {dateMenu.present ? (
            <div
              id="responses-date-range"
              role="group"
              aria-label="Date range"
              data-state={dateMenu.state}
              style={/** @type {any} */ ({ "--m-origin": "top left" })}
              className="m-menu surface-secondary absolute left-0 top-full z-20 mt-2 flex flex-col gap-3 rounded-large-element border border-accent p-4"
            >
              <div>
                <FieldLabel htmlFor="responses-date-from" surface="secondary">
                  From
                </FieldLabel>
                <input
                  id="responses-date-from"
                  type="date"
                  value={from}
                  max={to || undefined}
                  onChange={(e) => onDateRange({ from: e.target.value, to })}
                  className={FIELD}
                />
              </div>
              <div>
                <FieldLabel htmlFor="responses-date-to" surface="secondary">
                  To
                </FieldLabel>
                <input
                  id="responses-date-to"
                  type="date"
                  value={to}
                  min={from || undefined}
                  onChange={(e) => onDateRange({ from, to: e.target.value })}
                  className={FIELD}
                />
              </div>
              {hasDates ? (
                <Button
                  variant="ghost"
                  surface="secondary"
                  size="sm"
                  onClick={() => onDateRange({ from: "", to: "" })}
                >
                  <X size={ICON_SIZE.sm} aria-hidden="true" />
                  Clear dates
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>

        <Pill variant="muted" className="surface-secondary">
          {filteredTotal == null ? "Searching…" : `Showing ${filteredTotal} of ${total}`}
        </Pill>

        {active ? (
          <Button variant="ghost" surface="primary" size="sm" onClick={onClearAll}>
            <X size={ICON_SIZE.sm} aria-hidden="true" />
            Clear all
          </Button>
        ) : null}

        {exportMenu ? <div className="ml-auto">{exportMenu}</div> : null}
      </div>

      {filters.length > 0 ? (
        <ul className="m-late flex flex-col gap-2" aria-label="Filters">
          {filters.map((f) => (
            <li key={f.id} className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Question to filter"
                value={f.questionId}
                onChange={(e) => onChangeFilter(f.id, { questionId: e.target.value })}
                className={FIELD}
              >
                <option value="">Choose a question</option>
                {columns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
              <select
                aria-label="How to match"
                value={f.op}
                onChange={(e) => onChangeFilter(f.id, { op: e.target.value })}
                className={FIELD}
              >
                <option value="contains">contains</option>
                <option value="is">is</option>
              </select>
              <input
                type="text"
                value={f.text}
                onChange={(e) => onChangeFilter(f.id, { text: e.target.value })}
                placeholder="Answer"
                aria-label="Answer to match"
                className={`${FIELD} min-w-32 grow sm:max-w-xs`}
              />
              <Button
                variant="ghost"
                surface="primary"
                size="iconSm"
                aria-label="Remove filter"
                onClick={() => onRemoveFilter(f.id)}
              >
                <X size={ICON_SIZE.sm} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}

      {selectedCount > 0 ? (
        <div
          role="region"
          aria-label="Selection"
          className="m-late-down surface-secondary flex flex-wrap items-center gap-2 rounded-large-element px-4 py-2"
        >
          <span className="text-sm">{`${selectedCount} selected`}</span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {canDelete ? (
              <Button variant="accent" size="sm" onClick={onDeleteSelected}>
                <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                Delete selected
              </Button>
            ) : null}
            <Button variant="ghost" surface="secondary" size="sm" onClick={onClearSelection}>
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Clear selection
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

ResponsesToolbar.propTypes = {
  query: PropTypes.string.isRequired,
  onQuery: PropTypes.func.isRequired,
  filters: PropTypes.array.isRequired,
  columns: PropTypes.array.isRequired,
  onAddFilter: PropTypes.func.isRequired,
  onChangeFilter: PropTypes.func.isRequired,
  onRemoveFilter: PropTypes.func.isRequired,
  onClearAll: PropTypes.func.isRequired,
  dateRange: PropTypes.shape({ from: PropTypes.string, to: PropTypes.string }),
  onDateRange: PropTypes.func.isRequired,
  total: PropTypes.number.isRequired,
  filteredTotal: PropTypes.number,
  selectedCount: PropTypes.number.isRequired,
  onClearSelection: PropTypes.func.isRequired,
  onDeleteSelected: PropTypes.func.isRequired,
  canDelete: PropTypes.bool,
  exportMenu: PropTypes.node,
};

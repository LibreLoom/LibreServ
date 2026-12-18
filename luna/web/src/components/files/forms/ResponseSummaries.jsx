import PropTypes from "prop-types";
import { motion as Motion } from "motion/react";
import { FORM_PROGRESS } from "./formMotion.js";

/**
 * Presentational summaries for the question kinds `summarizeAnswers` returns
 * beyond bars and the text list (those stay in FormResponses.jsx).
 */

function formatCount(n) {
  return Number(n).toLocaleString();
}

function formatNumber(n) {
  if (n == null || !Number.isFinite(n)) return "-";
  return Number.isInteger(n) ? n.toLocaleString() : n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function plural(n, one, many) {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}

/**
 * One horizontal share bar: a label, a bar sized by share, and the count with
 * its percentage. Shared by the choice bars (FormResponses) and the rating
 * distribution so both move on the same progress timing.
 *
 * @param {{ label: string, count: number, share: number, title?: string }} props
 */
export function SummaryBarRow({ label, count, share, title }) {
  return (
    <div className="flex items-center gap-2 text-sm">
      <span className="w-32 shrink-0 truncate text-primary" title={title}>{label}</span>
      {/* scaleX, not width: a width animation re-lays out the card on every
          frame of the grow. */}
      <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-pill bg-primary/10 p-px">
        <Motion.div
          className="h-full w-full origin-left rounded-pill surface-primary"
          initial={{ scaleX: 0 }}
          animate={{ scaleX: share }}
          transition={FORM_PROGRESS}
        />
      </div>
      <span className="w-20 shrink-0 text-right font-mono text-xs font-normal text-primary">
        {formatCount(count)} · {Math.round(share * 100)}%
      </span>
    </div>
  );
}

SummaryBarRow.propTypes = {
  label: PropTypes.string.isRequired,
  count: PropTypes.number.isRequired,
  share: PropTypes.number.isRequired,
  title: PropTypes.string,
};

/**
 * Average as a large number, then one bar per value.
 * @param {{ summary: { average: number | null, answered: number, distribution: Array<{ value: number, count: number }> } }} props
 */
export function RatingSummary({ summary }) {
  const rows = Array.isArray(summary.distribution) ? summary.distribution : [];
  const answered = summary.answered || 0;
  return (
    <div className="space-y-3">
      <div className="flex items-baseline gap-2">
        <span className="font-mono text-3xl font-normal text-primary" data-testid="rating-average">
          {formatNumber(summary.average)}
        </span>
        <span className="text-sm text-primary">{`average from ${plural(answered, "answer", "answers")}`}</span>
      </div>
      <div className="space-y-1.5">
        {rows.map(({ value, count }) => {
          const share = answered ? count / answered : 0;
          return (
            <SummaryBarRow
              key={value}
              label={String(value)}
              count={count}
              share={share}
            />
          );
        })}
      </div>
    </div>
  );
}

RatingSummary.propTypes = { summary: PropTypes.object.isRequired };

/**
 * Label and value rows for number and slider questions.
 * @param {{ summary: { count: number, total: number, average: number | null, min: number | null, max: number | null, median: number | null } }} props
 */
export function StatsSummary({ summary }) {
  const items = [
    ["Answers", formatCount(summary.count || 0)],
    ["Total", formatNumber(summary.total)],
    ["Average", formatNumber(summary.average)],
    ["Lowest", formatNumber(summary.min)],
    ["Highest", formatNumber(summary.max)],
    ["Middle value", formatNumber(summary.median)],
  ];
  return (
    <dl className="space-y-1 text-sm">
      {items.map(([label, value]) => (
        <div key={label} className="flex items-baseline justify-between gap-4">
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

StatsSummary.propTypes = { summary: PropTypes.object.isRequired };

/**
 * Rows by columns, each cell the number of people who picked it.
 * @param {{ summary: { rows: string[], columns: string[], counts: number[][] } }} props
 */
export function MatrixSummary({ summary }) {
  const rows = summary.rows || [];
  const columns = summary.columns || [];
  const counts = summary.counts || [];
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm text-primary">
        <thead>
          <tr>
            <th scope="col" className="py-1 pr-3 font-mono font-normal"><span className="sr-only">Row</span></th>
            {columns.map((column) => (
              <th key={column} scope="col" className="px-2 py-1 text-right font-mono font-normal">{column}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, r) => (
            <tr key={row} className="border-t border-accent">
              <th scope="row" className="py-1 pr-3 font-sans font-normal">{row}</th>
              {columns.map((column, c) => (
                <td key={column} className="px-2 py-1 text-right font-sans">{formatCount(counts[r]?.[c] ?? 0)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

MatrixSummary.propTypes = { summary: PropTypes.object.isRequired };

/**
 * Options best first, each with its average position.
 * @param {{ summary: { rows: Array<{ label: string, averagePosition: number | null, count: number }> } }} props
 */
export function RankingSummary({ summary }) {
  const rows = summary.rows || [];
  return (
    <ol className="space-y-1.5">
      {rows.map((row, index) => (
        <li key={row.label} className="flex items-center gap-2 text-sm text-primary">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-pill bg-primary/10 font-mono text-xs">
            {index + 1}
          </span>
          <span className="min-w-0 flex-1 truncate" title={row.label}>{row.label}</span>
          <span className="shrink-0 font-mono text-xs">
            {row.averagePosition == null ? "not ranked yet" : `average position ${formatNumber(row.averagePosition)}`}
          </span>
        </li>
      ))}
    </ol>
  );
}

RankingSummary.propTypes = { summary: PropTypes.object.isRequired };

/**
 * Picks the renderer for a summary. Bars and the text list live in
 * FormResponses.jsx, so they return null here.
 * @param {{ summary: any }} props
 */
export function SummaryBody({ summary }) {
  if (!summary) return null;
  switch (summary.kind) {
    case "rating":
      return <RatingSummary summary={summary} />;
    case "number":
      return <StatsSummary summary={summary} />;
    case "matrix":
      return <MatrixSummary summary={summary} />;
    case "ranking":
      return <RankingSummary summary={summary} />;
    default:
      return null;
  }
}

SummaryBody.propTypes = { summary: PropTypes.object };

export default SummaryBody;

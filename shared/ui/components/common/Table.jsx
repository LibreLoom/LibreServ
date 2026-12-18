import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { cn } from "../../lib/utils";
import { haptic } from "../../utils/haptics.js";
import { useFlipList } from "../../motion/useFlip.js";
import { pressSurfaceProps } from "../../motion/rowPress.js";

const CELL_BASE = "py-2.5 text-primary";
const CELL_BG = "surface-secondary";
const CELL_BG_PRIMARY = "surface-primary";
// color-scan: ignore-next-line mixes theme CSS vars only (no hardcoded hex)
const CELL_BG_STRIPE = "bg-[color-mix(in_oklab,var(--secondary)_92%,var(--primary))]";
// color-scan: ignore-next-line mixes theme CSS vars only (no hardcoded hex)
const CELL_BG_STRIPE_PRIMARY = "bg-[color-mix(in_oklab,var(--primary)_92%,var(--secondary))]";
const CELL_FIRST = "rounded-l-large-element";
const CELL_LAST = "rounded-r-large-element";

/**
 * Horizontal insets for one column. Header labels use the same insets as
 * their cells — otherwise every label sits 12px in while its values sit 4px
 * in, and nothing lines up.
 *
 * Phones get a full 12px gutter on both sides, because a dense result grid is
 * the one table that cannot switch to phone cards. From `md` up — where the
 * first and last cells round the row pill — only those outer ends keep the
 * 12px and the cells between tighten to 4px.
 *
 * @param {number} index
 * @param {number} count
 */
function columnInsets(index, count) {
  if (count <= 1) return "px-3";
  if (index === 0) return "pl-3 pr-3 md:pr-0";
  if (index === count - 1) return "pl-3 pr-3 md:pl-0";
  return "px-3 md:px-1";
}

const ALIGN = {
  left: "text-left",
  center: "text-center",
  right: "text-right",
};

const ROW_INTERACTIVE = "m-state m-press-row cursor-pointer";

const MD_UP_QUERY = "(min-width: 768px)";

// color-scan: ignore-next-line mixes theme CSS vars only (no hardcoded hex)
const CARD_INTERACTIVE =
  "m-state m-press-row cursor-pointer hover:bg-[color-mix(in_oklab,var(--secondary)_85%,var(--primary))]";
// color-scan: ignore-next-line mixes theme CSS vars only (no hardcoded hex)
const CARD_INTERACTIVE_PRIMARY =
  "m-state m-press-row cursor-pointer hover:bg-[color-mix(in_oklab,var(--primary)_85%,var(--secondary))]";

/**
 * Mobile cards normally sit on the page (a secondary card on a primary
 * backdrop). A list nested in a secondary panel inverts that: a secondary
 * card would blend into its backdrop, so `primary` paints the cards with the
 * page token instead.
 */
const CARD_CHROME = {
  secondary: {
    bg: CELL_BG,
    stripe: CELL_BG_STRIPE,
    text: "text-primary",
    border: "border-primary/10",
    interactive: CARD_INTERACTIVE,
  },
  primary: {
    bg: CELL_BG_PRIMARY,
    stripe: CELL_BG_STRIPE_PRIMARY,
    text: "text-secondary",
    border: "border-secondary/10",
    interactive: CARD_INTERACTIVE_PRIMARY,
  },
};

/**
 * jsdom has no layout CSS, so mobile-card mode picks one chrome via matchMedia.
 * Missing matchMedia (SSR / some tests) is treated as desktop.
 */
function useIsMdUp() {
  const read = () => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return true;
    }
    return window.matchMedia(MD_UP_QUERY).matches;
  };
  const [isMdUp, setIsMdUp] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia(MD_UP_QUERY);
    const onChange = () => setIsMdUp(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return isMdUp;
}

/**
 * @param {{ columns: any, data: any, rowKey: any, scrollable?: any, maxHeight?: any, className?: string, headClassName?: string, onRowClick?: (row: any, rowIndex: number) => void, mobileCards?: boolean, renderMobileCard?: (row: any, columns: any, surface: "primary"|"secondary") => any, mobileCardSurface?: "primary"|"secondary", striped?: boolean, variant?: "data"|"description", surface?: "primary"|"secondary", ariaLabel?: string }} _
 */
export default function Table({
  columns,
  data,
  rowKey,
  scrollable,
  maxHeight,
  className = "",
  headClassName = "",
  onRowClick,
  mobileCards = false,
  renderMobileCard,
  mobileCardSurface = "secondary",
  striped = false,
  variant = "data",
  surface = "secondary",
  ariaLabel,
}) {
  const isMdUp = useIsMdUp();
  const showCards = mobileCards && !isMdUp;
  const wrapperStyle = scrollable ? { maxHeight: maxHeight || "24rem" } : undefined;
  const listRef = useRef(/** @type {HTMLElement|null} */ (null));
  const order = data.map((row, index) => (rowKey ? row[rowKey] : index)).join("\u0000");
  useFlipList(listRef, order);
  const chrome = CARD_CHROME[mobileCardSurface];
  const isDescription = variant === "description";
  const descriptionText = surface === "primary" ? "text-secondary" : "text-primary";
  const descriptionRule = surface === "primary" ? "border-secondary/15" : "border-primary/15";

  if (showCards) {
    // Columns marked `hidden` are desktop-only (hidden + `{bp}:table-cell`).
    const cardColumns = columns.filter((col) => !col.hidden);
    const fieldColumns = cardColumns.filter((col) => !col.srOnly);
    const actionColumns = cardColumns.filter((col) => col.srOnly);

    return (
      <div className={cn(className)} data-slot="table">
        <ul ref={/** @type {any} */ (listRef)} className="m-0 list-none space-y-3 p-0" aria-label={ariaLabel || "Rows"}>
          {data.map((row, rowIndex) => {
            const key = rowKey ? row[rowKey] : rowIndex;
            return (
              <li key={key} data-flip-key={String(key)}>
                {renderMobileCard ? (
                  <article
                    className={cn(
                      "rounded-large-element p-3",
                      chrome.text,
                      striped && rowIndex % 2 === 1 ? chrome.stripe : chrome.bg,
                      onRowClick && chrome.interactive,
                    )}
                    {...(onRowClick ? pressSurfaceProps : {})}
                    onClick={
                      onRowClick
                        ? () => {
                            if (window.getSelection()?.toString()) return;
                            haptic("selection");
                            onRowClick(row, rowIndex);
                          }
                        : undefined
                    }
                  >
                    {renderMobileCard(row, columns, mobileCardSurface)}
                  </article>
                ) : (
                <article
                  className={cn(
                    "rounded-large-element p-4 flex flex-col gap-3",
                    chrome.text,
                    striped && rowIndex % 2 === 1 ? chrome.stripe : chrome.bg,
                    onRowClick &&
                      chrome.interactive,
                  )}
                  {...(onRowClick ? pressSurfaceProps : {})}
                  onClick={
                    onRowClick
                      ? () => {
                          if (window.getSelection()?.toString()) return;
                          haptic("selection");
                          onRowClick(row, rowIndex);
                        }
                      : undefined
                  }
                >
                  {fieldColumns.map((col) => {
                    const content = col.render ? col.render(row, rowIndex, mobileCardSurface) : row[col.key];
                    return (
                      <div
                        key={col.key}
                        className="flex flex-col gap-1.5 min-w-0"
                        onClick={col.noRowClick ? (e) => e.stopPropagation() : undefined}
                      >
                        <span
                          className={cn(
                            "font-mono whitespace-nowrap text-[13px] font-normal",
                            headClassName,
                          )}
                        >
                          {col.label}
                        </span>
                        <div className="min-w-0">{content}</div>
                      </div>
                    );
                  })}
                  {actionColumns.length > 0 && (
                    <div className={cn("flex items-center justify-end gap-1 pt-1 border-t", chrome.border)}>
                      {actionColumns.map((col) => {
                        const content = col.render ? col.render(row, rowIndex, mobileCardSurface) : row[col.key];
                        return (
                          <div
                            key={col.key}
                            onClick={col.noRowClick ? (e) => e.stopPropagation() : undefined}
                          >
                            {content}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </article>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  return (
    <div
      className={cn(!isDescription && "bg-primary/5 rounded-card p-3", className)}
      data-slot="table"
    >
      <div className={scrollable ? "overflow-y-auto" : undefined} style={wrapperStyle}>
        <table
          className={cn(
            "w-full text-sm",
            isDescription ? "border-collapse" : "border-separate border-spacing-y-2",
          )}
          aria-label={ariaLabel}
        >
          {!isDescription && (
            <thead>
              <tr>
                {columns.map((col, colIndex) => (
                  <th
                    key={col.key}
                    scope="col"
                    className={cn(
                      // Column labels use the same eyebrow the dashboard stat
                      // cards and MfaCard sections use: mono
                      // out and quiet, so the row pills stay the loud element.
                      `${ALIGN[col.align] || ALIGN.left} ${columnInsets(colIndex, columns.length)} pt-0.5 pb-2.5 font-mono whitespace-nowrap text-[15px] font-normal ${headClassName}`,
                      col.hidden ? `hidden ${col.hidden}:table-cell` : "",
                      col.width || "",
                    )}
                  >
                    {col.srOnly ? <span className="sr-only">{col.label}</span> : col.label}
                  </th>
                ))}
              </tr>
            </thead>
          )}
          <tbody ref={/** @type {any} */ (listRef)}>
            {data.map((row, rowIndex) => {
              const key = rowKey ? row[rowKey] : rowIndex;
              return (
                <tr
                  key={key}
                  data-flip-key={String(key)}
                  className={cn(
                    "group",
                    isDescription && cn("border-b last:border-0", descriptionRule),
                    // The row answers hover with a tone change and press with a
                    // small scale; it never moves sideways.
                    onRowClick && ROW_INTERACTIVE,
                  )}
                  {...(onRowClick ? pressSurfaceProps : {})}
                  onClick={
                    onRowClick
                      ? () => {
                          // Don't hijack a click that was really a text selection.
                          if (window.getSelection()?.toString()) return;
                          haptic("selection");
                          onRowClick(row, rowIndex);
                        }
                      : undefined
                  }
                >
                  {columns.map((col, colIndex) => {
                    if (isDescription) {
                      const content = col.render
                        ? col.render(row, rowIndex)
                        : row[col.key];
                      const Cell = colIndex === 0 ? "th" : "td";
                      return (
                        <Cell
                          key={col.key}
                          {...(Cell === "th" ? { scope: "row" } : {})}
                          className={cn(
                            "py-2 align-top",
                            colIndex === 0 ? "pr-4 text-left font-normal" : "pl-4",
                            ALIGN[col.align] || ALIGN.left,
                            descriptionText,
                            col.hidden ? `hidden ${col.hidden}:table-cell` : "",
                            col.width || "",
                          )}
                          onClick={col.noRowClick ? (e) => e.stopPropagation() : undefined}
                        >
                          {content}
                        </Cell>
                      );
                    }

                    const isFirst = colIndex === 0;
                    const isLast = colIndex === columns.length - 1;
                    const cellClasses = [
                      CELL_BASE,
                      // The header label and its values are aligned the same
                      // way; a right-aligned column of numbers left-aligned
                      // under its label reads as a broken table.
                      ALIGN[col.align] || ALIGN.left,
                      striped && rowIndex % 2 === 1 ? CELL_BG_STRIPE : CELL_BG,
                      columnInsets(colIndex, columns.length),
                      isFirst ? CELL_FIRST : "",
                      isLast ? CELL_LAST : "",
                      col.hidden ? `hidden ${col.hidden}:table-cell` : "",
                      // The tint has to live on the cells — that is where
                      // bg-secondary is, and a transition on the <tr> would never
                      // fire for it. Keep it OPAQUE.
                      onRowClick
                        // color-scan: ignore-next-line mixes theme CSS vars only (no hardcoded hex)
                        ? "m-state group-hover:bg-[color-mix(in_oklab,var(--secondary)_85%,var(--primary))]"
                        : "",
                    ].filter(Boolean).join(" ");

                    const content = col.render
                      ? col.render(row, rowIndex)
                      : row[col.key];

                    return (
                      <td
                        key={col.key}
                        className={cn(cellClasses)}
                        onClick={col.noRowClick ? (e) => e.stopPropagation() : undefined}
                      >
                        {content}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

Table.propTypes = {
  columns: PropTypes.arrayOf(
    PropTypes.shape({
      key: PropTypes.string.isRequired,
      label: PropTypes.string.isRequired,
      render: PropTypes.func,
      hidden: PropTypes.string,
      align: PropTypes.oneOf(["left", "center", "right"]),
      width: PropTypes.string,
      srOnly: PropTypes.bool,
      noRowClick: PropTypes.bool,
    })
  ).isRequired,
  data: PropTypes.array.isRequired,
  rowKey: PropTypes.string,
  scrollable: PropTypes.bool,
  maxHeight: PropTypes.string,
  className: PropTypes.string,
  headClassName: PropTypes.string,
  onRowClick: PropTypes.func,
  mobileCards: PropTypes.bool,
  renderMobileCard: PropTypes.func,
  mobileCardSurface: PropTypes.oneOf(["primary", "secondary"]),
  striped: PropTypes.bool,
  variant: PropTypes.oneOf(["data", "description"]),
  surface: PropTypes.oneOf(["primary", "secondary"]),
  ariaLabel: PropTypes.string,
};

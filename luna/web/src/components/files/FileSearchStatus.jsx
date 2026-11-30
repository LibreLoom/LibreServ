import { useEffect, useState } from "react";
import { cn } from "@libreloom/ui/lib/utils.js";
import ProgressStatusChip from "@libreloom/ui/components/common/ProgressStatusChip.jsx";
import { useIndexEta } from "../../lib/indexEta.js";

/** A scan that ends this fast never needs a notice. */
const SHOW_AFTER_MS = 700;
/** How long "Finished" stays up before the pill goes away. */
const DONE_FOR_MS = 2600;

export const INDEXING_HINT = "Indexing means Luna reads the text inside your files so you can search for it.";

/**
 * The compact pill's words and the tooltip's rows for the current pass.
 * @param {import("../../lib/fileSearch.js").ScanStatus | null} scan
 * @param {string | null} etaText
 * @param {string | null} etaShort
 */
function statusParts(scan, etaText, etaShort) {
  const scanning = Boolean(scan?.scanning);
  const reading = Boolean(scan?.contents_reading);
  const left = typeof scan?.contents_left === "number" ? scan.contents_left : null;
  const hasLeft = left !== null && left > 0;
  const drives = scan && scan.drives_total > 1
    ? `${scan.drives_done} of ${scan.drives_total} done`
    : null;
  const folders = scan?.dirs_indexed ? `${scan.dirs_indexed.toLocaleString()} folders` : null;
  const driveValue = [drives, folders].filter(Boolean).join(" · ") || "Looking through your drives";

  const rows = [];
  if (scanning) rows.push({ label: "Reading drives", value: driveValue });
  if (reading) {
    rows.push({
      label: "Indexing your files",
      value: hasLeft
        ? `${left.toLocaleString()} left${etaText ? ` · ${etaText}` : ""}`
        : "Reading the text inside your files",
    });
  }

  const summary = [];
  if (scanning) summary.push(`Reading your drives${drives ? `, ${drives}` : ""}`);
  if (reading) {
    summary.push(
      `Indexing your files${hasLeft ? `, ${left.toLocaleString()} left` : ""}${etaText ? `, ${etaText}` : ""}`,
    );
  }

  return {
    rows,
    scanning,
    reading,
    label: reading ? "Indexing your files" : "Reading your drives",
    detail: hasLeft
      ? `${left.toLocaleString()} left${etaShort ? ` · ${etaShort}` : ""}`
      : drives || folders,
    summary: summary.join(". ") || "Reading your drives",
  };
}

/**
 * A small pill that says Luna is still reading drives, so a missing file
 * might just not have been found yet. It waits a moment before appearing
 * (quick scans stay silent), says when it's finished, and keeps the counts
 * and ETA one hover away.
 *
 * @param {{ scan: import("../../lib/fileSearch.js").ScanStatus | null, className?: string }} props
 */
export default function FileSearchStatus({ scan, className }) {
  // Reading names first, then the words inside files: both mean a file
  // might not turn up yet.
  const scanning = Boolean(scan?.scanning || scan?.contents_reading);
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (scanning && !shown) {
      const t = setTimeout(() => setShown(true), SHOW_AFTER_MS);
      return () => clearTimeout(t);
    }
    if (!scanning && shown) {
      const t = setTimeout(() => setShown(false), DONE_FOR_MS);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [scanning, shown]);

  const left = typeof scan?.contents_left === "number" ? scan.contents_left : null;
  const { etaText, etaShort } = useIndexEta(
    scan?.contents_reading && left !== null && left > 0 ? left : null,
    { active: shown && Boolean(scan?.contents_reading), id: "contents" },
  );

  const failed = scan?.drives_failed ?? 0;
  if (!shown && failed > 0 && !scanning) {
    // Stays up: files on that drive can't turn up until it's readable again.
    return (
      <p
        role="status"
        data-slot="file-search-status"
        className={cn("inline-flex items-center gap-2 rounded-chip surface-primary px-3 py-1 text-xs font-mono", className)}
      >
        <span aria-hidden="true" className="size-2 shrink-0 rounded-pill border-2 border-accent" />
        {failed === 1
          ? "Luna couldn't read 1 drive, so some files may not show up."
          : `Luna couldn't read ${failed} drives, so some files may not show up.`}
      </p>
    );
  }
  if (!shown) return null;
  if (!scan?.scanning && !scan?.contents_reading) {
    return (
      <p
        role="status"
        data-slot="file-search-status"
        className={cn(
          "inline-flex items-center gap-2 rounded-chip surface-primary px-3 py-1 text-xs font-mono",
          "file-search-row-enter",
          className,
        )}
      >
        <span aria-hidden="true" className="size-2 shrink-0 rounded-pill border-2 border-accent surface-secondary" />
        <span>Finished reading your drives</span>
      </p>
    );
  }

  const parts = statusParts(scan, etaText, etaShort);
  return (
    <ProgressStatusChip
      label={parts.label}
      detail={parts.detail}
      rows={parts.rows}
      note={parts.reading ? INDEXING_HINT : null}
      ariaLabel={parts.summary}
      surface="primary"
      className={cn("file-search-row-enter", className)}
      dataSlot="file-search-status"
    />
  );
}

import { memo, useEffect, useState } from "react";
import { cn } from "@libreloom/ui/lib/utils.js";
import ProgressStatusChip from "@libreloom/ui/components/common/ProgressStatusChip.jsx";
import IndexIssueChip from "../common/IndexIssueChip.jsx";
import { useIndexEta } from "../../lib/indexEta.js";

/** A scan that ends this fast never needs a notice. */
const SHOW_AFTER_MS = 700;
/** How long "Finished" stays up before the pill goes away. */
const DONE_FOR_MS = 2600;

export const INDEXING_HINT = "Indexing means Luna goes through the text inside your files so you can search it.";

/**
 * The compact pill's words for the current pass.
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

  const summary = [];
  if (scanning) summary.push(`Indexing your drives${drives ? `, ${drives}` : ""}`);
  if (reading) {
    summary.push(
      `Indexing your files${hasLeft ? `, ${left.toLocaleString()} left` : ""}${etaText ? `, ${etaText}` : ""}`,
    );
  }

  return {
    scanning,
    reading,
    label: reading ? "Indexing your files" : "Indexing your drives",
    detail: hasLeft
      ? `${left.toLocaleString()} left${etaShort ? ` · ${etaShort}` : ""}`
      : drives || folders,
    summary: summary.join(". ") || "Indexing your drives",
  };
}

/**
 * A small pill that says Luna is still indexing drives, so a missing file
 * might just not have been found yet. It waits a moment before appearing
 * (quick scans stay silent), says when it's finished, and keeps the count
 * and ETA in the chip. Once a scan stops with a failed drive, the same slot
 * offers a Rescan instead.
 *
 * @param {{
 *   scan: import("../../lib/fileSearch.js").ScanStatus | null,
 *   failedDrives?: Array<{ id: string, label: string }>,
 *   onRescan?: (ids: string[]) => void,
 *   rescanning?: boolean,
 *   surface?: "primary" | "secondary",
 *   className?: string,
 * }} props
 */
function FileSearchStatus({
  scan,
  failedDrives = [],
  onRescan,
  rescanning = false,
  surface = "primary",
  className,
}) {
  // Indexing names first, then the words inside files: both mean a file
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

  if (!scanning && failedDrives.length > 0 && onRescan) {
    // Stays up until someone rescans: files on that drive can't turn up yet.
    return (
      <IndexIssueChip
        failedDrives={failedDrives}
        onRescan={onRescan}
        rescanning={rescanning}
        surface={surface}
        className={className}
        dataSlot="file-search-status"
      />
    );
  }
  if (!shown) return null;
  if (!scan?.scanning && !scan?.contents_reading) {
    return (
      <p
        role="status"
        data-slot="file-search-status"
        className={cn(
          "inline-flex items-center gap-2 rounded-chip px-3 py-1 text-xs font-mono",
          surface === "primary" ? "surface-primary" : "surface-secondary",
          "m-late",
          className,
        )}
      >
        <span
          aria-hidden="true"
          className={`size-2 shrink-0 rounded-pill border-2 border-accent ${surface === "primary" ? "surface-secondary" : "surface-primary"}`}
        />
        <span>Finished indexing your drives</span>
      </p>
    );
  }

  const parts = statusParts(scan, etaText, etaShort);
  return (
    <ProgressStatusChip
      label={parts.label}
      detail={parts.detail}
      ariaLabel={parts.summary}
      surface={surface}
      className={cn("m-late", className)}
      dataSlot="file-search-status"
    />
  );
}

export default memo(FileSearchStatus);

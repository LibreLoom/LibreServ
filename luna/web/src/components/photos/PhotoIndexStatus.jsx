import ProgressStatusChip from "@libreloom/ui/components/common/ProgressStatusChip.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";
import IndexIssueChip from "../common/IndexIssueChip.jsx";
import { useIndexEta } from "../../lib/indexEta.js";

/**
 * The Photos page's background work and indexing failures, folded into the
 * search bar: finding photos on drives, reading them for search, or offering a
 * Rescan for a drive that couldn't be finished.
 *
 * @param {{
 *   status: {
 *     finding: boolean,
 *     reading: boolean,
 *     foundCount: number,
 *     driveLabel: string | null,
 *     left: number | null,
 *     issue?: {
 *       failedDrives: Array<{ id: string, label: string }>,
 *       onRescan: (ids: string[]) => void,
 *       rescanning?: boolean,
 *     } | null,
 *   } | null,
 *   className?: string,
 * }} props
 */
export default function PhotoIndexStatus({ status, className }) {
  const finding = Boolean(status?.finding);
  const reading = Boolean(status?.reading);
  const left = typeof status?.left === "number" && status.left > 0 ? status.left : null;
  const { etaText, etaShort } = useIndexEta(reading ? left : null, {
    active: reading,
    id: "photos",
  });

  if (!status) return null;
  if (!finding && !reading && status.issue?.failedDrives?.length) {
    return (
      <IndexIssueChip
        failedDrives={status.issue.failedDrives}
        onRescan={status.issue.onRescan}
        rescanning={status.issue.rescanning}
        className={className}
        dataSlot="photos-index-status"
      />
    );
  }
  if (!finding && !reading) return null;

  const label = reading ? "Indexing photos" : "Finding photos";
  const detail = reading
    ? left
      ? `${left.toLocaleString()} left${etaShort ? ` · ${etaShort}` : ""}`
      : null
    : status.foundCount > 0
      ? `${status.foundCount.toLocaleString()} found`
      : null;

  const summary = [];
  if (status.finding) {
    summary.push(
      status.foundCount > 0
        ? `Finding photos, ${status.foundCount.toLocaleString()} found${status.driveLabel ? ` on ${status.driveLabel}` : ""}`
        : "Finding photos",
    );
  }
  if (reading) {
    summary.push(
      `Indexing photos for search${left ? `, ${left.toLocaleString()} left` : ""}${etaText ? `, ${etaText}` : ""}`,
    );
  }

  return (
    <ProgressStatusChip
      label={label}
      detail={detail}
      ariaLabel={summary.join(". ")}
      surface="primary"
      className={cn("m-late", className)}
      dataSlot="photos-index-status"
    />
  );
}

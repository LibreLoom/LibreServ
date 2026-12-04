import ProgressStatusChip from "@libreloom/ui/components/common/ProgressStatusChip.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";
import { useIndexEta } from "../../lib/indexEta.js";

/**
 * The Photos page's background work, folded into the search bar: finding
 * photos on drives, then reading them (and their text) for search. The chip
 * stays compact; the count and estimated time left ride in the chip itself.
 *
 * @param {{
 *   status: {
 *     finding: boolean,
 *     reading: boolean,
 *     foundCount: number,
 *     driveLabel: string | null,
 *     left: number | null,
 *   } | null,
 *   className?: string,
 * }} props
 */
export default function PhotoIndexStatus({ status, className }) {
  const reading = Boolean(status?.reading);
  const left = typeof status?.left === "number" && status.left > 0 ? status.left : null;
  const { etaText, etaShort } = useIndexEta(reading ? left : null, {
    active: reading,
    id: "photos",
  });

  if (!status || (!status.finding && !reading)) return null;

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
      className={cn("pop-in", className)}
      dataSlot="photos-index-status"
    />
  );
}

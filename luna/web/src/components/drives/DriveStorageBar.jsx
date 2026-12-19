import PropTypes from "prop-types";
import { TermHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { formatBytes } from "../../lib/formatBytes.js";
import FileOpProgress from "../files/fileOps/FileOpProgress.jsx";

/** The bar's fixed heading, shared by the loading and loaded states. */
function StorageLabel() {
  return (
    <div className="mb-1 flex items-center gap-2">
      <span className="inline-block size-2 shrink-0 rounded-full surface-secondary" aria-hidden="true" />
      <span className="text-xs font-mono">
        <TermHint content="How much room is left for new files on this drive." surface="primary">
          Available storage
        </TermHint>
      </span>
    </div>
  );
}

/**
 * The storage bar's shape while the drive summary is on its way: the static
 * label stays put, and the free-space figure, used line, and bar are
 * shimmering placeholders so nothing shifts when the real reading lands.
 */
function DriveStorageSkeleton() {
  return (
    <div
      data-slot="drive-storage-bar-loading"
      role="status"
      aria-label="Checking space…"
    >
      <StorageLabel />
      <div aria-hidden="true" className="m-skeleton">
        <div className="flex h-[30px] items-center">
          <div className="h-6 w-40 rounded-pill bg-secondary/15" />
        </div>
        <div className="mt-1 flex h-5 items-center">
          <div className="h-3.5 w-52 max-w-full rounded-pill bg-secondary/10" />
        </div>
        <div className="mt-3 h-2 w-full rounded-pill bg-secondary/10" />
      </div>
    </div>
  );
}

/**
 * A drive's free space, how much is used, and a usage bar. Every drive card
 * shows its space through this one component, so the Dashboard and Files agree.
 *
 * It never invents numbers: while the summary loads it keeps the bar's shape
 * with a skeleton. Without a real reading it says why (could not read, nothing
 * to read yet), unless `quiet` is set for a card that already explains the
 * drive's state.
 *
 * It reads "509 GB of 979 GB used (52%)" over the file task card's own bar
 * (FileOpProgress).
 *
 * @param {{
 *   summary: { data?: any, isLoading?: boolean, isError?: boolean },
 *   quiet?: boolean,
 * }} props
 */
export default function DriveStorageBar({ summary, quiet = false }) {
  const data = summary.data;
  const freeLabel = formatBytes(data?.free_bytes);
  const totalLabel = formatBytes(data?.total_bytes);
  const hasSpace = Boolean(
    data?.mounted && data?.total_bytes != null && Number(data.total_bytes) > 0 && freeLabel && totalLabel,
  );

  if (hasSpace) {
    // Only a real reading draws a bar: no used figure means nothing to fill.
    const hasUsed = data.used_bytes != null && Number.isFinite(Number(data.used_bytes));
    const ratio = Number(data.used_bytes) / Number(data.total_bytes);
    const usedPct = Number.isFinite(ratio) ? Math.min(100, Math.max(0, Math.round(ratio * 100))) : 0;
    return (
      <div>
        <StorageLabel />
        <div data-slot="drive-storage-bar" className="m-late">
          <div className="text-2xl font-mono font-normal leading-tight">{freeLabel} free</div>
          {hasUsed ? (
            <>
              <p className="mt-1 text-sm">
                {formatBytes(data.used_bytes)} of {totalLabel} used ({usedPct}%)
              </p>
              <FileOpProgress pct={usedPct} surface="primary" label={`${usedPct}% used`} className="mt-3" />
            </>
          ) : (
            <p className="mt-1 text-sm">{totalLabel} total</p>
          )}
        </div>
      </div>
    );
  }

  if (summary.isLoading) return <DriveStorageSkeleton />;
  if (quiet) return null;
  if (summary.isError) {
    return <p className="text-sm">Luna couldn&apos;t read the free space. It tries again every minute.</p>;
  }
  return <p className="text-sm">Storage will show once Luna can read this drive.</p>;
}

DriveStorageBar.propTypes = {
  summary: PropTypes.shape({
    data: PropTypes.any,
    isLoading: PropTypes.bool,
    isError: PropTypes.bool,
  }).isRequired,
  quiet: PropTypes.bool,
};

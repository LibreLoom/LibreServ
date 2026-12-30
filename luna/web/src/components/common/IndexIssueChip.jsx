import { AlertTriangle, RefreshCw } from "lucide-react";
import LayeredPill from "@libreloom/ui/components/ui/LayeredPill.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";

/**
 * One compact indexing-failure chip for the Photos toolbar and universal
 * search status slots. Names what couldn't be read and offers the one action
 * that fixes it.
 *
 * @param {{
 *   failedDrives: Array<{ id: string, label: string }>,
 *   onRescan: (ids: string[]) => void,
 *   rescanning?: boolean,
 *   surface?: "primary" | "secondary",
 *   className?: string,
 *   dataSlot?: string,
 * }} props
 */
export default function IndexIssueChip({
  failedDrives,
  onRescan,
  rescanning = false,
  surface = "primary",
  className,
  dataSlot = "index-issue-chip",
}) {
  const count = failedDrives.length;
  if (count === 0) return null;
  const one = count === 1;
  const ids = failedDrives.map((d) => d.id);
  const label = one ? (
    <>
      Couldn&apos;t finish reading <InlinePill>{failedDrives[0].label}</InlinePill>
    </>
  ) : (
    `Couldn't finish reading ${count} drives`
  );
  const summary = one
    ? `Luna couldn't finish reading ${failedDrives[0].label}. Rescan to try again.`
    : `Luna couldn't finish reading ${count} drives. Rescan to try again.`;

  return (
    <span role="status" aria-label={summary} data-slot={dataSlot} className={cn("inline-flex m-late", className)}>
      <LayeredPill
        surface={surface}
        mono
        noWrap
        icon={<AlertTriangle size={12} className="text-warning" aria-hidden="true" />}
        actionIcon={<RefreshCw size={12} aria-hidden="true" />}
        actionLabel="Rescan"
        actionAriaLabel={one ? `Rescan ${failedDrives[0].label}` : `Rescan ${count} drives`}
        actionDisabled={rescanning}
        onAction={() => onRescan(ids)}
        title="Luna couldn't finish checking these drives for files and photos. Rescan to try again."
      >
        {label}
      </LayeredPill>
    </span>
  );
}

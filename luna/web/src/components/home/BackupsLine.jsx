import { Suspense, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ChevronRight, Shield } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { backupHeadline, lastTestedLine } from "../../lib/backupRows.js";
import lazyWithPreload from "../../lib/lazyWithPreload.js";

const AllBackupsModal = lazyWithPreload(() => import("./AllBackupsModal.jsx"));

/**
 * One quiet row on Home: how backed up things are, and a way to see every backup.
 * Hidden when there are no backups.
 * @param {{ rows?: any[] }} props
 */
export default function BackupsLine({ rows }) {
  const [params, setParams] = useSearchParams();
  const [showAll, setShowAll] = useState(false);
  const openAll = showAll || params.get("backups") === "all";
  if (!rows || rows.length === 0) return null;
  const closeAll = () => {
    setShowAll(false);
    if (params.has("backups")) {
      const next = new URLSearchParams(params);
      next.delete("backups");
      setParams(next, { replace: true });
    }
  };
  const lastTested = lastTestedLine(rows);
  return (
    <section aria-label="Backups">
      <Card padding={false} noHeightAnim={false}>
        {/* Layout classes go on this inner row, not on Card: Card's className lands on its height-animated clip, which would clip the row. */}
        <div className="p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <Shield size={ICON_SIZE.lg} className="shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-base font-mono font-normal">{backupHeadline(rows)}</p>
              {lastTested && <p className="text-xs">{lastTested}</p>}
            </div>
          </div>
          <Button size="sm" variant="primary" onClick={() => setShowAll(true)}>
            See all backups
            <ChevronRight size={ICON_SIZE.sm} aria-hidden="true" />
          </Button>
        </div>
      </Card>
      {openAll && (
        <Suspense fallback={<div className="pointer-events-none fixed inset-0 z-50 grid place-items-center"><Spinner /></div>}>
          <AllBackupsModal open onClose={closeAll} backups={rows} />
        </Suspense>
      )}
    </section>
  );
}

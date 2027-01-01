import { memo } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, FolderOpen, Globe, RefreshCw } from "lucide-react";
import { Link } from "react-router-dom";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { getJson } from "../../../lib/api";
import useConnectActive from "../../../hooks/useConnectActive";
import RecoveryPhraseCard from "../../offsite/RecoveryPhraseCard.jsx";

const PhraseCard = memo(function PhraseCard() {
  return <RecoveryPhraseCard />;
});

/**
 * Pairing and the public address live in RemoteCategory above. Offsite
 * backups are run, checked and deleted from Home -> See all backups; this card
 * holds the recovery phrase and links there instead of keeping a second list.
 */
export default function OffsiteBackupCategory() {
  // Pairing instructions and links live in RemoteCategory above; this card
  // only needs to know whether offsite backups are available.
  const connected = useConnectActive();
  const connect = useQuery({
    queryKey: ["connect-status"],
    queryFn: () => getJson("/api/v1/connect/status", { cache: "no-store" }),
    retry: false,
  });
  const offsiteQuery = useQuery({
    queryKey: ["offsite-backups"],
    queryFn: () => getJson("/api/v1/offsite/backups"),
    retry: false,
    enabled: connected,
  });

  // Linked is not enough: Luna Connect stores nothing until the account has an active payment card.
  const needsPayment = connected && connect.data?.offsite_backup === "no_payment";
  const backups = offsiteQuery.data || [];

  return (
    <div className="space-y-4" data-slot="offsite-backup-category">
      <PhraseCard />

      <SettingsCard
        icon={Globe}
        title="Offsite backup"
        noHeightAnim={false}
        keywords={["backup", "backups", "offsite", "storage", "remote backup", "copies", "sync", "files"]}
        headerActions={
          <InfoHint
            label="What offsite backup means"
            content="A copy of your files kept by Luna Connect, away from this Luna. Luna copies changes every 6 hours and keeps older copies from the last 7 days, 4 weeks, and 3 months."
          />
        }
      >
        {!connected ? (
          <p className="m-late text-primary text-sm">
            Offsite backups start once this Luna is paired with Luna Connect.
          </p>
        ) : offsiteQuery.isPending ? (
          <p className="m-late" role="status">Loading offsite backups…</p>
        ) : offsiteQuery.isError ? (
          <PageNotice variant="error">
            <p>Luna couldn't load your offsite backups.</p>
            <Button variant="outline" surface="primary" size="sm" onClick={() => offsiteQuery.refetch()}><RefreshCw size={ICON_SIZE.sm} aria-hidden="true" /> Try again</Button>
          </PageNotice>
        ) : backups.length === 0 ? (
          <div className="m-late space-y-3">
            {needsPayment && (
              <p className="text-primary text-sm">
                Add a payment card for this Luna at Luna Connect: <InlinePill>connect.luna.libreloom.org</InlinePill>. Offsite backup can start after that.
              </p>
            )}
            <p className="text-primary text-sm">
              No offsite backups yet. To make one, open Files, choose a drive or folder, then select Back up and Back up offsite.
            </p>
            <Button variant="outline" surface="secondary" size="sm" asChild>
              <Link to="/files">
                <FolderOpen size={ICON_SIZE.sm} aria-hidden="true" />
                Open Files
              </Link>
            </Button>
          </div>
        ) : (
          <div className="m-late space-y-3">
            {needsPayment && (
              <p className="text-primary text-sm">
                Add a payment card for this Luna at Luna Connect: <InlinePill>connect.luna.libreloom.org</InlinePill>. Backups wait until then.
              </p>
            )}
            <p className="text-primary text-sm">
              {backups.length === 1 ? "1 offsite backup. Run, check, or delete it from Home." : `${backups.length} offsite backups. Run, check, or delete them from Home.`}
            </p>
            <Button variant="outline" surface="secondary" size="sm" asChild>
              <Link to="/?backups=all">
                See all backups
                <ChevronRight size={ICON_SIZE.sm} aria-hidden="true" />
              </Link>
            </Button>
          </div>
        )}
      </SettingsCard>
    </div>
  );
}

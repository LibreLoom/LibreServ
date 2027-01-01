import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { getJson } from "../lib/api.js";
import { buildBackupRows } from "../lib/backupRows.js";
import { getPhraseStatus, PHRASE_QUERY_KEY } from "../lib/offsitePhraseStatus.js";

/**
 * The one place that reads drive backups, offsite backups and the recovery phrase
 * status. Home shares this result with its Needs you list.
 *
 * rows are empty until both backup lists have answered. A failed offsite list
 * (Connect off) only means no offsite rows.
 *
 * @returns {{
 *   rows: import("../lib/backupRows.js").BackupRow[],
 *   isLoading: boolean,
 *   isError: boolean,
 *   phrase: { set?: boolean, luna_id?: string, check_due?: boolean, [k: string]: any } | null,
 * }}
 */
export default function useBackupRows() {
  const backupsQuery = useQuery({
    queryKey: ["backups"],
    queryFn: () => getJson("/api/v1/backups"),
    retry: false,
  });
  // Connect may be off, so a failed offsite query only means no offsite rows.
  const offsiteQuery = useQuery({
    queryKey: ["offsite-backups"],
    queryFn: () => getJson("/api/v1/offsite/backups"),
    retry: false,
  });
  const phraseQuery = useQuery({
    queryKey: PHRASE_QUERY_KEY,
    queryFn: getPhraseStatus,
    retry: false,
  });

  const backupsData = backupsQuery.data;
  const offsiteData = offsiteQuery.data;
  const offsiteSettled = !offsiteQuery.isPending;
  const rows = useMemo(
    () => (backupsData && offsiteSettled ? buildBackupRows(backupsData, offsiteData ?? []) : []),
    [backupsData, offsiteData, offsiteSettled],
  );

  return {
    rows,
    isLoading: backupsQuery.isPending || offsiteQuery.isPending,
    isError: backupsQuery.isError,
    phrase: phraseQuery.data ?? null,
  };
}

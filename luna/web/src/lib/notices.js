import { getJson, postJson } from "./api";

/** How often the dashboard asks for notices again. */
const NOTICES_REFRESH_MS = 60_000;

/**
 * One-time notices for this person: things that happened once, about a drive
 * they can see, each dismissed by them alone. Shared so the dashboard and any
 * later surface read the same list.
 */
export const noticesQuery = {
  queryKey: ["notices"],
  queryFn: () => getJson("/api/v1/me/notices"),
  // Matches the poll, so moving back to the Dashboard within a minute reuses
  // the cached list instead of asking again.
  staleTime: NOTICES_REFRESH_MS,
  refetchInterval: NOTICES_REFRESH_MS,
};

/** Hide one notice for this person only. */
export async function dismissNotice(id) {
  await postJson(`/api/v1/me/notices/${encodeURIComponent(id)}/dismiss`, {});
}

/**
 * Words for one notice, in the same shape a Needs you row uses: `title` is a
 * list of segments, and `{ name }` wears a pill. Null for a kind this UI does
 * not know, so an older web build never shows a blank row.
 *
 * @param {{ id: string, kind: string, drive_label: string, data?: any }} notice
 * @returns {{ tone: "info" | "problem", title: Array<string | { name: string }>, detail: string } | null}
 */
export function noticeCopy(notice) {
  if (notice?.kind === "luna_updated") {
    const version = notice.data?.version;
    return {
      tone: "info",
      title: version
        ? ["Luna updated to ", { name: version }, "."]
        : ["Luna was updated"],
      detail: "The update finished and Luna is running the new version.",
    };
  }
  if (notice?.kind !== "drive_repair") return null;
  const drive = { name: notice.drive_label };
  const outcome = notice.data?.outcome;
  if (outcome === "unrepaired") {
    return {
      tone: "problem",
      title: [drive, " opened read-only"],
      detail:
        "Luna couldn't fix the problems it found on this drive. Copy your files off it, then check it on a Windows or Mac computer.",
    };
  }
  if (outcome === "repaired") {
    return {
      tone: "info",
      title: [drive, " wasn't shut down properly"],
      detail:
        "Luna checked it and fixed what it found. Files saved just before may be missing, so check your latest uploads.",
    };
  }
  if (outcome === "checked") {
    return {
      tone: "info",
      title: [drive, " wasn't shut down properly"],
      detail:
        "Luna checked it and found no problems. Files saved just before may be missing, so check your latest uploads.",
    };
  }
  return {
    tone: "info",
    title: [drive, " was checked"],
    detail: "Luna checked it when it opened the drive.",
  };
}

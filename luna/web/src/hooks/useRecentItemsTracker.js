import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../context/AuthContext.jsx";
import { getDrives, recordRecent } from "../lib/api.js";
import { recentItemFromLocation, recordRecentItem } from "../lib/recentItems.js";

/**
 * Watches the route and records the file or folder being browsed into the
 * signed-in user's recent list (server backed + localStorage fallback). Mount once inside the
 * authenticated app shell — see RecentItemsTracker in App.jsx.
 */
export default function useRecentItemsTracker() {
  const location = useLocation();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const username = user?.username;
  // The drive list only matters on a file or folder route; asking for it on
  // every page added a request to pages that never use it.
  const onRecentRoute = recentItemFromLocation(location) != null;
  const drives = useQuery({
    queryKey: ["drives"],
    queryFn: getDrives,
    enabled: Boolean(username) && onRecentRoute,
  });
  const driveList = drives.data;
  const lastRecorded = useRef(/** @type {{ key: string, label?: string } | null} */ (null));

  useEffect(() => {
    if (!username) {
      lastRecorded.current = null;
      return;
    }
    const item = recentItemFromLocation(location);
    if (!item) {
      lastRecorded.current = null;
      return;
    }
    const driveLabel = Array.isArray(driveList)
      ? driveList.find((d) => d.id === item.driveId)?.label
      : undefined;
    const itemKey = `${username}|${item.kind}|${item.driveId}|${item.path}`;
    const previous = lastRecorded.current;
    if (previous?.key === itemKey && previous.label === driveLabel) return;
    lastRecorded.current = { key: itemKey, label: driveLabel };
    // The drive label can arrive after the first record (the drive list is
    // fetched in parallel). Update the local copy without repeating the POST
    // and the recents refetch.
    recordRecentItem(username, { ...item, driveLabel });
    if (previous?.key === itemKey) return;
    recordRecent({ kind: item.kind, driveId: item.driveId, path: item.path })
      .then(() => {
        queryClient.invalidateQueries({ queryKey: ["recents"] });
      })
      .catch(() => {
        // Recents are a convenience, never fatal
      });
  }, [location, username, driveList, queryClient]);
}

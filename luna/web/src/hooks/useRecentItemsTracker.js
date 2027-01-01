import { useCallback, useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../context/AuthContext.jsx";
import { getDrives, recordRecent } from "../lib/api.js";
import { recentItemFromLocation, recordRecentItem } from "../lib/recentItems.js";

/** Coalesce rapid browsing into one server write after the route settles. */
const RECENT_POST_DELAY_MS = 1500;

/**
 * Watches the route and records the file or folder being browsed into the
 * signed-in user's recent list (server backed + localStorage fallback). Mount once inside the
 * authenticated app shell — see RecentItemsTracker in App.jsx.
 *
 * The local copy updates on every route change so Home is current right away;
 * the server POST is debounced and flushed when leaving a recent route or
 * unmounting, so rapid navigation does not cause a drive database write per
 * visit.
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
  const pending = useRef(
    /** @type {{ timer: ReturnType<typeof setTimeout>, item: { kind: "file" | "folder", driveId: string, path: string }, token: number } | null} */ (
      null
    ),
  );
  // Identifies the newest item scheduled or posted, so an older in-flight
  // POST cannot invalidate the recents query after a newer visit.
  const latestToken = useRef(0);

  const sendRecent = useCallback(
    (item, token) => {
      recordRecent({ kind: item.kind, driveId: item.driveId, path: item.path })
        .then(() => {
          if (latestToken.current === token) {
            queryClient.invalidateQueries({ queryKey: ["recents"] });
          }
        })
        .catch(() => {
          // Recents are a convenience, never fatal
        });
    },
    [queryClient],
  );

  const flushPending = useCallback(() => {
    const entry = pending.current;
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.current = null;
    sendRecent(entry.item, entry.token);
  }, [sendRecent]);

  // Flush the last pending visit when the tracker goes away; the timer must
  // not outlive the component.
  const flushRef = useRef(flushPending);
  flushRef.current = flushPending;
  useEffect(() => () => flushRef.current(), []);

  useEffect(() => {
    if (!username) {
      flushPending();
      lastRecorded.current = null;
      return;
    }
    const item = recentItemFromLocation(location);
    if (!item) {
      flushPending();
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

    // A newer recent item replaces any deferred older one: rapid browsing
    // coalesces into a single write for the latest item.
    if (pending.current) {
      clearTimeout(pending.current.timer);
      pending.current = null;
    }
    const token = ++latestToken.current;
    const timer = setTimeout(() => {
      const entry = pending.current;
      if (!entry || entry.token !== token) return;
      pending.current = null;
      sendRecent(item, token);
    }, RECENT_POST_DELAY_MS);
    pending.current = { timer, item, token };
  }, [location, username, driveList, flushPending, sendRecent]);
}

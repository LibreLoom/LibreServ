import { useQuery } from "@tanstack/react-query";
import { ApiError, getJson } from "../lib/api";
import { useAuth } from "../context/AuthContext";

const REFRESH_MS = 60 * 60 * 1000;
const NEAR_WINDOW_MS = 15 * 60 * 1000;
const WATCH_MS = 30_000;

/**
 * How often to ask for the update state. Poll fast while an install is
 * applying or the planned window is close/open, and wake up just before the
 * 15-minute mark instead of sleeping through it. Failed and skipped plans
 * keep the normal interval.
 *
 * @param {any} data
 * @param {number} [refreshMs]
 */
export function softwareUpdatesRefetchInterval(data, refreshMs = REFRESH_MS) {
  if (data?.applying) return 3000;
  const schedule = data?.schedule;
  const start = schedule?.window_start ? schedule.window_start * 1000 : 0;
  const end = schedule?.window_end ? schedule.window_end * 1000 : 0;
  const status = schedule?.status;
  if (!start || !end || status === "failed" || status === "skipped") return refreshMs;
  const now = Date.now();
  const open = status === "waiting" || status === "installing"
    || (now >= start - NEAR_WINDOW_MS && now < end);
  if (open) return WATCH_MS;
  if (start > now) {
    return Math.min(refreshMs, Math.max(WATCH_MS, start - now - NEAR_WINDOW_MS));
  }
  return refreshMs;
}

/**
 * Polls for Luna software updates (admin only). Matches the backend's
 * one-hour release cache; checks run automatically in lunad too.
 */
export function useSoftwareUpdates(refreshInterval = REFRESH_MS) {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";

  return useQuery({
    queryKey: ["system-updates"],
    queryFn: () => getJson("/api/v1/system/updates"),
    enabled: isAdmin,
    refetchInterval: (query) => {
      if (!isAdmin) return false;
      return softwareUpdatesRefetchInterval(query.state.data, refreshInterval);
    },
    retry: (count, err) => {
      if (err instanceof ApiError && (err.status === 403 || err.status === 401)) {
        return false;
      }
      return count < 1;
    },
  });
}

import { useQuery } from "@tanstack/react-query";
import { getDrives, getJson } from "../lib/api";
import { canProtect } from "../lib/canProtect";
import { authStatusQueryOptions } from "./useConnectActive.js";

/**
 * True when Protect should appear: two+ drives, or offsite backup connected.
 * Logical OR, not bitwise.
 */
export default function useCanProtect(enabled = true) {
  const drives = useQuery({ queryKey: ["drives"], queryFn: getDrives, enabled });
  const driveCount = (drives.data || []).length;
  const needsConnectCheck = enabled && !drives.isLoading && driveCount < 2;
  // Share the real auth-status query options so invalidation refreshes normally
  // while startup bootstrap's seeded cache entry avoids an extra request.
  const authStatus = useQuery({
    ...authStatusQueryOptions,
    enabled: needsConnectCheck,
  });
  const authConnectActive =
    typeof authStatus.data?.connect_active === "boolean"
      ? authStatus.data.connect_active
      : null;
  const connect = useQuery({
    queryKey: ["connect-status"],
    queryFn: () => getJson("/api/v1/connect/status", { cache: "no-store" }),
    enabled: needsConnectCheck && !authStatus.isLoading && authConnectActive === null,
  });
  const connectStatusActive =
    typeof connect.data?.connect_active === "boolean"
      ? connect.data.connect_active
      : null;
  // Prefer fresher connect-status cache data (for example after pairing in
  // Settings -> Luna Connect) while keeping auth-status as the zero-extra-RTT default.
  const offsiteBackupConnected =
    connectStatusActive !== null &&
    (authConnectActive === null || connect.dataUpdatedAt >= authStatus.dataUpdatedAt)
      ? connectStatusActive
      : Boolean(authConnectActive);
  return canProtect({
    driveCount,
    offsiteBackupConnected,
  });
}

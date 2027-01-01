import { useQuery } from "@tanstack/react-query";
import { getDrives, getJson } from "../lib/api";
import { canProtect } from "../lib/canProtect";

/**
 * True when Protect should appear: two+ drives, or offsite backup connected.
 * Logical OR, not bitwise.
 */
export default function useCanProtect(enabled = true) {
  const drives = useQuery({ queryKey: ["drives"], queryFn: getDrives, enabled });
  const driveCount = (drives.data || []).length;
  // Subscribe reactively to cached auth-status and bootstrap connect-active
  // without issuing requests.
  const authStatus = useQuery({
    queryKey: ["auth-status"],
    queryFn: () => /** @type {{ connect_active?: unknown } | null} */ (null),
    enabled: false,
  });
  const bootstrapConnect = useQuery({
    queryKey: ["connect-active"],
    queryFn: () => /** @type {boolean | null} */ (null),
    enabled: false,
  });
  const knownConnectActive =
    typeof authStatus.data?.connect_active === "boolean"
      ? authStatus.data.connect_active
      : typeof bootstrapConnect.data === "boolean"
        ? bootstrapConnect.data
        : null;
  const connect = useQuery({
    queryKey: ["connect-status"],
    queryFn: () => getJson("/api/v1/connect/status", { cache: "no-store" }),
    enabled: enabled && !drives.isLoading && driveCount < 2 && knownConnectActive === null,
  });
  return canProtect({
    driveCount,
    offsiteBackupConnected:
      knownConnectActive !== null
        ? knownConnectActive
        : Boolean(connect.data?.connect_active),
  });
}

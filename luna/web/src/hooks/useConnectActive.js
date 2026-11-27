import { useQuery } from "@tanstack/react-query";
import { getJson } from "../lib/api";

/** True when Luna reports an active Connect binding, not merely saved pairing material. */
export default function useConnectActive() {
  return Boolean(useAuthStatus().data?.connect_active);
}

/** True when a device token is saved on this Luna. */
export function useDeviceTokenSet() {
  return Boolean(useAuthStatus().data?.device_token_set);
}

function useAuthStatus() {
  return useQuery({
    queryKey: ["auth-status"],
    queryFn: () => getJson("/api/v1/auth/status"),
    staleTime: 60_000,
  });
}

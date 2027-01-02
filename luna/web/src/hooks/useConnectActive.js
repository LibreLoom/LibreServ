import { useQuery } from "@tanstack/react-query";
import { getJson } from "../lib/api";

/**
 * The Luna Connect picture from one cached read of /api/v1/auth/status.
 *
 * Each field is null until the answer arrives, so a page can wait instead of
 * showing a state Luna has not confirmed. A failed read leaves them null too.
 *
 * @returns {{
 *   connectActive: boolean | null,
 *   connectManaged: boolean | null,
 *   connectState: string | null,
 *   deviceTokenSet: boolean | null,
 *   isLoading: boolean,
 *   isError: boolean,
 * }}
 */
export function useConnectStatus() {
  const status = useAuthStatus();
  const data = status.data;
  return {
    connectActive: data ? Boolean(data.connect_active) : null,
    connectManaged: data ? Boolean(data.connect_managed) : null,
    // lunad reports "unbound", "pairing", "bound" or "revoked"; a Luna that does not send it
    // stays null, so a page waits instead of guessing.
    connectState: data && typeof data.connect_state === "string" ? data.connect_state : null,
    deviceTokenSet: data ? Boolean(data.device_token_set) : null,
    isLoading: status.isLoading,
    isError: status.isError,
  };
}

/** True when Luna reports an active Connect binding, not merely saved pairing material. */
export default function useConnectActive() {
  return Boolean(useAuthStatus().data?.connect_active);
}

/** True when a device token is saved on this Luna. */
export function useDeviceTokenSet() {
  return Boolean(useAuthStatus().data?.device_token_set);
}

export const authStatusQueryOptions = {
  queryKey: ["auth-status"],
  queryFn: () => getJson("/api/v1/auth/status"),
  staleTime: 60_000,
};

function useAuthStatus() {
  return useQuery(authStatusQueryOptions);
}

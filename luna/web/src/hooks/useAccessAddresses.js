import { useQuery } from "@tanstack/react-query";
import { getJson } from "../lib/api";

/**
 * Where to open this Luna right now: the public address while Luna Connect is
 * working, or the local-network addresses while Luna accepts LAN connections.
 * lunad computes the whole answer in one place; never combine network and
 * Connect status in the UI.
 *
 * `gcTime: 0` keeps a cached answer from a previous mount (for example before
 * Connect became active) from briefly showing stale local addresses before a
 * fresh read replaces them.
 *
 * @typedef {{ host: string, url: string }} AccessAddress
 * @typedef {{
 *   remote: AccessAddress | null,
 *   local: AccessAddress[],
 *   lan_blocked: boolean,
 * }} AccessAddressesBody
 * @param {{ enabled?: boolean }} [options]
 */
export default function useAccessAddresses({ enabled = true } = {}) {
  return useQuery({
    queryKey: ["access-addresses"],
    queryFn: () => getJson("/api/v1/network/addresses", { cache: "no-store" }),
    refetchInterval: 3000,
    gcTime: 0,
    retry: false,
    enabled,
  });
}

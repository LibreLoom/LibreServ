import useAccessAddresses from "./useAccessAddresses.js";

/**
 * The address a phone or desktop app should use right now. A phone cannot use
 * the browser's LAN origin when LAN access is blocked, so use the tunnel
 * address then. Wait for the one authoritative answer before encoding a code.
 */
export default function useLunaAddress() {
  const query = useAccessAddresses();
  const lanBlocked = Boolean(query.data?.lan_blocked);
  const remoteUrl = query.data?.remote?.url || "";
  const browserOrigin = typeof window !== "undefined" ? window.location.origin : "";
  const address = query.isPending
    ? ""
    : lanBlocked && remoteUrl
      ? remoteUrl
      : browserOrigin;
  return { address, pending: query.isPending };
}

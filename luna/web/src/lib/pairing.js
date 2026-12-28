/**
 * Pairing payload. Luna web shows this as a QR code for a phone, or hands it
 * to Luna Desktop as a luna://pair link. The `token` wire parameter carries
 * the one-time code so existing companion apps keep working.
 */

/**
 * @param {string} url Luna address (e.g. http://luna.local)
 * @param {string} token One-time code (shown once)
 * @returns {string}
 */
export function encodePairing(url, token) {
  const u = new URL("luna://pair");
  u.searchParams.set("url", trimUrl(url));
  u.searchParams.set("token", String(token || "").trim());
  return u.toString();
}

/**
 * @param {string | null | undefined} raw
 * @returns {{ url: string, token: string } | null}
 */
export function decodePairing(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);
      const url = trimUrl(obj.url);
      const token = String(obj.token || "").trim();
      if (url && token) return { url, token };
    } catch {
      return null;
    }
    return null;
  }
  try {
    const u = new URL(text);
    if (u.protocol !== "luna:") return null;
    const name = (u.hostname || u.pathname.replace(/^\//, "")).toLowerCase();
    if (name !== "pair") return null;
    const url = trimUrl(u.searchParams.get("url"));
    const token = (u.searchParams.get("token") || "").trim();
    if (!url || !token) return null;
    return { url, token };
  } catch {
    return null;
  }
}

/** @param {unknown} url */
function trimUrl(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

/** Hand a pairing payload to the desktop app. @param {string} url */
export function openPairingLink(url) {
  if (typeof window !== "undefined") window.location.assign(url);
}

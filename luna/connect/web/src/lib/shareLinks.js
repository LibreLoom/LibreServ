import { api } from "../api.js";

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Make the Luna's share link. Making a new one turns off the old one.
 * POST /api/v1/offsite/share-links -> { id, token, expires_at }.
 * @param {string} lunaId
 */
export function createShareLink(lunaId) {
  return api("/api/v1/offsite/share-links", {
    method: "POST",
    body: JSON.stringify({ luna_id: lunaId }),
  });
}

/** GET /api/v1/offsite/share-links -> links array (active only). */
export async function listShareLinks() {
  const data = await api("/api/v1/offsite/share-links");
  return data.links || [];
}

/** DELETE /api/v1/offsite/share-links/{id}. */
export function revokeShareLink(id) {
  return api(`/api/v1/offsite/share-links/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** `${origin}/share#${token}`. The token goes in the part after #, which browsers never send to a server. */
export function shareUrl(token, origin = window.location.origin) {
  return `${origin}/share#${token}`;
}

/** Read and check the token from location.hash: 43 chars of [A-Za-z0-9_-], else "". */
export function tokenFromHash(hash) {
  const token = String(hash || "").replace(/^#/, "");
  return TOKEN_PATTERN.test(token) ? token : "";
}

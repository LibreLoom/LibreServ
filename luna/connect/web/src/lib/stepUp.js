import { api } from "../api.js";

/** GET /api/v1/account/step-up -> { stepped_up, expires_at }. */
export function getStepUp() {
  return api("/api/v1/account/step-up", { cache: "no-store" });
}

/**
 * POST /api/v1/account/step-up with the account password. Connect emails a
 * short-lived link that confirms this browser session.
 * @param {string} password
 */
export function startStepUp(password) {
  return api("/api/v1/account/step-up", {
    method: "POST",
    body: JSON.stringify({ password }),
  });
}

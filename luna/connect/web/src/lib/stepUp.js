import { api } from "../api.js";

/** GET /api/v1/account/step-up -> { stepped_up, expires_at }. */
export function getStepUp() {
  return api("/api/v1/account/step-up", { cache: "no-store" });
}

/**
 * POST /api/v1/account/step-up. Connect emails a short-lived link that
 * confirms this browser session; there is no password.
 */
export function startStepUp() {
  return api("/api/v1/account/step-up", {
    method: "POST",
    body: "{}",
  });
}

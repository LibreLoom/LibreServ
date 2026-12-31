import { api } from "../api.js";

/**
 * Asks Luna Connect whether a new staff password is in known data breaches.
 * Resolves to `{ status: "clean" | "breached" | "unavailable", message? }`;
 * pass it to `usePasswordBreachCheck`.
 * @param {string} password
 */
export function checkPasswordBreach(password) {
  return api("/api/v1/staff/password-check", {
    method: "POST",
    body: JSON.stringify({ password }),
  });
}

import { postJson } from "./api";

/**
 * Asks Luna whether a new password is in known data breaches.
 * Resolves to `{ status: "clean" | "breached" | "unavailable", message? }`;
 * pass it to `usePasswordBreachCheck`.
 * @param {string} password
 */
export function checkPasswordBreach(password) {
  return postJson("/api/v1/auth/password-check", { password });
}

import api from "./api";

/**
 * Asks Sol whether a new password is in known data breaches.
 * Resolves to `{ status: "clean" | "breached" | "unavailable", message? }`;
 * pass it to `usePasswordBreachCheck`.
 * @param {string} password
 */
export async function checkPasswordBreach(password) {
  const res = await api("/auth/password-check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
    noRetry: true,
  });
  return res.json();
}

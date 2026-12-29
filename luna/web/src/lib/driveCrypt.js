// Plain-language helpers for password-protected drives: what to say about a
// password that is empty or mismatched. Backend: crates/lunad/src/api/drive_crypt.rs.

export const EMPTY_PASSWORD_PROBLEM = "Enter a password.";

/**
 * Why a new password can't be used yet, in one sentence, or "" when it can.
 * Any password is allowed, so long as there is one and it matches.
 * @param {string} password
 * @param {string} again
 */
export function newPasswordProblem(password, again) {
  if (!password) return EMPTY_PASSWORD_PROBLEM;
  if (password !== again) return "The two passwords don't match.";
  return "";
}

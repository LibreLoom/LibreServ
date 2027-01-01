import { apiErrorMessage, getJson, isRequestGuardError } from "./api";

/**
 * Status and error helpers for offsite recovery phrase. Kept apart from the
 * key-derivation module so a card that only shows status does not pull the
 * crypto and wordlist code into its chunk.
 */

export const PHRASE_PATH = "/api/v1/offsite/phrase";

/** TanStack Query key for GET status. */
export const PHRASE_QUERY_KEY = ["offsite-phrase"];

/** The toast a passed "Check my phrase" shows (the check is due again after 90 days). */
export const PHRASE_CHECKED_TOAST = {
  type: "success",
  message: "Your recovery phrase is correct.",
  description: "Luna will ask you to check it again in 90 days.",
};

/** Shown when Luna stops taking tries for a while (HTTP 429). Luna counts every try, right or wrong. */
export const LOCKED_OUT_MESSAGE = "Too many tries. Wait a few minutes, then try again.";

/**
 * Refused by the server: a wrong phrase is 403. Any other 4xx (an expired check, say) throws Luna's own message.
 * An expired page or a request from another website is also 403, but it is not a wrong phrase.
 * @param {any} err
 */
export function isRefused(err) {
  return err?.status === 403 && !isRequestGuardError(err);
}

/**
 * Fills in every status field with a safe default, so the card never reads an undefined.
 * @param {any} raw GET reply
 */
export function normalizePhraseStatus(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const copies = r.old_phrase_copies && typeof r.old_phrase_copies === "object" ? r.old_phrase_copies : {};
  const count = Number(copies.count);
  return {
    ...r,
    set: Boolean(r.set),
    set_at: Number(r.set_at) || 0,
    check_due: Boolean(r.check_due),
    last_checked_at: Number(r.last_checked_at) || 0,
    phrase_words: r.phrase_words === 12 || r.phrase_words === 24 ? r.phrase_words : 0,
    luna_id: r.luna_id ?? null,
    signing_public: r.signing_public ?? null,
    resealing: Boolean(r.resealing),
    old_phrase_copies: {
      count: Number.isFinite(count) && count > 0 ? count : 0,
      removed_at: Number(copies.removed_at) || 0,
    },
  };
}

/** GET: `{ set, set_at, check_due, last_checked_at, phrase_words (12, 24 or 0 when unknown), old_phrase_copies {count, removed_at}, luna_id, signing_public }` (`signing_public` is base64, Ed25519 and ML-DSA keys together). */
export async function getPhraseStatus() {
  return normalizePhraseStatus(await getJson(PHRASE_PATH));
}

/**
 * The line to show inline when a replacement is refused. Nothing is retried.
 * @param {any} err
 * @param {"old" | "password"} proofKind
 */
export function replaceErrorMessage(err, proofKind) {
  if (err?.status === 429) return LOCKED_OUT_MESSAGE;
  if (isRefused(err)) {
    return proofKind === "password"
      ? "That is not your Luna password. Try again."
      : "Luna did not accept your old phrase. Start again from Change phrase.";
  }
  return apiErrorMessage(err, "Could not save your new phrase. Try again.");
}

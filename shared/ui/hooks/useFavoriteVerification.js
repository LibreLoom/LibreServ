import { useEffect, useRef, useState } from "react";

/**
 * A backend-verified toggle for FavoriteHeart.
 *
 * @typedef {"rest"|"saving"|"removing"|"saved"|"removed"|"save-rejected"|"remove-rejected"} FavoriteHeartPhase
 * @typedef {"rest"|"verifying"|"confirmed"|"rejected"} EntryStep
 * @typedef {{ identity: string, step: EntryStep, desired: boolean, attempt: number, acknowledged: boolean }} Entry
 */

/** @param {FavoriteHeartPhase} phase */
function isPending(phase) {
  return phase === "saving" || phase === "removing";
}

/**
 * What the heart shows while `phase` is on screen. Pending and confirmed
 * phases speak for the requested value; idle and rejected phases fall back to
 * the state the backend still holds.
 *
 * @param {FavoriteHeartPhase} phase
 * @param {boolean} favorited
 */
function filledIn(phase, favorited) {
  if (phase === "saving" || phase === "saved") return true;
  if (phase === "removing" || phase === "removed") return false;
  return favorited;
}

/**
 * @param {Entry} entry
 * @returns {FavoriteHeartPhase}
 */
function phaseOf(entry) {
  if (entry.step === "verifying") return entry.desired ? "saving" : "removing";
  if (entry.step === "confirmed") return entry.desired ? "saved" : "removed";
  if (entry.step === "rejected") return entry.desired ? "save-rejected" : "remove-rejected";
  return "rest";
}

/**
 * Drive a FavoriteHeart through a backend-verified toggle.
 *
 * `onToggle(next)` receives the state the person asked for and must return a
 * Promise that resolves only after the backend has confirmed the change. The
 * heart stays in `saving` / `removing` (and keeps moving) while that Promise
 * is open: there is no fixed settle timer. Resolving moves it to `saved` /
 * `removed`; rejecting recoils to `save-rejected` / `remove-rejected` without
 * changing the confirmed state. A second press while a request is open is
 * ignored, so a slow backend simply holds the heart expanded longer.
 *
 * `identity` names the subject (for Photos, the photo key). When it changes,
 * the next subject starts at rest instead of inheriting the previous heart's
 * phase; a late result from the old subject never lands on the new one.
 *
 * @param {{
 *   favorited: boolean,
 *   onToggle?: (next: boolean) => Promise<unknown> | unknown,
 *   identity?: string,
 * }} options
 */
export function useFavoriteVerification({ favorited, onToggle, identity = "" }) {
  const [entry, setEntry] = useState(
    /** @type {Entry} */ ({ identity, step: "rest", desired: false, attempt: 0, acknowledged: false }),
  );
  const favoritedRef = useRef(favorited);
  favoritedRef.current = favorited;
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const onToggleRef = useRef(onToggle);
  onToggleRef.current = onToggle;
  const entryRef = useRef(entry);
  entryRef.current = entry;
  const attemptRef = useRef(0);

  const active = entry.identity === identity;
  const phase = active ? phaseOf(entry) : "rest";
  const pending = isPending(phase);
  const displayFavorited = filledIn(phase, favorited);

  // A confirmed reaction stays until the prop has caught up with the requested
  // value (the parent normally updates it optimistically before resolving);
  // after that, an external change (a bulk action, another tab) takes over and
  // returns the heart to rest. A rejected reaction clears once the prop
  // eventually reaches the requested value. Pending phases are owned by the
  // in-flight request.
  useEffect(() => {
    if (entry.identity !== identity) return;
    if (entry.step === "confirmed") {
      if (favorited === entry.desired) {
        if (entry.acknowledged) return;
        setEntry((prev) => (
          prev.identity === identity && prev.attempt === entry.attempt && prev.step === "confirmed"
            ? { ...prev, acknowledged: true }
            : prev
        ));
      } else if (entry.acknowledged) {
        setEntry((prev) => (
          prev.identity === identity && prev.attempt === entry.attempt
            ? { ...prev, step: "rest", desired: false, acknowledged: false }
            : prev
        ));
      }
      return;
    }
    if (entry.step !== "rejected" || favorited !== entry.desired) return;
    setEntry((prev) => (
      prev.identity === identity && prev.attempt === entry.attempt
        ? { ...prev, step: "rest", desired: false, acknowledged: false }
        : prev
    ));
  }, [entry, favorited, identity]);

  async function toggle() {
    const request = onToggleRef.current;
    if (!request) return false;
    const subject = identityRef.current;
    const latest = entryRef.current;
    const latestPhase = latest.identity === subject ? phaseOf(latest) : "rest";
    if (isPending(latestPhase)) return false;

    const attempt = attemptRef.current + 1;
    attemptRef.current = attempt;
    const next = !filledIn(latestPhase, favoritedRef.current);
    const verifying = /** @type {Entry} */ ({
      identity: subject,
      step: "verifying",
      desired: next,
      attempt,
      acknowledged: false,
    });
    entryRef.current = verifying;
    setEntry(verifying);

    try {
      await request(next);
    } catch {
      if (attemptRef.current !== attempt) return false;
      const rejected = /** @type {Entry} */ ({
        identity: subject,
        step: "rejected",
        desired: next,
        attempt,
        acknowledged: false,
      });
      entryRef.current = rejected;
      setEntry(rejected);
      return false;
    }
    if (attemptRef.current !== attempt) return false;
    const confirmed = /** @type {Entry} */ ({
      identity: subject,
      step: "confirmed",
      desired: next,
      attempt,
      acknowledged: false,
    });
    entryRef.current = confirmed;
    setEntry(confirmed);
    return true;
  }

  return { phase, displayFavorited, pending, toggle };
}

import { useCallback, useRef, useState } from "react";

import { meetsPasswordPolicy } from "../lib/passwordPolicy.js";

/** Shown when the server says "breached" without its own wording. */
export const BREACHED_PASSWORD_MESSAGE =
  "That password is in known data breaches, so it isn't safe to use. Choose a different password.";

/**
 * Asks the backend, as soon as a new password is entered, whether it appears
 * in known data breaches, so the form can say "choose another" right away
 * instead of after the confirm step.
 *
 * The hook is API-agnostic: each app passes `check(password)`, which resolves
 * to `{ status: "clean" | "breached" | "unavailable", message? }`. A check
 * that throws (offline, rate limited) counts as "unavailable": the real save
 * still has the final say, so a flaky check never blocks anyone.
 *
 * Results are tied to the exact password they were asked about, so editing
 * the field hides a stale verdict at once, and re-checking the same value
 * costs nothing.
 *
 * @param {(password: string) => Promise<{ status?: string, message?: string }>} check
 * @param {{ shouldCheck?: (password: string) => boolean }} [options]
 *   `shouldCheck` skips passwords the form will reject anyway (default: the
 *   shared 12-character policy).
 */
export default function usePasswordBreachCheck(check, { shouldCheck = meetsPasswordPolicy } = {}) {
  // The state value only exists to trigger a render; readers use `resultRef`.
  const [, setResult] = useState(
    /** @type {{ password: string, status: string, message: string } | null} */ (null),
  );
  const [pending, setPending] = useState(/** @type {string | null} */ (null));
  // Kept in step with the rendered result so a caller that awaits `run` can
  // read the verdict's message before React has re-rendered with the new state.
  const resultRef = useRef(
    /** @type {{ password: string, status: string, message: string } | null} */ (null),
  );
  const latest = useRef(0);
  const inflight = useRef(/** @type {{ password: string, promise: Promise<string> } | null} */ (null));
  const cache = useRef(/** @type {{ password: string, status: string, message: string } | null} */ (null));

  /**
   * Checks `password` (no-op when it is empty or fails `shouldCheck`) and
   * resolves to the verdict: "clean", "breached", "unavailable", or "skipped".
   */
  const run = useCallback(
    (password) => {
      if (!password || !shouldCheck(password)) return Promise.resolve("skipped");
      if (cache.current?.password === password) {
        resultRef.current = cache.current;
        setResult(cache.current);
        return Promise.resolve(cache.current.status);
      }
      // Leaving the field and pressing Submit both ask: share one request.
      if (inflight.current?.password === password) return inflight.current.promise;
      const ticket = ++latest.current;
      setPending(password);
      const promise = (async () => {
        let verdict = { status: "unavailable", message: "" };
        try {
          const answer = await check(password);
          if (answer?.status === "breached") {
            verdict = { status: "breached", message: answer.message || BREACHED_PASSWORD_MESSAGE };
          } else if (answer?.status === "clean") {
            verdict = { status: "clean", message: "" };
          }
        } catch {
          // Offline or rate limited: let the person carry on.
        }
        if (inflight.current?.password === password) inflight.current = null;
        // A newer check (or a clear) superseded this one.
        if (ticket !== latest.current) return "skipped";
        const next = { password, ...verdict };
        // Only definite answers are worth remembering; "unavailable" retries.
        cache.current = verdict.status === "unavailable" ? null : next;
        resultRef.current = next;
        setResult(next);
        setPending(null);
        return verdict.status;
      })();
      inflight.current = { password, promise };
      return promise;
    },
    [check, shouldCheck],
  );

  /** Forget the verdict and ignore any check still in flight. */
  const clear = useCallback(() => {
    latest.current += 1;
    inflight.current = null;
    resultRef.current = null;
    setResult(null);
    setPending(null);
  }, []);

  return {
    run,
    clear,
    /** The breach message for `password`, or "" when it is not known to be breached. */
    breachMessageFor: (password) => {
      const current = resultRef.current;
      return current && current.password === password && current.status === "breached"
        ? current.message
        : "";
    },
    /** True while a check for exactly `password` is running. */
    checkingFor: (password) => pending !== null && pending === password,
    /** "clean" | "breached" | "unavailable" for `password`, or null when unchecked. */
    statusFor: (password) => {
      const current = resultRef.current;
      return current && current.password === password ? current.status : null;
    },
  };
}

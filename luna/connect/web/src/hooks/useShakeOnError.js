import { useEffect, useRef } from "react";
import { serializeShakeTrigger, shakeElement } from "../utils/shake.js";

/**
 * Shakes `ref` when `trigger` becomes a new failure signal, and again when the
 * form is resubmitted and the same failure is still there once the attempt is over.
 *
 * A resubmit never shakes if the attempt cleared the failure (a retry that
 * worked), and a failure that appears as a new value during the attempt shakes
 * once, not twice.
 *
 * @param {unknown} trigger
 * @param {import("react").RefObject<Element | null>} ref
 * @param {{ loading?: boolean }} [options] Pass `loading` for async submits so
 *   the shake waits until the attempt finishes. Without it, the shake is
 *   decided right after the submit handler's synchronous part, which suits
 *   instant client-side validation; an async submit that keeps its old error
 *   on screen should clear it when it starts or pass `loading`.
 */
export default function useShakeOnError(trigger, ref, options) {
  const loading = !!options?.loading;
  const usesLoadingCycle = options != null && "loading" in options;
  const activeTrigger = serializeShakeTrigger(trigger);

  // `null` until the first effect run: a trigger already present at mount is
  // not a new failure (stale state a step mounts with, a prompt mistaken for an
  // error), so it must not shake. Only a change after mount shakes.
  const previousTrigger = useRef(/** @type {string | null} */ (null));
  const latest = useRef({ trigger: activeTrigger, loading });
  /** @type {import("react").MutableRefObject<{ sawLoading: boolean, shook: boolean } | null>} */
  const attempt = useRef(null);

  // Keep `latest` in step with the committed render. Declared first so the
  // effects below, and the timers they start, always read current values.
  useEffect(() => {
    latest.current = { trigger: activeTrigger, loading };
  });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const form = el.closest("form");
    if (!form) return;

    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;

    // The shake decision waits one tick so the submit handler's own state
    // changes (clearing the error, starting a load, setting a new error) land first.
    const settle = () => {
      timer = undefined;
      const current = attempt.current;
      if (!current) return;
      if (!latest.current.trigger) {
        attempt.current = null;
        return;
      }
      if (usesLoadingCycle && latest.current.loading) {
        current.sawLoading = true;
        return;
      }
      attempt.current = null;
      if (!current.shook) shakeElement(ref.current);
    };

    const onSubmit = () => {
      // Nothing failing yet: a first failure shakes through the trigger change.
      if (!latest.current.trigger) return;
      attempt.current = { sawLoading: false, shook: false };
      clearTimeout(timer);
      timer = setTimeout(settle, 0);
    };

    form.addEventListener("submit", onSubmit);
    return () => {
      form.removeEventListener("submit", onSubmit);
      clearTimeout(timer);
      attempt.current = null;
    };
  }, [ref, usesLoadingCycle]);

  useEffect(() => {
    if (!activeTrigger) {
      previousTrigger.current = "";
      return;
    }
    if (previousTrigger.current === null) {
      previousTrigger.current = activeTrigger;
      return;
    }
    if (activeTrigger !== previousTrigger.current) {
      shakeElement(ref.current);
      // The failure came back as a fresh signal during a resubmit; don't shake
      // a second time when the attempt finishes.
      if (attempt.current) attempt.current.shook = true;
    }
    previousTrigger.current = activeTrigger;
  }, [activeTrigger, ref]);

  useEffect(() => {
    const current = attempt.current;
    if (!current || !usesLoadingCycle) return;

    if (loading) {
      current.sawLoading = true;
      return;
    }
    if (!current.sawLoading) return;

    attempt.current = null;
    if (activeTrigger && !current.shook) shakeElement(ref.current);
  }, [loading, activeTrigger, ref, usesLoadingCycle]);
}

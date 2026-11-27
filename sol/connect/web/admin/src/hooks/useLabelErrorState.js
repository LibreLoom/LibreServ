import { useCallback, useEffect, useRef, useState } from "react";
import { serializeShakeTrigger } from "../utils/shake.js";

/**
 * Drives label error color: error tone on failure, fades to normal on form resubmit,
 * returns to error tone if the field is still invalid after the attempt completes.
 *
 * A failure that is new (a different message, or one that comes back after being
 * cleared) shows right away, and so does one from a submit that never starts a load.
 *
 * @param {unknown} error
 * @param {unknown} [shake]
 * @param {{ loading?: boolean, enabled?: boolean }} [options]
 * @returns {{ labelError: boolean, containerRef: (node: HTMLElement | null) => void }}
 */
export default function useLabelErrorState(error, shake, options = {}) {
  const { loading = false, enabled = true } = options;
  const [rootEl, setRootEl] = useState(/** @type {HTMLElement | null} */ (null));
  // Set while a resubmit is in flight: the failure it started from, and whether a load began.
  const [retry, setRetry] = useState(
    /** @type {{ from: string, sawLoading: boolean } | null} */ (null),
  );
  const containerRef = useCallback((node) => {
    setRootEl(node);
  }, []);

  const trigger = serializeShakeTrigger(error) || serializeShakeTrigger(shake);
  const latest = useRef({ trigger, loading });
  useEffect(() => {
    latest.current = { trigger, loading };
  });

  useEffect(() => {
    if (!enabled || !rootEl) return;

    const form = rootEl.closest("form");
    if (!form) return;

    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;

    const onSubmit = () => {
      // Nothing failing: a new failure just shows when it arrives.
      if (!latest.current.trigger) return;
      setRetry({ from: latest.current.trigger, sawLoading: false });
      clearTimeout(timer);
      // One tick later the handler has had its say: a submit that never began
      // loading has already answered, so the label goes back to its real state.
      timer = setTimeout(() => {
        if (!latest.current.loading) {
          setRetry((r) => (r && !r.sawLoading ? null : r));
        }
      }, 0);
    };

    form.addEventListener("submit", onSubmit);
    return () => {
      form.removeEventListener("submit", onSubmit);
      clearTimeout(timer);
    };
  }, [enabled, rootEl]);

  /* eslint-disable react-hooks/set-state-in-effect -- retry bookkeeping follows loading and the failure signal */
  useEffect(() => {
    if (!retry) return;
    if (!trigger) {
      // The attempt cleared the failure; if it returns, it is a new failure.
      setRetry(null);
    } else if (loading && !retry.sawLoading) {
      setRetry({ ...retry, sawLoading: true });
    } else if (!loading && retry.sawLoading) {
      setRetry(null);
    }
  }, [retry, trigger, loading]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const faded = !!retry && retry.from === trigger;
  const labelError = enabled && !!trigger && !faded;

  return { labelError, containerRef };
}

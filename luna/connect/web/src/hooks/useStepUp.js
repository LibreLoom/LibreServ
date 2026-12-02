import { useCallback, useEffect, useRef, useState } from "react";
import { getStepUp } from "../lib/stepUp.js";

const WAITING_POLL_MS = 5000;
const CONFIRMED_POLL_MS = 30000;

/**
 * Whether this browser session passed step-up, and when it ends. Polls quickly
 * while waiting for the emailed link, then slowly so an expired window shows the
 * card again. A network failure keeps the last known state; the server still
 * gates every record and share-link call.
 */
export function useStepUp() {
  const [state, setState] = useState({ ready: false, steppedUp: false, expiresAt: 0 });
  const inFlight = useRef(false);
  const fetchedOnce = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return null;
    inFlight.current = true;
    try {
      const res = await getStepUp();
      setState({
        ready: true,
        steppedUp: Boolean(res?.stepped_up),
        expiresAt: Number(res?.expires_at || 0),
      });
      return res;
    } catch (err) {
      setState((current) => {
        // A lost or ended session must not leave backup controls visible.
        if (err?.status === 401 || err?.status === 403) {
          return { ready: true, steppedUp: false, expiresAt: 0 };
        }
        return current.ready ? current : { ready: true, steppedUp: false, expiresAt: 0 };
      });
      return null;
    } finally {
      inFlight.current = false;
    }
  }, []);

  useEffect(() => {
    // Only the first mount fetches immediately. State changes below re-run this
    // effect to reset the poll and expiry timers; fetching again here would
    // spend an extra request the moment an answer arrives.
    if (!fetchedOnce.current) {
      fetchedOnce.current = true;
      refresh();
    }
    const timer = setInterval(refresh, state.steppedUp ? CONFIRMED_POLL_MS : WAITING_POLL_MS);
    let expiryTimer = null;
    if (state.steppedUp && state.expiresAt > 0) {
      // Flip back exactly when the server's window ends instead of waiting for
      // the next poll.
      const delay = Math.max(0, state.expiresAt * 1000 - Date.now() + 1000);
      expiryTimer = setTimeout(refresh, delay);
    }
    const onFocus = () => refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      if (expiryTimer) clearTimeout(expiryTimer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh, state.steppedUp, state.expiresAt]);

  return { ...state, refresh };
}

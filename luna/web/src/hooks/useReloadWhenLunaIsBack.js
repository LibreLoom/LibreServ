import { useEffect, useRef } from "react";

/** How often to ask Luna whether it is back after the restart. */
const HEALTH_POLL_MS = 2000;
/** If Luna never looked down (the restart was quick), reload after this long. */
const HEALTH_GIVE_UP_DOWN_MS = 20_000;

/**
 * Waits for Luna to restart: reloads the page once /health answers again after
 * a gap. `giveUp` reloads even if Luna never looked down, for a quick restart.
 *
 * @param {boolean} active
 * @param {{ giveUp?: boolean, targetVersion?: string }} [options] targetVersion
 *   makes an automatic install reload as soon as /health reports that version,
 *   even if the restart was too quick to observe a failure.
 */
export default function useReloadWhenLunaIsBack(active, { giveUp = true, targetVersion = "" } = {}) {
  const fallback = useRef(giveUp);
  fallback.current = giveUp;
  const target = useRef(targetVersion);
  target.current = targetVersion;
  useEffect(() => {
    if (!active) return undefined;
    const lifetime = new AbortController();
    let sawDown = false;
    const startedAt = Date.now();
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    async function poll() {
      const attempt = new AbortController();
      const timeout = setTimeout(() => attempt.abort(), HEALTH_POLL_MS * 2);
      const cancel = () => attempt.abort();
      lifetime.signal.addEventListener("abort", cancel, { once: true });
      try {
        const res = await fetch("/health", { cache: "no-store", signal: attempt.signal });
        if (lifetime.signal.aborted) return;
        if (res.ok) {
          let version = "";
          try {
            version = (await res.json())?.version || "";
          } catch {
            // An older or partial health answer still counts as "up".
          }
          const wanted = target.current;
          const reachedTarget = Boolean(wanted && version === wanted);
          if (reachedTarget || (sawDown && !wanted) || (fallback.current && !wanted && Date.now() - startedAt > HEALTH_GIVE_UP_DOWN_MS)) {
            window.location.reload();
            return;
          }
        } else {
          sawDown = true;
        }
      } catch {
        if (!attempt.signal.aborted) sawDown = true;
      } finally {
        clearTimeout(timeout);
        lifetime.signal.removeEventListener("abort", cancel);
      }
      if (!lifetime.signal.aborted) timer = setTimeout(poll, HEALTH_POLL_MS);
    }
    timer = setTimeout(poll, HEALTH_POLL_MS);
    return () => {
      lifetime.abort();
      clearTimeout(timer);
    };
  }, [active]);
}

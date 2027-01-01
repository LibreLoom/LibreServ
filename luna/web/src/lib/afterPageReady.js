import { whenIdleAndStill } from "./whenStill.js";

/**
 * @typedef {{
 *   isFetching: () => number,
 *   getQueryCache: () => { subscribe: (cb: () => void) => () => void },
 * }} QueryClientLike
 */

/**
 * Run `fn` after the active page has painted at least one frame, all in-flight
 * TanStack Query fetches have settled (`isFetching() === 0`), and the browser
 * is idle and still (`whenIdleAndStill`). If a new query starts before the
 * idle window elapses, the idle timer is cancelled and retried once fetches
 * settle again.
 *
 * Returns a cancel function safe to call at any stage (before rAF, while
 * waiting on queries, or during the idle window).
 *
 * @param {QueryClientLike | null | undefined} queryClient
 * @param {() => void} fn
 * @param {{ quietMs?: number, timeout?: number }} [idleOptions]
 * @returns {() => void}
 */
export function afterPageReady(queryClient, fn, idleOptions) {
  if (typeof window === "undefined") return () => {};

  let stopped = false;
  let painted = false;
  let rafId = 0;
  let paintTimer = 0;
  /** @type {(() => void) | null} */
  let unsubscribe = null;
  /** @type {(() => void) | null} */
  let cancelIdle = null;

  const isFetching = () => Boolean(queryClient && queryClient.isFetching() > 0);

  const clearIdle = () => {
    if (!cancelIdle) return;
    const cancel = cancelIdle;
    cancelIdle = null;
    cancel();
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (rafId && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(rafId);
    }
    rafId = 0;
    if (paintTimer) window.clearTimeout(paintTimer);
    paintTimer = 0;
    if (unsubscribe) {
      const unsub = unsubscribe;
      unsubscribe = null;
      unsub();
    }
    clearIdle();
  };

  const scheduleIfReady = () => {
    if (stopped || !painted) return;
    if (isFetching()) {
      clearIdle();
      return;
    }
    if (cancelIdle) return;
    cancelIdle = whenIdleAndStill(() => {
      cancelIdle = null;
      if (stopped) return;
      if (isFetching()) return;
      stop();
      fn();
    }, idleOptions);
  };

  const onPainted = () => {
    paintTimer = 0;
    if (stopped) return;
    painted = true;
    if (queryClient && !unsubscribe) {
      unsubscribe = queryClient.getQueryCache().subscribe(scheduleIfReady);
    }
    scheduleIfReady();
  };

  if (typeof window.requestAnimationFrame === "function") {
    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      if (stopped) return;
      paintTimer = window.setTimeout(onPainted, 0);
    });
  } else {
    paintTimer = window.setTimeout(onPainted, 0);
  }

  return stop;
}

/**
 * Run `fn` once the browser is idle and the page has been still (no scroll,
 * tap, or keystroke) for `quietMs`, counting from the call. For warm-ups that
 * load a large module: evaluating one is a single long task, and an idle
 * callback's timeout can fire in the middle of a scroll, where that task
 * froze the list for 100+ ms (W6 over a slow link). People often scroll a
 * folder as soon as it shows, so the first quiet period starts at the call,
 * and scrolling pushes the work back until the page is still again.
 *
 * A tap counts as activity too: opening a file from the folder is exactly
 * when the warm-up must not start, and a click during settling used to leave
 * the module evaluation (CodeMirror's theme, ~25 ms) inside the viewer's
 * opening animation.
 * @param {() => void} fn
 * @param {{ quietMs?: number, timeout?: number }} [options]
 * @returns {() => void} cancels the pending call
 */
export function whenIdleAndStill(fn, { quietMs = 1000, timeout = 3000 } = {}) {
  let lastActivity = performance.now();
  let idleHandle = 0;
  let timer = 0;
  let stopped = false;
  const onActivity = () => {
    lastActivity = performance.now();
  };
  const idle = window.requestIdleCallback
    ? (/** @type {() => void} */ cb) => window.requestIdleCallback(cb, { timeout })
    : (/** @type {() => void} */ cb) => window.setTimeout(cb, 1500);
  const cancelIdle = window.cancelIdleCallback || window.clearTimeout;
  const stop = () => {
    stopped = true;
    window.removeEventListener("scroll", onActivity, true);
    window.removeEventListener("pointerdown", onActivity, true);
    window.removeEventListener("click", onActivity, true);
    window.removeEventListener("keydown", onActivity, true);
    if (idleHandle) cancelIdle(idleHandle);
    if (timer) window.clearTimeout(timer);
    idleHandle = 0;
    timer = 0;
  };
  const attempt = () => {
    idleHandle = 0;
    if (stopped) return;
    const wait = lastActivity + quietMs - performance.now();
    if (wait > 0) {
      timer = window.setTimeout(() => {
        timer = 0;
        if (!stopped) idleHandle = idle(attempt);
      }, wait);
      return;
    }
    stop();
    fn();
  };
  // Capture: a scroll inside any scroller counts, not only the window's.
  window.addEventListener("scroll", onActivity, { capture: true, passive: true });
  window.addEventListener("pointerdown", onActivity, { capture: true, passive: true });
  // `click` as well: a keyboard activation, a scripted click and a tap that
  // starts on another element all arrive as one, and the warm-up must not
  // start on top of whatever that click opened.
  window.addEventListener("click", onActivity, { capture: true, passive: true });
  window.addEventListener("keydown", onActivity, { capture: true, passive: true });
  idleHandle = idle(attempt);
  return stop;
}

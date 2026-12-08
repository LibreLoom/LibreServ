// What the screen did, from the browser's own frame-display events.
//
// The rAF sampler in sample.js runs on the main thread, so a long task stops
// its callbacks and every blocked animation looks like a dropped frame. The
// compositor keeps presenting while the main thread is blocked (measured: 48
// frames at a 16.7 ms median during an 809 ms block). `Display::FrameDisplayed`
// in a trace is the presented-frame clock, and a `performance.mark` just
// before the trigger puts the click on that same clock — which gives the two
// numbers that matter separately:
//
//   wait   how long from the click to the first changed frame (the lag)
//   pacing the gaps between displayed frames after that (the animation)
//
// Opt in with LUNA_MOTION_SCREEN=1: tracing every case costs time and perturbs
// the run, so the default pass does not trace.
const FRAME_BUDGET_MS = 24;
let markCounter = 0;

/** @param {any[]} events @param {string} mark */
function summarize(events, mark) {
  const click = events.find((event) => event.name === mark)?.ts;
  const displayed = events
    .filter((event) => event.name === "Display::FrameDisplayed")
    .map((event) => event.ts)
    .sort((a, b) => a - b);
  if (click == null || displayed.length === 0) return null;
  const after = displayed.filter((ts) => ts > click);
  const gaps = [];
  for (let i = 1; i < after.length; i += 1) gaps.push((after[i] - after[i - 1]) / 1000);
  if (gaps.length === 0) return null;
  const sorted = [...gaps].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  return {
    wait_ms: Math.round(((after[0] - click) / 1000) * 10) / 10,
    frames: after.length,
    gap_p50: Math.round(at(0.5) * 10) / 10,
    gap_p95: Math.round(at(0.95) * 10) / 10,
    gap_max: Math.round(sorted[sorted.length - 1] * 10) / 10,
    missed: gaps.filter((gap) => gap > FRAME_BUDGET_MS).length,
  };
}

/**
 * Start a trace that will be read for displayed frames.
 * @param {import("@playwright/test").CDPSession} cdp
 * @returns {Promise<{ mark: string, stop: () => Promise<any> } | null>}
 */
export async function startScreenTrace(cdp) {
  if (process.env.LUNA_MOTION_SCREEN !== "1") return null;
  const events = [];
  const onData = (/** @type {{ value: any[] }} */ data) => events.push(...data.value);
  cdp.on("Tracing.dataCollected", onData);
  const complete = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
  try {
    await cdp.send("Tracing.start", {
      categories: "benchmark,devtools.timeline,blink.user_timing",
      transferMode: "ReportEvents",
    });
  } catch {
    cdp.off("Tracing.dataCollected", onData);
    return null;
  }
  markCounter += 1;
  const mark = `motion-click-${markCounter}`;
  let result = null;
  let stopped = false;
  return {
    mark,
    async stop() {
      // Idempotent: the normal path stops after the sample window, and the
      // error path stops again so tracing never leaks into the next case.
      if (stopped) return result;
      stopped = true;
      // End first: the events only arrive (and tracingComplete) after this.
      await cdp.send("Tracing.end").catch(() => {});
      await complete.catch(() => {});
      cdp.off("Tracing.dataCollected", onData);
      result = summarize(events, mark);
      return result;
    },
  };
}

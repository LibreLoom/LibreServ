/**
 * Runner for the animation performance pass (`perf/motion.spec.js`).
 *
 * A case is a scenario, an optional setup, one measured interaction, and the
 * animations that interaction is expected to start. Measuring is the same for
 * every case, so two cases are always comparable:
 *
 *   1. open the scenario fresh against the fake lunad,
 *   2. let the page settle (and run `setup`),
 *   3. sample rAF intervals, long tasks and `document.getAnimations()` for
 *      `ms` while `trigger` runs,
 *   4. diff Chrome's layout/style counters for the same window.
 *
 * See `budgets.json` for the pass/fail line and `sample.js` for the probe.
 */
import { readFileSync } from "node:fs";
import { sampleInPage } from "./sample.js";
import { startScreenTrace } from "./screen.js";

export const BUDGET = JSON.parse(readFileSync(new URL("./budgets.json", import.meta.url), "utf8"));

/**
 * The gallery's frame address: `__mock` before any hash, because boot.js reads
 * only `location.search`.
 *
 * `__nopersist` stops the fake serialising its world to sessionStorage while
 * we measure (a big world is a 169-326ms write inside the window). A case that
 * reloads mid-run needs the world to survive, so it opts out with `persist`.
 * @param {{ id: string, url?: string }} scenario
 * @param {{ persist?: boolean }} [options]
 */
export function scenarioUrl({ id, url = "/" }, { persist = false } = {}) {
  const cut = url.indexOf("#");
  const base = cut === -1 ? url : url.slice(0, cut);
  const hash = cut === -1 ? "" : url.slice(cut);
  const flag = persist ? "" : "&__nopersist=1";
  return `${base}${base.includes("?") ? "&" : "?"}__mock=${encodeURIComponent(id)}${flag}${hash}`;
}

/** @param {number[]} values */
function stats(values) {
  if (values.length === 0) return { n: 0, p50: 0, p95: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  return {
    n: sorted.length,
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    max: round(sorted[sorted.length - 1]),
  };
}

const round = (value) => Math.round(value * 10) / 10;

/** Properties that re-lay out the page every frame (see properties.mjs). */
const LAYOUT_PROPERTIES = new Set([
  "width", "height", "min-height", "max-height", "max-width", "min-width",
  "grid-template-rows", "grid-template-columns", "margin", "margin-top",
  "margin-bottom", "margin-left", "margin-right", "padding", "bottom", "top",
  "left", "right", "flex-grow", "flex-basis", "font-size", "border-width",
]);

/** @param {import("@playwright/test").CDPSession} cdp */
async function metrics(cdp) {
  const { metrics: list } = await cdp.send("Performance.getMetrics");
  /** @type {Record<string, number>} */
  const out = {};
  for (const entry of list) out[entry.name] = entry.value;
  return out;
}

function delta(after, before, key) {
  return Math.max(0, (after[key] || 0) - (before[key] || 0));
}

/**
 * Open a scenario and let it settle before the measured interaction.
 * @param {import("@playwright/test").Page} page
 * @param {any} kase
 */
export async function openCase(page, kase) {
  const ready = kase.ready || '[data-slot="page"], main, [role="dialog"]';
  await page.goto(scenarioUrl(kase.scenario, { persist: kase.persist }), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelector("#root")?.children.length > 0, null, {
    timeout: 20_000,
  });
  await page.waitForSelector(ready, { timeout: 20_000 });
  await page.waitForTimeout(kase.settle ?? 600);
  if (kase.setup) await kase.setup(page);
  // Two frames of quiet so an animation from setup has landed before we start.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {import("@playwright/test").CDPSession} cdp
 * @param {any} kase
 */
export async function measureCase(page, cdp, kase) {
  const ms = kase.ms ?? 700;
  // Opt-in: what the screen did (see screen.js). Off by default because
  // tracing every case costs time and perturbs the run.
  const trace = await startScreenTrace(cdp);
  const pageErrors = [];
  const onError = (error) => pageErrors.push(String(error));
  page.on("pageerror", onError);
  try {
    await cdp.send("Performance.enable");
    const before = await metrics(cdp);
    const sampled = page.evaluate(sampleInPage, ms);
    // Let the first frame land before the interaction, so the trigger is
    // never mistaken for the sampler's own start-up cost.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
    await page.evaluate(() => window.__motionTrigger?.());
    if (trace) await page.evaluate((name) => performance.mark(name), trace.mark);
    const triggerStart = Date.now();
    await kase.trigger(page);
    const triggerMs = Date.now() - triggerStart;
    const raw = await sampled;
    const screen = trace ? await trace.stop() : null;
    const after = await metrics(cdp);

    const intervals = raw.frames.slice(1);
    const frame = stats(intervals);
    // Pacing is measured from the frame the animation started, so work that
    // delays the animation (its start delay) is not counted as the animation
    // stuttering. The strict `failures` below still see the whole window.
    const pacingStart = raw.firstAnimationFrame == null ? 0 : Math.max(0, raw.firstAnimationFrame - 1);
    const pacingIntervals = intervals.slice(pacingStart);
    const pacing = stats(pacingIntervals);
    const pacingMissed = pacingIntervals.filter((value) => value > BUDGET.frame_budget_ms).length;
    const missed = intervals.filter((value) => value > BUDGET.frame_budget_ms).length;
    const overStutter = intervals.filter((value) => value > BUDGET.stutter_budget_ms).length;
    const longestTask = raw.longTasks.reduce((max, task) => Math.max(max, task.duration), 0);

    const failures = [];
    // A drag, a Leaflet pan or another JS-driven transform has no Web
    // Animation to observe: the case declares `allowNoAnimation` and the row
    // says so, instead of pretending something animated or failing on a probe
    // limit. Frame pacing is still measured and still enforced.
    if (raw.peakAnimations < BUDGET.min_animations && !kase.allowNoAnimation) {
      failures.push(`no animation ran (peak ${raw.peakAnimations})`);
    }
    const claimedRecipes = (kase.covers || []).filter((cover) => cover.startsWith("m-"));
    if (claimedRecipes.length > 0) {
      const observed = new Set(raw.animations.map((animation) => animation.recipe).filter(Boolean));
      const missing = claimedRecipes.filter((recipe) => !observed.has(recipe));
      if (missing.length > 0) {
        failures.push(`claimed recipe(s) did not animate: ${missing.join(", ")}`);
      }
    }
    if (missed > BUDGET.max_missed_frames) {
      failures.push(`${missed} missed frame(s) over ${BUDGET.frame_budget_ms}ms`);
    }
    if (overStutter > 0) {
      failures.push(`${overStutter} frame(s) over ${BUDGET.stutter_budget_ms}ms (worst ${frame.max}ms)`);
    }
    if (longestTask > BUDGET.long_task_ms) {
      failures.push(`main-thread task of ${round(longestTask)}ms`);
    }
    if (pageErrors.length > 0) failures.push(`page error: ${pageErrors[0].slice(0, 200)}`);

    return {
      id: kase.id,
      group: kase.group || "ungrouped",
      scenario: kase.scenario.id,
      covers: kase.covers || [],
      js_driven: Boolean(kase.allowNoAnimation),
      ms,
      trigger_ms: triggerMs,
      frame,
      pacing,
      pacing_missed: pacingMissed,
      start_delay: raw.startDelay,
      ...(screen ? { screen } : {}),
      missed,
      over_stutter: overStutter,
      long_task: { count: raw.longTasks.length, longest: round(longestTask) },
      layout: {
        count: Math.round(delta(after, before, "LayoutCount")),
        ms: round(delta(after, before, "LayoutDuration") * 1000),
      },
      style: {
        count: Math.round(delta(after, before, "RecalcStyleCount")),
        ms: round(delta(after, before, "RecalcStyleDuration") * 1000),
      },
      script_ms: round(delta(after, before, "ScriptDuration") * 1000),
      task_ms: round(delta(after, before, "TaskDuration") * 1000),
      animations: raw.animations.map((animation) => ({
        name: animation.name,
        properties: animation.properties,
        recipe: animation.recipe,
        duration: animation.duration,
        target: `${animation.target.tag}.${String(animation.target.cls).split(/\s+/).slice(0, 2).join(".")} ${animation.target.w}x${animation.target.h}`,
      })),
      layout_animations: raw.animations.filter((animation) =>
        (animation.properties || []).some((property) => LAYOUT_PROPERTIES.has(property)),
      ).length,
      recipes: [...new Set(raw.animations.map((animation) => animation.recipe).filter(Boolean))],
      page_errors: pageErrors,
      status: failures.length === 0 ? "pass" : "fail",
      failures,
    };
  } finally {
    page.off("pageerror", onError);
  }
}

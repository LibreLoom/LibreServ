// Animation performance pass for the Luna web UI.
//
// Every case opens a real scenario against the fake lunad, runs one
// interaction, and samples frame pacing, long tasks and Chrome's layout/style
// counters while the animation plays (see perf/motion/measure.js). A case
// fails on a missed 60Hz frame, a visible hitch, a long task, or when nothing
// animated at all.
//
// The dev server is the target by default. StrictMode and unminified code make
// it pessimistic, which is the point: a recipe that is clean here is clean in
// the built app. For a run against a built bundle (the fake still needs
// `import.meta.env.DEV`), build with `--mode development` and point
// LUNA_MOTION_BASE_URL at the preview server.
//
//   LUNA_MOTION_BASE_URL=http://127.0.0.1:5199 \\
//   LUNA_MOTION_CASES=dashboard/ \\
//   npm run perf:motion
//
// Results: luna/perf/results/web-motion-<run>.json and -latest.json.
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BUDGET, measureCase, openCase } from "./motion/measure.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CASES_DIR = path.join(HERE, "motion", "cases");
const RESULTS_DIR = path.resolve(HERE, "../../perf/results");
const RUN_ID = process.env.LUNA_PERF_RUN_ID || new Date().toISOString().replace(/[:.]/g, "-");
const RESULTS_FILE = path.join(RESULTS_DIR, `web-motion-${RUN_ID}.json`);
const LATEST_FILE = path.join(RESULTS_DIR, "web-motion-latest.json");
const CPU_THROTTLE = Math.max(1, Number(process.env.LUNA_MOTION_CPU) || 1);
const SOFT = process.env.LUNA_MOTION_SOFT === "1";
const ONLY = process.env.LUNA_MOTION_CASES
  ? process.env.LUNA_MOTION_CASES.split(",").map((s) => s.trim()).filter(Boolean)
  : null;

/** Every `cases/*.js` module, in filename order, so groups run predictably. */
async function loadCases() {
  const files = readdirSync(CASES_DIR).filter((name) => name.endsWith(".js")).sort();
  const cases = [];
  for (const file of files) {
    const module = await import(pathToFileURL(path.join(CASES_DIR, file)).href);
    for (const kase of module.default || []) cases.push({ ...kase, file });
  }
  return cases;
}

const selected = (id) => !ONLY || ONLY.some((want) => id === want || id.startsWith(want));

const results = [];
/** Machine-speed readings, written into the report (see machineSpeed). */
const calibration = {};

/**
 * How fast this machine is right now, measured with one fixed busy loop in
 * the page before the first case and after the last. Frame pacing is only
 * comparable between runs on a comparable machine: a desktop under load turns
 * a 30ms task into 100ms, and a run's numbers mean nothing if that is not on
 * the record. The loop is integer-only and touches `window` so no engine can
 * fold it away.
 * @param {import("@playwright/test").Page} page
 */
async function machineSpeed(page) {
  return page.evaluate(() => {
    let x = 1;
    const t0 = performance.now();
    for (let i = 0; i < 2e6; i += 1) x = (Math.imul(x ^ i, 2654435761) >>> 0) + (x >>> 3);
    /** @type {any} */ (window).__motionBench = x;
    return Math.round((performance.now() - t0) * 10) / 10;
  });
}

test.describe("motion", () => {
  test.describe.configure({ mode: "serial" });
  // One test runs every case (and every repeat); a full pass of ~120 cases
  // takes far longer than the default timeout.
  test.setTimeout(120 * 60_000);
  test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });

  test.beforeAll(async () => {
    if (!existsSync(RESULTS_DIR)) mkdirSync(RESULTS_DIR, { recursive: true });
  });

  test.afterAll(async () => {
    if (results.length === 0) return;
    const report = {
      run: RUN_ID,
      machine: calibration,
      base_url: process.env.LUNA_MOTION_BASE_URL || "http://127.0.0.1:5199",
      raster: process.env.LUNA_MOTION_SOFTWARE === "1" ? "software (SwiftShader)" : "gpu (ANGLE)",
      cpu_throttle: CPU_THROTTLE,
      budgets: BUDGET,
      cases: results,
      summary: {
        total: results.length,
        pass: results.filter((r) => r.status === "pass").length,
        fail: results.filter((r) => r.status === "fail").length,
        skip: results.filter((r) => r.status === "skip").length,
        error: results.filter((r) => r.status === "error").length,
      },
    };
    writeFileSync(RESULTS_FILE, JSON.stringify(report, null, 2));
    writeFileSync(LATEST_FILE, JSON.stringify(report, null, 2));
    const rows = results.map((r) => {
      if (r.status === "skip") return `skip ${r.id.padEnd(52)} ${r.reason}`;
      if (r.status === "error") return `ERR  ${r.id.padEnd(52)} ${(r.failures || [])[0] || ""}`;
      return `${r.status === "pass" ? "ok  " : "FAIL"} ${r.id.padEnd(52)} p50 ${String(r.frame.p50).padStart(5)} p95 ${String(r.frame.p95).padStart(5)} max ${String(r.frame.max).padStart(5)} missed ${r.missed} | pace p95 ${String(r.pacing?.p95 ?? "—").padStart(5)} missed ${String(r.pacing_missed ?? "—").padStart(2)} | delay ${String(r.start_delay ?? "—").padStart(4)} long ${String(r.long_task.longest).padStart(5)} layout ${String(r.layout.count).padStart(3)}/${String(r.layout.ms).padStart(6)}ms an ${r.animations.length}${r.screen ? ` | screen wait ${String(r.screen.wait_ms).padStart(6)} p95 ${String(r.screen.gap_p95).padStart(5)} missed ${String(r.screen.missed).padStart(2)}` : ""}`;
    });
    console.log(`\n${rows.join("\n")}\n`);
    console.log(
      `summary: ${results.filter((r) => r.status === "pass").length}/${results.length} pass, ${results.filter((r) => r.status === "fail").length} fail, ${results.filter((r) => r.status === "skip").length} skip, ${results.filter((r) => r.status === "error").length} error`,
    );
    console.log(`machine: ${calibration.before}ms / ${calibration.after}ms (fixed loop, lower is a quieter machine)`);
    console.log(`results: ${RESULTS_FILE}`);
  });

  test("cases", async ({ page, context }) => {
    await page.goto(process.env.LUNA_MOTION_BASE_URL || "http://127.0.0.1:5199/");
    calibration.before = await machineSpeed(page);
    /** Every failing case, asserted once at the end so one failure does not
     *  hide the rest of the pass. */
    const failures = [];
    // The fake keeps its world (and accepted job ids) in sessionStorage, and
    // the runner reuses one tab, so a job started by one case leaks rows into
    // every later case. A case always opens with `?__mock=`, which creates a
    // fresh world anyway: wipe storage before the app boots on exactly those
    // navigations and leave in-case reloads alone.
    await page.addInitScript(() => {
      if (new URLSearchParams(location.search).has("__mock")) {
        try {
          sessionStorage.clear();
        } catch {
          // Storage blocked: nothing to leak.
        }
      }
    });
    const cases = (await loadCases()).filter((kase) => selected(kase.id));
    expect(cases.length, "no cases matched LUNA_MOTION_CASES").toBeGreaterThan(0);
    const cdp = await context.newCDPSession(page);
    if (CPU_THROTTLE > 1) {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_THROTTLE });
    }
    for (const kase of cases) {
      if (kase.skip) {
        results.push({ id: kase.id, group: kase.group, status: "skip", reason: kase.skip, covers: kase.covers || [] });
        continue;
      }
      let result;
      try {
        result = await test.step(kase.id, async () => {
          const runs = [];
          const times = kase.repeat || Number(process.env.LUNA_MOTION_REPEAT) || 1;
          for (let run = 0; run < times; run += 1) {
            await openCase(page, kase);
            runs.push(await measureCase(page, cdp, kase));
          }
          // Report the worst run: a stutter that happens once is still a stutter.
          const worst = runs.reduce((a, b) => (b.frame.max > a.frame.max ? b : a), runs[0]);
          worst.runs = runs.map((r) => ({ status: r.status, p95: r.frame.p95, max: r.frame.max, missed: r.missed }));
          worst.status = runs.every((r) => r.status === "pass") ? "pass" : "fail";
          worst.failures = [...new Set(runs.flatMap((r) => r.failures))];
          if (runs.length > 1) worst.repeat = runs.length;
          return worst;
        });
      } catch (error) {
        result = {
          id: kase.id,
          group: kase.group,
          scenario: kase.scenario?.id,
          covers: kase.covers || [],
          status: "error",
          failures: [String(error).split("\n")[0].slice(0, 300)],
        };
      }
      results.push(result);
      await test.info().attach(`${kase.id.replace(/[^a-z0-9-]+/gi, "_")}.json`, {
        body: JSON.stringify(result, null, 2),
        contentType: "application/json",
      });
      if (result.status === "fail" || result.status === "error") {
        await page.screenshot({ path: test.info().outputPath(`${kase.id.replace(/[^a-z0-9-]+/gi, "_")}.png`) }).catch(() => {});
        failures.push(`${kase.id}: ${(result.failures || []).join("; ")}`);
      }
    }
    // Calibrate once more at the end: a pass that drifts from 20ms to 80ms
    // mid-run has numbers that cannot be compared with each other.
    await page.goto(process.env.LUNA_MOTION_BASE_URL || "http://127.0.0.1:5199/");
    calibration.after = await machineSpeed(page);
    if (!SOFT) expect(failures).toEqual([]);
  });
});

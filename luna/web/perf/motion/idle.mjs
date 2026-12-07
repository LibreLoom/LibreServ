#!/usr/bin/env node
/**
 * Idle-animation audit.
 *
 * Loads app scenarios, lets them settle, then asks what is still animating.
 * An idle page should have nothing running: an infinite spinner, skeleton or
 * caret left on screen keeps the compositor awake (and on a box with no GPU it
 * costs real CPU). Cases in `perf/motion.spec.js` prove an animation is smooth
 * while it runs; this proves it stops.
 *
 *   node perf/motion/idle.mjs --base http://127.0.0.1:5199 \
 *     --scenario dashboard/calm --scenario photos/phone-timeline
 *
 * With no --scenario it uses a representative default list. Exits 0 always
 * (the output is the report); add --strict to exit 1 when anything runs.
 */
import { chromium } from "@playwright/test";
import { scenarioUrl } from "./measure.js";

const args = process.argv.slice(2);
const value = (flag, fallback) => {
  const at = args.indexOf(flag);
  return at === -1 ? fallback : args[at + 1];
};
const base = value("--base", "http://127.0.0.1:5199");
const strict = args.includes("--strict");
const only = args.flatMap((arg, i) => (arg === "--scenario" ? [args[i + 1]] : []));

const DEFAULT_SCENARIOS = [
  "dashboard/calm",
  "dashboard/everything-wrong",
  "files/overview",
  "files/thousands",
  "files/open-close-speed",
  "gallery/normal",
  "gallery/empty",
  "settings/appearance",
  "settings/updates-from-new-source",
  "setup/full-walkthrough",
  "notfound/signed-in",
  "auth/signed-out",
];

const scenarios = only.length > 0 ? only : DEFAULT_SCENARIOS;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on("pageerror", (error) => console.log("  page error:", String(error).slice(0, 160)));

async function inspect(id) {
  const url = new URL(scenarioUrl({ id, url: "/" }), base).href;
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelector("#root")?.children.length > 0, null, { timeout: 20_000 });
  await page.waitForTimeout(2500);
  const result = await page.evaluate(async () => {
    const frames = [];
    let last = performance.now();
    const start = last;
    await new Promise((resolve) => {
      const tick = (now) => {
        frames.push(now - last);
        last = now;
        if (now - start < 1000) requestAnimationFrame(tick);
        else resolve();
      };
      requestAnimationFrame(tick);
    });
    const intervals = frames.slice(1);
    const p95 = [...intervals].sort((a, b) => a - b)[Math.floor(intervals.length * 0.95)] || 0;
    const running = document
      .getAnimations()
      .filter((animation) => animation.playState === "running")
      .map((animation) => {
        const timing = animation.effect?.getComputedTiming?.() || {};
        const target = animation.effect?.target;
        let recipe = "";
        for (let node = target; node && node instanceof Element; node = node.parentElement) {
          const cls = typeof node.className === "string" ? node.className : "";
          const match = cls.match(/(?:^|\s)(m-[a-z][a-z0-9-]*)(?:\s|$)/);
          if (match && match[1] !== "m-auto" && match[1] !== "m-px") {
            recipe = match[1];
            break;
          }
        }
        return {
          name: animation.animationName || animation.transitionProperty || "js",
          recipe,
          iterations: timing.iterations,
          infinite: timing.iterations === Infinity,
          tag: target?.tagName?.toLowerCase() || "",
          cls: (typeof target?.className === "string" ? target.className : "").slice(0, 60),
        };
      });
    return { fps: Math.round(1000 / p95), intervals: intervals.length, p95: Math.round(p95 * 10) / 10, running };
  });
  const infinite = result.running.filter((animation) => animation.infinite);
  console.log(
    `\n${id}  ${result.intervals} frames/s=${result.fps} p95=${result.p95}ms  running=${result.running.length} infinite=${infinite.length}`,
  );
  for (const animation of result.running) {
    console.log(`  ${animation.infinite ? "INF " : "    "}${animation.name.padEnd(22)} ${(animation.recipe || "-").padEnd(16)} ${animation.tag}.${animation.cls}`);
  }
  return infinite.length;
}

let lingering = 0;
for (const id of scenarios) lingering += await inspect(id);
await browser.close();
console.log(`\n${scenarios.length} scenario(s), ${lingering} infinite animation(s) left running while idle`);
if (strict && lingering > 0) process.exit(1);

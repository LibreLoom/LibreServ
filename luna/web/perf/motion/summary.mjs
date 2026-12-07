#!/usr/bin/env node
/**
 * Turn a motion run into the report tables.
 *
 *   node perf/motion/summary.mjs ../../perf/results/web-motion-latest.json [--coverage]
 *
 * Without flags it prints the per-group roll-up and the failures. With
 * `--coverage` it also prints every animating recipe from motion.css and every
 * JS animation from coverage.json, with the passing case that proves it — the
 * "this is every animation, and here is the evidence for each" table.
 */
import fs from "node:fs";
import path from "node:path";
import { readdirSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] || path.resolve(HERE, "../../../perf/results/web-motion-latest.json");
const report = JSON.parse(fs.readFileSync(file, "utf8"));
const rows = report.cases || [];
const tick = (value) => (value === undefined ? "—" : String(value));

const groups = new Map();
for (const row of rows) {
  const key = row.group || "ungrouped";
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(row);
}

console.log(`Run ${report.run} — ${report.base_url}, ${report.raster || "raster unknown"}, CPU x${report.cpu_throttle}`);
console.log(`Budgets: frame ${report.budgets.frame_budget_ms}ms, hitch ${report.budgets.stutter_budget_ms}ms, task ${report.budgets.long_task_ms}ms\n`);
console.log("| Group | Cases | Pass | Fail | Skip | Worst frame | Worst task |");
console.log("|---|---|---|---|---|---|---|");
for (const [group, list] of [...groups.entries()].sort()) {
  const pass = list.filter((r) => r.status === "pass").length;
  const fail = list.filter((r) => r.status === "fail" || r.status === "error").length;
  const skip = list.filter((r) => r.status === "skip").length;
  const worstFrame = Math.max(0, ...list.map((r) => r.frame?.max || 0));
  const worstTask = Math.max(0, ...list.map((r) => r.long_task?.longest || 0));
  console.log(`| ${group} | ${list.length} | ${pass} | ${fail} | ${skip} | ${worstFrame}ms | ${worstTask}ms |`);
}

const failures = rows.filter((r) => r.status === "fail" || r.status === "error");
if (failures.length > 0) {
  console.log("\nFailures:\n");
  console.log("| Case | p95 | max | missed | delay | task | what |");
  console.log("|---|---|---|---|---|---|---|");
  for (const row of failures) {
    console.log(
      `| ${row.id} | ${tick(row.frame?.p95)}ms | ${tick(row.frame?.max)}ms | ${tick(row.missed)} | ${tick(row.start_delay)}ms | ${tick(row.long_task?.longest)}ms | ${(row.failures || []).join("; ")} |`,
    );
  }
}

if (process.argv.includes("--coverage")) {
  // Which passing case proves each animation.
  const cases = [];
  for (const name of readdirSync(path.join(HERE, "cases")).filter((n) => n.endsWith(".js")).sort()) {
    const module = await import(pathToFileURL(path.join(HERE, "cases", name)).href);
    for (const kase of module.default || []) cases.push(kase);
  }
  const resultById = new Map(rows.map((row) => [row.id, row]));
  const provenance = new Map();
  for (const kase of cases) {
    if (kase.skip) continue;
    const result = resultById.get(kase.id);
    const status = result?.status || "not run";
    for (const cover of kase.covers || []) {
      if (!provenance.has(cover)) provenance.set(cover, []);
      provenance.get(cover).push({ id: kase.id, status });
    }
  }
  const css = fs.readFileSync(path.resolve(HERE, "../../../../shared/ui/motion/motion.css"), "utf8");
  const markers = new Set([
    "m-state", "m-state-slow", "m-origin", "m-axis-from", "m-comet-i",
    "m-switch", "m-comet", "m-comet-center", "m-progress-bar",
  ]);
  const recipes = [...new Set([...css.matchAll(/\.(m-[a-z][a-z0-9-]*)/g)].map((m) => m[1]))]
    .filter((r) => !markers.has(r))
    .sort();
  const manifest = JSON.parse(fs.readFileSync(path.join(HERE, "coverage.json"), "utf8"));

  console.log("\nRecipe coverage:\n");
  console.log("| Recipe | Case | Status |");
  console.log("|---|---|---|");
  for (const recipe of recipes) {
    const list = provenance.get(recipe) || [];
    const passing = list.find((entry) => entry.status === "pass");
    const best = passing || list.find((entry) => entry.status !== "not run") || list[0];
    console.log(`| ${recipe} | ${best ? best.id : "—"} | ${best ? best.status : "uncovered"} |`);
  }

  console.log("\nJS animation coverage:\n");
  console.log("| Animation | File | Case | Status |");
  console.log("|---|---|---|---|");
  for (const entry of manifest.js) {
    const list = provenance.get(entry.id) || [];
    const passing = list.find((item) => item.status === "pass");
    const best = passing || list[0];
    console.log(`| ${entry.id} | ${entry.file} | ${best ? best.id : "—"} | ${best ? best.status : "uncovered"} |`);
  }
}

#!/usr/bin/env node
/**
 * Turn a motion run into the markdown table for the pass report.
 *
 *   node perf/motion/summary.mjs ../../perf/results/web-motion-latest.json
 *
 * Groups by the `group` field of each case, so the report reads in the same
 * order as the group table in README.md.
 */
import fs from "node:fs";

const file = process.argv[2] || new URL("../../../perf/results/web-motion-latest.json", import.meta.url).pathname;
const report = JSON.parse(fs.readFileSync(file, "utf8"));
const rows = report.cases || [];
const tick = (value) => (value === undefined ? "—" : String(value));

const groups = new Map();
for (const row of rows) {
  const key = row.group || "ungrouped";
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(row);
}

console.log(`Run ${report.run} — ${report.base_url}, CPU x${report.cpu_throttle}`);
console.log(`Budgets: ${JSON.stringify(report.budgets)}\n`);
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
  console.log("| Case | p95 | max | missed | task | what |");
  console.log("|---|---|---|---|---|---|");
  for (const row of failures) {
    console.log(
      `| ${row.id} | ${tick(row.frame?.p95)}ms | ${tick(row.frame?.max)}ms | ${tick(row.missed)} | ${tick(row.long_task?.longest)}ms | ${(row.failures || []).join("; ")} |`,
    );
  }
}

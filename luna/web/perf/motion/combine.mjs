// Combine the result files of a run split into parts.
//
// A full pass takes over an hour, and Playwright gives one test a 120-minute
// timeout; a loaded machine can push a single run past it. Splitting the suite
// by group prefix keeps each part inside the timeout, and this puts the parts
// back into one report — with every part's machine-speed reading kept, so the
// combined figure is only quoted when those readings were close.
//
//   node perf/motion/combine.mjs ../../perf/results/web-motion-<run>.json \
//     ../../perf/results/web-motion-<run>-part1.json \
//     ../../perf/results/web-motion-<run>-part2.json
import { readFileSync, writeFileSync } from "node:fs";

const [out, ...parts] = process.argv.slice(2);
if (!out || parts.length < 2) {
  console.error("usage: node combine.mjs <out.json> <part.json> <part.json> [...]");
  process.exit(2);
}

const reports = parts.map((file) => JSON.parse(readFileSync(file, "utf8")));
const cases = reports.flatMap((report) => report.cases || []);
const machine = reports.map((report) => ({
  run: report.run,
  before: report.machine?.before ?? null,
  after: report.machine?.after ?? null,
}));
const count = (status) => cases.filter((c) => c.status === status).length;
const first = reports[0];

const combined = {
  run: out.replace(/^.*web-motion-/, "").replace(/\.json$/, ""),
  parts: reports.map((report) => report.run),
  machine,
  base_url: first.base_url,
  raster: first.raster,
  cpu_throttle: first.cpu_throttle,
  budgets: first.budgets,
  cases,
  summary: {
    total: cases.length,
    pass: count("pass"),
    fail: count("fail"),
    skip: count("skip"),
    error: count("error"),
  },
};

writeFileSync(out, JSON.stringify(combined, null, 2));
console.log(
  `${combined.run}: ${combined.summary.pass}/${combined.summary.total} pass, `
  + `${combined.summary.fail} fail, ${combined.summary.skip} skip, ${combined.summary.error} error`,
);
console.log(`machine: ${machine.map((m) => `${m.run} ${m.before}ms/${m.after}ms`).join(", ")}`);

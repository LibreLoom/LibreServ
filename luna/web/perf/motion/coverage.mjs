#!/usr/bin/env node
/**
 * Coverage check for the animation pass.
 *
 * Reads every animating recipe from `shared/ui/motion/motion.css`, every JS
 * animation module from `coverage.json`, and every `covers` claim in
 * `perf/motion/cases/*.js`, then prints what no case has proven. Exits 1 when
 * something is uncovered, so the pass cannot shrink quietly.
 *
 * Usage: node perf/motion/coverage.mjs [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "../..");
const ROOT = path.resolve(WEB, "../..");
const MOTION_CSS = path.join(ROOT, "shared/ui/motion/motion.css");
const CASES = path.join(HERE, "cases");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(HERE, "coverage.json"), "utf8"));

/**
 * Recipes that animate but have no reachable user. Each needs a reason and a
 * report; the check stays red for anything else.
 */
const UNREACHABLE = new Map([
  [
    "m-rise",
    "dashboard greeting: auth gates the page, so the username is never late (reports/10-dashboard.md)",
  ],
]);

/** Recipes that only carry a value for another recipe, they animate nothing. */
const MARKERS = new Set([
  "m-state",
  "m-state-slow",
  "m-origin",
  "m-axis-from",
  "m-comet-i",
  // Structural classes whose child or state does the moving.
  "m-switch", // .m-switch:active .m-switch-thumb
  "m-comet", // the dots animate
  "m-comet-center", // static shadow dot
  "m-progress-bar", // will-change only; -1/-2 animate
  "m-thumb-ring", // the child arcs animate; the host fades with m-fade
]);

const css = fs.readFileSync(MOTION_CSS, "utf8");
const recipes = [...new Set([...css.matchAll(/\.(m-[a-z][a-z0-9-]*)/g)].map((m) => m[1]))]
  .filter((name) => !MARKERS.has(name))
  .sort();

const files = fs.readdirSync(CASES).filter((f) => f.endsWith(".js")).sort();
const claimedRecipes = new Set();
const claimedModules = new Set();
const caseIds = new Set();
const skipped = [];

for (const file of files) {
  const module = await import(pathToFileURL(path.join(CASES, file)).href);
  for (const kase of module.default || []) {
    caseIds.add(kase.id);
    // A skipped case proves nothing; its claims do not count toward coverage.
    if (kase.skip) {
      skipped.push(`${kase.id}: ${kase.skip}`);
      continue;
    }
    for (const cover of kase.covers || []) {
      if (cover.startsWith("m-")) claimedRecipes.add(cover);
      else claimedModules.add(cover);
    }
  }
}

const unclaimed = recipes.filter((recipe) => !claimedRecipes.has(recipe));
const missingRecipes = unclaimed.filter((recipe) => !UNREACHABLE.has(recipe));
const unreachableRecipes = unclaimed
  .filter((recipe) => UNREACHABLE.has(recipe))
  .map((recipe) => `${recipe}: ${UNREACHABLE.get(recipe)}`);
const missingModules = (MANIFEST.js || []).filter((entry) => !claimedModules.has(entry.id));
const unknownRecipes = [...claimedRecipes].filter((recipe) => !recipes.includes(recipe)).sort();
const unknownModules = [...claimedModules].filter(
  (id) => !(MANIFEST.js || []).some((entry) => entry.id === id),
);

const report = {
  recipes: recipes.length,
  claimed_recipes: recipes.length - missingRecipes.length,
  missing_recipes: missingRecipes,
  unreachable_recipes: unreachableRecipes,
  modules: (MANIFEST.js || []).length,
  claimed_modules: (MANIFEST.js || []).length - missingModules.length,
  missing_modules: missingModules.map((entry) => `${entry.id} (${entry.file})`),
  unknown_recipes: unknownRecipes,
  unknown_modules: unknownModules,
  cases: caseIds.size,
  skipped,
};

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`recipes   ${report.claimed_recipes}/${report.recipes}`);
  console.log(`js        ${report.claimed_modules}/${report.modules}`);
  console.log(`cases     ${report.cases}`);
  if (missingRecipes.length) console.log(`\nuncovered recipes:\n  ${missingRecipes.join("\n  ")}`);
  if (unreachableRecipes.length) console.log(`\nunreachable recipes (documented):\n  ${unreachableRecipes.join("\n  ")}`);
  if (missingModules.length) {
    console.log(`\nuncovered js animations:\n  ${missingModules.map((e) => `${e.id} (${e.file})`).join("\n  ")}`);
  }
  if (unknownRecipes.length) console.log(`\nunknown recipe in covers:\n  ${unknownRecipes.join("\n  ")}`);
  if (unknownModules.length) console.log(`\nunknown js id in covers:\n  ${unknownModules.join("\n  ")}`);
  if (skipped.length) console.log(`\nskipped cases (not counted as coverage):\n  ${skipped.join("\n  ")}`);
}

if (missingRecipes.length || missingModules.length || unknownRecipes.length || unknownModules.length) {
  process.exit(1);
}
console.log("\ncoverage: complete");

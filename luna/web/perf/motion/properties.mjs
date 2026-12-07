#!/usr/bin/env node
/**
 * What each motion recipe animates, and whether that is compositor work.
 *
 * A transform/opacity animation keeps running on the compositor while the main
 * thread is busy; a recipe that animates width, height, grid rows, margin or
 * max-height re-lays out every frame and is the one a busy main thread can
 * visibly stutter. This prints the split, straight from motion.css, so the pass
 * report can name the recipes that carry that risk instead of implying all of
 * them do.
 *
 * Usage: node perf/motion/properties.mjs [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CSS = path.resolve(HERE, "../../../../shared/ui/motion/motion.css");
const css = fs.readFileSync(CSS, "utf8");

const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
  selector: match[1].replace(/\/\*[\s\S]*?\*\//g, "").trim(),
  body: match[2],
}));
const keyframes = new Map(
  [...css.matchAll(/@keyframes\s+([a-z0-9-]+)\s*\{([\s\S]*?)\n\}/g)].map((match) => [
    match[1],
    [...new Set([...match[2].matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]))].filter(
      (prop) => !["offset", "animation-timing-function"].includes(prop),
    ),
  ]),
);

const COMPOSITED = new Set(["transform", "translate", "scale", "rotate", "opacity", "visibility"]);
const LAYOUT = new Set([
  "width", "height", "min-height", "max-height", "max-width", "min-width",
  "grid-template-rows", "grid-template-columns", "margin", "margin-top",
  "margin-bottom", "margin-left", "margin-right", "padding", "bottom", "top",
  "left", "right", "flex-grow", "flex-basis", "font-size", "border-width",
]);
const recipes = [...new Set([...css.matchAll(/\.(m-[a-z][a-z0-9-]*)/g)].map((m) => m[1]))].sort();

const rows = [];
for (const recipe of recipes) {
  const own = rules.filter((rule) => new RegExp(`\\.${recipe}(?![-a-z0-9])`).test(rule.selector));
  const properties = new Set();
  for (const rule of own) {
    for (const match of rule.body.matchAll(/\btransition(?:-property)?\s*:\s*([^;]+)/g)) {
      for (const part of match[1].split(",")) {
        const property = part.trim().split(/\s+/)[0];
        if (property && property !== "none") properties.add(property);
      }
    }
    for (const match of rule.body.matchAll(/\banimation\s*:\s*([^;]+)/g)) {
      const name = match[1].trim().split(/\s+/)[0];
      for (const property of keyframes.get(name) || []) properties.add(property);
    }
  }
  if (properties.size === 0) continue;
  const layout = [...properties].filter((property) => LAYOUT.has(property));
  const paint = [...properties].filter(
    (property) => !COMPOSITED.has(property) && !LAYOUT.has(property) && !property.startsWith("--"),
  );
  rows.push({ recipe, properties: [...properties], layout, paint });
}

const layout = rows.filter((row) => row.layout.length > 0);
const paint = rows.filter((row) => row.layout.length === 0 && row.paint.length > 0);
if (process.argv.includes("--json")) {
  console.log(
    JSON.stringify({ recipes: rows.length, layout: layout.length, paint: paint.length, rows }, null, 2),
  );
} else {
  console.log(`${rows.length} animating recipes: ${layout.length} layout, ${paint.length} paint, ${rows.length - layout.length - paint.length} compositor-only.\n`);
  for (const row of layout) {
    console.log(`  LAYOUT ${row.recipe.padEnd(20)} ${row.layout.join(", ")}`);
  }
  for (const row of paint) {
    console.log(`  PAINT  ${row.recipe.padEnd(20)} ${row.paint.join(", ")}`);
  }
}

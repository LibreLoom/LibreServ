#!/usr/bin/env node
/**
 * Motion scan.
 *
 * The M3 Expressive motion system lives in `shared/ui/motion/motion.css`. A surface asks
 * for a recipe there (`m-dialog`, `m-press`, `m-expand`, ...); it never writes
 * a keyframe, a raw duration or a Tailwind transition utility of its own.
 *
 * This scan rejects the old vocabulary so it cannot creep back:
 *   - motion-safe: / motion-reduce: variants
 *   - transition-*, duration-*, ease-out/in/in-out, delay-*
 *   - animate-in/out/pulse/spin/ping/bounce, pop-in/out, slide/zoom enter
 *   - will-change-* (a held layer; use a recipe)
 *   - raw `transition:` / `animation:` / `@keyframes` CSS outside the module
 *   - a `prefers-reduced-motion` block outside the module
 *
 * A justified exception carries `// motion-scan: ignore-line -- reason` or
 * `// motion-scan: ignore-next-line -- reason` (CSS: a normal comment). A
 * whole file can start with `// motion-scan: ignore-file -- reason`; tests are
 * skipped.
 *
 * Usage: node scan-motion.js <dir> [<dir>...]
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.cwd());
const MOTION_FILE = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../motion/motion.css",
);

const IGNORE = /motion-scan:\s*(ignore-next-line|ignore-line|ignore-file)/;

// Recipes defined by the motion module. A class that looks like a recipe but
// is not defined here is a typo or a one-off; both are rejected.
const MOTION_SOURCE = fs.readFileSync(MOTION_FILE, "utf8");
const RECIPES = new Set(
  [...MOTION_SOURCE.matchAll(/\.(m-[a-z][a-z0-9-]*)/g)].map((match) => match[1]),
);
const TAILWIND_MARGIN = new Set(["m-auto", "m-px"]);

// The contract itself, checked in the same pass so a future edit cannot make
// hover animate again or let the page switch drift off the switch spring.
const CONTRACT = [
  ["--m3-spring-spatial-fast", /--m3-spring-spatial-fast:\s*cubic-bezier\(0\.42, 1\.67, 0\.21, 0\.9\);/, "the Expressive fast spatial spring"],
  ["--m3-spring-effects-fast", /--m3-spring-effects-fast:\s*cubic-bezier\(0\.31, 0\.94, 0\.34, 1\);/, "the Expressive fast effects spring"],
  ["--m3-duration-spatial-fast", /--m3-duration-spatial-fast:\s*350ms;/, "the fast spatial settle duration"],
  ["--m3-duration-spatial-default", /--m3-duration-spatial-default:\s*500ms;/, "the default spatial settle duration"],
  ["--m3-duration-effects-fast", /--m3-duration-effects-fast:\s*150ms;/, "the fast effects settle duration"],
  ["--m3-duration-effects-default", /--m3-duration-effects-default:\s*200ms;/, "the default effects settle duration"],
  ["--m3-duration-switch", /--m3-duration-switch:\s*var\(--m3-duration-spatial-fast\);/, "the switch and the page it moves share fast spatial"],
  ["--m3-duration-swap", /--m3-duration-swap:\s*var\(--m3-duration-spatial-fast\);/, "status word swaps share fast spatial"],
  [".m-state transition-none", /\.m-state,[\s\S]{0,120}?transition:\s*none;/, "hover and state colour changes must be instant"],
  [".m-press scale-only", /\.m-press\s*{\s*transition:\s*scale\s/, "press may only animate scale"],
  ["press + late composition", /:is\(\.m-press[^)]*\):is\(\.m-late[^)]*\)[\s\S]{0,240}?transition:\s*scale/, "a control that arrives late must keep its press spring"],
];
const CLASS_TOKEN = /(?:[a-z0-9-]+:)*[a-z0-9[\]().,#%_/-]+/gi;

const BANNED_CLASS_PREFIXES = [
  "motion-safe:",
  "motion-reduce:",
  "animate-in",
  "animate-out",
  "animate-pulse",
  "animate-spin",
  "animate-ping",
  "animate-bounce",
  "pop-in",
  "pop-out",
  "modal-pop-in",
  "slide-in-",
  "slide-out-",
  "zoom-in-",
  "zoom-out-",
  "will-change",
];

const BANNED_EXACT = new Set(["transition-all"]);
const BANNED_PREFIXES = [
  "transition-",
  "duration-",
  "ease-",
  "delay-",
];
const BANNED_EASE = new Set(["ease-out", "ease-in", "ease-in-out"]);

/** @param {string} token */
function bannedClassToken(token) {
  const bare = token.split(":").pop() || token;
  if (BANNED_EXACT.has(token) || BANNED_EXACT.has(bare)) return true;
  if (BANNED_EASE.has(bare)) return true;
  for (const prefix of BANNED_CLASS_PREFIXES) {
    if (token.startsWith(prefix) || bare.startsWith(prefix)) return true;
  }
  for (const prefix of BANNED_PREFIXES) {
    if (bare.startsWith(prefix)) return true;
  }
  return false;
}

/** @param {string} line */
function commented(line) {
  const trimmed = line.trim();
  return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
}

/** @param {string} file */
function isTest(file) {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

/** @param {string} file */
function isFake(file) {
  return file.includes(`${path.sep}dev${path.sep}fake${path.sep}`);
}

/** @param {string} file */
function isMotionModule(file) {
  return path.resolve(file) === MOTION_FILE;
}

/** @param {string} file */
function collect(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collect(full, out);
    else if (/\.(jsx?|css|html)$/.test(entry.name)) out.push(full);
  }
}

const files = [];
for (const arg of process.argv.slice(2)) {
  const dir = path.resolve(ROOT, arg);
  if (!fs.existsSync(dir)) {
    console.error(`motion-scan: no such path: ${arg}`);
    process.exit(2);
  }
  collect(dir, files);
}

let errors = 0;
for (const file of files) {
  if (isTest(file) || isFake(file)) continue;
  const rel = path.relative(ROOT, file);
  const source = fs.readFileSync(file, "utf8");
  if (IGNORE.test(source.split("\n")[0] || "")) continue;
  const lines = source.split("\n");
  const motionImport = source.includes('from "motion/react"');
  let ignoreNext = false;

  const nearby = (index, count) => lines.slice(index, index + count).join("\n");

  lines.forEach((line, index) => {
    const here = `${rel}:${index + 1}`;
    if (ignoreNext) {
      ignoreNext = false;
      return;
    }
    if (IGNORE.test(line)) {
      if (/ignore-next-line/.test(line)) ignoreNext = true;
      return;
    }
    if (commented(line) || !line.trim()) return;

    const isCss = file.endsWith(".css");
    const isHtml = file.endsWith(".html");
    const motionModule = isMotionModule(file);
    const usesToken = line.includes("var(--m3-");
    const tokenNearby = nearby(index, isCss ? 7 : 3).includes("var(--m3-");

    if (isCss && !motionModule && !usesToken) {
      if (/@keyframes\b/.test(line)) {
        console.error(`${here}: keyframes live in shared/ui/motion/motion.css`);
        errors += 1;
        return;
      }
      if (/\banimation(?:-name|-duration|-timing-function)?\s*:/.test(line)) {
        console.error(`${here}: a raw animation; use an m-* recipe`);
        errors += 1;
        return;
      }
      if (/\btransition(?:-property|-duration|-timing-function)?\s*:\s*none\b/.test(line)) {
        return;
      }
      if (/\btransition(?:-property|-duration|-timing-function)?\s*:/.test(line) && !usesToken && !tokenNearby) {
        console.error(`${here}: a raw transition; use an m-* recipe or an --m3-* token`);
        errors += 1;
        return;
      }
      if (/@media[^{]*prefers-reduced-motion/.test(line)) {
        console.error(`${here}: reduced motion is owned by motion.css`);
        errors += 1;
        return;
      }
    }

    if (isHtml && /data-motion\s*=\s*["']off["']/.test(line)) {
      console.error(`${here}: the still-pass switch is gone; remove data-motion="off"`);
      errors += 1;
      return;
    }

    if (!isCss) {
      if (/\bwill-change\b/.test(line)) {
        console.error(`${here}: will-change belongs to a recipe, not a component`);
        errors += 1;
        return;
      }
      const inlineTiming = /\b(?:transitionDuration|animationDuration)\s*:/.test(line)
        || (!motionImport
          && /\b(?:transition|animation)\s*:/.test(line)
          && !usesToken
          && !tokenNearby);
      if (inlineTiming) {
        console.error(`${here}: an inline transition/animation; use an m-* recipe`);
        errors += 1;
        return;
      }
      const classLike = line.match(/className|class=|\bcn\(|`[^`]*`|"[^"]*"|'[^']*'/);
      if (classLike) {
        const tokens = line.match(CLASS_TOKEN) || [];
        const bad = tokens.find((token) => bannedClassToken(token));
        if (bad) {
          console.error(`${here}: legacy motion token "${bad}"; use the M3 recipes`);
          errors += 1;
        }
        const unknown = tokens.find((token) => {
          const bare = token.split(":").pop() || "";
          return /^m-[a-z][a-z0-9-]*$/.test(bare)
            && !TAILWIND_MARGIN.has(bare)
            && !RECIPES.has(bare);
        });
        if (unknown) {
          console.error(`${here}: unknown motion recipe "${unknown}"; add it to motion.css or fix the typo`);
          errors += 1;
        }
      }
    }
  });
}

for (const [name, pattern, why] of CONTRACT) {
  if (!pattern.test(MOTION_SOURCE)) {
    console.error(`motion.css: lost ${name}; ${why}`);
    errors += 1;
  }
}

if (errors) {
  console.error(`\nmotion-scan: ${errors} problem(s).`);
  process.exit(1);
}
console.log(`motion-scan: clean (${files.length} files)`);

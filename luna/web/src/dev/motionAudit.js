/**
 * Dev-only motion audit.
 *
 * Open a page with `?__motionAudit` to watch surface-sized elements appear or
 * disappear without a motion recipe. It starts after the first paint, so
 * first-paint content is not reported. The report is in
 * `window.__motionAudit.report()` and is also logged to the console.
 *
 * A "surface" is a block-level element at least 64px tall or 3% of the
 * viewport, with child elements. Text, icons, inputs and inline spans are
 * ignored: their text cannot move, and the contract allows an instant text
 * swap inside a stable box.
 */

const RECIPE =
  /(^|\s)m-(late|late-down|expand|expand-margin|slide|resize-x|resize-y|layer|panel-in|handoff|swap-in|swap-out|dialog|scrim|sheet|menu|tooltip|toast|toast-row|fade|rise|collapse-x|position-y|flex-resize|clamp|clamp-fade|morph|check|tick|dot|progress|skeleton|page-enter|axis-x)\b/;

const BLOCK = new Set([
  "DIV", "SECTION", "ARTICLE", "ASIDE", "HEADER", "FOOTER", "NAV",
  "UL", "OL", "LI", "FORM", "TABLE", "MAIN",
]);

const IGNORE = [
  "script", "style", "link", "meta", "template", "noscript",
  ".sr-only", "[aria-hidden='true']", "[data-motion-audit-ignore]",
  "[hidden]", "[inert]",
  // The theme fade's full-viewport veil (ThemeContext): it is the animation.
  "[data-theme-veil]",
].join(",");

const START_DELAY_MS = 900;
const MAX_REPORTED = 80;

const recipes = new WeakMap();
const rects = new WeakMap();
/** @type {{ kind: string, tag: string, cls: string, text: string, w: number, h: number }[]} */
const violations = [];

function visible(rect) {
  return rect.width > 0 && rect.height > 0;
}

function bigEnough(rect) {
  return rect.height >= 64 || rect.width * rect.height >= innerWidth * innerHeight * 0.03;
}

function surfaceElement(el) {
  if (!(el instanceof HTMLElement)) return false;
  if (!BLOCK.has(el.tagName)) return false;
  if (el.matches(IGNORE) || el.closest(IGNORE)) return false;
  if (!el.firstElementChild) return false;
  return bigEnough(el.getBoundingClientRect());
}

/** A busy placeholder may disappear the moment its content is ready. */
function busy(el) {
  if (el.closest('[role="status"], [aria-busy="true"]')) return true;
  const text = (el.textContent || "").replace(/\s+/g, " ").trim();
  return text.length < 48
    && /^(loading|opening|searching|checking|preparing|saving|connecting|indexing|finding)\b/i.test(text);
}

function hasRecipe(el) {
  let node = el;
  for (let i = 0; i < 5 && node; i++, node = node.parentElement) {
    if (recipes.has(node)) return recipes.get(node);
    if (RECIPE.test(node.className || "")) {
      recipes.set(node, true);
      return true;
    }
  }
  return false;
}

function label(el) {
  const text = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
  return {
    tag: el.tagName.toLowerCase(),
    cls: typeof el.className === "string" ? el.className.slice(0, 120) : "",
    text,
  };
}

function report(kind, el) {
  if (violations.length >= MAX_REPORTED) return;
  const rect = rects.get(el) || el.getBoundingClientRect();
  if (!visible(rect) || !bigEnough(rect)) return;
  // SlidePages cells and file-op rows are animated by Motion in JS.
  if (el.closest("[data-slide-page], [data-slot^='file-op']")) return;
  if (busy(el) || hasRecipe(el)) return;
  const { tag, cls, text } = label(el);
  violations.push({ kind, tag, cls, text, w: Math.round(rect.width), h: Math.round(rect.height) });
}

function remember(el) {
  if (el instanceof HTMLElement) rects.set(el, el.getBoundingClientRect());
}

function walk(root) {
  for (const el of root.querySelectorAll("*")) remember(el);
}

function checkAdded(el) {
  if (!(el instanceof HTMLElement)) return;
  // Let the browser resolve the first style and start any transition.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!el.isConnected || !surfaceElement(el)) return;
    if (el.getAnimations({ subtree: true }).length > 0) return;
    report("appear", el);
  }));
}

function checkRemoved(el) {
  if (!(el instanceof HTMLElement)) return;
  if (el.dataset.state === "closed") return;
  report("disappear", el);
}

/** @param {HTMLElement} el */
function start(el) {
  el.setAttribute("data-motion-audit", "on");
  walk(el);
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof HTMLElement) {
          remember(node);
          checkAdded(node);
        }
      }
      for (const node of record.removedNodes) {
        if (node instanceof HTMLElement) checkRemoved(node);
      }
    }
  });
  observer.observe(el, { childList: true, subtree: true });

  const reportAll = () => {
    const rows = violations.slice();
    if (rows.length === 0) {
      console.info("[motion-audit] no unanimated surface changes found");
    } else {
      console.group(`[motion-audit] ${rows.length} unanimated surface change(s)`);
      for (const row of rows) console.warn(row.kind, row);
      console.groupEnd();
    }
    return rows;
  };

  // Keep the latest report available while the page is used.
  Object.defineProperty(window, "__motionAudit", {
    configurable: true,
    value: {
      report: reportAll,
      clear: () => { violations.length = 0; },
    },
  });
  window.addEventListener("pagehide", reportAll, { once: true });
}

export function installMotionAudit() {
  if (typeof window === "undefined" || !import.meta.env.DEV) return;
  const run = () => {
    if (document.getElementById("root")) start(document.getElementById("root"));
    else setTimeout(run, 50);
  };
  if (document.readyState === "complete") setTimeout(run, START_DELAY_MS);
  else window.addEventListener("load", () => setTimeout(run, START_DELAY_MS), { once: true });
}

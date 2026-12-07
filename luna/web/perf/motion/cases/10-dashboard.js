// Group 10 — Dashboard.
//
// Surfaces: `pages/DashboardPage.jsx` (the greeting name's `m-rise`, the late
// content gate), `components/dashboard/NeedsYou.jsx` (the folded rows,
// `m-expand`), `components/dashboard/DevicesCard.jsx` (the dismiss fold,
// `m-expand-margin`), `components/common/SystemHealthPill.jsx` (its portal
// menu, `m-menu` + `m-chevron`) and `components/common/CheckStatusIcon.jsx`
// (`m-spin` on a pending check).
//
// Every case picks the expensive state: the dashboard with every problem at
// once (eight Needs you rows, three drives), the twelve-item Recents list
// behind a slow first read, and the longest health-check menu (three issues).
// The cheap opening (scroll into view, open the menu, set the fake's latency)
// lives in `setup`; each case then has one measured interaction.
//
// No case here proves the update pill "spinning during an apply": that state
// does not exist (see `reports/10-dashboard.md`). `m-spin` is proven where the
// group's own component uses it, the pending check disc.

import { expect } from "@playwright/test";

const DASHBOARD_ALL = { id: "dashboard/everything-wrong", url: "/" };
const DASHBOARD_CHECKS = { id: "dashboard/system-check-failed", url: "/" };
/** The long Recents list; the case starts on Files and navigates in. */
const DASHBOARD_RECENTS = { id: "dashboard/recents-many", url: "/files" };
const SETUP_PREFLIGHT = { id: "setup/preflight-slow", url: "/setup" };

/** The runner sets the viewport once per file; hand it back after the edge case. */
const WIDE = { width: 1280, height: 800 };
/** The health pill is in the header's right slot, which only splits on a phone. */
const PHONE = { width: 390, height: 844 };

/** The dashboard's folded-row toggle (its label changes, the element does not). */
const NEEDS_YOU_TOGGLE = 'section[aria-label="Needs you"] button[aria-controls]';
/** The "Luna apps" card's only button: "Not now". */
const DEVICES_DISMISS = 'section[aria-label="Luna apps"] button';
/** The desktop navbar's Home link (the mobile sheet has a hidden copy first in its dialog). */
const HOME_LINK = 'nav[aria-label="Primary"] a[href="/"]';

/**
 * The header renders a hidden measuring copy of its right-hand content, so the
 * same pill exists twice. Take the real one (not inside `header-card-probe`)
 * and keep the locator: choosing it inside `trigger` would put round-trips in
 * the measured window.
 *
 * @param {import("@playwright/test").Page} page
 */
async function visibleHealthPill(page) {
  const buttons = page.locator('[data-slot="system-health-pill"] button');
  const count = await buttons.count();
  for (let i = 0; i < count; i += 1) {
    const hiddenCopy = await buttons
      .nth(i)
      .evaluate((el) => Boolean(el.closest('[data-slot="header-card-probe"]')));
    if (!hiddenCopy) return buttons.nth(i);
  }
  return buttons.last();
}

/** Resolved once per case in `setup`, used by `trigger`. */
let healthPill = null;

/**
 * Scroll the window so the element's top sits at `top`, before the measured
 * window: a case that measures the fold must not measure a scroll.
 *
 * @param {import("@playwright/test").Page} page
 * @param {import("@playwright/test").Locator} target
 * @param {number} [top]
 */
async function scrollTo(page, target, top = 260) {
  const box = await target.boundingBox();
  if (!box) throw new Error("target has no box to scroll to");
  const current = await page.evaluate(() => window.scrollY);
  await page.evaluate((y) => window.scrollTo(0, Math.max(0, y)), box.y + current - top);
  await page.waitForTimeout(180);
}

/** Everything-wrong/settled: the page's late content and the app card have landed. */
const SETTLED = 1800;

/** @type {import("../measure.js").MotionCase[]} */
export default [
  // ── m-expand: the folded "Needs you" rows, on a long scrolled page ────────
  {
    // Eight rows, five visible. The reveal unfolds three grid rows at once
    // (each a 76-89px panel) and pushes every section below the card down by
    // their height. The fold costs ~33 layouts over the 300ms resize at 0.4ms
    // each; on the GPU raster the frames hold 16.7ms (see the report). The page
    // is scrolled first: that is where this fold is met.
    id: "dashboard/needs-you-expand",
    group: "dashboard",
    covers: ["m-expand"],
    scenario: DASHBOARD_ALL,
    settle: SETTLED,
    ms: 800,
    async setup(page) {
      await page.setViewportSize(WIDE);
      const more = page.locator(NEEDS_YOU_TOGGLE).first();
      await more.waitFor({ state: "visible" });
      await scrollTo(page, more);
    },
    async trigger(page) {
      await page.locator(NEEDS_YOU_TOGGLE).first().dispatchEvent("click");
    },
  },
  {
    // The same fold closing: three rows (the card was ~560px, the list ~300px)
    // collapse while the sections below climb back up.
    id: "dashboard/needs-you-collapse",
    group: "dashboard",
    covers: ["m-expand"],
    scenario: DASHBOARD_ALL,
    settle: SETTLED,
    ms: 800,
    async setup(page) {
      await page.setViewportSize(WIDE);
      const more = page.locator(NEEDS_YOU_TOGGLE).first();
      await more.waitFor({ state: "visible" });
      await more.dispatchEvent("click");
      await page.waitForTimeout(600);
      await scrollTo(page, page.locator(NEEDS_YOU_TOGGLE).first());
    },
    async trigger(page) {
      await page.locator(NEEDS_YOU_TOGGLE).first().dispatchEvent("click");
    },
  },

  // ── m-expand-margin: the "Luna apps" card folding away ────────────────────
  {
    // The card is 293px tall on a page that already scrolls 2333px. "Not now"
    // folds its grid row to 0fr, closes the 2rem gap with it, then unmounts at
    // 300ms. Everything below (backups, Recents/Drives) rises by the same
    // amount on every frame.
    id: "dashboard/devices-dismiss",
    group: "dashboard",
    covers: ["m-expand-margin"],
    scenario: DASHBOARD_ALL,
    settle: 2000,
    ms: 700,
    async setup(page) {
      await page.setViewportSize(WIDE);
      // "Not now" is remembered in local storage, so the second repeat of this
      // case would open on a dashboard where the card is already gone. Forget
      // it and reload, so every run starts with the card on screen.
      await page.evaluate(() => {
        try {
          localStorage.removeItem("luna-devices-card-dismissed");
        } catch {
          // Storage blocked: the card never went away to begin with.
        }
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      const notNow = page.locator(DEVICES_DISMISS).first();
      await notNow.waitFor({ state: "visible" });
      // The card unfolds from zero height on arrival; measure only the fold.
      await page.waitForTimeout(700);
      await scrollTo(page, notNow);
    },
    async trigger(page) {
      await page.locator(DEVICES_DISMISS).first().dispatchEvent("click");
    },
  },

  // ── m-menu + m-chevron: the health pill's portal menu ─────────────────────
  {
    // Three failed/warned checks: the menu is 289px tall with three icon rows
    // and the Settings link, and it straddles the card below the header.
    id: "dashboard/health-menu-open",
    group: "dashboard",
    covers: ["m-menu", "m-chevron"],
    scenario: DASHBOARD_CHECKS,
    settle: 2000,
    ms: 600,
    async setup(page) {
      await page.setViewportSize(WIDE);
      healthPill = await visibleHealthPill(page);
      await healthPill.waitFor({ state: "visible" });
    },
    async trigger() {
      await healthPill.dispatchEvent("click");
    },
  },
  {
    // The exit: m3-menu-out (150ms) while the chevron rolls back and the menu
    // keeps its data-state="closed" until the timer unmounts it.
    id: "dashboard/health-menu-close",
    group: "dashboard",
    covers: ["m-menu", "m-chevron"],
    scenario: DASHBOARD_CHECKS,
    settle: 2000,
    ms: 500,
    async setup(page) {
      await page.setViewportSize(WIDE);
      healthPill = await visibleHealthPill(page);
      await healthPill.dispatchEvent("click");
      await page.waitForTimeout(400);
    },
    async trigger() {
      await healthPill.dispatchEvent("click");
    },
  },
  {
    // A phone: the header splits, the pill sits mid-page, and a 320px menu
    // cannot fit under it — `updatePosition` pins it 8px from the left edge.
    // The menu must still open cleanly and stay fully on screen.
    id: "dashboard/health-menu-edge",
    group: "dashboard",
    covers: ["m-menu", "m-chevron"],
    scenario: DASHBOARD_CHECKS,
    settle: 2000,
    ms: 600,
    async setup(page) {
      await page.setViewportSize(PHONE);
      // The header re-measures and splits after the resize; poll for that
      // commit so the pill is located where it really sits on a phone. Polling
      // with evaluate (not waitForFunction) keeps this working when the page's
      // own rAF loop is starved by the machine.
      for (let i = 0; i < 80; i += 1) {
        const split = await page.evaluate(() => {
          const pill = [...document.querySelectorAll('[data-slot="system-health-pill"] button')]
            .find((el) => !el.closest('[data-slot="header-card-probe"]'));
          if (!pill) return false;
          const box = pill.getBoundingClientRect();
          return box.left >= 0 && box.right <= window.innerWidth && box.top > 100;
        });
        if (split) break;
        await page.waitForTimeout(100);
      }
      healthPill = await visibleHealthPill(page);
      await healthPill.waitFor({ state: "visible" });
      const box = await healthPill.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
    },
    async trigger() {
      await healthPill.dispatchEvent("click");
    },
  },

  {
    // A phone held in one hand, 560px tall: the pill sits mid-page and the
    // 320px menu has no room below it. It must flip above the pill (origin at
    // the trigger's own edge) instead of running off the bottom of the screen.
    id: "dashboard/health-menu-flip",
    group: "dashboard",
    covers: ["m-menu", "m-chevron"],
    scenario: DASHBOARD_CHECKS,
    settle: 2000,
    ms: 600,
    async setup(page) {
      // Short enough that the 320px menu cannot fit below the pill.
      await page.setViewportSize({ width: 390, height: 420 });
      // The header re-measures and splits after the resize; wait for the pill's
      // phone position before deciding whether the menu has room below it.
      // Polled with evaluate, so a starved rAF loop cannot stall it.
      let room = Infinity;
      for (let i = 0; i < 80; i += 1) {
        room = await page.evaluate(() => {
          const pill = [...document.querySelectorAll('[data-slot="system-health-pill"] button')]
            .find((el) => !el.closest('[data-slot="header-card-probe"]'));
          return pill ? window.innerHeight - pill.getBoundingClientRect().bottom : Infinity;
        });
        if (room < 289) break;
        await page.waitForTimeout(100);
      }
      expect(room, "no room below the pill").toBeLessThan(289);
      healthPill = await visibleHealthPill(page);
      await healthPill.waitFor({ state: "visible" });
    },
    async trigger(page) {
      const pillBox = await healthPill.boundingBox();
      await healthPill.dispatchEvent("click");
      await page.waitForSelector('[data-slot="system-health-dropdown"]');
      const placed = await page.locator('[data-slot="system-health-dropdown"]').last().evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return {
          origin: el.style.getPropertyValue("--m-origin").trim(),
          top: rect.top,
          bottom: rect.bottom,
          viewport: window.innerHeight,
        };
      });
      expect(placed.origin, "origin flips to the trigger's bottom edge").toBe("bottom center");
      expect(placed.top, "menu stays on screen").toBeGreaterThanOrEqual(0);
      expect(placed.bottom, "menu is drawn above the trigger").toBeLessThanOrEqual(pillBox.y);
      expect(placed.bottom, "menu fits the viewport").toBeLessThanOrEqual(placed.viewport);
    },
  },

  // ── m-late: the dashboard arriving behind a slow first read ───────────────
  {
    // Files -> Dashboard on a Luna that answers in 900ms. The page shell paints
    // at once (header, pills); the sections wait for drives, recents and the
    // checks, then arrive together as late content: 12 Recents rows, the Luna
    // apps card, the drives column. This is the commit that mounts the whole
    // page body, and the one that must not block its own fade.
    id: "dashboard/late-content",
    group: "dashboard",
    covers: ["m-late"],
    scenario: DASHBOARD_RECENTS,
    settle: 1800,
    ms: 2400,
    async setup(page) {
      await page.setViewportSize(WIDE);
      // The dashboard's "Luna apps" card is the most expensive thing on the
      // page below the fold, and it is remembered as dismissed per browser:
      // a run after the dismiss case would reveal a smaller page. Keep the
      // scenario this case is about.
      await page.evaluate(() => {
        try {
          localStorage.removeItem("luna-devices-card-dismissed");
        } catch {
          // Storage blocked: nothing was dismissed.
        }
      });
      await page.evaluate(() => /** @type {any} */ (window).__lunaFake.setLatency(900));
    },
    async trigger(page) {
      await page.locator(HOME_LINK).first().dispatchEvent("click");
    },
  },

  // ── m-spin: a pending check disc ──────────────────────────────────────────
  {
    // Six pending discs (the verdict disc and five area chips) spin while the
    // system check is in flight. The fake holds the preflight answer for 8s, so
    // the whole window is the steady spin. The animation is already running
    // when the window opens; `trigger` only marks the start. Not a dashboard
    // surface, but this group owns the icon that carries the recipe.
    id: "dashboard/check-spin",
    group: "dashboard",
    covers: ["m-spin"],
    scenario: SETUP_PREFLIGHT,
    ready: '[data-slot="setup-page"]',
    settle: 900,
    ms: 700,
    async setup(page) {
      await page.setViewportSize(WIDE);
      await page.waitForFunction(
        () => document.querySelectorAll(".m-spin").length >= 2,
        null,
        { timeout: 20_000 },
      );
    },
    async trigger(page) {
      await page.waitForTimeout(1);
    },
  },

  // ── m-rise: the greeting name — not reachable ─────────────────────────────
  {
    // `showUsername` is `user?.username`, and RequireAuth renders nothing until
    // /auth/me has answered, so the name is already there when DashboardPage
    // first mounts: the span renders with `opacity-100 translate-y-0` and the
    // transition never runs. A browser trace of dashboard/calm (3s) records no
    // transitionrun or transitionend on it and `getAnimations()` is empty. It
    // is first-paint content, so it should stay still; the recipe is dead here
    // rather than skipped for cost. See the report.
    id: "dashboard/greeting-rise",
    group: "dashboard",
    covers: ["m-rise"],
    scenario: DASHBOARD_ALL,
    skip: "the greeting name is resolved before the page mounts (RequireAuth gates on /auth/me), so m-rise never runs; no interaction can reach it",
  },
];

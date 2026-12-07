// Group 09 — Typing, counters, search, FLIP lists.
//
// The main subject is `shared/ui/motion/useFlip.js`: the hook every reordering
// list runs (Table, SettingsSidebar, SettingsSearch, CloudBackupCategory,
// ConversationList, the Photos album grid). A reorder is measured where the
// list is long and the change is big:
//
//   - the settings search results (a scored list, up to 30 cards) narrowed and
//     widened between two queries that share most of their hits;
//   - the Shared page's Table (25 rows) filtered down and back;
//   - the Photos album grid (4 albums — small; kept as the small-list proof).
//
// Two more behaviours: RollingNumber's digit columns driven by fast successive
// updates (several transitions inside one 240ms animation), and the typewriter
// caret (`m-caret`). Typewriter itself has no product surface in Luna, so the
// caret case mounts the exact markup the component renders (see the report);
// it proves the infinite recipe on the real stylesheet, not the component's
// React state loop.

import { expect } from "@playwright/test";

const SETTINGS_SEARCH = { id: "settings/search", url: "/settings" };
const SHARED_MANY = { id: "shared/many", url: "/shared" };
const FILES_DOCUMENTS = { id: "files/upload-many-clashes", url: "/files/d1?path=Documents" };
const ALBUMS = { id: "gallery/albums-mixed", url: "/photos#albums" };

const RESULTS = '[data-slot="settings-search-results"] [data-flip-key]';
const SEARCH = '[data-slot="settings-search"] input';

/** Number of result cards the settings search is showing. */
async function resultCount(page) {
  return page.locator(RESULTS).count();
}

/**
 * Focus the settings search and let the index build, then type `query` and
 * wait for its results. Everything here is setup: the index is rendered
 * category by category, which is far too expensive to sit inside a measured
 * window.
 */
async function settingsQuery(page, query) {
  await page.locator(SEARCH).first().click();
  await page.locator(SEARCH).first().fill(query);
  await page.waitForFunction(
    (n) => document.querySelectorAll('[data-slot="settings-search-results"] [data-flip-key]').length > n,
    5,
    { timeout: 20_000 },
  );
  // The deferred value and the last index chunk land, then the list is quiet.
  await page.waitForTimeout(500);
}

/** Fill the settings search without touching focus (the box already has it). */
async function setSettingsQuery(page, query) {
  await page.locator(SEARCH).first().fill(query);
}

const SHARED_SEARCH = 'input[aria-label="Find a shared item"]';
const SHARED_ROWS = '[data-slot="table"] tbody tr[data-flip-key]';

/** Type `query` into the Shared page's find box and wait for the deferred rows. */
async function sharedQuery(page, query) {
  await page.locator(SHARED_SEARCH).first().fill(query);
  await page.waitForTimeout(450);
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    // 23 result cards -> 14. The 14 survivors keep their keys but change
    // places as scores change, which is the hook's real job here.
    id: "09/flip-settings-narrow",
    group: "09",
    covers: ["js:flip-list"],
    scenario: SETTINGS_SEARCH,
    settle: 2200,
    ms: 500,
    async setup(page) {
      await settingsQuery(page, "t");
      expect(await resultCount(page), "broad query fills the list").toBeGreaterThan(20);
    },
    async trigger(page) {
      await setSettingsQuery(page, "to");
    },
  },
  {
    // 14 -> 23: seven cards are inserted between the survivors, so every
    // surviving card moves down past them.
    id: "09/flip-settings-widen",
    group: "09",
    covers: ["js:flip-list"],
    scenario: SETTINGS_SEARCH,
    settle: 2200,
    ms: 500,
    async setup(page) {
      await settingsQuery(page, "to");
    },
    async trigger(page) {
      await setSettingsQuery(page, "t");
    },
  },
  {
    // The Shared table: 25 rows -> 11 as the query narrows. The 11 that stay
    // move up, each row a full <tr> across five columns.
    id: "09/flip-shared-narrow",
    group: "09",
    covers: ["js:flip-list"],
    scenario: SHARED_MANY,
    settle: 2500,
    ms: 700,
    async setup(page) {
      await sharedQuery(page, "Folder");
      expect(await page.locator(SHARED_ROWS).count(), "the full table is showing").toBe(25);
    },
    async trigger(page) {
      await page.locator(SHARED_SEARCH).first().fill("Folder 1");
    },
  },
  {
    // And back: 11 -> 25, the survivors spread apart as 14 rows reappear.
    id: "09/flip-shared-widen",
    group: "09",
    covers: ["js:flip-list"],
    scenario: SHARED_MANY,
    settle: 2500,
    ms: 700,
    async setup(page) {
      await sharedQuery(page, "Folder 1");
      expect(await page.locator(SHARED_ROWS).count(), "the filtered table is showing").toBe(11);
    },
    async trigger(page) {
      await page.locator(SHARED_SEARCH).first().fill("Folder");
    },
  },
  {
    // The album grid, re-sorted by name: every card changes place (4 cards —
    // the biggest album list the fake offers, so this is the small-list proof).
    id: "09/flip-photos-albums",
    group: "09",
    covers: ["js:flip-list"],
    scenario: ALBUMS,
    settle: 2500,
    ms: 900,
    async setup(page) {
      const trigger = page.locator('[data-slot="dropdown-trigger"][aria-label="Sort albums"]');
      await trigger.first().dispatchEvent("click");
      await page.waitForSelector('[data-slot="dropdown-menu"][data-state="open"]');
      await page.waitForTimeout(320);
    },
    async trigger(page) {
      await page
        .locator('[data-slot="dropdown-option"] button')
        .filter({ hasText: "Name" })
        .first()
        .dispatchEvent("click");
    },
  },
  {
    // The selection count rolls 1 -> 2 -> 3 -> 4 while each digit column is
    // still mid-transition (240ms), so every update retargets a running
    // transition. That is where a counter normally stutters or forces layout.
    id: "09/rolling-select-fast",
    group: "09",
    covers: ["m-indicator"],
    scenario: FILES_DOCUMENTS,
    settle: 2200,
    ms: 900,
    async setup(page) {
      await page.waitForSelector('input[type="checkbox"][aria-label^="Select "]');
    },
    async trigger(page) {
      const boxes = page.locator(
        'input[type="checkbox"][aria-label^="Select "]:not([aria-label="Select all in this folder"])',
      );
      const count = await boxes.count();
      expect(count, "the folder has rows to select").toBeGreaterThan(4);
      for (let i = 0; i < 4; i += 1) {
        await boxes.nth(i).dispatchEvent("click");
        await page.waitForTimeout(70);
      }
    },
  },
  {
    // m-caret: the infinite cursor blink, on a real page. Typewriter has no
    // script in the product, so the case mounts the component's own markup and
    // grows the text the way useTypewriter does (one letter per tick).
    id: "09/caret-typing",
    group: "09",
    covers: ["m-caret"],
    scenario: { id: "dashboard/calm", url: "/" },
    settle: 1200,
    ms: 1200,
    async setup(page) {
      await page.evaluate(() => {
        const host = document.querySelector('[data-slot="page"]') || document.querySelector("main");
        if (!host) throw new Error("no page to mount the caret in");
        const wrap = document.createElement("div");
        wrap.setAttribute("data-caret-probe", "on");
        wrap.style.cssText = "padding:16px;font-family:FreeMono,monospace;font-size:16px";
        const line = document.createElement("span");
        line.setAttribute("aria-hidden", "true");
        const text = document.createElement("span");
        text.setAttribute("data-caret-text", "on");
        const cursor = document.createElement("span");
        cursor.className =
          "ml-px inline-block w-[0.5ch] border-b-2 border-accent align-baseline m-caret";
        cursor.textContent = "\u00a0";
        line.append(text, cursor);
        wrap.append(line);
        host.append(wrap);
      });
      await page.waitForTimeout(120);
    },
    async trigger(page) {
      // 24ms per letter, the component's default speed, for one second.
      await page.evaluate(async () => {
        const text = document.querySelector('[data-caret-text="on"]');
        const line = "Reading 2 of 3 files";
        for (let i = 1; i <= line.length; i += 1) {
          text.textContent = line.slice(0, i);
          await new Promise((r) => setTimeout(r, 24));
        }
      });
    },
  },
];

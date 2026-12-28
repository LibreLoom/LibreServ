// Group 03 — Menus and tooltips.
//
// Surfaces: the shared Dropdown (portal menu, transform-origin flip at the
// viewport edge, the rotating chevron) and Tooltip.jsx (InfoHint/TermHint and
// the action Tooltip, all on the m-tooltip fade).
//
// Each case is one measured interaction. Opening and closing are separate
// cases because they are separate animations (m3-menu-in vs m3-menu-out,
// m3-fade-in vs m3-fade-out): a menu that opens cleanly can still keep its
// surface mounted too long on the way out.

import { expect } from "@playwright/test";

/** The Files list with its sort dropdown (default trigger, so it has m-chevron). */
const FILES_DOCUMENTS = { id: "files/overview", url: "/files/d1?path=Documents" };
const SORT_TRIGGER = '[data-slot="dropdown-trigger"][aria-label="Sort files"]';
const MENU_OPEN = '[data-slot="dropdown-menu"][data-state="open"]';
const SORT_OPTION = '[data-slot="dropdown-option"] button';

/**
 * The runner sets the viewport once per file, so a case that shrinks the window
 * must hand it back: every case after an edge case measures at full size.
 */
const WIDE = { width: 1280, height: 800 };
async function wide(page) {
  await page.setViewportSize(WIDE);
}

/** Open the sort menu the cheap way (no actionability wait inside the window). */
async function openSortMenu(page) {
  await page.locator(SORT_TRIGGER).first().dispatchEvent("click");
  await page.waitForSelector(MENU_OPEN);
  await page.waitForTimeout(320);
}

/** Pick an option by its visible label, without Playwright's role engine in the window. */
async function pick(page, label) {
  await page.locator(SORT_OPTION).filter({ hasText: label }).first().dispatchEvent("click");
}

/** Pick whatever sort is already chosen (a real select with no list re-sort). */
async function pickActive(page) {
  await page.locator(`${SORT_OPTION}[aria-selected="true"]`).first().dispatchEvent("click");
}

/** The next different sort, decided in setup so the measured window has one click. */
let otherSort = "Newest first";
async function chooseOtherSort(page) {
  const active = (await page.locator(`${SORT_OPTION}[aria-selected="true"]`).first().textContent()) || "";
  otherSort = active.trim() === "Newest first" ? "Oldest first" : "Newest first";
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    id: "03/menu-open",
    group: "03",
    covers: ["m-menu"],
    scenario: FILES_DOCUMENTS,
    settle: 2000,
    ms: 500,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page.locator(SORT_TRIGGER).first().dispatchEvent("click");
    },
  },
  {
    id: "03/menu-close",
    group: "03",
    covers: ["m-menu"],
    scenario: FILES_DOCUMENTS,
    settle: 2000,
    ms: 500,
    async setup(page) {
      await wide(page);
      await openSortMenu(page);
    },
    async trigger(page) {
      await page.locator(SORT_TRIGGER).first().dispatchEvent("click");
    },
  },
  {
    // The select path: the row's click closes the menu, rolls the chevron back
    // and returns focus. The already-active sort is picked on purpose, so the
    // measured window holds the menu and nothing else (a real re-sort is the
    // next case, and its cost is the file list's, not the menu's).
    id: "03/menu-select",
    group: "03",
    covers: ["m-menu"],
    scenario: FILES_DOCUMENTS,
    settle: 2000,
    ms: 500,
    async setup(page) {
      await wide(page);
      await openSortMenu(page);
    },
    async trigger(page) {
      await pickActive(page);
    },
  },
  {
    // The real thing: pick a different sort, so the folder re-sorts behind the
    // closing menu. Kept as its own case because the numbers are not the
    // menu's: the commit that swaps the list dominates (see the report).
    id: "03/menu-select-sort",
    group: "03",
    covers: ["m-menu"],
    scenario: FILES_DOCUMENTS,
    settle: 2000,
    ms: 900,
    async setup(page) {
      await wide(page);
      await openSortMenu(page);
      await chooseOtherSort(page);
    },
    async trigger(page) {
      await pick(page, otherSort);
    },
  },
  {
    // m-chevron alone. The menu is the cheap one; the case exists so the
    // chevron roll is its own row in the table.
    id: "03/chevron",
    group: "03",
    covers: ["m-chevron"],
    scenario: FILES_DOCUMENTS,
    settle: 2000,
    ms: 400,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page.locator(SORT_TRIGGER).first().dispatchEvent("click");
    },
  },
  {
    // The trigger sits ~290px down a 330px-tall window, so the menu has no room
    // below and must flip above the trigger with origin "bottom center".
    id: "03/menu-edge-open",
    group: "03",
    covers: ["m-menu"],
    scenario: FILES_DOCUMENTS,
    settle: 2000,
    ms: 500,
    async setup(page) {
      await page.setViewportSize({ width: 1280, height: 330 });
      await page.waitForTimeout(250);
    },
    async trigger(page) {
      await page.locator(SORT_TRIGGER).first().dispatchEvent("click");
      await page.waitForSelector(MENU_OPEN);
      const placed = await page.locator(MENU_OPEN).first().evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const trigger = document.querySelector('[data-slot="dropdown-trigger"]');
        return {
          origin: el.style.getPropertyValue("--m-origin").trim(),
          menuBottom: rect.bottom,
          triggerTop: trigger ? trigger.getBoundingClientRect().top : -1,
        };
      });
      expect(placed.origin, "origin flips to the trigger's top edge").toBe("bottom center");
      expect(placed.menuBottom, "menu is drawn above the trigger").toBeLessThanOrEqual(placed.triggerTop);
    },
  },
  {
    id: "03/menu-edge-close",
    group: "03",
    covers: ["m-menu"],
    scenario: FILES_DOCUMENTS,
    settle: 2000,
    ms: 500,
    async setup(page) {
      await page.setViewportSize({ width: 1280, height: 330 });
      await openSortMenu(page);
    },
    async trigger(page) {
      await page.locator(SORT_TRIGGER).first().dispatchEvent("click");
    },
  },
  {
    // The Photos "More options" menu carries a header (segmented control) and a
    // status row with its own content, so it mounts a real subtree, not a list
    // of labels.
    id: "03/menu-heavy-open",
    group: "03",
    covers: ["m-menu"],
    scenario: { id: "gallery/normal", url: "/photos" },
    ms: 500,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page.locator('button[aria-label="More options"]').first().dispatchEvent("click");
    },
  },
  {
    // A real mouse move onto the TermHint in the storage card: the 180ms hover
    // delay and the fade both run inside the window.
    id: "03/tooltip-open",
    group: "03",
    covers: ["m-tooltip"],
    scenario: { id: "dashboard/calm", url: "/" },
    ms: 600,
    async setup(page) {
      await wide(page);
      const box = await page.locator('[data-slot="term-hint-trigger"]').first().boundingBox();
      if (!box) throw new Error("TermHint not found");
      // Park the pointer just below the term so the move onto it is real.
      await page.mouse.move(box.x + box.width / 2, box.y + box.height + 40);
    },
    async trigger(page) {
      const box = await page.locator('[data-slot="term-hint-trigger"]').first().boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 6 });
    },
  },
  {
    id: "03/tooltip-close",
    group: "03",
    covers: ["m-tooltip"],
    scenario: { id: "dashboard/calm", url: "/" },
    ms: 500,
    async setup(page) {
      await wide(page);
      const box = await page.locator('[data-slot="term-hint-trigger"]').first().boundingBox();
      // Park clear of the term first: a case before this one may have left the
      // pointer exactly on it, and a move to the same spot emits no events.
      await page.mouse.move(box.x + box.width / 2, box.y + box.height + 40);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
      await page.waitForSelector('[data-slot="tooltip-popup"][data-state="open"]');
      await page.waitForTimeout(280);
    },
    async trigger(page) {
      await page.mouse.move(1200, 700, { steps: 6 });
    },
  },
  {
    // The hint lives inside the Settings content pane (overflow-y-auto). The
    // pane is scrolled first so the popup is placed from a trigger that moved
    // with its container, not with the window.
    id: "03/tooltip-in-scroller",
    group: "03",
    covers: ["m-tooltip"],
    scenario: { id: "settings/security-account", url: "/settings#security" },
    ms: 600,
    async setup(page) {
      await wide(page);
      await page.evaluate(() => {
        const pane = document.querySelector(".settings-scroll-clearance.flex-1");
        if (pane) pane.scrollTop = 60;
      });
      await page.waitForTimeout(200);
    },
    async trigger(page) {
      const hint = page.locator('[data-slot="info-hint-trigger"]').nth(1);
      const box = await hint.boundingBox();
      if (!box) throw new Error("security InfoHint not visible");
      // A real move: clear of the hint first, then onto it.
      await page.mouse.move(box.x - 30, box.y + 40);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 6 });
    },
  },
  {
    // An action Tooltip (not a hint): the lazy half of Tooltip.jsx. Nothing
    // but the trigger is mounted until a pointer reaches for it, then the
    // controller mounts and the label opens after the group's 400ms.
    id: "03/tooltip-action",
    group: "03",
    covers: ["m-tooltip"],
    scenario: { id: "settings/tokens-many", url: "/settings#devices" },
    ms: 900,
    async setup(page) {
      await wide(page);
      await page.evaluate(() => {
        const pane = document.querySelector(".settings-scroll-clearance.flex-1");
        if (pane) pane.scrollTop = 520;
      });
      await page.waitForTimeout(200);
      const box = await page.locator('button[aria-label^="Show activity for"]').first().boundingBox();
      if (!box) throw new Error("device activity button not visible");
      // Park the pointer on the row, clear of the button, so the move is real.
      await page.mouse.move(box.x - 40, box.y + box.height / 2);
    },
    async trigger(page) {
      const button = page.locator('button[aria-label^="Show activity for"]').first();
      const box = await button.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
    },
  },
];

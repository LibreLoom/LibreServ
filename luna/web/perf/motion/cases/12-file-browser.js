// Group 12 — File browser (`luna/web/src/components/files/FileBrowser.jsx`).
//
// One case per animation behaviour this file owns:
//
//   m-late        the selection toolbar replacing the browse controls, the
//                 "Move into this folder" chip arriving on a foreign drag, the
//                 empty/error listing. (The listing <ul> only wears m-late when
//                 the *source scope* changes — a drive or share switch — and
//                 that switch is driven from the Files shell, group 11, so the
//                 cases here prove the recipe on the surfaces this file
//                 mounts itself.)
//   m-late-down   the browse controls coming back when the selection clears
//   m-fade        the drag chip leaving (it stays mounted for its 220ms exit)
//   m-collapse-x  the filter pill's Clear button collapsing to zero width
//   m-layer       the viewer opening over the list (FileViewer is group 14's
//                 file; the row and the navigation are this one's)
//   js:file-browser-reveal  revealRow(): the window scroll to a deep-linked row
//                 in a 5,000-file folder
//
// Two cases carry a defect rather than a recipe:
//
//   file-browser/select-row     the commit that starts the m-check tick and
//                        the toolbar (group 02 measured it at 79-119ms)
//   file-browser/sort-change    the re-sort commit behind the sort menu (group
//                        03 measured 62-142ms). It claims no recipe of its own:
//                        the only animation in the window is the menu's exit,
//                        which group 03 proves.
//
// `m-skeleton` is in this group's recipe list but FileBrowser never renders
// one: its loading state is the breadcrumb Spinner plus a fixed-height
// placeholder. The skipped case at the end says that instead of faking a pass.
//
// Case ids use the `file-browser/` prefix, not `files/`: group 11 owns the
// Files shell and its ids already start with `files/`, so `LUNA_MOTION_CASES=
// file-browser/` is the way to run this group alone.

import { expect } from "@playwright/test";

const BROWSER = '[data-slot="file-browser"]';
const ROW = "li[data-file-path]";
const FIND = 'input[aria-label="Find in this folder"]';
const CHIP = '[aria-label="Drop files here to move them into this folder"]';
const SORT_TRIGGER = '[data-slot="dropdown-trigger"][aria-label="Sort files"]';
const MENU_OPEN = '[data-slot="dropdown-menu"][data-state="open"]';
const SORT_OPTION = '[data-slot="dropdown-option"] button';

/** Documents: four entries, one of them a folder. */
const DOCUMENTS = { id: "files/look-dark", url: "/files/d1?path=Documents" };
/** 5,000 files in one folder. */
const BIG = { id: "files/thousands", url: "/files/d1?path=Big" };

/**
 * Start an internal Luna drag hovering the browser. The payload comes from
 * another drive's folder, which is the real way the "Move into this folder"
 * chip appears (a drag from the folder being browsed is a no-op, and the chip
 * is not drawn). The handlers are the container's own onDragOver.
 */
async function foreignDragOver(page) {
  await page.evaluate((slot) => {
    const root = document.querySelector(slot);
    if (!root) throw new Error("no file browser");
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("application/x-luna-paths", JSON.stringify(["Elsewhere/holiday photo.jpg"]));
    dataTransfer.setData("application/x-luna-drive", "d2");
    root.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }));
  }, BROWSER);
}

/**
 * Start the foreign drag and read the chip two frames later, all inside one
 * page call: a round trip takes long enough on a loaded machine that the 150ms
 * entrance would be over by the time the assertion runs.
 */
async function dragOverAndReadChip(page) {
  return page.evaluate(async ({ slot, chipSelector }) => {
    const root = document.querySelector(slot);
    if (!root) throw new Error("no file browser");
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("application/x-luna-paths", JSON.stringify(["Elsewhere/holiday photo.jpg"]));
    dataTransfer.setData("application/x-luna-drive", "d2");
    root.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }));
    await new Promise((r) => requestAnimationFrame(r));
    const chip = document.querySelector(chipSelector);
    if (!chip) return null;
    return {
      opacity: Number(getComputedStyle(chip).opacity),
      late: chip.classList.contains("m-late"),
      fading: chip.classList.contains("m-fade"),
      transitions: chip.getAnimations().map((a) => a.transitionProperty),
    };
  }, { slot: BROWSER, chipSelector: CHIP });
}

/** End the drag and read the chip two frames into its exit, in one page call. */
async function endDragAndReadChip(page) {
  return page.evaluate(async (chipSelector) => {
    window.dispatchEvent(new PointerEvent("pointermove"));
    await new Promise((r) => requestAnimationFrame(r));
    const chip = document.querySelector(chipSelector);
    if (!chip) return null;
    return {
      opacity: Number(getComputedStyle(chip).opacity),
      fading: chip.classList.contains("m-fade"),
      transitions: chip.getAnimations().map((a) => a.transitionProperty),
    };
  }, CHIP);
}

/** Open the sort menu the cheap way (no actionability wait inside the window). */
async function openSortMenu(page) {
  await page.locator(SORT_TRIGGER).first().dispatchEvent("click");
  await page.waitForSelector(MENU_OPEN);
  await page.waitForTimeout(320);
}

/** Pick a sort by its visible label. */
async function pick(page, label) {
  await page.locator(SORT_OPTION).filter({ hasText: label }).first().dispatchEvent("click");
}

/** The next sort that differs from the one already chosen (decided in setup). */
let otherSort = "Newest first";

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    // The selection path: one row's checkbox starts the tick, and the browse
    // controls leave as the selection toolbar arrives with m-late. Group 02's
    // `controls/checkbox-tick` proves the tick; this is the same interaction
    // measured for the commit behind it, on the file browser's own surface.
    id: "file-browser/select-row",
    group: "file-browser",
    covers: ["m-late"],
    scenario: BIG,
    ready: ROW,
    settle: 1200,
    ms: 600,
    async trigger(page) {
      await page.getByRole("checkbox", { name: /^Select File / }).first().dispatchEvent("click");
    },
  },
  {
    // Clearing the selection swaps the toolbar out and the browse controls
    // back in: m-late-down (they drop in from the top edge).
    id: "file-browser/selection-clear",
    group: "file-browser",
    covers: ["m-late-down"],
    scenario: BIG,
    ready: ROW,
    settle: 1200,
    ms: 500,
    async setup(page) {
      await page.getByRole("checkbox", { name: /^Select File / }).first().dispatchEvent("click");
      await page.waitForTimeout(420);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Clear", exact: true }).dispatchEvent("click");
    },
  },
  {
    // Typing a filter opens the Clear button beside the count (it is always
    // mounted, at zero width, so the pill keeps its height); clearing it
    // collapses the chip back out. The filter is "File", which matches all
    // 5,000 rows, so the row set does not change when it clears: the window
    // holds the chip's collapse and the header's re-layout, nothing else.
    id: "file-browser/filter-chip",
    group: "file-browser",
    covers: ["m-collapse-x"],
    scenario: BIG,
    ready: ROW,
    settle: 1200,
    ms: 500,
    async setup(page) {
      await page.locator(FIND).fill("File");
      await page.waitForTimeout(420);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Clear the folder filter" }).dispatchEvent("click");
    },
  },
  {
    // A drag from another drive hovering this folder: the chip rises in with
    // m-late behind "Up one folder".
    //
    // No `covers` claim: the chip is a Button, whose own `m-press` comes first
    // in the class attribute, so sample.js's recipeOf() names this entrance
    // "m-press" (the same mislabel group 01 reported for every press recipe).
    // The case asserts the entrance itself instead: the chip is mounted and
    // still part-transparent, i.e. the fade is running, not snapped.
    id: "file-browser/move-chip-in",
    group: "file-browser",
    covers: [],
    scenario: DOCUMENTS,
    ready: ROW,
    settle: 900,
    ms: 700,
    async trigger(page) {
      const seen = await dragOverAndReadChip(page);
      expect(seen, "the chip should be mounted").not.toBeNull();
      expect(seen.late).toBe(true);
      // One frame in, the entrance is either mid-fade or its transition is
      // already registered. A machine stall must not turn this into a fail.
      expect(seen.opacity < 1 || seen.transitions.includes("opacity")).toBe(true);
    },
  },
  {
    // The drag ends: the chip fades in place with m-fade and unmounts at the
    // end of the fade (220ms timer), so nothing snaps out of the row.
    id: "file-browser/move-chip-out",
    group: "file-browser",
    covers: [],
    scenario: DOCUMENTS,
    ready: ROW,
    settle: 900,
    ms: 500,
    async setup(page) {
      await foreignDragOver(page);
      await page.waitForTimeout(420);
    },
    async trigger(page) {
      // The browser's own end-of-drag listener: pointer events do not fire
      // during a drag, so the first one after it means the drag is over.
      const seen = await endDragAndReadChip(page);
      expect(seen, "the chip should still be mounted mid-fade").not.toBeNull();
      expect(seen.fading).toBe(true);
      expect(seen.opacity < 1 || seen.transitions.includes("opacity")).toBe(true);
    },
  },
  {
    // The viewer opening over the list: FileViewer's full-screen overlay is
    // m-layer (opacity only — never a scale on a viewport-sized layer).
    id: "file-browser/viewer-layer",
    group: "file-browser",
    covers: ["m-layer"],
    scenario: DOCUMENTS,
    ready: ROW,
    settle: 900,
    ms: 900,
    async trigger(page) {
      // The row's data-file-path is the full path (Documents/notes.txt), and
      // the Documents folder is small, so a text filter on rows is cheap.
      await page
        .locator("li[data-file-path]", { hasText: "notes.txt" })
        .first()
        .locator("a")
        .first()
        .dispatchEvent("click");
    },
  },
  {
    // A deep link that selects a row far down a 5,000-file folder: the
    // virtualizer has no element for it yet, so revealRow() jumps the window
    // and then scrolls the row into view. The URL is parked in setup and the
    // popstate in trigger is the back/forward navigation that applies it, so
    // the reveal itself lands inside the measured window.
    id: "file-browser/reveal-deep-link",
    group: "file-browser",
    covers: ["js:file-browser-reveal", "m-late"],
    scenario: BIG,
    ready: ROW,
    settle: 1200,
    ms: 900,
    async setup(page) {
      await page.evaluate(() => {
        const url = new URL(window.location.href);
        url.searchParams.set("select", "Big/File 04999.txt");
        window.history.pushState({}, "", url);
      });
    },
    async trigger(page) {
      await page.evaluate(() => window.dispatchEvent(new PopStateEvent("popstate", { state: {} })));
    },
  },
  {
    // Opening an empty folder from the drive root: the Trash row goes away and
    // the listing's empty state arrives with m-late.
    id: "file-browser/open-empty-folder",
    group: "file-browser",
    covers: ["m-late"],
    scenario: { id: "files/trash-empty", url: "/files/d1" },
    ready: ROW,
    settle: 900,
    ms: 700,
    async trigger(page) {
      await page.getByRole("link", { name: "Trash", exact: true }).first().dispatchEvent("click");
    },
  },
  {
    // The re-sort commit, measured through the menu that causes it: 5,000
    // files re-sorted, virtualizer re-keyed, every mounted row re-rendered.
    // No recipe is claimed here — the menu's own exit animation (m-menu,
    // group 03) is only the clock this commit is measured with.
    id: "file-browser/sort-change",
    group: "file-browser",
    covers: [],
    scenario: BIG,
    ready: ROW,
    settle: 2000,
    ms: 900,
    async setup(page) {
      await openSortMenu(page);
      const active = (await page.locator(`${SORT_OPTION}[aria-selected="true"]`).first().textContent()) || "";
      otherSort = active.trim() === "Newest first" ? "Oldest first" : "Newest first";
    },
    async trigger(page) {
      await pick(page, otherSort);
    },
  },
  {
    id: "file-browser/skeleton",
    group: "file-browser",
    covers: ["m-skeleton"],
    scenario: { id: "files/listing-slow", url: "/files/d1" },
    skip: "FileBrowser has no skeleton: a folder that is still loading shows the breadcrumb Spinner and a fixed-height placeholder. The file listing skeleton belongs to FileSearch (group 13).",
  },
];

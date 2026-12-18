// Group 18 — the Photos toolbar and selection chrome.
//
// Owned: `components/photos/{PhotosToolbar,SelectionActionBar,AddToAlbumModal}.jsx`.
// Recipes: m-slide (the toolbar's Select chip folding in and out), m-flex-resize
// (the index chip's slot widening and narrowing the search field), m-swap-in /
// m-swap-out / m-swap-in-back / m-swap-out-back (the rescan status word),
// m-press-row (the mobile action rows) and `js:selection-bar` (the WAAPI bar
// on the M3 Expressive spatial and effects springs).
//
// Notes on what is (and is not) here:
//
//   - The Select chip only folds when the page stops having a timeline, i.e.
//     Library -> Albums (a segment change). That change also runs `SlidePages`
//     and mounts the albums page, so the m-slide cases measure the toolbar
//     inside the segment switch, exactly as the product runs it.
//   - m-press-row is claimed by group 11's file case; the bar's own use of it is
//     the mobile action sheet, measured here at a phone viewport.
//   - m-flex-resize is on the index chip's slot, not on the search field: the
//     field's width is layout-determined (flex: 1, width: auto), so the element
//     whose size actually changes is the slot next to it. The slot holds the
//     chip at `width: max-content` and collapses to `0`, with
//     `interpolate-size: allow-keywords` so that keyword pair is a real width
//     transition. Both directions are measured, at desktop and phone widths.

const TIMELINE = '[data-slot="photo-timeline"]';
const BAR = '[data-slot="selection-action-bar"]';
const NORMAL = { id: "gallery/normal", url: "/photos" };
const SEGMENTS = { id: "gallery/segment-motion", url: "/photos" };
const MIXED = { id: "gallery/albums-mixed", url: "/photos" };

/** Click the toolbar's Select control (desktop and phone layouts). */
async function enterSelectMode(page) {
  await page.getByRole("button", { name: "Select", exact: true }).first().dispatchEvent("click");
  await page.waitForTimeout(450);
}

/**
 * Pick thumbnails one at a time. Each click is a real toggle, so the bar's
 * count changes and the selection state has to be committed for every one.
 * @param {import("@playwright/test").Page} page
 * @param {number} count
 * @param {number} start
 * @param {number} gap
 */
async function pick(page, count, start = 0, gap = 40) {
  const thumbs = page.locator(`${TIMELINE} button[aria-label*="IMG_"]`);
  for (let i = 0; i < count; i += 1) {
    await thumbs.nth(start + i).dispatchEvent("click");
    if (gap) await page.waitForTimeout(gap);
  }
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  // ── js:selection-bar: the bar rising in ───────────────────────────────────
  {
    // Select turns the whole timeline into a picker, mounts the floating bar
    // (its WAAPI entrance: translateY(20px) scale(.96) -> none on the 500ms
    // spatial default spring, fading in on the 200ms effects default spring),
    // widens the Select chip to "Cancel" and adds the page's bottom clearance.
    // The grid behind re-renders every visible thumbnail.
    id: "photos18/selection-enter",
    group: "18",
    covers: ["js:selection-bar"],
    scenario: NORMAL,
    ready: TIMELINE,
    settle: 1000,
    ms: 700,
    async trigger(page) {
      // A text locator, not getByRole: the role engine's accessibility walk
      // runs inside the measured window (~50ms on this page).
      await page.locator("button", { hasText: /^Select$/ }).first().dispatchEvent("click");
    },
  },

  // ── picking 20 more photos while the bar is up ────────────────────────────
  {
    // Four selected, then twenty more, 40ms apart. Every click commits a new
    // selection set, animates that thumbnail's m-check (group 16's recipe) and
    // re-renders the bar's count and every action's disabled state. This is the
    // sustained case: the bar is already on screen, so anything expensive here
    // is the selection path, not the entrance.
    id: "photos18/selection-add-20",
    group: "18",
    scenario: NORMAL,
    ready: TIMELINE,
    settle: 1000,
    ms: 1100,
    async setup(page) {
      await enterSelectMode(page);
      await pick(page, 4, 0, 60);
      await page.waitForTimeout(350);
    },
    async trigger(page) {
      await pick(page, 20, 6, 40);
    },
  },

  // ── js:selection-bar: the bar leaving ─────────────────────────────────────
  {
    // Escape exits select mode: the bar retargets the same M3 Expressive
    // springs from its live state, unmounts once they settle, and the page
    // drops the clearance it reserved. Twenty-four photos are selected so the
    // count and the action row are at their full state on the first exit frame.
    id: "photos18/selection-exit",
    group: "18",
    covers: ["js:selection-bar"],
    scenario: NORMAL,
    ready: TIMELINE,
    settle: 1000,
    ms: 700,
    async setup(page) {
      await enterSelectMode(page);
      await pick(page, 24, 0, 35);
      await page.waitForTimeout(500);
    },
    async trigger(page) {
      await page.keyboard.press("Escape");
    },
  },

  // ── m-press-row: the phone action sheet ───────────────────────────────────
  {
    // At 390px the bar is the bottom sheet with a labelled action list. Open it
    // with the "Actions" toggle (m-expand), then hold the "Select all" row: the
    // press shrinks the row in place (m-press-row: scale .99). The pointer is
    // moved off the row and released only after the sampled window, so the
    // row's action never runs.
    //
    // The viewport is restored at the end of the trigger: the runner reuses one
    // page for every case, so a phone-sized page must not leak into the next
    // case (or the next group).
    id: "photos18/mobile-press-row",
    group: "18",
    covers: ["m-press-row"],
    scenario: NORMAL,
    ready: TIMELINE,
    settle: 1000,
    ms: 600,
    async setup(page) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(350);
      await page.getByRole("button", { name: "Select", exact: true }).first().dispatchEvent("click");
      await page.waitForTimeout(500);
      await page.getByRole("button", { name: "Show actions" }).first().dispatchEvent("click");
      await page.waitForTimeout(450);
    },
    async trigger(page) {
      const row = page.getByRole("button", { name: "Select all", exact: true }).first();
      const box = await row.boundingBox();
      if (!box) throw new Error("mobile action row not visible");
      // A real pointer press: only real input sets :active, which is what the
      // m-press-row transition follows.
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      // Outlive the sampler, then release off the row so no action fires, and
      // give the shared page its desktop viewport back.
      await page.waitForTimeout(750);
      await page.mouse.move(8, 8);
      await page.mouse.up();
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(250);
    },
  },

  // ── m-slide: the Select chip folding away (Library -> Albums) ─────────────
  {
    // The albums overview has no timeline, so the toolbar's Select chip folds
    // its grid column to 0fr while the search field takes the freed width.
    id: "photos18/toolbar-fold-out",
    group: "18",
    covers: ["m-slide"],
    scenario: SEGMENTS,
    ready: TIMELINE,
    settle: 1200,
    ms: 900,
    async trigger(page) {
      await page.getByRole("radio", { name: "Albums", exact: true }).first().dispatchEvent("click");
    },
  },

  // ── m-slide: the chip folding back (Albums -> Library) ────────────────────
  {
    // The same fold in reverse: 0fr -> 1fr, and the search field narrows again.
    id: "photos18/toolbar-fold-in",
    group: "18",
    covers: ["m-slide"],
    scenario: SEGMENTS,
    ready: TIMELINE,
    settle: 1200,
    async setup(page) {
      await page.getByRole("radio", { name: "Albums", exact: true }).first().dispatchEvent("click");
      await page.waitForTimeout(900);
    },
    ms: 900,
    async trigger(page) {
      await page.getByRole("radio", { name: "Library", exact: true }).first().dispatchEvent("click");
    },
  },

  // ── the search field resizing (the index chip's slot) ─────────────────────
  {
    // Pressing Rescan mounts the index status chip inside the search pill. The
    // chip's slot is a flex item with a definite width (`max-content` against
    // 0, with `interpolate-size: allow-keywords`), so it is the element whose
    // size changes and m-flex-resize's width transition runs on it. Before this
    // group's change the flex row took the chip's width out of the search field
    // in a single frame (measured 749.1 -> 617.1px); now the slot grows
    // 0 -> 85.5 -> 98.2 -> ... -> 132px over the recipe's 300ms and the field glides
    // 749.1 -> 663.6 -> 650.9 -> ... -> 617.1. The chip keeps its own m-late
    // fade-in.
    id: "photos18/search-field-resize",
    group: "18",
    covers: ["m-flex-resize"],
    scenario: { id: "gallery/scan-finishes", url: "/photos" },
    ready: TIMELINE,
    settle: 1000,
    ms: 900,
    async setup(page) {
      await page.getByRole("button", { name: "More options" }).first().dispatchEvent("click");
      await page.waitForTimeout(400);
    },
    async trigger(page) {
      await page.getByRole("menuitem", { name: /Rescan drives/ }).first().dispatchEvent("click");
    },
  },

  // ── m-flex-resize: the same widening on a phone ───────────────────────────
  {
    // The 390px toolbar is two bars; the chip's label has collapsed to the dot
    // by then (container query), so the slot measures 28px instead of 132 and
    // the field still glides. The viewport is restored after the window: the
    // runner reuses one page for every case.
    id: "photos18/search-field-resize-phone",
    group: "18",
    covers: ["m-flex-resize"],
    scenario: { id: "gallery/scan-finishes", url: "/photos" },
    ready: TIMELINE,
    settle: 1000,
    ms: 900,
    async setup(page) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(350);
      await page.getByRole("button", { name: "More options" }).first().dispatchEvent("click");
      await page.waitForTimeout(400);
    },
    async trigger(page) {
      await page.getByRole("menuitem", { name: /Rescan drives/ }).first().dispatchEvent("click");
      // Outlive the 900ms window before restoring: a viewport change is a page
      // layout and must not land inside the sampled frames.
      await page.waitForTimeout(1150);
      await page.setViewportSize({ width: 1280, height: 800 });
    },
  },

  // ── m-flex-resize: the chip leaving and the field taking the space back ───
  {
    // The scan is 5s and the status polls every 1.5s, so the chip closes 5-6.5s
    // after the click. Setup starts the scan and waits most of that out; the
    // trigger then waits for the slot to flip to w-0 inside the sampled window.
    // The chip stays mounted for the exit (usePresence), so the collapse has
    // content to measure: the slot goes 207 -> 73 -> 40 -> ... -> 0 and the
    // field comes back 542.1 -> 676.1 -> ... -> 749.1 over the recipe's 300ms.
    id: "photos18/search-field-resize-out",
    group: "18",
    covers: ["m-flex-resize"],
    scenario: { id: "gallery/scan-finishes", url: "/photos" },
    ready: TIMELINE,
    settle: 1000,
    ms: 3200,
    async setup(page) {
      await page.getByRole("button", { name: "More options" }).first().dispatchEvent("click");
      await page.waitForTimeout(400);
      await page.getByRole("menuitem", { name: /Rescan drives/ }).first().dispatchEvent("click");
      await page.getByText("Scan started", { exact: true }).first().waitFor({ timeout: 10_000 });
      await page.waitForTimeout(4300);
    },
    async trigger(page) {
      await page.waitForFunction(
        () => document.querySelector('[data-slot="photos-index-slot"]')?.classList.contains("w-0"),
        null,
        { timeout: 2600 },
      );
      await page.waitForTimeout(120);
    },
  },

  // ── m-flex-resize: the chip leaving on a phone ────────────────────────────
  {
    // The phone's slot was 28px, so the return is short; the width transition
    // still runs and the field takes the space back. Same timing as the desktop
    // close, at 390px.
    id: "photos18/search-field-resize-out-phone",
    group: "18",
    covers: ["m-flex-resize"],
    scenario: { id: "gallery/scan-finishes", url: "/photos" },
    ready: TIMELINE,
    settle: 1000,
    ms: 3200,
    async setup(page) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(350);
      await page.getByRole("button", { name: "More options" }).first().dispatchEvent("click");
      await page.waitForTimeout(400);
      await page.getByRole("menuitem", { name: /Rescan drives/ }).first().dispatchEvent("click");
      await page.getByText("Scan started", { exact: true }).first().waitFor({ timeout: 10_000 });
      await page.waitForTimeout(4300);
    },
    async trigger(page) {
      const started = Date.now();
      await page.waitForFunction(
        () => document.querySelector('[data-slot="photos-index-slot"]')?.classList.contains("w-0"),
        null,
        { timeout: 2600 },
      );
      // Outlive the 3200ms window before restoring the viewport, so the phone
      // layout change cannot land inside the sampled frames.
      await page.waitForTimeout(Math.max(300, 3400 - (Date.now() - started)));
      await page.setViewportSize({ width: 1280, height: 800 });
    },
  },

  // ── m-swap-in / m-swap-out: the status word, forward ──────────────────────
  {
    // Rescan swaps the menu row's status word: "Rescan drives" (leaving) rolls
    // out through the clipped row top while "Scan started" rises from below.
    // The scan runs for 5s in the background and the index chip mounts in the
    // same window, so this is the swap against live work.
    id: "photos18/status-swap-forward",
    group: "18",
    covers: ["m-swap-in", "m-swap-out"],
    scenario: { id: "gallery/scan-finishes", url: "/photos" },
    ready: TIMELINE,
    settle: 1000,
    ms: 800,
    async setup(page) {
      await page.getByRole("button", { name: "More options" }).first().dispatchEvent("click");
      await page.waitForTimeout(400);
    },
    async trigger(page) {
      await page.getByRole("menuitem", { name: /Rescan drives/ }).first().dispatchEvent("click");
    },
  },

  // ── m-swap-in-back / m-swap-out-back: the status word, back ───────────────
  {
    // 2.4s after "Scan started" the toolbar returns to "Rescan drives"; the
    // returning pair rolls the other way (the old word drops out the bottom,
    // the idle word comes back from the top). Setup starts the scan and waits
    // until the 2.4s timer is about half a second away; the trigger waits it
    // out inside the measured window.
    id: "photos18/status-swap-back",
    group: "18",
    covers: ["m-swap-in-back", "m-swap-out-back"],
    scenario: { id: "gallery/scan-finishes", url: "/photos" },
    ready: TIMELINE,
    settle: 1000,
    ms: 900,
    async setup(page) {
      await page.getByRole("button", { name: "More options" }).first().dispatchEvent("click");
      await page.waitForTimeout(400);
      await page.getByRole("menuitem", { name: /Rescan drives/ }).first().dispatchEvent("click");
      await page.getByText("Scan started", { exact: true }).first().waitFor({ timeout: 10_000 });
      await page.waitForTimeout(1800);
    },
    async trigger(page) {
      // The idle word returns 2400ms after "Scan started"; 1800ms is spent, so
      // it lands ~600ms into the measured window.
      await page.waitForTimeout(700);
    },
  },

  // ── the album picker over the grid ────────────────────────────────────────
  {
    // Twenty-four photos selected, "Add to album" opens AddToAlbumModal over the
    // timeline: ModalCard's entrance (group 04) plus this group's album list,
    // the membership queries (one per album, filtered against the selection)
    // and the search field. Four albums, one with 180 items.
    id: "photos18/album-picker-open",
    group: "18",
    scenario: MIXED,
    ready: TIMELINE,
    settle: 1400,
    ms: 1000,
    async setup(page) {
      // albums-mixed starts on the Albums tab; the picker needs a timeline.
      await page.getByRole("radio", { name: "Library", exact: true }).first().dispatchEvent("click");
      await page.waitForTimeout(900);
      await enterSelectMode(page);
      await pick(page, 24, 0, 30);
      await page.waitForTimeout(450);
    },
    async trigger(page) {
      await page
        .locator(BAR)
        .getByRole("button", { name: "Add to album", exact: true })
        .dispatchEvent("click");
    },
  },
];

// Group 08 — Folding panels, steps, shared-axis pages.
//
// Surfaces: `shared/ui/components/common/CollapsibleSection.jsx` (a grid row
// folding from 0fr to 1fr plus its chevron), `SlideCollapse.jsx` (a one-axis
// grid collapse inside a flex row or column), `common/StepTransition.jsx` and
// `luna/web/src/components/common/SlidePages.jsx` (Motion's AnimatePresence
// shared axis between whole pages).
//
// The recipes are the ones that lay out: m-expand animates grid-template-rows,
// m-slide animates grid-template-rows/columns plus a margin, m-page-enter and
// m-axis-x are opacity plus a 16px translate. Every case therefore picks the
// tallest panel, the fullest page and the longest list the fake can give it:
// a fold on an empty card proves nothing. Each case has one measured click;
// anything that only prepares the state lives in `setup`.

import { expect } from "@playwright/test";

/** A settings page whose scrolled pane hides the section we want to fold. */
const SETTINGS_ABOUT = { id: "settings/about-versions", url: "/settings#about" };
const SETTINGS_APPEARANCE = { id: "settings/appearance", url: "/settings#appearance" };
/** The desktop settings scroller (SettingsPage.jsx, the second column). */
const SETTINGS_SCROLLER = ".settings-scroll-clearance.flex-1";

/** 150 photos, an album of 40 and one of 12: the album grid is real. */
const PHOTOS_SEGMENTS = { id: "gallery/segment-motion", url: "/photos" };
/** Every problem at once: the Needs you list is longer than its fold. */
const DASHBOARD_ALL = { id: "dashboard/everything-wrong", url: "/" };
const DASHBOARD_CALM = { id: "dashboard/calm", url: "/" };
const FILES_DOCUMENTS = { id: "files/overview", url: "/files/d1?path=Documents" };
const SETUP_WALKTHROUGH = { id: "setup/full-walkthrough", url: "/setup" };
/** The wizard shell is not a `main` and has no `[data-slot="page"]`; wait for it. */
const SETUP_READY = '[data-slot="setup-page"]';

/**
 * Scroll the settings pane so the button with this accessible name sits at
 * `top` in the viewport. Done in setup so the measured window holds the fold,
 * not a scroll (a scroll is its own animation and would muddy the numbers).
 * @param {import("@playwright/test").Page} page
 * @param {string} name
 * @param {number} [top]
 */
async function bringIntoView(page, name, top = 220) {
  const button = page.getByRole("button", { name, exact: true }).first();
  await button.waitFor({ state: "attached" });
  const box = await button.boundingBox();
  if (!box) throw new Error(`"${name}" has no box`);
  await page.evaluate(
    ({ sel, delta }) => {
      const pane = document.querySelector(sel);
      if (pane) pane.scrollTop += delta;
    },
    { sel: SETTINGS_SCROLLER, delta: box.y - top },
  );
  await page.waitForTimeout(180);
}

/** Click a fold toggle without Playwright's actionability wait in the window. */
async function fold(page, name) {
  await page.getByRole("button", { name, exact: true }).first().dispatchEvent("click");
}

/** The dashboard's folded-row toggle, by its visible label. */
const SHOW_MORE = /^Show \d+ more$/;
const SHOW_FEWER = "Show fewer";

/** One file's selection checkbox in the Files list (not the "Select all" one). */
const A_FILE_CHECKBOX =
  'input[aria-label^="Select "]:not([aria-label="Select all in this folder"])';
const SELECTION_TOOLBAR = '[role="toolbar"][aria-label="Actions for selected files"]';

/**
 * Go to the setup wizard's Account step. It costs a preflight request and a
 * progress save, so it belongs in setup, never in a measured window.
 * @param {import("@playwright/test").Page} page
 */
async function openAccountStep(page) {
  await page.getByRole("button", { name: "Begin setup" }).dispatchEvent("click");
  const cont = page.getByRole("button", { name: "Continue", exact: true });
  await cont.waitFor({ state: "visible", timeout: 20_000 });
  await cont.dispatchEvent("click");
  await page.locator("#display_name").waitFor({ state: "visible", timeout: 20_000 });
  // display_name -> username, so the next sub-step change is an animated one.
  await page.getByRole("button", { name: "Continue", exact: true }).dispatchEvent("click");
  await page.locator("#username").waitFor({ state: "visible", timeout: 5_000 });
  await page.fill("#username", "alex");
  await page.waitForTimeout(400);
}

/** Clear a palette the previous run left behind, and let its fade finish. */
async function resetPalette(page) {
  const def = page.getByRole("button", { name: "Use the default colors" });
  if ((await def.count()) > 0) {
    await def.dispatchEvent("click");
    await page.waitForTimeout(1700);
  }
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  // ── m-expand: the dashboard's folded "Needs you" rows ─────────────────────
  {
    // Five rows are visible and the rest are folded behind "Show N more". The
    // reveal unfolds several grid rows at once and pushes the whole dashboard
    // below the card down by their height.
    id: "08/expand-needs-you",
    group: "08",
    covers: ["m-expand"],
    scenario: DASHBOARD_ALL,
    settle: 1800,
    ms: 700,
    async setup(page) {
      await page.getByRole("button", { name: SHOW_MORE }).first().waitFor({ state: "visible" });
    },
    async trigger(page) {
      await page.getByRole("button", { name: SHOW_MORE }).first().dispatchEvent("click");
    },
  },
  {
    id: "08/fold-needs-you",
    group: "08",
    covers: ["m-expand"],
    scenario: DASHBOARD_ALL,
    settle: 1800,
    ms: 700,
    async setup(page) {
      const more = page.getByRole("button", { name: SHOW_MORE }).first();
      await more.waitFor({ state: "visible" });
      await more.dispatchEvent("click");
      await page.waitForTimeout(600);
    },
    async trigger(page) {
      await page.getByRole("button", { name: SHOW_FEWER }).first().dispatchEvent("click");
    },
  },

  // ── m-expand + m-chevron: the longest settings section ────────────────────
  {
    // "Open source licenses": five rows, each a name, a licence pill, a
    // sentence and a button — the longest collapsed section in settings. It
    // sits inside the Luna card in a scrolled pane, so the card below it and
    // the pane's scroll height both change every frame.
    id: "08/expand-settings-long",
    group: "08",
    covers: ["m-expand", "m-chevron"],
    scenario: SETTINGS_ABOUT,
    settle: 1600,
    ms: 700,
    async setup(page) {
      await page.locator(SETTINGS_SCROLLER).first().waitFor();
      await bringIntoView(page, "Open source licenses");
    },
    async trigger(page) {
      await fold(page, "Open source licenses");
    },
  },
  {
    id: "08/collapse-settings-long",
    group: "08",
    covers: ["m-expand", "m-chevron"],
    scenario: SETTINGS_ABOUT,
    settle: 1600,
    ms: 700,
    async setup(page) {
      await page.locator(SETTINGS_SCROLLER).first().waitFor();
      await bringIntoView(page, "Open source licenses");
      await fold(page, "Open source licenses");
      await page.waitForTimeout(600);
    },
    async trigger(page) {
      await fold(page, "Open source licenses");
    },
  },
  {
    // The same fold from the top of About: "Updates" is a card with two pill
    // rows above System checks, the Luna card and Reset, so everything below
    // it re-lays out on every frame of the fold.
    id: "08/expand-settings-card",
    group: "08",
    covers: ["m-expand", "m-chevron"],
    scenario: SETTINGS_ABOUT,
    settle: 1600,
    ms: 700,
    async setup(page) {
      await page.locator(SETTINGS_SCROLLER).first().waitFor();
      await bringIntoView(page, "Updates", 160);
    },
    async trigger(page) {
      await fold(page, "Updates");
    },
  },

  // ── m-slide: SlideCollapse ────────────────────────────────────────────────
  {
    // Picking a non-default palette does two m-slide things in one click: the
    // chosen chip grows a checkmark (a grid column beside its neighbours in a
    // wrapping flex row) and the custom-colour panel unfolds below (two grid
    // rows, ~260px, plus the dark-mode row). Picking "Custom" on the default
    // palette is a no-op (the palette already equals the defaults), so a
    // preset is what a real user presses first.
    //
    // The same click also starts the theme fade on `html` (`--primary`,
    // `--secondary`, `--accent`), which is group 32's recipe; the row and the
    // report separate the two.
    id: "08/slide-theme-colors-open",
    group: "08",
    covers: ["m-slide"],
    scenario: SETTINGS_APPEARANCE,
    settle: 1600,
    ms: 1800,
    async setup(page) {
      await page.getByRole("button", { name: "Apply Ocean preset" }).waitFor({ state: "attached" });
      await bringIntoView(page, "Apply Ocean preset", 300);
      await resetPalette(page);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Apply Ocean preset" }).dispatchEvent("click");
    },
  },
  {
    id: "08/slide-custom-theme-close",
    group: "08",
    covers: ["m-slide"],
    scenario: SETTINGS_APPEARANCE,
    settle: 1600,
    ms: 1800,
    async setup(page) {
      await page.getByRole("button", { name: "Apply Ocean preset" }).waitFor({ state: "attached" });
      await bringIntoView(page, "Apply Ocean preset", 300);
      await resetPalette(page);
      await page.getByRole("button", { name: "Apply Ocean preset" }).dispatchEvent("click");
      await page.waitForTimeout(1800);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Use the default colors" }).dispatchEvent("click");
    },
  },
  {
    // The Files selection toolbar: going from one selected file to two folds
    // the single-file Download button away (grid column 1fr -> 0fr plus the
    // negative gap margin) while Clear/Copy/Move/Delete slide over.
    id: "08/slide-files-toolbar-out",
    group: "08",
    covers: ["m-slide"],
    scenario: FILES_DOCUMENTS,
    settle: 2000,
    ms: 600,
    async setup(page) {
      const boxes = page.locator(A_FILE_CHECKBOX);
      await boxes.first().waitFor({ state: "attached" });
      await boxes.nth(0).dispatchEvent("click");
      await page.locator(SELECTION_TOOLBAR).waitFor({ state: "visible" });
      // The Download SlideCollapse mounts open on the first selection, so the
      // second selection is the one that folds it away.
      await page.waitForTimeout(400);
    },
    async trigger(page) {
      await page.locator(A_FILE_CHECKBOX).nth(1).dispatchEvent("click");
    },
  },
  {
    id: "08/slide-files-toolbar-in",
    group: "08",
    covers: ["m-slide"],
    scenario: FILES_DOCUMENTS,
    settle: 2000,
    ms: 600,
    async setup(page) {
      const boxes = page.locator(A_FILE_CHECKBOX);
      await boxes.first().waitFor({ state: "attached" });
      await boxes.nth(0).dispatchEvent("click");
      await page.locator(SELECTION_TOOLBAR).waitFor({ state: "visible" });
      await boxes.nth(1).dispatchEvent("click");
      await page.waitForTimeout(600);
    },
    async trigger(page) {
      await page.locator(A_FILE_CHECKBOX).nth(1).dispatchEvent("click");
    },
  },

  // ── m-axis-x: the setup wizard's step slide ───────────────────────────────
  {
    // Username -> password is a pure client-side sub-step, so the slide is the
    // only thing in the window. The step content is a form, not a stub.
    id: "08/axis-x-setup-forward",
    group: "08",
    covers: ["m-axis-x"],
    scenario: SETUP_WALKTHROUGH,
    ready: SETUP_READY,
    settle: 1600,
    ms: 500,
    async setup(page) {
      await openAccountStep(page);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Continue", exact: true }).dispatchEvent("click");
    },
  },
  {
    id: "08/axis-x-setup-back",
    group: "08",
    covers: ["m-axis-x"],
    scenario: SETUP_WALKTHROUGH,
    ready: SETUP_READY,
    settle: 1600,
    ms: 500,
    async setup(page) {
      await openAccountStep(page);
      await page.getByRole("button", { name: "Continue", exact: true }).dispatchEvent("click");
      await page.locator("#password").waitFor({ state: "visible" });
      await page.waitForTimeout(500);
    },
    async trigger(page) {
      // Scoped to the sub-step form: the shell has other buttons and the Back
      // control is the one above the field.
      await page.locator('form button[aria-label="Back"]').first().dispatchEvent("click");
    },
  },
  {
    // The whole wizard step, not a sub-step: Continue on the system check
    // mounts the account step and slides it in from the right.
    id: "08/axis-x-setup-step",
    group: "08",
    covers: ["m-axis-x"],
    scenario: SETUP_WALKTHROUGH,
    ready: SETUP_READY,
    settle: 1600,
    ms: 900,
    async setup(page) {
      await page.getByRole("button", { name: "Begin setup" }).dispatchEvent("click");
      await page.getByRole("button", { name: "Continue", exact: true }).waitFor({ state: "visible" });
      await page.waitForTimeout(300);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Continue", exact: true }).dispatchEvent("click");
    },
  },
  {
    // The impatient click: Continue twice, 40ms apart, while the first click's
    // progress save is still in flight. The save guard is meant to make the
    // second one a no-op. A 300ms fake latency is what makes the window
    // deterministic: the fake answers instantly by default, so a second click
    // would land on the *next* step's button instead of the one being saved.
    id: "08/axis-x-setup-double",
    group: "08",
    covers: ["m-axis-x"],
    scenario: SETUP_WALKTHROUGH,
    ready: SETUP_READY,
    settle: 1600,
    ms: 1400,
    async setup(page) {
      await page.getByRole("button", { name: "Begin setup" }).dispatchEvent("click");
      await page.getByRole("button", { name: "Continue", exact: true }).waitFor({ state: "visible" });
      await page.waitForTimeout(300);
      await page.evaluate(() => window.__lunaFake?.setLatency(300));
    },
    async trigger(page) {
      // The same element both times: a Locator would wait for the next step's
      // button and click that instead, which is not the impatient click.
      const cont = await page
        .getByRole("button", { name: "Continue", exact: true })
        .elementHandle();
      if (!cont) throw new Error("no Continue button");
      await cont.dispatchEvent("click");
      await page.waitForTimeout(40);
      await cont.dispatchEvent("click").catch(() => {});
      // Exactly one step: the account form's first question, not the next
      // sub-step, which an unguarded second click would have reached.
      await page.getByText("What's your name?", { exact: true }).waitFor({ timeout: 5_000 });
      await expect(page.getByText("Pick a username", { exact: true })).toHaveCount(0);
    },
  },

  // ── js:slide-pages: AnimatePresence between whole pages ───────────────────
  {
    // Library -> Albums: the albums grid mounts while the 150-photo library
    // slides out to the left and the toolbar's Select control folds away.
    id: "08/slide-pages-forward",
    group: "08",
    covers: ["js:slide-pages", "m-slide"],
    scenario: PHOTOS_SEGMENTS,
    settle: 2200,
    ms: 900,
    async trigger(page) {
      await page.getByRole("radio", { name: "Albums" }).dispatchEvent("click");
    },
  },
  {
    id: "08/slide-pages-back",
    group: "08",
    covers: ["js:slide-pages"],
    scenario: PHOTOS_SEGMENTS,
    settle: 2200,
    ms: 900,
    async setup(page) {
      await page.getByRole("radio", { name: "Albums" }).dispatchEvent("click");
      await page.waitForTimeout(900);
    },
    async trigger(page) {
      await page.getByRole("radio", { name: "Library" }).dispatchEvent("click");
    },
  },
  {
    // Two page changes 80ms apart, so the second leaves while the first is
    // still exiting: the case AnimatePresence drops a frame in.
    id: "08/slide-pages-double",
    group: "08",
    covers: ["js:slide-pages"],
    scenario: PHOTOS_SEGMENTS,
    settle: 2200,
    ms: 1200,
    async trigger(page) {
      await page.getByRole("radio", { name: "Albums" }).dispatchEvent("click");
      await page.waitForTimeout(80);
      await page.getByRole("radio", { name: "Favorites" }).dispatchEvent("click");
    },
  },

  // ── m-page-enter: a route change ──────────────────────────────────────────
  {
    // Dashboard -> Settings mounts the whole settings shell and its cards.
    // The recipe is an opacity fade, so the mount is the only thing that can
    // block a frame; the two are kept apart in the report.
    id: "08/page-enter-settings",
    group: "08",
    covers: ["m-page-enter"],
    scenario: DASHBOARD_CALM,
    settle: 1800,
    ms: 1200,
    async trigger(page) {
      await page.getByRole("link", { name: "Settings", exact: true }).dispatchEvent("click");
    },
  },
  {
    id: "08/page-enter-photos",
    group: "08",
    covers: ["m-page-enter"],
    scenario: DASHBOARD_CALM,
    settle: 1800,
    ms: 1200,
    async trigger(page) {
      await page
        .getByRole("navigation")
        .getByRole("link", { name: "Photos", exact: true })
        .first()
        .dispatchEvent("click");
    },
  },
];

// Group 16 — the Photos timeline.
//
// Surfaces: `pages/PhotosPage.jsx` and `components/photos/{PhotoTimeline,
// PhotoThumb,PhotoIndexStatus,PhotosFilterSheet,DayJumpModal}.jsx`.
//
// The brief's recipes for this group are m-expand (a date cluster), m-skeleton,
// m-check (a thumbnail's selection badge), m-press-row, m-late and
// m-page-enter, plus `js:timeline-scroll` (the scroll/scrub path). Two of those
// are not in these files at all, and the cases below do not claim them:
//
//   - m-skeleton: no Photos surface has one. The loading state is
//     `PhotosLoadingStatus` (a spinner + label) and, while a scan runs, a Card
//     and the index chip; `gallery/scan-running` shows both. Skeleton coverage
//     belongs to the groups that own a skeleton (06/12/13/24).
//   - m-press-row: only `SelectionActionBar.jsx` uses it (group 18's file).
//     PhotoThumb presses with `m-press`, which is group 01's recipe.
//
// So the cases prove m-page-enter (the mount), m-expand (a date cluster and
// the filter chips), m-check (selection), m-late (the index chip arriving) and
// js:timeline-scroll (a slow wheel and a fast flick), and measure the filter
// sheet and day-jump dialog (ModalCard's recipe is group 04's, so they claim
// no recipe of their own).

const TIMELINE = '[data-slot="photo-timeline"]';
/**
 * 30,000 photos: each page of 80 lands as ~11 days, ~7.5 photos each. Only
 * used where the measured window makes no request: the dev fake keeps its
 * whole world in sessionStorage (`boot.js` keepWorld) and re-serialises all
 * 30,000 photos on the main thread after any request batch, which is 600-900ms
 * of harness overhead (see the report). A case that fetched here would measure
 * that, not the page.
 */
const HUGE = { id: "gallery/huge-library", url: "/photos" };
/** 60 photos over 900 days: the ordinary library, and a cheap fake. */
const NORMAL = { id: "gallery/normal", url: "/photos" };
/** 150 photos over 60 days: the longest timeline the fake can hold cheaply. */
const SEGMENTS = { id: "gallery/segment-motion", url: "/photos" };

/**
 * Fill the timeline with loaded pages: each one is what makes a cluster fold
 * expensive (everything below has to be laid out again).
 * @param {import("@playwright/test").Page} page
 * @param {number} pages
 */
async function loadPages(page, pages = 8) {
  await page.waitForSelector(TIMELINE, { timeout: 30_000 });
  await page.waitForTimeout(700);
  for (let i = 0; i < pages; i += 1) {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(650);
  }
}

/**
 * Scroll so one day in the middle of the long timeline sits at the top of the
 * viewport, and tag it so the case's trigger finds the same one. Then wait out
 * the fake's deferred world save (it fires 300ms after the last page request
 * and takes hundreds of ms on the 30k library) so the fold is not measured
 * against harness work.
 * @param {import("@playwright/test").Page} page
 */
async function bringMidDayUp(page) {
  await page.evaluate(() => {
    const sections = [...document.querySelectorAll('[data-slot="photo-timeline"] section')];
    const target = sections[Math.floor(sections.length / 2)];
    if (!target) return;
    target.dataset.perfTarget = "1";
    // Instant, not a smooth scroll: the measured window must hold only the fold.
    window.scrollTo(0, Math.max(0, target.getBoundingClientRect().top + window.scrollY - 140));
  });
  await page.waitForTimeout(1600);
}

/** Open the toolbar's More options menu (setup only). */
async function openMoreMenu(page) {
  await page.getByRole("button", { name: "More options" }).first().dispatchEvent("click");
  await page.waitForTimeout(320);
}

/**
 * Click a toolbar control by its `aria-label` from inside the page.
 *
 * Playwright's `getByRole(...)` resolves the selector in the page and computes
 * accessible names there: on the filter sheet that was ~70ms of injected-script
 * work, inside the measured window, competing with the dialog it was opening.
 * The product pays none of it, so the press is dispatched in-page instead.
 * @param {import("@playwright/test").Page} page
 * @param {string} label
 */
async function clickToolbar(page, label) {
  await page.evaluate((wanted) => {
    const button = [...document.querySelectorAll('[data-slot="photos-toolbar"] button')]
      .find((el) => el.getAttribute("aria-label") === wanted);
    if (!button) throw new Error(`no toolbar button "${wanted}"`);
    button.click();
  }, label);
}

/**
 * Click a button by its visible text inside `rootSelector`, in the page.
 * @param {import("@playwright/test").Page} page
 * @param {string} rootSelector
 * @param {string} text
 */
async function clickText(page, rootSelector, text) {
  await page.evaluate(({ rootSelector: rootSel, text: wanted }) => {
    const root = document.querySelector(rootSel);
    if (!root) throw new Error(`no ${rootSel}`);
    const button = [...root.querySelectorAll("button")]
      .find((el) => (el.textContent || "").trim() === wanted);
    if (!button) throw new Error(`no button "${wanted}" in ${rootSel}`);
    button.click();
  }, { rootSelector, text });
}

/**
 * Fetch the second page of a 150-photo library, then come back to the top.
 * The jump to the end is deliberate: the days in the middle of the timeline
 * never come near the screen, so their thumbnails are still unloaded when the
 * measured scroll starts and fade in as they pass (the m-fade the sampler
 * needs), and both pages are already here, so the window makes no request.
 * @param {import("@playwright/test").Page} page
 */
async function primeSecondPage(page) {
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForFunction(
    () => document.querySelectorAll('[data-slot="photo-timeline"] img').length >= 100,
    null,
    { timeout: 15_000 },
  );
  await page.waitForTimeout(900);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(600);
  await page.mouse.move(640, 500);
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  // ── m-page-enter: opening Photos ──────────────────────────────────────────
  {
    // Dashboard -> Photos mounts the whole page: toolbar, filter-chip grid,
    // and the timeline's first screen (ten days, up to 36 photos, with the rest
    // of the first page sliced in after the first paint). The recipe is an
    // opacity fade, so everything that blocks a frame here is the mount.
    // Group 08 measured this mount at 135ms dev / 0-64ms bundle; this case is
    // the group that owns the content.
    id: "photos/page-enter",
    group: "16",
    covers: ["m-page-enter"],
    scenario: { id: "dashboard/calm", url: "/" },
    settle: 1800,
    ms: 1200,
    async trigger(page) {
      // In-page click: resolving a role locator here would put Playwright's
      // accessible-name scan of the dashboard in the measured window.
      await page.evaluate(() => {
        const link = [...document.querySelectorAll("a")].find(
          (a) => a.getAttribute("href") === "/photos" && a.textContent.trim() === "Photos",
        );
        if (!link) throw new Error("no Photos link");
        link.click();
      });
    },
  },

  // ── m-expand: a date cluster in a long timeline ───────────────────────────
  {
    // Collapse a day in the middle of 97 loaded days (817 photos, 46,740px of
    // timeline): the grid row goes 1fr -> 0fr, so every day below it has to be
    // positioned again, in the page scroller.
    id: "photos/timeline-collapse-day",
    group: "16",
    covers: ["m-expand"],
    scenario: HUGE,
    ready: TIMELINE,
    settle: 900,
    ms: 800,
    async setup(page) {
      await loadPages(page);
      await bringMidDayUp(page);
    },
    async trigger(page) {
      await page
        .locator('section[data-perf-target="1"] button[aria-label^="Collapse "]')
        .first()
        .dispatchEvent("click");
    },
  },
  {
    // The same cluster opening again: 0fr -> 1fr, with the rest of the
    // timeline moving down under it.
    id: "photos/timeline-expand-day",
    group: "16",
    covers: ["m-expand"],
    scenario: HUGE,
    ready: TIMELINE,
    settle: 900,
    ms: 800,
    async setup(page) {
      await loadPages(page);
      await bringMidDayUp(page);
      await page
        .locator('section[data-perf-target="1"] button[aria-label^="Collapse "]')
        .first()
        .dispatchEvent("click");
      await page.waitForTimeout(450);
    },
    async trigger(page) {
      await page
        .locator('section[data-perf-target="1"] button[aria-label^="Expand "]')
        .first()
        .dispatchEvent("click");
    },
  },

  // ── m-check: picking a thumbnail ──────────────────────────────────────────
  {
    // Select mode on, then one tap on a cell: its check badge scales and fades
    // in (m-check) while the selection bar's count moves (group 18's file).
    id: "photos/select-thumb",
    group: "16",
    covers: ["m-check"],
    scenario: NORMAL,
    ready: TIMELINE,
    settle: 900,
    ms: 500,
    async setup(page) {
      await page.getByRole("button", { name: "Select", exact: true }).first().dispatchEvent("click");
      await page.waitForTimeout(450);
      await page.locator(`${TIMELINE} button[aria-label*="IMG_"]`).first().waitFor({ timeout: 8_000 });
    },
    async trigger(page) {
      await page.locator(`${TIMELINE} button[aria-label*="IMG_"]`).first().dispatchEvent("click");
    },
  },

  // ── m-late: the scan status chip arriving ─────────────────────────────────
  {
    // Rescan runs for 5s. Pressing it mounts the index chip in the toolbar
    // (m-late: fade + 4px rise) and swaps the menu row's label (group 18's
    // m-swap in PhotosToolbar). The chip is what the person sees while a scan
    // runs, so this is the loading state's real animation.
    id: "photos/index-status-rescan",
    group: "16",
    covers: ["m-late"],
    scenario: { id: "gallery/scan-finishes", url: "/photos" },
    ready: TIMELINE,
    settle: 900,
    ms: 900,
    async setup(page) {
      await page.waitForTimeout(400);
      await openMoreMenu(page);
    },
    async trigger(page) {
      await page.getByRole("menuitem", { name: /Rescan drives/ }).first().dispatchEvent("click");
    },
  },

  // ── The filter sheet (ModalCard's recipe is group 04's) ───────────────────
  {
    // Filters opens a tall sheet: four sections of buttons, the camera and
    // facet queries, and the map placeholder the sheet only fills once it is
    // scrolled near. The sheet and its queries are this group's content.
    id: "photos/filter-sheet-open",
    group: "16",
    scenario: NORMAL,
    ready: TIMELINE,
    settle: 900,
    ms: 900,
    async trigger(page) {
      await clickToolbar(page, "Filters");
    },
  },
  {
    // Apply a real filter from the sheet: the list re-queries (Videos only)
    // while the chip row unfolds above it (m-expand) and its chips land
    // (m-late). This is the filter round trip a person actually makes.
    id: "photos/apply-filter",
    group: "16",
    covers: ["m-expand", "m-late"],
    scenario: NORMAL,
    ready: TIMELINE,
    settle: 900,
    ms: 1200,
    async setup(page) {
      await page.getByRole("button", { name: "Filters", exact: true }).first().dispatchEvent("click");
      await clickText(page, '[role="dialog"]', "Videos");
      // Past the map's deferred mount (250ms after the sheet) so the measured
      // window holds Apply, not Leaflet.
      await page.waitForTimeout(700);
    },
    async trigger(page) {
      await clickText(page, '[role="dialog"]', "Apply");
    },
  },

  // ── The day-jump dialog ───────────────────────────────────────────────────
  {
    // More options -> Jump to a day. The menu is opened in setup; the window
    // holds the dialog's entrance over the long timeline.
    id: "photos/day-jump-open",
    group: "16",
    scenario: SEGMENTS,
    ready: TIMELINE,
    settle: 900,
    ms: 700,
    async setup(page) {
      await openMoreMenu(page);
    },
    async trigger(page) {
      await page.getByRole("menuitem", { name: /Jump to a day/ }).first().dispatchEvent("click");
    },
  },

  // ── js:timeline-scroll: a real scroll through the timeline ────────────────
  {
    // A slow wheel: one notch every ~70ms, so every frame draws new cells and
    // their thumbnails fade in as they come near the screen, with both pages
    // of the library already loaded.
    id: "photos/scroll-wheel",
    group: "16",
    covers: ["js:timeline-scroll"],
    scenario: SEGMENTS,
    ready: TIMELINE,
    settle: 1200,
    ms: 1600,
    async setup(page) {
      await primeSecondPage(page);
    },
    async trigger(page) {
      for (let i = 0; i < 14; i += 1) {
        await page.mouse.wheel(0, 320);
        await page.waitForTimeout(70);
      }
      await page.waitForTimeout(250);
    },
  },
  {
    // A fast flick: fourteen wheel events back to back (a trackpad's momentum
    // burst), then the scroll comes to rest. Same page, same sampler; the
    // difference is how much of the timeline crosses the viewport per frame.
    id: "photos/scroll-flick",
    group: "16",
    covers: ["js:timeline-scroll"],
    scenario: SEGMENTS,
    ready: TIMELINE,
    settle: 1200,
    ms: 1600,
    async setup(page) {
      await primeSecondPage(page);
    },
    async trigger(page) {
      for (let i = 0; i < 14; i += 1) await page.mouse.wheel(0, 700);
      await page.waitForTimeout(600);
    },
  },
];

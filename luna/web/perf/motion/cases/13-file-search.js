// Group 13 — Search overlay (`luna/web/src/components/files/FileSearch.jsx`,
// `FileSearchRow.jsx`, `FileSearchStatus.jsx`, `FileSearchButton.jsx`).
//
// The overlay is a portal mounted at the app shell, so opening it is a dialog
// entrance plus a scrim over whatever page is behind. Its content states are a
// hint, three skeleton rows, a grouped result list, an empty state and an
// error notice; the list is a measured-height scroller (`m-resize-y`) so the
// panel glides between those states instead of jumping.
//
// Cases, one per animation behaviour:
//
//   m-dialog + m-scrim   the entrance over a 5,000-file folder and in dark mode
//   m-skeleton           the first keystroke: hint -> three placeholder rows
//   m-resize-y           a result set that grows (hint -> skeleton -> 23 rows),
//                        one that shrinks (23 rows -> 1, and 100 -> 1), and one
//                        refined in place (100 -> 100)
//   m-late               the "nothing matched" empty state replacing the list
//   m-dialog + m-scrim   the exit while a search is still on its way, with the
//                        answer landing after the overlay has unmounted
//
// `m-fade` is in this group's recipe list but no FileSearch file uses it: the
// empty state and the error notice are `PageNotice`/`EmptyState`, which fade in
// with `m-late` (see the report).

const INPUT = 'input[aria-label="Search for a file"]';
const PANEL = '[data-slot="file-search-panel"]';
const ITEM = '[data-slot="file-search-item"]';

/**
 * Click the header search button. HeaderCard keeps an aria-hidden measuring
 * copy of its buttons, so click the one a person can reach - the same rule the
 * component's own searchTrigger() uses - and do it in one task, so the measured
 * window holds the overlay's entrance and not Playwright's hit test.
 */
async function clickTrigger(page) {
  await page.evaluate(() => {
    const all = [...document.querySelectorAll('[data-slot="file-search-trigger"]')];
    const el = all.find((node) => !node.closest('[aria-hidden="true"]')) ?? all[0];
    /** @type {HTMLElement | undefined} */ (el?.querySelector("button"))?.click();
  });
}

/** 5,000 files in one folder: the page behind the overlay is the heavy one. */
const BIG = { id: "files/thousands", url: "/files/d1?path=Big" };
/** A demo drive with a handful of files. */
const DEMO = { id: "files/search-results", url: "/files" };
/** Dark mode, Documents on the demo drive. */
const DARK = { id: "files/look-dark", url: "/files/d1?path=Documents" };
/** 6s search latency: the skeleton stays up for the whole window. */
const SLOW = { id: "files/search-slow", url: "/files" };
/** 1,500 `report N.txt` files, answer capped at 100. */
const MANY = { id: "files/search-many", url: "/files" };
/** Search answers 500. */
const FAIL = { id: "files/search-error", url: "/files" };

/** Open the overlay the cheap way and let the entrance finish. */
async function openOverlay(page) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await clickTrigger(page);
    const opened = await page
      .locator(PANEL)
      .first()
      .waitFor({ timeout: 1_500 })
      .then(() => true, () => false);
    if (opened) break;
    if (attempt === 3) throw new Error("the search overlay did not open");
  }
  await page.waitForTimeout(450);
}

/** Type a whole query and wait for its answer to be painted. */
async function searchFor(page, text, { rows = null, timeout = 8_000 } = {}) {
  await page.locator(INPUT).first().fill(text);
  if (rows === 0) {
    await page.locator(ITEM).first().waitFor({ state: "detached", timeout }).catch(() => {});
    await page.waitForTimeout(250);
    return;
  }
  await page.waitForFunction(
    (want) => document.querySelectorAll('[data-slot="file-search-item"]').length >= want,
    rows ?? 1,
    { timeout },
  );
  await page.waitForTimeout(350);
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    // Opening over the 5,000-file folder. The dialog and its scrim enter
    // together; the page behind is the most expensive one the app has.
    id: "search/open-overlay",
    group: "search",
    covers: ["m-dialog", "m-scrim"],
    scenario: BIG,
    ready: "li[data-file-path]",
    settle: 1200,
    ms: 1200,
    async trigger(page) {
      await clickTrigger(page);
    },
  },
  {
    // The same entrance on the dark surface, where the scrim is the other
    // token; proves the scrim is still opacity-only in both themes.
    id: "search/open-overlay-dark",
    group: "search",
    covers: ["m-dialog", "m-scrim"],
    scenario: DARK,
    ready: 'button[aria-label="Search"]',
    settle: 800,
    ms: 1200,
    async trigger(page) {
      await clickTrigger(page);
    },
  },
  {
    // First keystroke on a slow drive: the hint is replaced by three
    // placeholder rows (m-skeleton) and the panel grows to them (m-resize-y).
    id: "search/first-keystroke",
    group: "search",
    covers: ["m-skeleton", "m-resize-y"],
    scenario: SLOW,
    ready: 'button[aria-label="Search"]',
    settle: 700,
    ms: 900,
    async setup(page) {
      await openOverlay(page);
    },
    async trigger(page) {
      await page.locator(INPUT).first().fill("ph");
    },
  },
  {
    // A fresh answer on a long list: skeleton -> the first 12 rows -> all 23.
    // The panel body is a measured height, so the list grows with m-resize-y.
    id: "search/results-grow",
    group: "search",
    covers: ["m-resize-y", "m-late"],
    scenario: MANY,
    ready: 'button[aria-label="Search"]',
    settle: 700,
    ms: 900,
    async setup(page) {
      await openOverlay(page);
    },
    async trigger(page) {
      // 23 files: the numbers that contain 00 (100, 200, ... 1000, 1001,
      // 1100, ...). A realistic results pane, just past the 12-row first paint.
      await page.locator(INPUT).first().fill("report 00");
    },
  },
  {
    // Narrowing a 23-row answer to one row: the list shrinks back with
    // m-resize-y, one measured height per frame.
    id: "search/results-shrink",
    group: "search",
    covers: ["m-resize-y"],
    scenario: MANY,
    ready: 'button[aria-label="Search"]',
    settle: 700,
    ms: 1000,
    async setup(page) {
      await openOverlay(page);
      await searchFor(page, "report 00", { rows: 23 });
    },
    async trigger(page) {
      await page.locator(INPUT).first().fill("report 005");
    },
  },
  {
    // The same shrink from the capped 100-row answer: the panel is already at
    // its max height, so the transition runs over a much larger subtree.
    id: "search/results-shrink-long",
    group: "search",
    covers: ["m-resize-y"],
    scenario: MANY,
    ready: 'button[aria-label="Search"]',
    settle: 700,
    ms: 1000,
    async setup(page) {
      await openOverlay(page);
      await searchFor(page, "report", { rows: 100 });
      // Let the full answer land, so the list on screen is the steady one.
      await page.waitForTimeout(900);
    },
    async trigger(page) {
      await page.locator(INPUT).first().fill("report 005");
    },
  },
  {
    // Refining one long answer into another, 100 rows replaced by 100 (90 of
    // them different files). Measured for its commit rather than a recipe: the
    // only motion is the paged height (m-resize-y, proved above), which is the
    // clock this commit is measured with.
    id: "search/results-refine",
    group: "search",
    covers: ["m-resize-y"],
    scenario: MANY,
    ready: 'button[aria-label="Search"]',
    settle: 700,
    ms: 900,
    async setup(page) {
      await openOverlay(page);
      await searchFor(page, "report", { rows: 100 });
      await page.waitForTimeout(900);
    },
    async trigger(page) {
      await page.locator(INPUT).first().fill("report 0");
    },
  },
  {
    // Nothing matched: the single result is replaced by the empty state, which
    // fades in with m-late while the panel grows to it. The empty state is only
    // true once the *full* answer has landed, and that search is debounced by
    // 700ms, so the window has to cover ~1s of waiting before the fade.
    id: "search/no-results",
    group: "search",
    covers: ["m-late", "m-resize-y"],
    scenario: DEMO,
    ready: 'button[aria-label="Search"]',
    settle: 700,
    ms: 1700,
    async setup(page) {
      await openOverlay(page);
      await searchFor(page, "notes", { rows: 1 });
    },
    async trigger(page) {
      await page.locator(INPUT).first().fill("zzzz");
    },
  },
  {
    // The search fails: the error notice mounts inside the panel (m-late). The
    // query retries once before it reports the error, at about +1.1s, so the
    // window covers that rather than the request itself.
    id: "search/error",
    group: "search",
    covers: ["m-late"],
    scenario: FAIL,
    ready: 'button[aria-label="Search"]',
    settle: 700,
    ms: 1800,
    async setup(page) {
      await openOverlay(page);
    },
    async trigger(page) {
      await page.locator(INPUT).first().fill("notes");
    },
  },
  {
    // Closing while the answer is on its way: the exit animation runs, the
    // overlay unmounts, and the answer lands afterwards with nothing on screen
    // to animate. 600ms of latency puts the arrival well past the 170ms exit.
    id: "search/close-in-flight",
    group: "search",
    covers: ["m-dialog", "m-scrim"],
    scenario: DEMO,
    ready: 'button[aria-label="Search"]',
    settle: 700,
    ms: 1400,
    async setup(page) {
      await openOverlay(page);
      await page.evaluate(() => /** @type {any} */ (window).__lunaFake.setLatency(600));
    },
    async trigger(page) {
      await page.locator(INPUT).first().fill("notes");
      // The skeleton is up and the request is in flight.
      await page.waitForTimeout(120);
      await page.keyboard.press("Escape");
    },
  },
  {
    // Typing fast: five keystrokes in a few frames, each cancelling the last
    // request. The rows arrive once, with the first answer that lands.
    id: "search/fast-typing",
    group: "search",
    covers: ["m-late", "m-resize-y"],
    scenario: DEMO,
    ready: 'button[aria-label="Search"]',
    settle: 700,
    ms: 900,
    async setup(page) {
      await openOverlay(page);
    },
    async trigger(page) {
      await page.locator(INPUT).first().pressSequentially("notes", { delay: 0 });
    },
  },
];

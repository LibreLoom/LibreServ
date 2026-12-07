// Group 15: the file operations dock.
//
// The card above the navbar that lists running and troubled file work
// (`components/files/fileOps/*`, motion vocabulary in `lib/fileOps/motion.js`).
// Every animation here is Motion, so the recipe is `js:file-ops`; the one CSS
// recipe is `m-position-y`, the card lifting above the photos selection pill.
//
// The cases drive real work against the fake:
//   - `files/copy-job`: a folder copied to another drive (8s job), so the card
//     mounts, grows, ticks and finishes on its own schedule;
//   - `files/copy-fails-drive-full`: the same copy to a drive with 2 MB free,
//     which fails partway and waits for "Clear" (the only dismissal the card
//     offers on a row that carries a problem);
//   - `files/upload-many-clashes`: 15 files whose names are taken, so the card
//     shows one decision plus "14 more problems" behind the problems modal.
//
// A "remove" request (restore from Trash, delete permanently, empty Trash) also
// goes through the card, but a plain delete to Trash is a mutation and never
// shows one — which is why no case drives it.
//
// The dev server reloads the page whenever any worker's edit lands, and the
// fake lunad lives in the page: a reload wipes the jobs. Each setup is
// therefore re-runnable, and marked, so a reloaded run redoes its work instead
// of measuring a page that lost it.

const BROWSER = '[data-slot="file-browser"]';
const DOCK = '[data-slot="file-ops-dock"]';

/** The file browser's selection toolbar (its Copy/Move/Trash act on the selection). */
const selectionToolbar = (page) => page.getByRole("toolbar", { name: "Actions for selected files" });

/**
 * Select one row in the browser, open Copy, choose the second drive. Any
 * earlier selection is cleared first, or the copy would carry both folders.
 */
async function startCopy(page, name) {
  const clear = selectionToolbar(page).getByRole("button", { name: "Clear", exact: true });
  if (await clear.count()) await clear.first().dispatchEvent("click").catch(() => {});
  await page.getByRole("checkbox", { name: new RegExp(`^Select ${name}`) }).first().dispatchEvent("click");
  await page.waitForTimeout(120);
  await selectionToolbar(page).getByRole("button", { name: "Copy", exact: true }).first().dispatchEvent("click");
  await page.getByRole("button", { name: "Start copying" }).waitFor({ timeout: 4_000 });
  // The destination picker starts on the source folder; the Backup drive root
  // is the place a copy runs into (a name clash there would pause the job).
  await page.locator('[role="dialog"] button[aria-expanded="false"]').first().dispatchEvent("click");
  await page.getByRole("option", { name: /Backup drive/ }).first().dispatchEvent("click");
  await page.waitForTimeout(150);
}

/** The final click of the copy dialog; the card mounts ~340ms after it. */
async function confirmCopy(page) {
  await page.getByRole("button", { name: "Start copying" }).dispatchEvent("click");
}

/**
 * Open the card's details, retrying: a reload (or a card that was not up yet)
 * must not leave the case measuring a collapsed card.
 */
async function expandDock(page, rows = 1) {
  const show = page.getByRole("button", { name: "Show details" });
  for (let i = 0; i < 24; i += 1) {
    if ((await page.locator('[data-slot="file-op-row"]').count()) >= rows) return;
    if (await show.count()) await show.first().dispatchEvent("click").catch(() => {});
    await page.waitForTimeout(250);
  }
}

/**
 * Run a case's setup, redoing it from a fresh page when the dev server
 * reloaded underneath (any worker's edit does that, and the reload drops the
 * in-page fake's jobs).
 *
 * Every case also clears the job ids the runner keeps in sessionStorage before
 * the app boots. The runner reuses one tab for the whole suite, so without
 * this a previous case's copy jobs are "restored" on the next page load into
 * rows reading "Luna has no record of this copy any more", and this group's
 * jobs would follow it into the next group's cases.
 */
function prepare(work) {
  return async (page) => {
    await page.addInitScript(() => {
      try {
        window.sessionStorage.removeItem("luna.fileOps.jobs");
      } catch {
        // Storage can be blocked; the jobs simply don't survive the reload.
      }
    });
    const url = page.url();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (attempt > 1) {
        await page.goto(url, { waitUntil: "domcontentloaded" });
        await page.waitForSelector(BROWSER, { timeout: 20_000 });
        await page.waitForTimeout(900);
      }
      await page.evaluate(() => {
        /** @type {any} */ (window).__g15boot = true;
      });
      await work(page);
      const reloaded = await page.evaluate(() => !(/** @type {any} */ (window).__g15boot));
      if (!reloaded) return;
    }
  };
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    // A job starting: the card springs up from below the page (28px + scale),
    // the summary mounts with it, and the copy dialog leaves over the same
    // frames.
    id: "file-ops/dock-in",
    group: "file-ops",
    covers: ["js:file-ops"],
    scenario: { id: "files/copy-job", url: "/files/d1?path=Photos" },
    ready: BROWSER,
    settle: 900,
    // Card mounts at ~340ms, its spring ends at ~680ms; the tail is quiet.
    ms: 900,
    setup: prepare((page) => startCopy(page, "2024")),
    async trigger(page) {
      await confirmCopy(page);
    },
  },
  {
    // "Show details" on a running copy: the rows section grows from 0, the row
    // grows to its own height, and the progress bar unfolds inside it.
    id: "file-ops/dock-expand",
    group: "file-ops",
    covers: ["js:file-ops"],
    scenario: { id: "files/copy-job", url: "/files/d1?path=Photos" },
    ready: BROWSER,
    settle: 900,
    ms: 700,
    setup: prepare(async (page) => {
      await startCopy(page, "2024");
      await confirmCopy(page);
      await page.getByRole("button", { name: "Show details" }).waitFor({ timeout: 6_000 });
      await page.waitForTimeout(300);
    }),
    async trigger(page) {
      await page.getByRole("button", { name: "Show details" }).dispatchEvent("click");
    },
  },
  {
    // A second job starting while the first runs: a new row grows into the
    // stack and the card grows to hold both. This is the case that shows what
    // a per-row height animation costs when two rows move at once.
    id: "file-ops/second-job",
    group: "file-ops",
    covers: ["js:file-ops"],
    scenario: { id: "files/copy-job", url: "/files/d1?path=Photos" },
    ready: BROWSER,
    settle: 900,
    ms: 900,
    setup: prepare(async (page) => {
      await startCopy(page, "2024");
      await confirmCopy(page);
      await expandDock(page);
      await page.waitForTimeout(200);
      await startCopy(page, "2025");
    }),
    async trigger(page) {
      await confirmCopy(page);
    },
  },
  {
    // A row leaving when there is nothing left to do with it: "Clear" on a
    // failed copy takes the row out (its own exit) and the card with it, since
    // it was the last operation.
    id: "file-ops/row-leave",
    group: "file-ops",
    covers: ["js:file-ops"],
    scenario: { id: "files/copy-fails-drive-full", url: "/files/d1?path=Photos" },
    ready: BROWSER,
    settle: 900,
    ms: 700,
    setup: prepare(async (page) => {
      await startCopy(page, "2024");
      await confirmCopy(page);
      // The drive fills at ~46% of a 6s job, so the failure lands at ~3s.
      await page.waitForFunction(
        () => document.querySelector('[data-slot="file-ops-dock"]')?.textContent.includes("Some files need you"),
        null,
        { timeout: 12_000 },
      );
      await expandDock(page);
      await page.waitForTimeout(250);
    }),
    async trigger(page) {
      await page
        .locator(DOCK)
        .getByRole("button", { name: "Clear", exact: true })
        .first()
        .dispatchEvent("click");
    },
  },
  {
    // RollingText swapping a phase label, driven by a real interaction: Cancel
    // on a running copy turns "Copying 2024 to Backup drive" into "Cancelled"
    // and the header into "Stopped", while the progress bar leaves the row.
    id: "file-ops/label-cancel",
    group: "file-ops",
    covers: ["js:file-ops"],
    scenario: { id: "files/copy-job", url: "/files/d1?path=Photos" },
    ready: BROWSER,
    settle: 900,
    // The sampler collects at frame 2 and again at 35% of the window. The
    // swap is 150-300ms long, so a 500ms window guarantees the later collect
    // lands inside it (a 700ms window measured nothing in one run of three).
    ms: 500,
    setup: prepare(async (page) => {
      await startCopy(page, "2024");
      await confirmCopy(page);
      await expandDock(page);
      // Let the expansion settle, and be sure the job has a percentage so the
      // bar is determinate when it leaves.
      await page.waitForTimeout(300);
      await page.waitForFunction(
        () => Number(document.querySelector('[data-slot="file-op-progress"]')?.getAttribute("aria-valuenow") || 0) > 0,
        null,
        { timeout: 6_000 },
      );
    }),
    async trigger(page) {
      await page.locator(DOCK).getByRole("button", { name: "Cancel", exact: true }).first().dispatchEvent("click");
    },
  },
  {
    // The problems modal: 15 uploads whose names are taken. Opening "14 more
    // problems" mounts every decision row (each with three buttons and its
    // tooltip) in one commit over the expanded card.
    id: "file-ops/problems-modal",
    group: "file-ops",
    covers: ["js:file-ops"],
    scenario: { id: "files/upload-many-clashes", url: "/files/d1?path=Documents" },
    ready: BROWSER,
    settle: 1_200,
    ms: 900,
    setup: prepare(async (page) => {
      const files = Array.from({ length: 15 }, (_, i) => ({
        name: `scan ${String(i + 1).padStart(2, "0")}.pdf`,
        mimeType: "application/pdf",
        buffer: Buffer.from("%PDF-1.4 perf case"),
      }));
      await page.locator('input[aria-label="Add files"]').first().setInputFiles(files);
      await page.getByRole("button", { name: "Show details" }).waitFor({ timeout: 8_000 });
      await expandDock(page);
      await page.getByRole("button", { name: /more problems/ }).waitFor({ timeout: 4_000 });
      await page.waitForTimeout(400);
    }),
    async trigger(page) {
      await page.getByRole("button", { name: /more problems/ }).first().dispatchEvent("click");
    },
  },
  {
    // The card lifting above the photos selection pill (m-position-y: a
    // transition on `bottom`, driven by --file-ops-lift). A copy keeps running
    // across the route change; picking a photo mounts the pill, and the card
    // moves up out of its way.
    id: "file-ops/lift-above-selection",
    group: "file-ops",
    covers: ["m-position-y", "js:file-ops"],
    scenario: { id: "files/copy-job", url: "/files/d1?path=Photos" },
    ready: BROWSER,
    settle: 900,
    ms: 800,
    setup: prepare(async (page) => {
      await startCopy(page, "2024");
      await confirmCopy(page);
      await page.waitForSelector(DOCK, { timeout: 6_000 });
      // In-app navigation, so the card (mounted above the routes) keeps its job.
      await page.locator('a[href="/photos"]').first().dispatchEvent("click");
      await page.locator('button[aria-label*="IMG_"]').first().waitFor({ timeout: 8_000 });
      await page.waitForTimeout(700);
    }),
    async trigger(page) {
      // A shift-click selects instead of opening the photo.
      await page.locator('button[aria-label*="IMG_"]').first().dispatchEvent("click", { shiftKey: true });
    },
  },
  {
    // Under load: two copies plus an upload, and an expanded card, sampled
    // while all three run. The store emits progress every 100ms, so this
    // window holds ~20 emits, each a React commit over the card and its rows.
    id: "file-ops/ticks-three-ops",
    group: "file-ops",
    covers: ["js:file-ops"],
    scenario: { id: "files/copy-job", url: "/files/d1?path=Photos" },
    ready: BROWSER,
    settle: 900,
    ms: 2_000,
    setup: prepare(async (page) => {
      await startCopy(page, "2024");
      await confirmCopy(page);
      await expandDock(page);
      await page.waitForTimeout(200);
      await startCopy(page, "2025");
      await confirmCopy(page);
      await expandDock(page, 2);
      // A third operation, from the other runner: three files uploaded
      // slowly, so the upload is still going when the window opens.
      await page.evaluate(() => /** @type {any} */ (window).__lunaFake.setLatency(1500));
      await page.locator('input[aria-label="Add files"]').first().setInputFiles(
        ["perf note 1.txt", "perf note 2.txt", "perf note 3.txt"].map((name) => ({
          name,
          mimeType: "text/plain",
          buffer: Buffer.from("perf case"),
        })),
      );
      await page.waitForFunction(
        () => document.querySelectorAll('[data-slot="file-op-row"]').length === 3,
        null,
        { timeout: 10_000 },
      );
      await page.waitForTimeout(400);
    }),
    // The ticks are the animation; the window only has to hold several.
    async trigger() {},
  },
];

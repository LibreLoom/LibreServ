// Group 06: spinners and progress.
//
// The comet spinner (`Spinner`), the dot-matrix loader (`DotMatrixLoader`), the
// route loading bar (`LoadingBar`) and `LinearProgress` (indeterminate bars and
// its determinate fill). Almost every recipe here loops forever, so the cases
// do three things: pace frames while it runs, show that the animation touches
// only compositor properties, and (separately) the idle audit shows it stops.
//
// The surfaces are real except `spinners/comet-density`, which is a deliberate
// recipe-density probe (a page never shows a list of spinners; see the report).

/** Wait until a LinearProgress reports a real value, so a tick happens in the window. */
async function waitForPercent(page, min) {
  await page.waitForFunction(
    (want) => {
      const bar = document.querySelector('[data-slot="file-op-progress"]');
      return Number(bar?.getAttribute("aria-valuenow") || 0) >= want;
    },
    min,
    { timeout: 20_000 },
  );
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    id: "spinners/folder-open",
    group: "spinners",
    // The breadcrumb spinner while a folder's listing is on its way, and the
    // route bars for the navigation, in one window. Same page component, so the
    // window is the spinner and not a page mount. The navigation also carries
    // the route bar's own rise-in and sink-out (`m-loading-bar`).
    covers: ["m-comet-dot", "m-loading-bar", "m-progress-bar-1", "m-progress-bar-2"],
    scenario: { id: "files/upload-ok", url: "/files/d1?path=Documents" },
    ready: "main",
    ms: 900,
    async setup(page) {
      // A cold drive answers in ~1.5s, so the spinner is still up when the
      // sampler starts and the listing lands inside the window.
      await page.evaluate(() => /** @type {any} */ (window).__lunaFake.setLatency(1500));
    },
    async trigger(page) {
      await page.getByText("Taxes", { exact: true }).first().dispatchEvent("click");
    },
  },
  {
    id: "spinners/comet-button-save",
    group: "spinners",
    // The comet inside a Button while its request is in flight: eight dots on a
    // 16px grid, the smallest place it runs.
    covers: ["m-comet-dot"],
    scenario: { id: "settings/edit-user", url: "/settings#users" },
    ready: 'button[aria-label="Edit Sam"]',
    ms: 700,
    async setup(page) {
      await page.locator('button[aria-label="Edit Sam"]').first().dispatchEvent("click");
      await page.waitForTimeout(450);
      // Make the form dirty so Save is enabled, then slow the PATCH down.
      await page.locator('input[name="edit-user-name"]').fill("Sammy");
      await page.evaluate(() => /** @type {any} */ (window).__lunaFake.setLatency(2500));
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Save changes" }).dispatchEvent("click");
    },
  },
  {
    id: "spinners/comet-density",
    group: "spinners",
    // A density probe, not an app surface: eight copies of the spinner the page
    // itself rendered, i.e. 72 dot animations at once (nine comets). No real
    // screen shows a list of spinners; this proves the recipe's cost when
    // several long-loading surfaces are on screen together. Eight is the most
    // the sampler can carry: its own `getAnimations`/`getKeyframes` collect
    // stalls the main thread beyond that (see the report).
    covers: ["m-comet-dot"],
    scenario: { id: "files/listing-slow", url: "/files/d1" },
    ready: '[data-slot="spinner"]',
    ms: 900,
    async trigger(page) {
      await page.evaluate(() => {
        const source = document.querySelector('[data-slot="spinner"]');
        if (!source) return;
        const host = document.createElement("div");
        host.id = "motion-spinner-density";
        host.setAttribute("aria-hidden", "true");
        host.style.cssText =
          "position:fixed;inset:0;z-index:2147483000;display:grid;" +
          "grid-template-columns:repeat(8,1fr);grid-auto-rows:76px;place-items:center;" +
          "background:var(--surface-primary)";
        for (let i = 0; i < 8; i += 1) {
          const clone = source.cloneNode(true);
          clone.removeAttribute("role");
          clone.removeAttribute("aria-label");
          clone.style.width = "20px";
          clone.style.height = "20px";
          host.append(clone);
        }
        document.body.append(host);
      });
    },
  },
  {
    id: "spinners/skeleton-search",
    group: "spinners",
    // Three placeholder rows pulse while a slow search answers.
    covers: ["m-skeleton"],
    scenario: { id: "files/search-slow", url: "/files" },
    ready: 'button[aria-label="Search"]',
    ms: 900,
    async setup(page) {
      await page.getByRole("button", { name: "Search", exact: true }).first().dispatchEvent("click");
      await page.locator('input[aria-label="Search for a file"]').first().waitFor({ timeout: 4_000 });
    },
    async trigger(page) {
      await page.locator('input[aria-label="Search for a file"]').first().fill("ph");
    },
  },
  {
    id: "spinners/dot-matrix",
    group: "spinners",
    // A fullscreen form editor shows the dot-matrix wave while the form loads.
    covers: ["js:dot-matrix-loader"],
    scenario: { id: "files/edit-form", url: "/files/d1?path=Viewers" },
    ready: "main",
    ms: 1000,
    async setup(page) {
      await page.evaluate(() => /** @type {any} */ (window).__lunaFake.setLatency(2500));
    },
    async trigger(page) {
      await page.getByText("rsvp.lunaform", { exact: true }).first().dispatchEvent("click");
    },
  },
  {
    id: "spinners/spin-erase",
    group: "spinners",
    // A rotating icon on the erase progress sheet.
    covers: ["m-spin"],
    scenario: { id: "format/refresh-mid-format", url: "/files" },
    ready: "main",
    ms: 700,
    async trigger(page) {
      await page.getByRole("button", { name: /Show progress/i }).first().dispatchEvent("click");
    },
  },
  {
    id: "progress/search-updating",
    group: "progress",
    // The indeterminate bar under the search toolbar while a new answer is on
    // its way over an existing list.
    covers: ["m-progress-bar-1", "m-progress-bar-2"],
    scenario: { id: "files/search-results", url: "/files" },
    ready: 'button[aria-label="Search"]',
    ms: 900,
    async setup(page) {
      await page.getByRole("button", { name: "Search", exact: true }).first().dispatchEvent("click");
      const input = page.locator('input[aria-label="Search for a file"]').first();
      await input.waitFor({ timeout: 4_000 });
      await input.fill("ph");
      await page.waitForSelector('[data-slot="file-search-item"]', { timeout: 6_000 });
      await page.evaluate(() => /** @type {any} */ (window).__lunaFake.setLatency(1500));
    },
    async trigger(page) {
      // A second query: the old rows stay, the updating bar appears.
      await page.locator('input[aria-label="Search for a file"]').first().fill("pho");
    },
  },
  {
    id: "progress/copy-tick",
    group: "progress",
    // A determinate fill redrawn on every progress emit, in the file-ops dock
    // during a real 8s copy.
    covers: ["m-progress-scale"],
    scenario: { id: "files/copy-job", url: "/files/d1?path=Photos" },
    ready: "main",
    ms: 2000,
    async setup(page) {
      await page.getByRole("button", { name: "Copy 2024", exact: true }).first().dispatchEvent("click");
      await page.getByRole("button", { name: "Start copying" }).waitFor({ timeout: 4_000 });
      // The destination picker opens on the source folder, where "2024"
      // already exists (a name clash would pause the job before any percent).
      await page.locator('[role="dialog"] button[aria-expanded="false"]').first().dispatchEvent("click");
      await page.getByRole("option", { name: /Backup drive/ }).first().dispatchEvent("click");
      await page.getByRole("button", { name: "Start copying" }).dispatchEvent("click");
      await page.getByRole("button", { name: "Show details" }).waitFor({ timeout: 6_000 });
      await page.getByRole("button", { name: "Show details" }).dispatchEvent("click");
      await waitForPercent(page, 15);
    },
    // The ticks are the animation; the window only has to hold a few of them.
    async trigger() {},
  },
  {
    id: "progress/setup-step-fill",
    group: "progress",
    // The account step's sub-step bar: one segment fills 0 -> 100% on each
    // Continue. The only width-animating surface the fake can reach
    // (LinearProgress's determinate fill is mailbak-only).
    covers: ["m-progress-fill"],
    scenario: { id: "setup/full-walkthrough", url: "/setup" },
    ready: '[data-slot="setup-page"]',
    ms: 500,
    async setup(page) {
      await page.getByRole("button", { name: /Begin setup/ }).dispatchEvent("click");
      // The system check runs on arrival; Continue unlocks when it passes.
      await page.waitForFunction(
        () => {
          const button = [...document.querySelectorAll("button")].find((node) =>
            node.textContent.trim().startsWith("Continue"),
          );
          return Boolean(button) && !button.disabled;
        },
        null,
        { timeout: 15_000 },
      );
      await page.getByRole("button", { name: /^Continue$/ }).first().dispatchEvent("click");
      await page.locator('input[name="display_name"]').waitFor({ timeout: 6_000 });
      await page.locator('input[name="display_name"]').fill("Alex");
    },
    async trigger(page) {
      // Sub-step 1 to 2: the first segment's width goes 0% -> 100%.
      await page.getByRole("button", { name: /^Continue$/ }).first().dispatchEvent("click");
    },
  },
];

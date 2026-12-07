// Group 26: sign-in, 404 and the share pages.
//
// One case per animation behaviour this group owns:
//   - the sign-in error area expanding (`m-clamp-fade`, max-height) on a
//     failed sign-in, and the pending state a submit puts the page in;
//   - the 404 moon line fading in when the phase sweep settles
//     (`m-slow-fade`, 600ms);
//   - the sharing sheet opening and closing on a subject shared with 30
//     people and 8 links (the `m-dialog` entrance and exit);
//   - the Shared page's table re-rendering under the search filter while the
//     row FLIP runs;
//   - a password-protected public link opening (`m-late`), which is the guest
//     page's only entrance animation.
//
// Clicks are dispatched so Playwright's actionability waits stay outside the
// measured window; text is typed with real keyboard input because the filter
// case must exercise the real input path. Every locator wait carries its own
// short timeout: the runner's test timeout is two hours, so a locator that
// never resolves would stall the whole pass instead of failing the case.

const TIMEOUT = 15_000;

const USERNAME = 'input[name="username"]';
const PASSWORD = 'input[name="password"]';
const SUBMIT = 'button[type="submit"]';

/** The row's Manage button. By accessible name and exact, because the
 *  segmented control's tab reads "Manage sharing" and `:text-is()` never
 *  matches the button (the label lives in a nested span). */
const manageButton = (page) => page.getByRole("button", { name: "Manage", exact: true }).first();

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    id: "auth/sign-in-error",
    group: "share-auth",
    // A failed sign-in expands #login-error from max-h-0 to max-h-96 over the
    // whole form. The window holds the clamp and its fade, with the form and
    // the footer already laid out around it.
    covers: ["m-clamp-fade"],
    scenario: { id: "auth/signed-out", url: "/" },
    ready: '[data-slot="login-page"]',
    ms: 700,
    async setup(page) {
      await page.locator(USERNAME).fill("admin", { timeout: TIMEOUT });
      // "wrong" is the fake's magic wrong password: it answers 401 without
      // touching the session.
      await page.locator(PASSWORD).fill("wrong", { timeout: TIMEOUT });
      await page.waitForTimeout(120);
    },
    async trigger(page) {
      await page.locator(SUBMIT).dispatchEvent("click", { timeout: TIMEOUT });
    },
  },
  {
    id: "auth/sign-in-pending",
    group: "share-auth",
    // A correct sign-in leaves the form pending while lunad answers. With the
    // fake's latency raised, the pending state (a loading button and field)
    // is on screen long enough to sample. No recipe is claimed: this proves
    // the submit does not rebuild the page under the spinner.
    covers: [],
    scenario: { id: "auth/signed-out", url: "/" },
    ready: '[data-slot="login-page"]',
    ms: 900,
    async setup(page) {
      // Long enough that the dashboard mount after a successful sign-in lands
      // after this window: the case measures the pending state, not the page
      // swap that follows it.
      await page.evaluate(() => /** @type {any} */ (window).__lunaFake.setLatency(2500));
      await page.locator(USERNAME).fill("admin", { timeout: TIMEOUT });
      await page.locator(PASSWORD).fill("correct horse 42", { timeout: TIMEOUT });
      await page.waitForTimeout(120);
    },
    async trigger(page) {
      await page.locator(SUBMIT).dispatchEvent("click", { timeout: TIMEOUT });
    },
  },
  {
    id: "notfound/moon-line",
    group: "share-auth",
    // The 404 hero sweeps the moon's phase for 2.4s and then fades its line in
    // with m-slow-fade (600ms). The page mounts when the scenario opens, so the
    // setup waits out most of the sweep and the window covers the settle, the
    // fade, and the sweep's own per-frame work.
    //
    // The short path form (/nope): a deep 404 also mounts its "Find a file"
    // card, whose search answers ~700ms in and put a 220ms render inside the
    // window. That card is not this group's animation.
    covers: ["m-slow-fade"],
    scenario: { id: "notfound/phone", url: "/nope" },
    ready: '[data-slot="page"]',
    settle: 0,
    ms: 1400,
    async setup(page) {
      // The sweep starts when the hero mounts, roughly when the page selector
      // appeared; 2.4s minus the settle this setup already spends.
      await page.waitForTimeout(1900);
    },
    async trigger(page) {
      // The animation is the page's own settle; nothing left to press.
      await page.waitForTimeout(1400);
    },
  },
  {
    id: "share/sheet-open",
    group: "share-auth",
    // Manage on a folder shared with 30 people and 8 links: the sheet mounts
    // its whole roster and it is taller than the viewport, so the max-height
    // cap and the internal scroller engage during the entrance.
    covers: ["m-dialog"],
    scenario: { id: "share/many-people", url: "/shared" },
    ready: "tbody tr",
    settle: 900,
    ms: 900,
    async setup(page) {
      await manageButton(page).waitFor({ state: "visible", timeout: TIMEOUT });
    },
    async trigger(page) {
      await manageButton(page).dispatchEvent("click", { timeout: TIMEOUT });
    },
  },
  {
    id: "share/sheet-close",
    group: "share-auth",
    // Escape closes the sheet: the exit animation over a fully mounted roster,
    // then the sheet leaves the DOM.
    covers: ["m-dialog"],
    scenario: { id: "share/many-people", url: "/shared" },
    ready: "tbody tr",
    settle: 900,
    ms: 600,
    async setup(page) {
      await manageButton(page).dispatchEvent("click", { timeout: TIMEOUT });
      await page.getByRole("dialog").waitFor({ state: "visible", timeout: TIMEOUT });
      await page.waitForTimeout(700);
    },
    async trigger(page) {
      await page.keyboard.press("Escape");
    },
  },
  {
    id: "shared/filter-render",
    group: "share-auth",
    // Typing in the Shared search box filters the table on the deferred value
    // and the rows that stay FLIP to their new place. Three changes so one
    // FLIP is still running when the window ends (the sampler polls
    // getAnimations() sparsely).
    covers: ["js:flip-list"],
    scenario: { id: "shared/many", url: "/shared" },
    ready: "tbody tr",
    settle: 1500,
    ms: 1000,
    async setup(page) {
      const search = page.getByRole("textbox", { name: "Find a shared item" });
      await search.waitFor({ state: "visible", timeout: TIMEOUT });
      await search.click();
      await page.waitForTimeout(100);
    },
    async trigger(page) {
      await page.keyboard.insertText("Folder 1");
      await page.waitForTimeout(500);
      await page.keyboard.press("Backspace");
      await page.waitForTimeout(250);
      await page.keyboard.insertText("1");
    },
  },
  {
    id: "public/password-open",
    group: "share-auth",
    // A password link: the lock card gives way to the file list, which arrives
    // late with m-late (opacity + translate) on the guest page.
    covers: ["m-late"],
    scenario: { id: "public/password", url: "/s/tokpw" },
    ready: 'input[aria-label="Password for this link"]',
    ms: 900,
    async setup(page) {
      await page.getByLabel("Password for this link").fill("secret", { timeout: TIMEOUT });
      await page.waitForTimeout(120);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Open", exact: true }).dispatchEvent("click", { timeout: TIMEOUT });
    },
  },
];

// Group 25 — the setup wizard.
//
// Surfaces: `pages/SetupPage.jsx` (the persistent shell, the one-shot shared-axis
// slide, the card that glides its height, the step dots), `components/setup/
// PreflightStep.jsx` (the system check: its pending state, its results arriving,
// the passed checks folded away) and the account form's sub-step bar.
//
// Recipes: `m-axis-x` (one step sliding in), `m-dot` (the step dots stretching),
// `m-progress-fill` (the account sub-step bar filling), `m-expand` (the passed
// checks folding open) and `m-late` (a check result, an error, an arriving
// button).
//
// Group 08 owns `StepTransition` and already measures four slides from this
// page (`08/axis-x-setup-forward`, `-back`, `-step` and `-double`): a sub-step
// each way, the system check mounting the account step, and the same Continue
// clicked twice while a 300ms progress save is in flight. This file covers what
// those do not: the whole wizard moving between main steps (Begin, the account
// finish, the final finish), the double click that lands *inside* the slide on
// the next step's Continue, the error that jumps the form back a sub-step, the
// step dots, the preflight's running/arriving states and folded pass list, and
// the sub-step progress bar.
//
// The setup card is 448px wide and glides its own height between steps
// (`useAnimatedHeight`, group 04's recipe), so every case here also carries the
// card's resize.

const SETUP_READY = '[data-slot="setup-page"]';
const SETUP_WALKTHROUGH = { id: "setup/full-walkthrough", url: "/setup" };
const SETUP_WARNING = { id: "setup/preflight-warning", url: "/setup" };
const SETUP_NAMED = { id: "setup/refresh-mid-name", url: "/setup" };
const SETUP_NO_TOKEN = { id: "setup/home-network-no-token", url: "/setup" };

/** The account step answers with a valid password; nothing here needs a real one. */
const PASSWORD = "correcthorse42";

/**
 * The preflight's Continue only exists once every check has passed (and the
 * step's own request has landed). Waiting here, never in a trigger, keeps a
 * network wait out of the measured window.
 * @param {import("@playwright/test").Page} page
 */
async function waitForPreflight(page) {
  await page.waitForFunction(
    () => {
      const button = [...document.querySelectorAll("button")].find((node) =>
        node.textContent.trim().startsWith("Continue"),
      );
      return Boolean(button) && !button.disabled;
    },
    null,
    { timeout: 20_000 },
  );
}

/** Begin setup, run the system check, and land on the account step's first question. */
async function openAccountStep(page) {
  await page.getByRole("button", { name: "Begin setup" }).dispatchEvent("click");
  await waitForPreflight(page);
  await page.getByRole("button", { name: "Continue", exact: true }).dispatchEvent("click");
  await page.locator("#display_name").waitFor({ state: "visible", timeout: 20_000 });
  await page.waitForTimeout(400);
}

/**
 * Walk the account form to its last question. The password sub-step runs a
 * breach check before it advances, so the confirm field is what to wait for.
 * @param {import("@playwright/test").Page} page
 * @param {{ username?: string }} [fields]
 */
async function fillAccountForm(page, { username = "alex" } = {}) {
  await page.fill("#display_name", "Alex");
  await page.getByRole("button", { name: "Continue", exact: true }).dispatchEvent("click");
  await page.locator("#username").waitFor({ state: "visible", timeout: 5_000 });
  await page.fill("#username", username);
  await page.getByRole("button", { name: "Continue", exact: true }).dispatchEvent("click");
  await page.locator("#password").waitFor({ state: "visible", timeout: 5_000 });
  await page.fill("#password", PASSWORD);
  await page.getByRole("button", { name: "Continue", exact: true }).dispatchEvent("click");
  await page.locator("#confirm_password").waitFor({ state: "visible", timeout: 8_000 });
  await page.fill("#confirm_password", PASSWORD);
  await page.waitForTimeout(300);
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  // ── m-axis-x: the wizard moving between main steps ────────────────────────
  {
    // Welcome -> System check. The whole first step leaves and the check step
    // arrives; the card glides from 486px to 559px. The 18 passed checks are
    // folded, so they are not in this commit (they mount on first open - see the
    // report): the arriving state is the summary, the fold header and Continue.
    // Before that change the same click also built all 18 folded rows; it lost
    // 3-7 frames at 50-83ms in the load-matched A/B.
    id: "setup/axis-x-begin",
    group: "25",
    covers: ["m-axis-x"],
    scenario: SETUP_WALKTHROUGH,
    ready: SETUP_READY,
    settle: 1400,
    ms: 900,
    async trigger(page) {
      await page.getByRole("button", { name: "Begin setup" }).dispatchEvent("click");
    },
  },
  {
    // The real account finish: Create account runs the register, the sign-in
    // and the progress save in one task chain, then slides
    // the naming step in. The form is already filled, so the window holds the
    // click and its results, not typing.
    id: "setup/axis-x-account-to-name",
    group: "25",
    covers: ["m-axis-x"],
    scenario: SETUP_WALKTHROUGH,
    ready: SETUP_READY,
    settle: 1400,
    ms: 900,
    async setup(page) {
      await openAccountStep(page);
      await fillAccountForm(page);
    },
    async trigger(page) {
      await page.getByRole("button", { name: /Create account/ }).dispatchEvent("click");
    },
  },
  {
    // Name -> Done, the last slide of the wizard: one setup POST, the auth
    // refresh, then the "is ready" step with its discovery paths mounts while
    // the dots stretch from the fourth to the fifth. This is the wizard's
    // cheapest dot change (the name card is 440px), so it is where `m-dot` is
    // proved; the two width transitions it runs are reported apart below.
    id: "setup/axis-x-name-to-done",
    group: "25",
    covers: ["m-axis-x", "m-dot"],
    scenario: SETUP_NAMED,
    ready: SETUP_READY,
    settle: 1400,
    ms: 700,
    async setup(page) {
      await page.locator("#luna_name").waitFor({ state: "visible", timeout: 20_000 });
      await page.fill("#luna_name", "Family Luna");
      await page.waitForTimeout(300);
    },
    async trigger(page) {
      await page.getByRole("button", { name: /Finish setup/ }).dispatchEvent("click");
    },
  },
  {
    // The impatient click, from the other side of the guard 08 tests: the first
    // click on the system check's Continue saves progress and mounts the account
    // step, and the second click comes 30-40ms later - inside the 340ms slide -
    // on the *next* step's Continue, which is enabled because the name is
    // optional. The step's own slide is still playing, so the sub-step swap adds
    // no second slide (SetupPage skips it inside the 340ms entrance) and only
    // the card resize and the bar fill ride along. Both clicks happen in the page
    // so the 340ms window cannot be stretched by a round trip.
    id: "setup/axis-x-double-step",
    group: "25",
    covers: ["m-axis-x"],
    scenario: SETUP_WALKTHROUGH,
    ready: SETUP_READY,
    settle: 1400,
    ms: 1200,
    async setup(page) {
      await page.getByRole("button", { name: "Begin setup" }).dispatchEvent("click");
      await waitForPreflight(page);
      await page.waitForTimeout(400);
    },
    async trigger(page) {
      await page.evaluate(() => {
        const findContinue = () =>
          [...document.querySelectorAll("button")].find((node) => node.textContent.trim() === "Continue");
        const first = findContinue();
        if (!first) throw new Error("no Continue on the system check");
        first.click();
        const start = performance.now();
        const tick = () => {
          // The account step is on screen and the slide is still running.
          if (document.querySelector('input[name="display_name"]') && performance.now() - start >= 30) {
            findContinue()?.click();
            return;
          }
          if (performance.now() - start < 400) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      // The second click really advanced a sub-step: the username question, not
      // the name one. A missed click would leave the name field in place.
      await page.locator('input[name="username"]').waitFor({ state: "visible", timeout: 5_000 });
    },
  },
  {
    // Going back without a Back button: creating the account fails with a taken
    // username, so the form jumps back from the confirm question to the username
    // one (direction left) and the error arrives in an `m-late` box. The 409 and
    // its message are lunad's own; the scenario `setup/username-taken` cannot
    // reach this state (its seed leaves `hasAdmin` false, so the page opens on
    // Welcome), so the refusal is injected with the fake's fault control.
    id: "setup/axis-x-error-back",
    group: "25",
    covers: ["m-axis-x", "m-late"],
    scenario: SETUP_WALKTHROUGH,
    ready: SETUP_READY,
    settle: 1400,
    ms: 1200,
    async setup(page) {
      await openAccountStep(page);
      await fillAccountForm(page, { username: "max" });
      await page.evaluate(() => {
        window.__lunaFake.addFault({
          match: "POST /api/v1/auth/register",
          mode: "409",
          message: "That username is already taken.",
        });
      });
    },
    async trigger(page) {
      await page.getByRole("button", { name: /Create account/ }).dispatchEvent("click");
      // The form went back one question, which is the direction this proves.
      await page.locator("#username").waitFor({ state: "visible", timeout: 5_000 });
    },
  },

  // ── m-progress-fill: the account sub-step bar ────────────────────────────
  {
    // Four 1px-tall segments under the account form, each a width transition
    // from 0 to 100% as its question is answered. This is the only width
    // animation the wizard has; group 06 measured the same bar from the other
    // side (one segment, an empty name field), so this case answers the other
    // half of the brief: does it hold 60fps while the card is also re-laying
    // out, and how many layouts does the fill cost.
    id: "setup/progress-fill",
    group: "25",
    covers: ["m-progress-fill"],
    scenario: SETUP_WALKTHROUGH,
    ready: SETUP_READY,
    settle: 1400,
    ms: 700,
    async setup(page) {
      await openAccountStep(page);
      await page.fill("#display_name", "Alex");
      await page.waitForTimeout(300);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Continue", exact: true }).dispatchEvent("click");
    },
  },

  // ── m-late: the system check running and arriving ─────────────────────────
  {
    // Re-run on a check that has already answered, with the fake held for 2.5s:
    // the summary says "Checking again..." (a keyed `m-late` title), the five
    // pending spinners chase, the result list dims and nothing else moves. That
    // is the wizard's only progress surface while checks run; it has no bar.
    id: "setup/preflight-running",
    group: "25",
    covers: ["m-late"],
    scenario: SETUP_WARNING,
    ready: SETUP_READY,
    settle: 1600,
    ms: 1000,
    async setup(page) {
      await page.getByRole("button", { name: /Re-run checks/ }).waitFor({ state: "visible", timeout: 20_000 });
      await page.evaluate(() => window.__lunaFake.setLatency(2500));
    },
    async trigger(page) {
      // Clicked in the page, by plain text: a role query inside the window would
      // compute accessible names for the whole card on the page's own thread.
      await page.evaluate(() => {
        [...document.querySelectorAll("button")]
          .find((node) => node.textContent.trim().startsWith("Re-run"))
          ?.click();
      });
    },
  },
  {
    // The same re-run with the answer 500ms away, so the window holds both the
    // "Checking again..." state and the result replacing it: the title, the
    // detail, the per-area pills, the warning row and the Continue button all
    // arrive through `m-late` in one commit.
    id: "setup/preflight-result",
    group: "25",
    covers: ["m-late"],
    scenario: SETUP_WARNING,
    ready: SETUP_READY,
    settle: 1600,
    ms: 1400,
    async setup(page) {
      await page.getByRole("button", { name: /Re-run checks/ }).waitFor({ state: "visible", timeout: 20_000 });
      await page.evaluate(() => window.__lunaFake.setLatency(500));
    },
    async trigger(page) {
      await page.evaluate(() => {
        [...document.querySelectorAll("button")]
          .find((node) => node.textContent.trim().startsWith("Re-run"))
          ?.click();
      });
      // A plain DOM check for the arrival, not a role query: the accessible-name
      // computation for the whole card would land in the measured window.
      await page.waitForFunction(
        () => [...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Continue"),
        null,
        { timeout: 5_000 },
      );
    },
  },

  // ── m-expand: the folded list of passed checks ────────────────────────────
  {
    // 18 checks passed fold behind one header. Opening it grows the card from
    // 793px to 1532px (the longest fold in the wizard, longer than the settings
    // section group 08 uses) and re-lays out everything below it. The rows mount
    // on this first open (see the report): the fold carries their build.
    id: "setup/expand-passed-checks",
    group: "25",
    covers: ["m-expand"],
    scenario: SETUP_WARNING,
    ready: SETUP_READY,
    settle: 1600,
    ms: 900,
    async setup(page) {
      await page.getByRole("button", { name: /\d+ checks? passed/ }).first().waitFor({ state: "visible", timeout: 20_000 });
      // The card is taller than the viewport; the header is what matters.
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(200);
    },
    async trigger(page) {
      await page.evaluate(() => {
        [...document.querySelectorAll("button")]
          .find((node) => /^\d+ checks? passed$/.test(node.textContent.trim()))
          ?.click();
      });
    },
  },

  // ── live validation: the username rule while typing ───────────────────────
  {
    // Typing a two-letter username swaps the hint for the rule pill under the
    // field. The pill has no recipe of its own (it appears at once); what moves
    // is the card's own height glide (js:animated-height, group 04's recipe) as
    // the pill takes the hint's place. It is measured here because the surface
    // is the wizard's, and the row shows whether a 3px resize costs a frame.
    id: "setup/account-inline-rule",
    group: "25",
    covers: [],
    scenario: SETUP_NO_TOKEN,
    ready: SETUP_READY,
    settle: 1400,
    ms: 500,
    async setup(page) {
      await page.locator("#display_name").waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(300);
      await page.getByRole("button", { name: "Continue", exact: true }).dispatchEvent("click");
      await page.locator("#username").waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(400);
    },
    async trigger(page) {
      await page.locator("#username").fill("ab");
    },
  },
];

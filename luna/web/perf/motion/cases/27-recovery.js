// Group 27 — Recovery phrase and encryption.
//
// Surfaces: `components/cloud/*` (RecoveryPhraseCard and its four dialogs,
// PhraseWordsInput's 24 boxes, PhraseWriteDown's two steps) and
// `components/protect/*` (no motion of their own: rows and notes only).
//
// Recipes: `m-late` (the phrase card's late answers, and the step that replaces
// a step), `m-expand` (the card's folded "Lost your recovery phrase?" section).
// `m-fade` is only reached through the shared Button's loading overlay, which
// group 01 owns; it is recorded in the report where it runs, never claimed.
//
// Scenario: `settings/remote-on` is the only seeded Luna Connect world that
// saves a device token (Settings hides the category without one) *and* has the
// recovery phrase set, so it is the only way to reach this card. Its starting
// route is changed to `/settings#appearance` where a case needs the card to
// mount cold: that way the phrase status is fetched inside the measured click
// instead of before it.

/** A phrase that passes the BIP-39 checksum the flow checks locally. */
const VALID_PHRASE = [...Array(23).fill("abandon"), "art"].join(" ");

const CARD = '[data-slot="cloud-backup-category"]';

/** Luna Connect with a device token and the phrase set. */
const CONNECT_SET = { id: "settings/remote-on", url: "/settings#luna_connect" };
/** The same world, opened on Appearance so the phrase card mounts cold. */
const CONNECT_FROM_APPEARANCE = { id: "settings/remote-on", url: "/settings#appearance" };
/** The dashboard's overdue-check row, which opens the same check dialog. */
const DASHBOARD_CHECK = { id: "dashboard/check-overdue", url: "/" };

/** Let the card's status query answer and the card go still. */
async function settleCard(page) {
  await page.waitForSelector(CARD, { timeout: 20_000 });
  await page.waitForTimeout(900);
}

/**
 * Open one of the card's dialogs and let its entrance settle.
 * @param {import("@playwright/test").Page} page
 * @param {string} name
 */
async function openDialog(page, name) {
  await page.getByRole("button", { name, exact: true }).dispatchEvent("click");
  await page.getByRole("dialog").waitFor({ state: "visible" });
  await page.waitForTimeout(450);
}

/** Put the whole phrase into box 1; the box spreads it across all 24. */
async function pastePhrase(page) {
  await page.locator('[role="dialog"] input[aria-label="Word 1"]').fill(VALID_PHRASE);
  // The paste re-renders all 24 boxes and lands focus on box 24.
  await page.waitForTimeout(250);
}

/** Walk the change flow to its "Could someone else have your phrase?" step. */
async function reachQuestion(page) {
  await settleCard(page);
  await openDialog(page, "Change phrase");
  await pastePhrase(page);
  await page.getByRole("dialog").getByRole("button", { name: "Continue", exact: true }).dispatchEvent("click");
  await page.getByRole("dialog").getByRole("button", { name: "No, it's only mine" }).waitFor({ state: "visible" });
  await page.waitForTimeout(500);
}

/** Walk one step further, to the new phrase's write-down step. */
async function reachWrite(page) {
  await reachQuestion(page);
  await page.getByRole("dialog").getByRole("button", { name: "No, it's only mine" }).dispatchEvent("click");
  await page.getByRole("dialog").getByRole("button", { name: "I wrote it down" }).waitFor({ state: "visible" });
  await page.waitForTimeout(500);
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  // ── m-late: the card's words arriving after the rail switch ────────────────
  {
    // The rail is opened on Appearance, then Luna Connect is picked with the
    // fake answering in 450ms: the card paints its loading paragraph, and when
    // the answer lands the whole body (status line, pills, both buttons, the
    // moving note) and the Connect card's own answer enter together.
    id: "27/phrase-card-reveal",
    group: "27",
    covers: ["m-late"],
    scenario: CONNECT_FROM_APPEARANCE,
    ready: '[data-slot="settings-content"]',
    settle: 400,
    ms: 1500,
    async setup(page) {
      await page.evaluate(() => /** @type {any} */ (window).__lunaFake.setLatency(450));
      await page.waitForTimeout(300);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Luna Connect", exact: true }).dispatchEvent("click");
    },
  },

  // ── m-expand: the folded lost-phrase section ──────────────────────────────
  {
    // "Lost your recovery phrase?" folds open inside the card: a grid row
    // gliding 0fr -> 1fr with a paragraph and an accent button in it, so the
    // card and the settings pane below it re-lay out every frame.
    id: "27/phrase-lost-fold-open",
    group: "27",
    covers: ["m-expand"],
    scenario: CONNECT_SET,
    ready: CARD,
    settle: 1200,
    ms: 800,
    async trigger(page) {
      await page.getByRole("button", { name: "Lost your recovery phrase?", exact: true }).dispatchEvent("click");
    },
  },

  // ── The check dialog: 24 boxes in one commit ──────────────────────────────
  {
    // The common path: a person presses "Check my phrase" and a dialog with 24
    // numbered word boxes is mounted while the entrance plays. The recipes in
    // the window are the dialog's (group 04); this case exists for the content
    // commit underneath them.
    id: "27/phrase-check-open",
    group: "27",
    covers: [],
    scenario: CONNECT_SET,
    ready: CARD,
    settle: 1200,
    ms: 900,
    async trigger(page) {
      await page.getByRole("button", { name: "Check my phrase", exact: true }).dispatchEvent("click");
    },
  },
  {
    // The error state of a word box: every box is filled and one word is not
    // on the list, so a submit flips all 24 boxes to their strict pass, adds
    // the inline line above the buttons and shakes the form. The boxes that
    // were already valid must not re-mount; only their state changes.
    id: "27/phrase-check-error",
    group: "27",
    covers: [],
    scenario: CONNECT_SET,
    ready: CARD,
    settle: 1200,
    ms: 700,
    async setup(page) {
      await openDialog(page, "Check my phrase");
      await pastePhrase(page);
      await page.locator('[role="dialog"] input[aria-label="Word 3"]').fill("zzzz");
      await page.waitForTimeout(250);
    },
    async trigger(page) {
      await page.getByRole("dialog").getByRole("button", { name: "Check", exact: true }).dispatchEvent("click");
    },
  },

  // ── The replace flow's steps ──────────────────────────────────────────────
  {
    // "Change phrase" asks for the current phrase, then swaps the whole dialog
    // for "Could someone else have your phrase?" once Luna accepts it. The
    // window covers the check round trip, the first dialog leaving and the
    // second mounting with its two answer cards.
    id: "27/phrase-replace-question",
    group: "27",
    covers: [],
    scenario: CONNECT_SET,
    ready: CARD,
    settle: 1200,
    ms: 1600,
    async setup(page) {
      await openDialog(page, "Change phrase");
      await pastePhrase(page);
    },
    async trigger(page) {
      await page.getByRole("dialog").getByRole("button", { name: "Continue", exact: true }).dispatchEvent("click");
    },
  },
  {
    // Answering the question replaces the dialog with the new phrase to write
    // down: 24 word pills in a container-query grid, plus the four actions.
    id: "27/phrase-write-step",
    group: "27",
    covers: ["m-late"],
    scenario: CONNECT_SET,
    ready: CARD,
    settle: 1200,
    ms: 900,
    async setup(page) {
      await reachQuestion(page);
    },
    async trigger(page) {
      await page.getByRole("dialog").getByRole("button", { name: "No, it's only mine" }).dispatchEvent("click");
    },
  },
  {
    // "I wrote it down" swaps the 24-word list for the three-word confirmation
    // form inside the same dialog: the content changes, the card keeps its
    // size, and the step that arrives fades in (m-late) instead of snapping.
    id: "27/phrase-write-confirm",
    group: "27",
    covers: ["m-late"],
    scenario: CONNECT_SET,
    ready: CARD,
    settle: 1200,
    ms: 800,
    async setup(page) {
      await reachWrite(page);
    },
    async trigger(page) {
      await page.getByRole("dialog").getByRole("button", { name: "I wrote it down" }).dispatchEvent("click");
    },
  },
  {
    // And back: "Back to the phrase" restores the 24-word list, the other
    // direction of the same content swap.
    id: "27/phrase-write-back",
    group: "27",
    covers: ["m-late"],
    scenario: CONNECT_SET,
    ready: CARD,
    settle: 1200,
    ms: 800,
    async setup(page) {
      await reachWrite(page);
      await page.getByRole("dialog").getByRole("button", { name: "I wrote it down" }).dispatchEvent("click");
      await page.getByRole("dialog").getByRole("button", { name: "Back to the phrase" }).waitFor({ state: "visible" });
      await page.waitForTimeout(400);
    },
    async trigger(page) {
      await page.getByRole("dialog").getByRole("button", { name: "Back to the phrase" }).dispatchEvent("click");
    },
  },

  // ── The same dialog from the dashboard ────────────────────────────────────
  {
    // The dashboard's overdue-check row opens the same dialog, but the state
    // that opens it lives in DashboardPage, so the whole dashboard behind it
    // re-renders with the entrance.
    id: "27/dashboard-check-open",
    group: "27",
    covers: [],
    scenario: DASHBOARD_CHECK,
    settle: 1500,
    ms: 900,
    async trigger(page) {
      await page.getByRole("button", { name: "Check now", exact: true }).dispatchEvent("click");
    },
  },
];

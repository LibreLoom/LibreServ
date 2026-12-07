// Group 29 — Mail backup (mailbak).
//
// The email backup editor has no scenario in `src/dev/scenarios/`, but the
// fake's mailbak world (`src/dev/fake/mailbak.js`, 60 conversations in four
// folders) answers every `/api/v1/mailbak/*` route for any path. The editor is
// opened through the file browser's deep link, so every case below runs on a
// real 50-row conversation list against the fake:
//
//   mailbak/row-press          ListRow's m-press-row, a real pointer hold
//   mailbak/message-late       ReadingPane's `Card late` (m-late) when the
//                              opened message arrives
//   mailbak/phone-open-message MailView's phone list -> message page (m-page-enter)
//   mailbak/phone-back         the same drill-down back, message -> list
//   mailbak/sync-spin          SyncPill's m-spin while a sync runs
//   mailbak/flip-flat-list     ConversationList's useFlipList swap between the
//                              conversation list and the flat message list
//                              (39 of 39 flat rows survive; the hook is group
//                              09's and is measured, not edited, here)
//
// Two of the group's recipes are not these cases' subject:
//
//   - m-late on the conversation list's own loading/list containers never
//     runs after the first mount: both branches are a <div> in the same slot,
//     so React reuses the node and `@starting-style` has nothing to start.
//     The message card is the group's real `m-late` arrival, measured here.
//   - MicrosoftCode's `m-spin` (the "Waiting for you to sign in" pill) needs
//     the setup wizard on an Outlook account, which needs a scenario that
//     seeds `world.mailbak.state`; it is left unmeasured (see the report).
//     SyncPill's spin is the group's reachable m-spin.
//
// The phone cases set a 390px viewport in `setup` and put it back at the end
// of the trigger: the runner reuses one page for every case.

/** The fake's conversation world, opened through the file browser's deep link. */
const MAILBAK = {
  id: "files/overview",
  url: "/files/d1?path=Documents&file=Fastmail.lunamailbak",
};

/** Conversation rows: ListRow sets data-slot, and only these rows carry a flip key. */
const CONVERSATIONS = '[data-slot="list-row"][data-flip-key]';
const DOC_OPTIONS = '[aria-label^="Document options"]';

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    // Press and hold a conversation row: m-press-row scales it to .99 in place
    // (a real pointer, because CSS :active ignores synthetic clicks). The
    // pointer leaves the row and releases only after the sampled window, so
    // the row's click (which would open the message) never runs.
    id: "mailbak/row-press",
    group: "29",
    covers: ["m-press-row"],
    scenario: MAILBAK,
    ready: CONVERSATIONS,
    settle: 900,
    ms: 600,
    async setup(page) {
      const row = page.locator(CONVERSATIONS).nth(2);
      await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(150);
    },
    async trigger(page) {
      const row = page.locator(CONVERSATIONS).nth(2);
      const box = await row.boundingBox();
      if (!box) throw new Error("conversation row has no box");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      // Outlive the sampler, then release off the row.
      await page.waitForTimeout(750);
      await page.mouse.move(8, 8);
      await page.mouse.up();
    },
  },
  {
    // The reading pane's `Card late`: the message request is slowed to 500ms
    // in setup so the spinner really paints first, then the card mounts and
    // fades up (opacity + translate, 150ms) when the message arrives.
    id: "mailbak/message-late",
    group: "29",
    covers: ["m-late"],
    scenario: MAILBAK,
    ready: CONVERSATIONS,
    settle: 900,
    ms: 1000,
    async setup(page) {
      await page.evaluate(() => window.__lunaFake.setLatency(500));
      await page.waitForTimeout(200);
    },
    async trigger(page) {
      await page.locator(CONVERSATIONS).first().dispatchEvent("click");
      // Outlive the 1000ms window, then give the fake its own latency back.
      await page.waitForTimeout(1_100);
      await page.evaluate(() => window.__lunaFake.setLatency(0));
    },
  },
  {
    // The phone list -> message page: the m-late card above, on the drill-down
    // that gives this group its own m-page-enter instance.
    id: "mailbak/phone-open-message",
    group: "29",
    covers: ["m-page-enter"],
    scenario: MAILBAK,
    ready: CONVERSATIONS,
    settle: 900,
    ms: 700,
    async setup(page) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
    },
    async trigger(page) {
      await page.locator(CONVERSATIONS).first().dispatchEvent("click");
      // Outlive the 700ms window before the desktop viewport comes back: a
      // resize remounts the whole MailView and would land inside the sample.
      await page.waitForTimeout(950);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(250);
    },
  },
  {
    // And back: the message -> list page. The Back control replaces the page,
    // so the list's m-page-enter plays instead of the list appearing still.
    id: "mailbak/phone-back",
    group: "29",
    covers: ["m-page-enter"],
    scenario: MAILBAK,
    ready: CONVERSATIONS,
    settle: 900,
    ms: 700,
    async setup(page) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      await page.locator(CONVERSATIONS).first().dispatchEvent("click");
      await page.getByRole("button", { name: "Back" }).first().waitFor();
      await page.waitForTimeout(500);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Back" }).first().dispatchEvent("click");
      await page.waitForTimeout(950);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(250);
    },
  },
  {
    // A running sync's pill: the frame's phone menu starts the sync
    // (the only "Sync now" in the editor), the status refetch flips `running`,
    // and SyncPill's RefreshCw spins on m-spin for the whole sync.
    id: "mailbak/sync-spin",
    group: "29",
    covers: ["m-spin"],
    scenario: MAILBAK,
    ready: CONVERSATIONS,
    settle: 900,
    ms: 1600,
    async setup(page) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      await page.locator(DOC_OPTIONS).first().dispatchEvent("click");
      await page.waitForSelector('[data-slot="dropdown-menu"][data-state="open"]');
      await page.waitForTimeout(350);
    },
    async trigger(page) {
      // The menu item needs a real click: its onChange is on the button.
      await page.locator('[data-slot="dropdown-option"]').filter({ hasText: "Sync now" }).first().click();
      await page.waitForSelector(".m-spin", { timeout: 5_000 });
      // Hold the phone layout past the 1600ms window, then restore it.
      await page.waitForTimeout(1_750);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(250);
    },
  },
  {
    // Conversations -> Flat list on 50 rows: 39 flat rows survive the swap,
    // every one of them moves, and useFlipList animates all 39 translates from
    // one measure pass. The list the hook runs on, at the largest size the
    // fake offers.
    id: "mailbak/flip-flat-list",
    group: "29",
    covers: ["js:flip-list"],
    scenario: MAILBAK,
    ready: CONVERSATIONS,
    settle: 900,
    ms: 900,
    async trigger(page) {
      await page.getByRole("radio", { name: "Flat list" }).first().dispatchEvent("click");
      await page.waitForFunction(
        () => document.querySelectorAll('[data-slot="list-row"][data-flip-key]').length >= 39,
        null,
        { timeout: 5_000 },
      );
    },
  },
];

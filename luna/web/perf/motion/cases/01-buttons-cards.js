// Group 01 — Buttons, cards, pills.
//
// One case per animation behaviour in the group's files:
//
//   m-press            Button.jsx, plus the LayeredPill action and Callout
//                      dismiss that carry the same press
//   m-press-card       CardButton.jsx, ClickableCard.jsx
//   m-late             Card.jsx `late`, Callout.jsx, InlineError.jsx
//   m-fade             Button.jsx label-to-spinner crossfade
//   js:header-card-strip  HeaderCard.jsx `el.animate()` when a side item
//                      disappears beside the title
//   js:smooth-resize   useSmoothResize.js — the queued first probe on a page
//                      that mounts many buttons at once, and a content swap
//                      ("Copy" -> "Copied") that transitions width
//
// Notes on the interactions:
//   - Press cases use a real pointer (CSS `:active` ignores synthetic events)
//     and release off the target, so the click does not run the control's
//     action on top of the press.
//   - The header-card slide is a 300ms Web Animation, so the trigger waits
//     700ms into the window: the sampler only walks `getAnimations()` twice in
//     a short window (its second frame and the closing frame), and an
//     animation that starts at t=0 is already over by the close.
//   - The clipboard cannot be written from a headless page, so the copy case
//     grants the real clipboard permission instead of stubbing the API.

/** @type {import("../measure.js").MotionCase[]} */

const SHOW_MORE = /^Show \d+ more$/;

/**
 * Scroll an element to the middle of the viewport so the pointer can reach it.
 * The fake's "Fake Luna" badge sits in the bottom-left corner, so an element
 * parked at the bottom edge would be pressed through the badge instead.
 */
async function centre(page, locator) {
  await locator.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(150);
  const box = await locator.boundingBox();
  if (!box) throw new Error("target has no box");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, h: box.height };
}

/** Press and release a control without firing its click. */
async function pressOnly(page, locator) {
  const at = await centre(page, locator);
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.waitForTimeout(180);
  // Leaving the control ends `:active`; the release then lands on the parent,
  // so no click handler runs.
  await page.mouse.move(at.x, at.y + at.h / 2 + 80, { steps: 4 });
  await page.waitForTimeout(60);
  await page.mouse.up();
}

/** Open a person's card in Settings -> Users and retype their name. */
async function openUserEditor(page, name) {
  await page.getByRole("button", { name: `Edit ${name}` }).first().dispatchEvent("click");
  const field = page.locator('[role="dialog"] #edit-user-name');
  await field.waitFor();
  await field.fill(`${name}a`);
  // Let the dialog's own entrance (scrim + card) finish; it is not what this
  // case measures and its frames would land inside the window.
  await page.waitForTimeout(500);
}

export default [
  {
    id: "ui/button-press",
    group: "ui",
    covers: ["m-press"],
    scenario: { id: "dashboard/everything-wrong", url: "/" },
    ms: 500,
    async trigger(page) {
      await pressOnly(page, page.getByRole("button", { name: SHOW_MORE }).first());
    },
  },
  {
    id: "ui/card-button-press",
    group: "ui",
    covers: ["m-press-card"],
    scenario: { id: "settings/tokens-many", url: "/settings#security" },
    ms: 500,
    async trigger(page) {
      // A sidebar category card: the widest CardButton on a dense page.
      await pressOnly(page, page.locator('[data-slot="settings-sidebar"] #devices'));
    },
  },
  {
    id: "ui/inline-error-late",
    group: "ui",
    covers: ["m-late"],
    scenario: { id: "settings/edit-user-save-fails", url: "/settings#users" },
    ms: 800,
    async setup(page) {
      await openUserEditor(page, "Sam");
    },
    async trigger(page) {
      // Let the window settle for a few frames first: the click's own round
      // trip otherwise lands on the same frame the sampler starts.
      await page.waitForTimeout(250);
      // The save is refused: the dialog stays open and its InlineError mounts.
      await page.getByRole("dialog").getByRole("button", { name: "Save changes" }).dispatchEvent("click");
    },
  },
  {
    id: "ui/button-loading-fade",
    group: "ui",
    covers: ["m-fade"],
    scenario: { id: "settings/edit-user-save-fails", url: "/settings#users" },
    ms: 1400,
    async setup(page) {
      await openUserEditor(page, "Sam");
      // A real server is not instant: hold the answer so the label-to-spinner
      // crossfade plays at full length instead of for a single frame.
      await page.evaluate(() => window.__lunaFake?.setLatency(700));
    },
    async trigger(page) {
      // Keep the click's own round trip off the sampler's first frame.
      await page.waitForTimeout(250);
      await page.getByRole("dialog").getByRole("button", { name: "Save changes" }).dispatchEvent("click");
    },
  },
  {
    id: "ui/header-card-strip",
    group: "ui",
    covers: ["js:header-card-strip"],
    scenario: { id: "dashboard/calm", url: "/" },
    ms: 900,
    async setup(page) {
      // The tip is shown once per visit; reset the visit so the case still has
      // a header item to remove on a repeat run.
      await page.evaluate(() => {
        localStorage.removeItem("luna-tips");
        sessionStorage.removeItem("luna-tip-session");
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-slot="tip-pill"]', { timeout: 20_000 });
      await page.waitForTimeout(400);
      await page.getByRole("button", { name: "Hide tips" }).first().click();
      await page.waitForTimeout(250);
    },
    async trigger(page) {
      await page.waitForTimeout(700);
      // Removing the tip empties the left header slot: the title slides to its
      // new centre with el.animate().
      await page.getByRole("option", { name: "Hide this tip" }).first().dispatchEvent("click");
      await page.waitForTimeout(120);
      const sliding = await page.evaluate(
        () => document.querySelector("#dashboard-title")?.getAnimations().length > 0,
      );
      if (!sliding) throw new Error("the header title did not slide");
    },
  },
  {
    id: "ui/smooth-resize-mount",
    group: "ui",
    covers: ["js:smooth-resize"],
    scenario: { id: "files/thousands", url: "/files/d1" },
    ms: 900,
    async trigger(page) {
      // Opening Big mounts 144 buttons in one commit: every one of them goes
      // through useSmoothResize's queued first probe.
      await page.getByText("Big", { exact: true }).first().dispatchEvent("click");
    },
  },
  {
    id: "ui/smooth-resize-copy",
    group: "ui",
    covers: ["js:smooth-resize"],
    scenario: { id: "settings/update-source-fails", url: "/settings#about" },
    ms: 900,
    async setup(page) {
      // The headless browser has no clipboard permission, so the app's real
      // success path never runs. Grant it rather than stubbing writeText.
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: new URL(page.url()).origin,
      });
      const copy = page.getByRole("button", { name: "Copy", exact: true }).first();
      await copy.scrollIntoViewIfNeeded();
      await page.waitForTimeout(200);
    },
    async trigger(page) {
      // Keep the click's own round trip off the sampler's first frame.
      await page.waitForTimeout(250);
      // "Copy" -> "Copied": useSmoothResize measures the new label and
      // transitions the button's width to it.
      await page.getByRole("button", { name: "Copy", exact: true }).first().dispatchEvent("click");
    },
  },
];

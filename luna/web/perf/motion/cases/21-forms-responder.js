// Group 21: the form responder and its inputs.
//
// One case per animation behaviour:
//   - picking a choice (the dot ticks in),
//   - moving to the next page and back (the page's question blocks grow and
//     shrink, `js:form-responder`),
//   - the done screen taking over after a send (`js:form-responder`),
//   - an invalid submit (the error text arrives with `m-late` and the error row
//     folds open with `m-slide`; the long task this used to cost is the defect
//     group 02 measured as `controls/invalid-submit-shake`),
//   - a "More options" section in the form builder opening (`m-expand`).
//
// The responder is the public form page (`/s/:token`), which has no app shell:
// `form` is the ready signal. The builder case runs inside the file viewer's
// dialog on a real .lunaform from the fake drive.
//
// `m-check` (the agree checkbox) is a skipped case: the fake has no form with
// an agree or toggle question, and the builder only previews those types as a
// static input, so there is no responder surface to measure.

/**
 * The responder remembers a sent response in localStorage, and a browser that
 * has one opens on the done screen instead of the form. Every case that needs
 * the form starts here: clear the store, and reload out of the done screen.
 * The harness only wipes sessionStorage on a `__mock` navigation.
 * @param {import("@playwright/test").Page} page
 */
async function openRespondForm(page) {
  await page.evaluate(() => window.localStorage.clear());
  if ((await page.locator("form").count()) === 0) {
    await page.reload({ waitUntil: "domcontentloaded" });
  }
  await page.waitForSelector("form", { timeout: 20_000 });
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    id: "forms/agree-check",
    group: "forms",
    // AgreeInput renders the shared AnimatedCheckbox (m-check). Unreachable:
    // the responder only gets an agree question from a form document, and
    // neither the fake's forms nor the builder's preview renders one.
    covers: ["m-check"],
    scenario: { id: "forms/respond-link", url: "/s/tokform" },
    skip: "No fake form has an agree or toggle question; the builder previews them as a static input.",
    ms: 500,
  },
  {
    id: "forms/choice-pick",
    group: "forms",
    // The choice dot ticks in when the pill is picked. The pill's own press
    // feedback is Motion's whileTap, not the m-press recipe, so the press is
    // real (mouse down, hold, up) but the recipe proved here is the tick.
    covers: ["m-tick"],
    scenario: { id: "forms/respond-link", url: "/s/tokform" },
    // "h1" as well as "form": a browser that already sent this form opens on
    // the done screen, and setup has to reload out of it (see openRespondForm).
    ready: "form, h1",
    ms: 600,
    async setup(page) {
      await openRespondForm(page);
      const no = page.getByRole("radio", { name: "No", exact: true });
      await no.waitFor({ state: "visible" });
      // Same page position as the press: the mouse is already over the pill
      // before the measured window, so only the press and the tick are in it.
      const box = await no.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    },
    async trigger(page) {
      await page.mouse.down();
      await page.waitForTimeout(140);
      await page.mouse.up();
    },
  },
  {
    id: "forms/page-next",
    group: "forms",
    // Section routing: answering "Left" then pressing Next swaps page 1's
    // question for the Left page's question and its section header
    // (AnimatePresence). The press is a real mouse press, so the Next button's
    // own m-press shrink is in the window too.
    covers: ["js:form-responder", "m-late", "m-press"],
    scenario: { id: "forms/sections-routing", url: "/s/toksections" },
    ready: "form",
    ms: 900,
    async setup(page) {
      await page.getByRole("radio", { name: "Left", exact: true }).dispatchEvent("click");
      await page.waitForTimeout(450);
      const next = page.getByRole("button", { name: "Next", exact: true });
      const box = await next.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    },
    async trigger(page) {
      await page.mouse.down();
      await page.waitForTimeout(120);
      await page.mouse.up();
    },
  },
  {
    id: "forms/page-back",
    group: "forms",
    // The other direction: Back returns to the page the answer came from and
    // the blocks swap the other way.
    covers: ["js:form-responder"],
    scenario: { id: "forms/sections-routing", url: "/s/toksections" },
    ready: "form",
    ms: 900,
    async setup(page) {
      await page.getByRole("radio", { name: "Left", exact: true }).dispatchEvent("click");
      await page.waitForTimeout(300);
      await page.getByRole("button", { name: "Next", exact: true }).dispatchEvent("click");
      // The page swap plus the section header settling.
      await page.waitForTimeout(900);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Back", exact: true }).dispatchEvent("click");
    },
  },
  {
    id: "forms/invalid-submit",
    group: "forms",
    // Sending with the required answers empty: the error text arrives (m-late)
    // under each of the two required fields, the error rows fold open (m-slide),
    // the form scrolls to the first one and shakes it. The pressed-twice pattern
    // is what `controls/invalid-submit-shake` uses: the shake starts after the
    // error render, so a slow frame can end the first one before the sampler's
    // first sample; the second press is still running at the end of the window
    // (and must shake without committing the same errors again).
    covers: ["m-late", "m-slide"],
    scenario: { id: "forms/respond-link", url: "/s/tokform" },
    ready: "form, h1",
    ms: 650,
    async setup(page) {
      await openRespondForm(page);
      await page.getByRole("button", { name: "Submit", exact: true }).waitFor({ state: "attached" });
    },
    async trigger(page) {
      const submit = page.getByRole("button", { name: "Submit", exact: true });
      await submit.dispatchEvent("click");
      await page.waitForTimeout(320);
      await submit.dispatchEvent("click");
    },
  },
  {
    id: "forms/done-screen",
    group: "forms",
    // A completed send: the form exits and the done screen rises in its place
    // (AnimatePresence mode="wait" around the stages). Both required answers
    // are filled in setup - the name and the choice - or the send is refused
    // and this measures the error path instead.
    covers: ["js:form-responder"],
    scenario: { id: "forms/respond-link", url: "/s/tokform" },
    ready: "form, h1",
    ms: 900,
    async setup(page) {
      await openRespondForm(page);
      const name = page.getByRole("textbox").first();
      await name.waitFor({ state: "visible" });
      await name.fill("Sam Rivers");
      await page.getByRole("radio", { name: "Yes", exact: true }).dispatchEvent("click");
      await page.waitForTimeout(300);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Submit", exact: true }).dispatchEvent("click");
    },
  },
  {
    id: "forms/more-options",
    group: "forms",
    // The builder's per-question "More options" panel, which is the m-expand
    // surface the responder's inputs are edited on. It runs inside the file
    // viewer on a real .lunaform, with both questions mounted.
    covers: ["m-expand"],
    scenario: { id: "files/edit-form", url: "/files/d1?path=Viewers&file=rsvp.lunaform" },
    ready: '[role="dialog"]',
    // The file loads, the document parses, and the builder mounts its two
    // question cards.
    settle: 2600,
    ms: 600,
    async setup(page) {
      const more = page.getByRole("button", { name: "More options" }).first();
      await more.waitFor({ state: "visible" });
      await more.scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "More options" }).first().dispatchEvent("click");
    },
  },
];

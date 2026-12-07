// Group 02: toggles, checkboxes, tables, validation shake.
//
// One case per animation behaviour the group owns: the switch handle, the
// segmented-control indicator, the animated checkbox tick, the choice tick in
// a form, the table's row FLIP, and the error shake on an invalid submit.
// Clicks are dispatched so Playwright's actionability waits stay outside the
// measured window; the table case types into a real search box.

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    id: "controls/toggle-switch",
    group: "controls",
    // The track itself does not transition (m-state keeps colour instant);
    // the handle is the moving part.
    covers: ["m-switch-thumb"],
    scenario: { id: "settings/appearance", url: "/settings#appearance" },
    ms: 500,
    async setup(page) {
      await page.getByRole("switch", { name: "Vibration feedback" }).scrollIntoViewIfNeeded();
      await page.waitForTimeout(80);
    },
    async trigger(page) {
      await page.getByRole("switch", { name: "Vibration feedback" }).dispatchEvent("click");
    },
  },
  {
    id: "controls/segmented-indicator",
    group: "controls",
    // The filter inside the All backups dialog. The modal is opened in setup,
    // so the window holds the indicator moving between two equal-width pills
    // and the list it filters; the page behind the dialog does not re-render.
    covers: ["m-indicator"],
    scenario: { id: "dashboard/everything-wrong", url: "/" },
    ms: 600,
    async setup(page) {
      await page.getByRole("button", { name: "See all backups" }).dispatchEvent("click");
      await page.getByRole("radio", { name: "Needs a look", exact: true }).waitFor({ state: "visible" });
      // Let the dialog's own entrance and height settle.
      await page.waitForTimeout(1200);
    },
    async trigger(page) {
      await page.getByRole("radio", { name: "Needs a look", exact: true }).dispatchEvent("click");
    },
  },
  {
    id: "controls/checkbox-tick",
    group: "controls",
    // Rows in a 5,000-file folder: the list is virtualised, so the tick is the
    // visible work, not a re-render of every row. Two rows are selected — the
    // 150ms tick starts after the selection render, so the second one is still
    // running at the end of the window even on a slow frame.
    covers: ["m-check"],
    scenario: { id: "files/thousands", url: "/files/d1?path=Big" },
    ms: 500,
    settle: 1200,
    async setup(page) {
      await page.getByRole("checkbox", { name: /^Select File / }).first().waitFor({ state: "visible" });
    },
    async trigger(page) {
      const boxes = page.getByRole("checkbox", { name: /^Select File / });
      await boxes.first().dispatchEvent("click");
      await page.waitForTimeout(350);
      await boxes.nth(1).dispatchEvent("click");
    },
  },
  {
    id: "controls/form-choice-tick",
    group: "controls",
    // The choice mark in a public form is the other m-tick: the dot/check
    // grows from scale 0 to 1 inside its pill.
    covers: ["m-tick"],
    scenario: { id: "forms/respond-link", url: "/s/tokform" },
    // The public form page has no app shell, so `form` is the ready signal.
    ready: "form",
    ms: 500,
    async setup(page) {
      await page.getByRole("radio", { name: "Yes", exact: true }).waitFor({ state: "visible" });
    },
    async trigger(page) {
      await page.getByRole("radio", { name: "Yes", exact: true }).dispatchEvent("click");
    },
  },
  {
    id: "controls/table-filter-flip",
    group: "controls",
    // No table in the product has a sortable header, so the row FLIP is
    // exercised the way users actually reorder a table: narrowing a filtered
    // list makes the rows that stay translate to their new place.
    covers: ["js:flip-list"],
    scenario: { id: "shared/many", url: "/shared" },
    // The FLIP runs on descendants and has no transition event, so the sampler
    // can only see it in a `getAnimations()` sample, and those happen at the
    // start and at the end of the window (sample.js samples every 48th frame).
    // So the trigger keeps making real changes to the filter: two changes in
    // the second half of the window cover both a fast and a slow deferred
    // commit, so a 250ms FLIP is running when the window ends.
    ms: 1000,
    // The shared page loads its two lists after the shell; wait for the rows
    // before focusing the search box, or the click can land before they exist.
    settle: 1500,
    async setup(page) {
      const search = page.getByRole("textbox", { name: "Find a shared item" });
      await search.waitFor({ state: "visible" });
      await search.click();
      await page.waitForTimeout(100);
    },
    async trigger(page) {
      // Paste a narrow query, widen it, narrow it again: three real order
      // changes; the last two are 250ms apart so one of their FLIPs is always
      // running when the window ends, whatever the deferred commit's delay.
      await page.keyboard.insertText("Folder 1");
      await page.waitForTimeout(500);
      await page.keyboard.press("Backspace");
      await page.waitForTimeout(250);
      await page.keyboard.insertText("1");
    },
  },
  {
    id: "controls/invalid-submit-shake",
    group: "controls",
    // Submitting the RSVP with no name shakes the first required question.
    // The submit button is clicked without scrolling to it, so the window
    // holds the shake (and the short scroll the form does to the field). It is
    // pressed twice: the 320ms shake starts after the error render, so on a
    // slow frame the sampler's first sample can land after it ended; the
    // second press starts one that is still running at the end of the window.
    covers: ["js:shake"],
    scenario: { id: "forms/respond-link", url: "/s/tokform" },
    ready: "form",
    ms: 650,
    async setup(page) {
      await page.getByRole("button", { name: "Submit", exact: true }).waitFor({ state: "attached" });
    },
    async trigger(page) {
      const submit = page.getByRole("button", { name: "Submit", exact: true });
      await submit.dispatchEvent("click");
      await page.waitForTimeout(320);
      await submit.dispatchEvent("click");
    },
  },
];

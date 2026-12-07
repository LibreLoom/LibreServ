// Group 04: dialogs. ModalCard and its scrim (m-dialog + m-scrim), plus the
// height glide useAnimatedHeight runs when the content changes size.
//
// The scenarios carry real content, never an empty box:
//   - Settings -> Users -> Edit Sam: a four-section form with inputs and a
//     dropdown, over the whole Settings page.
//   - Shared -> Manage on a folder shared with 30 people and 8 links: the sheet
//     is taller than the viewport, so the internal scroller and the max-height
//     cap engage while it opens.
//   - Files -> the folder's Properties: the sheet opens on its loading
//     skeleton, then grows into the full details when the stat call answers
//     (delayed with the fake's own latency control so the growth is real, not a
//     single-frame flash): the js:animated-height path.
//   - Edit Sam -> Remove Sam: a second dialog opens on top of the first, with
//     its own scrim, while the first is still mounted.

const EDIT_SAM = 'button[aria-label="Edit Sam"]';

/** Open Settings -> Users -> Edit Sam and let the entrance settle. */
async function openEditSam(page) {
  await page.locator(EDIT_SAM).first().dispatchEvent("click");
  // The entrance is 200ms; leave the dialog still and fully painted before the
  // measured interaction.
  await page.waitForTimeout(450);
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    id: "dialogs/open-edit-user",
    group: "dialogs",
    covers: ["m-dialog", "m-scrim"],
    scenario: { id: "settings/edit-user", url: "/settings#users" },
    ready: EDIT_SAM,
    ms: 700,
    async trigger(page) {
      await page.locator(EDIT_SAM).first().dispatchEvent("click");
    },
  },
  {
    id: "dialogs/close-edit-user",
    group: "dialogs",
    covers: ["m-dialog", "m-scrim"],
    scenario: { id: "settings/edit-user", url: "/settings#users" },
    ready: EDIT_SAM,
    ms: 500,
    async setup(page) {
      await openEditSam(page);
    },
    async trigger(page) {
      // Escape is the dialog's own handler; nothing to scroll or hit-test.
      await page.keyboard.press("Escape");
    },
  },
  {
    id: "dialogs/tall-share-sheet",
    group: "dialogs",
    covers: ["m-dialog", "m-scrim"],
    scenario: { id: "share/many-people", url: "/shared" },
    ready: "tbody tr",
    // Past the viewport: opening mounts 30 member rows + 8 links, measures the
    // content, caps the sheet at the viewport and turns on the scroller.
    ms: 900,
    async trigger(page) {
      await page.getByRole("button", { name: "Manage" }).first().dispatchEvent("click");
    },
  },
  {
    id: "dialogs/grow-properties",
    group: "dialogs",
    covers: ["m-dialog", "m-scrim", "js:animated-height"],
    scenario: { id: "files/upload-ok", url: "/files/d1?path=Documents" },
    ready: '[data-slot="file-browser"]',
    // 600ms stat latency + 200ms entrance + up to 300ms height glide + tail.
    ms: 1200,
    async setup(page) {
      // The fake is in-page, so the response is delayed with its own control:
      // a slow stat, the way a cold drive answers. 600ms lets the skeleton
      // paint, be measured, and still be on the height glide at the sampler's
      // mid-window collect, so the js:animated-height animation is observed.
      await page.evaluate(() => /** @type {any} */ (window).__lunaFake.setLatency(600));
    },
    async trigger(page) {
      await page
        .getByRole("button", { name: "Properties for Documents" })
        .dispatchEvent("click");
    },
  },
  {
    id: "dialogs/stacked-confirm",
    group: "dialogs",
    covers: ["m-dialog", "m-scrim", "js:animated-height"],
    scenario: { id: "settings/edit-user", url: "/settings#users" },
    ready: EDIT_SAM,
    ms: 700,
    async setup(page) {
      await openEditSam(page);
    },
    async trigger(page) {
      // Opens ConfirmModal (NESTED_OVERLAY_CLASS, z-90) over the Edit dialog:
      // a second entrance and a second scrim while the first is still mounted.
      // Scoped to the open dialog: the Users row has a "Remove Sam" trash
      // button with the same name.
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Remove Sam" })
        .dispatchEvent("click");
    },
  },
  {
    id: "dialogs/close-stacked-confirm",
    group: "dialogs",
    covers: ["m-dialog", "m-scrim"],
    scenario: { id: "settings/edit-user", url: "/settings#users" },
    ready: EDIT_SAM,
    ms: 500,
    async setup(page) {
      await openEditSam(page);
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Remove Sam" })
        .dispatchEvent("click");
      await page.waitForTimeout(450);
    },
    async trigger(page) {
      // Closes the top dialog only. Its body is a function child, so this is
      // the exit path that must not rebuild that body on the first frame; the
      // Edit dialog and its scrim stay mounted underneath.
      await page.keyboard.press("Escape");
    },
  },
];

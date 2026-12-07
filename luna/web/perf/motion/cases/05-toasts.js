// Toasts: the stack in the corner, its entrance, its height fold, the time ring
// and the message clamp. All cases open a real scenario and fire real actions;
// the long message in `toasts/clamp-expand` is the fake's own "fails partway"
// failure text (70 characters, three lines at the toast's 380px cap).

/** Open Settings -> About, then the Updates section that holds the channel pills. */
async function openUpdates(page) {
  const updates = page.getByRole("button", { name: "Updates", exact: true });
  await updates.first().scrollIntoViewIfNeeded();
  await updates.first().dispatchEvent("click");
  // Let the section's own expand finish before anything is measured.
  await page.waitForTimeout(320);
  await page.getByRole("group", { name: "Update channel" }).scrollIntoViewIfNeeded();
}

/**
 * Flip the update channel, which raises "Update channel saved." on success.
 * Waits for the toast it caused, so the next flip lands on an updated value.
 */
async function flipChannel(page, name) {
  const before = await page.locator('[data-slot="toast"]').count();
  await page.getByRole("radio", { name }).dispatchEvent("click");
  await page.waitForFunction(
    (want) => document.querySelectorAll('[data-slot="toast"]').length > want,
    before,
    { timeout: 4_000 },
  );
}

/** Four toasts in the corner: the tallest the stack gets before eviction (5). */
async function fillStack(page) {
  await flipChannel(page, "Beta");
  await flipChannel(page, "Stable");
  await flipChannel(page, "Beta");
  await flipChannel(page, "Stable");
  // Each flip also refetches the update cards. Let those land, and let the last
  // entrance finish, so the measured window holds only the fold.
  await page.waitForTimeout(260);
}

const PHOTO_PICKS = ["IMG_0002.jpg", "IMG_0003.jpg", "IMG_0004.heic", "IMG_0005.jpg", "IMG_0006.jpg"];

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    id: "toasts/enter",
    group: "toasts",
    // The ring also runs here but has its own case (toasts/ring), which samples
    // the whole 3s ring; this one is only the entrance.
    covers: ["m-toast"],
    scenario: { id: "settings/update-source", url: "/settings#about" },
    ms: 600,
    setup: openUpdates,
    async trigger(page) {
      await page.getByRole("radio", { name: "Beta" }).dispatchEvent("click");
    },
  },
  {
    id: "toasts/ring",
    group: "toasts",
    // The time ring is a 3000ms stroke-dashoffset animation that runs for the
    // toast's whole life. `ms` covers that whole run plus the exit and the
    // 420ms removal, so the ring is proven start to finish, not just its first
    // frames. (That it stops when the toast goes is checked directly against
    // document.getAnimations(), not by this sampler, which only records what
    // appeared.)
    covers: ["m-toast-ring"],
    scenario: { id: "settings/update-source", url: "/settings#about" },
    ms: 3600,
    setup: openUpdates,
    async trigger(page) {
      await page.getByRole("radio", { name: "Beta" }).dispatchEvent("click");
      await page.waitForSelector('[data-slot="toast"]', { timeout: 4_000 });
    },
  },
  {
    id: "toasts/stack-exit",
    group: "toasts",
    covers: ["m-toast", "m-toast-row"],
    scenario: { id: "settings/update-source", url: "/settings#about" },
    ms: 700,
    async setup(page) {
      await openUpdates(page);
      await fillStack(page);
    },
    async trigger(page) {
      // The top toast leaves: every row below it folds up and has to relayout.
      await page
        .locator('[data-slot="toast"]')
        .first()
        .getByRole("button", { name: "Dismiss notification" })
        .dispatchEvent("click");
    },
  },
  {
    id: "toasts/exit-arrive",
    group: "toasts",
    covers: ["m-toast", "m-toast-row"],
    scenario: { id: "settings/update-source", url: "/settings#about" },
    ms: 700,
    async setup(page) {
      await openUpdates(page);
      await flipChannel(page, "Beta");
      await flipChannel(page, "Stable");
      await flipChannel(page, "Beta");
      // Let the third toast's entrance and its refetches land before the window.
      await page.waitForTimeout(260);
    },
    async trigger(page) {
      // One leaves while another arrives, in the same window.
      await page
        .locator('[data-slot="toast"]')
        .first()
        .getByRole("button", { name: "Dismiss notification" })
        .dispatchEvent("click");
      await page.getByRole("radio", { name: "Stable" }).dispatchEvent("click");
    },
  },
  {
    id: "toasts/at-rest",
    group: "toasts",
    // The ring is the only thing moving here. It has its own case (toasts/ring)
    // for its full 3s life; this one measures the resting stack instead: four
    // toasts holding four time rings must not cost frames or layout.
    covers: [],
    scenario: { id: "settings/update-source", url: "/settings#about" },
    ms: 500,
    async setup(page) {
      await openUpdates(page);
      await fillStack(page);
    },
    // Nothing to press: the window holds only the rings ticking.
    async trigger() {},
  },
  {
    id: "toasts/clamp-expand",
    group: "toasts",
    covers: ["m-clamp"],
    scenario: { id: "gallery/bulk-favorite-fails-partway", url: "/photos" },
    ms: 500,
    async setup(page) {
      // Five photos, the fake lets two through and then fails the third with a
      // three-line message. The toast clamps it to two lines and offers a
      // chevron; the trigger opens it.
      await page.getByRole("button", { name: "Select", exact: true }).first().dispatchEvent("click");
      await page.waitForTimeout(250);
      for (const name of PHOTO_PICKS) {
        await page.getByRole("button", { name, exact: true }).first().dispatchEvent("click");
        await page.waitForTimeout(60);
      }
      await page.getByRole("button", { name: "Favorite", exact: true }).first().dispatchEvent("click");
      await page.waitForSelector('[data-slot="toast"] [aria-label="Show more"]', { timeout: 5_000 });
      await page.waitForTimeout(150);
    },
    async trigger(page) {
      await page.locator('[data-slot="toast"]').first().dispatchEvent("click");
    },
  },
  {
    id: "toasts/swipe-dismiss",
    group: "toasts",
    covers: ["m-toast", "m-toast-row"],
    scenario: { id: "settings/update-source", url: "/settings#about" },
    ms: 700,
    async setup(page) {
      await openUpdates(page);
      await flipChannel(page, "Beta");
      await page.waitForTimeout(120);
    },
    async trigger(page) {
      const box = await page.locator('[data-slot="toast"]').first().boundingBox();
      const x = box.x + 40;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 30, y + 6, { steps: 4 });
      await page.mouse.move(x + 140, y + 18, { steps: 8 });
      await page.mouse.up();
    },
  },
];

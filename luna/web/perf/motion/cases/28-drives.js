// Group 28: drives and formatting.
//
// The drive components animate in four places: the one erase window
// (FormatDriveFlow, a ModalCard with the drive's contents and the named erase
// steps), the Encryption sheet on a drive's card, the unlock prompt's error
// (the field shakes, the message fades in), and the card's late details (the
// health section and the storage bar arrive with the drive's answers).
//
// The format flow has no progress bar: a run shows its named phases and the
// current one carries `m-spin`. The storage bar is a scaleX fill
// (`m-progress-scale`), not a width animation, so a format job never lays the
// card out per tick. Both are recorded in the report.
//
// Formatting is destructive, so every case here uses the fake and the dev
// harness page (`/__flow/format`), never a real drive.

/** The open erase window's button, while its countdown may still be on it. */
const ERASE = /^Erase drive( \(\d+\))?$/;

/**
 * Reload the scenario with the fake answering one route slowly, so that one
 * answer lands inside the measured window while the rest of the page has
 * already settled. The performance harness boots the fake with `__nopersist`,
 * so a reload cannot carry a latency set on the previous page: the init
 * script adds the fault the moment the app installs the fake, and nothing is
 * written to storage (a world save would itself be a long task in the window).
 *
 * `page.url()` is already the clean route (boot strips `__mock`), so the
 * reload re-seeds the same scenario from the id the fake keeps.
 *
 * @param {import("@playwright/test").Page} page
 * @param {{ match: string, mode: string }[]} faults fake rules, e.g. a slow health answer
 */
async function slowBoot(page, faults) {
  await page.addInitScript((rules) => {
    let control;
    Object.defineProperty(window, "__lunaFake", {
      configurable: true,
      get: () => control,
      set: (value) => {
        control = value;
        try {
          for (const rule of rules) value.addFault({ on: true, ...rule });
        } catch {
          // Not the fake we know; the page still loads.
        }
      },
    });
  }, faults);
  // A fresh query value forces a real document navigation: `goto` to the very
  // same address (hash included) is a same-document no-op, and the init script
  // would never run.
  const url = new URL(page.url());
  url.searchParams.set("__motion", String(Date.now()));
  await page.goto(url.toString(), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelector("#root")?.children.length > 0);
  await page.waitForSelector('[data-slot="page"]', { timeout: 20_000 });
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    id: "drives/format-open",
    group: "drives",
    // The Look step of the one erase window, opened for a disk whose parts
    // cannot be read: the largest preview the fake can build (three parts, one
    // with top-level names, two with state lines), opened over the dev
    // harness page.
    covers: ["m-dialog", "m-scrim"],
    scenario: { id: "format/preview-states", url: "/__flow/format" },
    ready: '[data-slot="page"]',
    ms: 900,
    async trigger(page) {
      await page
        .getByRole("listitem")
        .filter({ hasText: "Old two-part disk" })
        .getByRole("button", { name: "Open" })
        .dispatchEvent("click");
    },
  },
  {
    id: "drives/format-start",
    group: "drives",
    // Pressing Erase on a blank stick (no countdown): the window swaps the
    // preview for the named steps, and the current step's spinner runs while
    // the run is polled. The window covers two phase changes (1.5s each) and
    // every 1s poll re-render.
    covers: ["m-spin"],
    scenario: { id: "format/with-password", url: "/__flow/format?device=sdb&password=correct%20horse%2042" },
    ready: '[role="dialog"]',
    ms: 2600,
    async trigger(page) {
      await page.getByRole("dialog").getByRole("button", { name: ERASE }).dispatchEvent("click");
    },
  },
  {
    id: "drives/format-close",
    group: "drives",
    // Escape on the open erase window: the exit with its scrim, over the
    // harness page. Same scenario as the start case, still on the Look step.
    covers: ["m-dialog", "m-scrim"],
    scenario: { id: "format/with-password", url: "/__flow/format?device=sdb&password=correct%20horse%2042" },
    ready: '[role="dialog"]',
    ms: 500,
    async trigger(page) {
      await page.keyboard.press("Escape");
    },
  },
  {
    id: "drives/format-show-progress",
    group: "drives",
    // A run already going (the card says "Show progress"): the window opens
    // straight on the named steps where the clock says they are. This is the
    // path a reload takes, and the body it mounts is the biggest the flow has.
    // (The spinner inside it is group 06's `spinners/spin-erase`.)
    covers: ["m-dialog", "m-scrim"],
    scenario: { id: "format/refresh-mid-format", url: "/files" },
    ready: 'button:has-text("Show progress")',
    ms: 900,
    async trigger(page) {
      await page.getByRole("button", { name: "Show progress" }).dispatchEvent("click");
    },
  },
  {
    id: "drives/encryption-open",
    group: "drives",
    // The Encryption sheet on a plain drive, opened from the card's status
    // sheet: one dialog exits while the next opens, over the Files page and
    // the drive's storage bar.
    covers: ["m-dialog", "m-scrim"],
    scenario: { id: "encryption/sheet-plain", url: "/files" },
    ready: '[aria-label="Actions for Family photos"]',
    ms: 900,
    async setup(page) {
      await page.locator('[aria-label="Actions for Family photos"]').dispatchEvent("click");
      await page.waitForTimeout(450);
    },
    async trigger(page) {
      await page.getByRole("dialog").getByRole("button", { name: "Encryption", exact: true }).dispatchEvent("click");
    },
  },
  {
    id: "drives/encryption-open-locked",
    group: "drives",
    // The same sheet on a locked drive: the body carries the unlock prompt
    // instead of Protect, so the commit that opens it mounts a password field
    // and asks the drive for its protection state at the same time.
    covers: ["m-dialog", "m-scrim"],
    scenario: { id: "encryption/sheet-locked", url: "/files" },
    ready: '[data-slot="unlock-prompt"]',
    ms: 900,
    async setup(page) {
      await page.locator('[aria-label="Actions for Family photos"]').dispatchEvent("click");
      await page.waitForTimeout(450);
    },
    async trigger(page) {
      await page.getByRole("dialog").getByRole("button", { name: "Encryption", exact: true }).dispatchEvent("click");
    },
  },
  {
    id: "drives/unlock-wrong-password",
    group: "drives",
    // A wrong password on a locked drive's card: the field shakes (js:shake)
    // and the message under it fades in (m-late), with the rest of the card
    // still painted underneath.
    covers: ["js:shake", "m-late"],
    scenario: { id: "encryption/wrong-password", url: "/files" },
    ready: '[data-slot="unlock-prompt"]',
    ms: 700,
    async setup(page) {
      await page.locator('[data-slot="unlock-prompt"] input[type="password"]').fill("not-the-password");
      await page.waitForTimeout(120);
    },
    async trigger(page) {
      await page.locator('[data-slot="unlock-prompt"] button[type="submit"]').dispatchEvent("click");
    },
  },
  {
    id: "drives/health-details-arrive",
    group: "drives",
    // The card's Drive health section arrives with the health answer, after
    // the card has painted. What lands is the closed section the card shows:
    // its readings are only built once it is opened.
    covers: ["m-late"],
    scenario: { id: "dashboard/drive-unhealthy", url: "/files" },
    ready: '[data-slot="page"]',
    ms: 1400,
    async setup(page) {
      // Everything but this drive's health answers at once: the card and its
      // storage bar paint, then the health report lands 700ms later.
      await slowBoot(page, [{ match: "GET /api/v1/drives/d1/health", mode: "slow:700" }]);
      await page.waitForSelector('[aria-label="Actions for Drive 1"]', { timeout: 20_000 });
      await page.waitForTimeout(150);
    },
    async trigger(page) {
      await page.waitForSelector("#drive-d1 [data-slot=drive-health]", { timeout: 8_000 });
    },
  },
  {
    id: "drives/storage-bar-arrive",
    group: "drives",
    // A nearly full drive (62 of 64 GB, 97%) on its Files card: the card, its
    // health section and details paint with the drive list, then the storage
    // bar arrives with the summary.
    covers: ["m-late"],
    scenario: { id: "dashboard/drive-full", url: "/files" },
    ready: '[data-slot="page"]',
    ms: 1400,
    async setup(page) {
      await slowBoot(page, [{ match: "GET /api/v1/drives/d1/summary", mode: "slow:600" }]);
      await page.waitForSelector('[aria-label="Actions for Family photos"]', { timeout: 20_000 });
      await page.waitForTimeout(150);
    },
    async trigger(page) {
      await page.waitForSelector('[data-slot="drive-storage-bar"]', { timeout: 8_000 });
    },
  },
];

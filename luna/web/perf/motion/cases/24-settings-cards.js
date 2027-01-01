// Group 24 — Settings cards.
//
// Surfaces: `components/settings/categories/{SystemUpdatesCard,
// SystemChecksCard,OffsiteBackupCategory,UpdateSourceCard,UsersCategory,
// EditUserModal,…}.jsx` — the cards in Settings -> About, Settings -> Users
// and Settings -> Luna Connect that move on their own.
//
// Recipes: `m-late` (a check's answer arriving, a status chip replacing
// another), `m-spin` (a system check that is still running), `m-expand`
// (the Advanced card's folded sections), `m-menu` (the role picker in Edit
// user).
//
// One case per interaction. The update check's own spinner is the shared
// Button `Spinner` (`m-comet`, group 06's recipe), so the check is measured for
// what it brings back instead: the card's `m-late` arrival.

/** The About page, with updates available and failing checks in the world. */
const ABOUT = { id: "settings/about-versions", url: "/settings#about" };
/** The About page with nothing wrong: its update card starts "Up to date". */
const ABOUT_SOURCE = { id: "settings/update-source", url: "/settings#about" };
/** Settings -> Users: an Admin and two Members. */
const USERS = { id: "settings/edit-user", url: "/settings#users" };

const EDIT_SAM = 'button[aria-label="Edit Sam"]';

/** @type {import("../measure.js").MotionCase[]} */
export default [
  // ── m-late: the update check's answer arriving ────────────────────────────
  {
    // "Check for updates" forces a fresh answer from the feed. The card starts
    // on "Up to date"; the fake is given a newer version and a 500ms answer,
    // the way a real check takes a moment, so the button runs (its Spinner is
    // the m-comet recipe, group 06) and then the status chip and the update
    // buttons arrive as late content. The window covers the whole round trip
    // plus the 150ms `m-late` tail.
    id: "24/updates-check-arrives",
    group: "24",
    covers: ["m-late"],
    scenario: ABOUT_SOURCE,
    ready: '[data-slot="system-updates-card"]',
    settle: 1200,
    ms: 1600,
    async setup(page) {
      await page.evaluate(() => {
        const fake = /** @type {any} */ (window).__lunaFake;
        fake.world.updates = {
          current_version: "1.4.2",
          update_available: true,
          latest_version: "1.5.0",
          release_notes: "## 1.5.0\n\nFaster photos.",
        };
        fake.setLatency(500);
      });
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Check for updates" }).dispatchEvent("click");
    },
  },

  // ── m-spin: a system check that is still running ──────────────────────────
  {
    // A check that has not finished spins its disc (`CheckStatusIcon` with
    // status "pending"). The fake never serves a pending status by itself, so
    // the world is put in that state through the fake's own `world` handle and
    // the health check is refreshed by the card's Storage details cleanup,
    // which invalidates `["system-health-check"]`. The spin is already running
    // when the window opens; `trigger` only marks the start, so the window is
    // the steady rotation, not the commit that mounted it.
    id: "24/checks-pending-spin",
    group: "24",
    covers: ["m-spin"],
    scenario: ABOUT,
    ready: '[data-slot="about-category"]',
    settle: 1400,
    ms: 700,
    async setup(page) {
      await page.evaluate(() => {
        const world = /** @type {any} */ (window).__lunaFake.world;
        world.systemChecks.checks.clock = {
          category: "System",
          message: "Checking the clock…",
          status: "pending",
        };
      });
      await page.getByRole("button", { name: "Storage details" }).dispatchEvent("click");
      const free = page.getByRole("button", { name: "Free up space" });
      await free.waitFor({ state: "visible" });
      await page.waitForTimeout(400);
      await free.dispatchEvent("click");
      await page.waitForFunction(
        () => document.querySelectorAll(".m-spin").length >= 1,
        null,
        { timeout: 20_000 },
      );
      // Let the refetch's commit land, and let the cleanup toast (and its 3s
      // progress ring, group 05) leave the page: the window is the steady spin,
      // nothing else.
      await page.waitForFunction(() => !document.querySelector('[data-slot="toast"]'), null, {
        timeout: 10_000,
      });
      await page.waitForTimeout(200);
    },
    async trigger(page) {
      await page.waitForTimeout(1);
    },
  },

  // ── m-expand: the Advanced card's folded Update section ───────────────────
  {
    // Settings -> About -> Advanced opens with its "Updates" section folded.
    // Opening it glides a container from 0fr to 1fr (`m-expand`), which lays
    // out the two pill rows inside it every frame; the chevron turns too
    // (`m-chevron`, group 03's).
    id: "24/update-source-expand",
    group: "24",
    covers: ["m-expand"],
    scenario: ABOUT_SOURCE,
    ready: '[data-slot="about-category"]',
    settle: 1200,
    ms: 800,
    async setup(page) {
      await page.getByRole("button", { name: "Updates", exact: true }).waitFor({ state: "attached" });
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Updates", exact: true }).dispatchEvent("click");
    },
  },

  // ── m-menu: the role picker in Edit user ──────────────────────────────────
  {
    // Settings -> Users probably looks like it wants a row menu, but the row
    // actions are two plain icon buttons (see the report). The `m-menu` in
    // this group's surfaces is the role picker in Edit user: an anchored
    // 150ms scale-in portal, opened over the whole Settings page.
    id: "24/edit-user-role-menu",
    group: "24",
    covers: ["m-menu"],
    scenario: USERS,
    ready: '[data-slot="users-category"]',
    settle: 1200,
    ms: 500,
    async setup(page) {
      await page.locator(EDIT_SAM).first().dispatchEvent("click");
      await page.waitForTimeout(450);
      await page.locator("#edit-user-role").waitFor({ state: "visible" });
    },
    async trigger(page) {
      await page.locator("#edit-user-role").dispatchEvent("click");
    },
  },

  // ── Closing Edit user must not rebuild the Users section ──────────────────
  {
    // The dialog's exit is group 04's `m-dialog`; this case exists for what
    // happens behind it: at the end of the exit, `onClose` -> `setEditing(null)`
    // in UsersCategory, and before this group's fix that re-rendered the whole
    // section (the people table, four cells per row, every icon and button) in
    // one 100ms task on the dev server. The window covers the exit (150ms) and
    // the re-render 190ms in.
    id: "24/edit-user-close",
    group: "24",
    covers: [],
    scenario: USERS,
    ready: '[data-slot="users-category"]',
    settle: 1200,
    ms: 700,
    async setup(page) {
      await page.locator(EDIT_SAM).first().dispatchEvent("click");
      await page.waitForTimeout(450);
    },
    async trigger(page) {
      await page.keyboard.press("Escape");
    },
  },
];

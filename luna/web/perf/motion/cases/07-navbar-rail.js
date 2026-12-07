// Group 07 — Navbar and settings rail.
//
// Surfaces: `shared/ui/components/ui/Navbar.jsx` (the desktop user menu, the
// phone menu button with its three morphing lines, the full-screen menu sheet
// and its scrim) and `shared/ui/components/settings/SettingsSidebar.jsx` (the
// category rail's active chevron, `m-indicator`).
//
// The phone menu is the expensive one: a fixed sheet and a full-viewport scrim
// over a long page, opened and closed by one tap, and closed on the way to a
// destination. Each direction is its own case because `m3-sheet-in` and
// `m3-sheet-out` are different animations, and a sheet that opens cleanly can
// still run its exit too long.
//
// The runner sets the window to 1280x800 once per file, so every phone case
// sets the viewport itself and hands the desktop size back afterwards.

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 800 };

const HAMBURGER = 'button[aria-label="Toggle menu"]';
const MENU = "dialog#mobile-nav-menu";
const SCRIM = ".m-scrim";
const USER_AVATAR = 'button[aria-label="User menu"]';

/** The longest page Luna has: 5,000 files, a 240,000px document. The sheet and
 *  the scrim are drawn over all of it, and the scroll lock has to lay it out
 *  again in both directions. If the menu is cheap anywhere, it is cheap here. */
const LONG_PHONE_PAGE = { id: "files/thousands", url: "/files/d1?path=Big" };
const DASHBOARD = { id: "dashboard/calm", url: "/" };
const SETTINGS = { id: "settings/security-account", url: "/settings#security" };

async function phone(page) {
  await page.setViewportSize(PHONE);
  await page.waitForTimeout(200);
}

async function desktop(page) {
  await page.setViewportSize(DESKTOP);
  await page.waitForTimeout(200);
}

/** Open the phone menu, then let the entrance and the scroll lock land. */
async function openMobileMenu(page) {
  await page.locator(HAMBURGER).first().dispatchEvent("click");
  await page.waitForSelector(`${MENU}[data-state="open"]`);
  await page.waitForTimeout(450);
}

/** Open the desktop user menu, then let the 150ms `m3-menu-in` finish. */
async function openUserMenu(page) {
  await page.locator(USER_AVATAR).first().dispatchEvent("click");
  await page.waitForSelector('[role="menu"][aria-label="User menu"] .m-menu[data-state="open"]');
  await page.waitForTimeout(320);
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  // ---------------------------------------------------------------- phone --
  {
    // One tap starts three recipes: the sheet slides up (`m-sheet`), the scrim
    // fades in (`m-scrim`) and the three hamburger bars fold into an X
    // (`m-morph`). Measured over the 5,000-file folder (`files/thousands`) so
    // the scrim covers a 240,000px document, not an empty one.
    id: "07/menu-open",
    group: "07",
    covers: ["m-sheet", "m-scrim", "m-morph"],
    scenario: LONG_PHONE_PAGE,
    settle: 3000,
    ms: 700,
    async setup(page) {
      await phone(page);
    },
    async trigger(page) {
      await page.locator(HAMBURGER).first().dispatchEvent("click");
    },
  },
  {
    // The same tap in reverse: sheet out, scrim out, X unfolds. The exit keeps
    // both layers mounted for 250ms, so the whole fade is inside the window.
    id: "07/menu-close",
    group: "07",
    covers: ["m-sheet", "m-scrim", "m-morph"],
    scenario: LONG_PHONE_PAGE,
    settle: 3000,
    ms: 700,
    async setup(page) {
      await phone(page);
      await openMobileMenu(page);
    },
    async trigger(page) {
      await page.locator(HAMBURGER).first().dispatchEvent("click");
    },
  },
  {
    // Tapping the scrim is the other way out. Same recipes, different target:
    // the scrim's own click handler has to close the sheet without a reflow.
    id: "07/menu-scrim-close",
    group: "07",
    covers: ["m-sheet", "m-scrim"],
    scenario: LONG_PHONE_PAGE,
    settle: 3000,
    ms: 700,
    async setup(page) {
      await phone(page);
      await openMobileMenu(page);
    },
    async trigger(page) {
      await page.locator(SCRIM).first().dispatchEvent("click");
    },
  },
  {
    // The real journey: open the menu, then open Files from it. The sheet's
    // exit runs while the Files page mounts behind it, so the window is long
    // enough to hold both.
    id: "07/menu-destination",
    group: "07",
    covers: ["m-sheet", "m-scrim"],
    scenario: LONG_PHONE_PAGE,
    settle: 3000,
    ms: 1100,
    async setup(page) {
      await phone(page);
      await openMobileMenu(page);
    },
    async trigger(page) {
      await page.locator(`${MENU} a`).filter({ hasText: "Files" }).first().dispatchEvent("click");
    },
  },
  {
    // The settings rail on a phone. The rail is the whole page here, and a tap
    // replaces it with the category in the same commit, so what the window
    // holds is the arriving category (`m-page-enter`) and the rail leaving -
    // not the rail's chevron, which is unmounted before its transition can
    // paint (see the report). Security is a real, heavy category.
    id: "07/rail-phone-category",
    group: "07",
    covers: ["m-page-enter"],
    scenario: { id: "settings/connect-off", url: "/settings" },
    settle: 2500,
    ms: 900,
    async setup(page) {
      await phone(page);
      await page.waitForSelector('[data-slot="settings-sidebar"]');
    },
    async trigger(page) {
      await page.locator('[data-slot="settings-sidebar"] [data-slot="card-button"]').filter({ hasText: "Security" }).first().dispatchEvent("click");
    },
  },

  // -------------------------------------------------------------- desktop --
  {
    // The user menu at the right end of the desktop pill: `m3-menu-in` on the
    // panel, anchored under the avatar.
    id: "07/user-menu-open",
    group: "07",
    covers: ["m-menu"],
    scenario: DASHBOARD,
    ms: 500,
    async setup(page) {
      await desktop(page);
    },
    async trigger(page) {
      await page.locator(USER_AVATAR).first().dispatchEvent("click");
    },
  },
  {
    // The hover path a mouse takes (the click path above is the touch one).
    id: "07/user-menu-hover",
    group: "07",
    covers: ["m-menu"],
    scenario: DASHBOARD,
    ms: 500,
    async setup(page) {
      await desktop(page);
      const box = await page.locator(USER_AVATAR).first().boundingBox();
      if (!box) throw new Error("User menu trigger not found");
      await page.mouse.move(box.x + box.width / 2, box.y - 120);
    },
    async trigger(page) {
      const box = await page.locator(USER_AVATAR).first().boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 6 });
    },
  },
  {
    id: "07/user-menu-close",
    group: "07",
    covers: ["m-menu"],
    scenario: DASHBOARD,
    ms: 500,
    async setup(page) {
      await desktop(page);
      await openUserMenu(page);
    },
    async trigger(page) {
      await page.locator(USER_AVATAR).first().dispatchEvent("click");
    },
  },
  {
    // The settings rail's active chevron glides 4px right (`m-indicator`) when
    // another category is picked. The tap also mounts that category's content
    // in the same commit, so the row's cost is the content's, not the 16x16
    // chevron's: read it that way (see the report).
    id: "07/rail-indicator",
    group: "07",
    covers: ["m-indicator"],
    scenario: SETTINGS,
    settle: 2000,
    ms: 600,
    async setup(page) {
      await desktop(page);
    },
    async trigger(page) {
      await page.locator('[data-slot="settings-sidebar"] [data-slot="card-button"]').filter({ hasText: "Devices" }).first().dispatchEvent("click");
    },
  },
];

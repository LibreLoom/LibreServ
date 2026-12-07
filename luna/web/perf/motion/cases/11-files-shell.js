// Group 11 — the Files shell and its drive menus.
//
// Surfaces: the page header's DriveMenu (a shared Dropdown in menu mode with
// the m-indicator chevron roll), the New-item menu inside the folder toolbar,
// the Protect ("Back up") sheet, the file rows' press feedback, the file
// viewer's full-screen layer fade the shell opens, the Files route's own
// entrance from the navbar, and the folder/route commit into a listing
// (`FilePage` + `DriveFileExplorer`, handed over by group 12).
//
// Every case starts by restoring the 1280x800 viewport: the runner sets it once
// per file, and the edge cases below shrink it, so a later case would otherwise
// measure at the wrong size.

const WIDE = { width: 1280, height: 800 };

/** Two present drives, so the header's Places menu exists (it hides with one). */
const TWO_DRIVES = { id: "files/copy-job", url: "/files/d1?path=Photos" };
const DOCUMENTS = { id: "files/upload-ok", url: "/files/d1?path=Documents" };
const PLACES = 'button[aria-label^="Places"]';
const MENU_OPEN = '[data-slot="dropdown-menu"][data-state="open"]';

async function wide(page) {
  await page.setViewportSize(WIDE);
  // The runner keeps one page for every case, so a case after a phone-width
  // one is resized just before it clicks; give React the frame it needs to
  // put the wide toolbar back before the click lands.
  await page.waitForTimeout(250);
}

/** Open the Places menu and let its 150ms entrance land. */
async function openPlaces(page) {
  await page.locator(PLACES).first().dispatchEvent("click");
  await page.waitForSelector(MENU_OPEN, { timeout: 4000 });
  await page.waitForTimeout(320);
}

/** Open a photo in the viewer and wait for the dialog to settle. */
async function openPhoto(page) {
  await page
    .locator('li[data-file-path="Photos/2024/Spain/beach.jpg"]')
    .first()
    .dispatchEvent("click");
  await page.getByRole("button", { name: "Full view" }).waitFor();
  await page.waitForTimeout(450);
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    // The menu itself: m-menu entrance plus the trigger chevron's m-indicator
    // roll (rotate 0 -> 180deg on the shared spring).
    id: "files/drive-menu-open",
    group: "files",
    covers: ["m-menu", "m-indicator"],
    scenario: TWO_DRIVES,
    // Past the idle editor warm-up the listing schedules: it parses a ~100ms
    // chunk and used to land inside the first interaction after load.
    settle: 2000,
    ms: 600,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page.locator(PLACES).first().dispatchEvent("click");
    },
  },
  {
    id: "files/drive-menu-close",
    group: "files",
    covers: ["m-menu", "m-indicator"],
    scenario: TWO_DRIVES,
    settle: 2000,
    ms: 500,
    async setup(page) {
      await wide(page);
      await openPlaces(page);
    },
    async trigger(page) {
      await page.keyboard.press("Escape");
    },
  },
  {
    // The left edge on a phone: the header's Places menu is clamped inside the
    // viewport, never cut off at x=0.
    id: "files/drive-menu-phone",
    group: "files",
    covers: ["m-menu", "m-indicator"],
    scenario: TWO_DRIVES,
    // Past the idle editor warm-up the listing schedules: it parses a ~100ms
    // chunk and used to land inside the first interaction after load.
    settle: 2000,
    ms: 600,
    async setup(page) {
      await page.setViewportSize({ width: 360, height: 780 });
      await page.waitForTimeout(250);
    },
    async trigger(page) {
      await page.locator(PLACES).first().dispatchEvent("click");
      await page.waitForSelector(MENU_OPEN, { timeout: 4000 });
      const box = await page.locator(MENU_OPEN).first().boundingBox();
      if (!box) throw new Error("menu is not laid out");
      if (box.x < 7) throw new Error(`menu starts at ${box.x}, past the left edge`);
      if (box.x + box.width > 353) throw new Error(`menu ends at ${box.x + box.width}, past the right edge`);
    },
  },
  {
    id: "files/new-menu-open",
    group: "files",
    covers: ["m-menu", "m-indicator"],
    scenario: DOCUMENTS,
    settle: 2000,
    ms: 600,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "New", exact: true }).first().dispatchEvent("click");
    },
  },
  {
    // The right edge on a phone: the New button sits at the toolbar's right, so
    // its menu (wider than the trigger) has to slide back inside the viewport.
    id: "files/new-menu-edge-right",
    group: "files",
    covers: ["m-menu", "m-indicator"],
    scenario: DOCUMENTS,
    settle: 2000,
    ms: 600,
    async setup(page) {
      await page.setViewportSize({ width: 360, height: 780 });
      await page.waitForTimeout(250);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "New", exact: true }).first().dispatchEvent("click");
      await page.waitForSelector(MENU_OPEN, { timeout: 4000 });
      const placed = await page.locator(MENU_OPEN).first().evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { left: rect.left, right: rect.right };
      });
      if (placed.left < 7) throw new Error(`menu starts at ${placed.left}, past the left edge`);
      if (placed.right > 353) throw new Error(`menu ends at ${placed.right}, past the right edge`);
    },
  },
  {
    // The Protect sheet mounts five queries and its cloud section the moment
    // the entrance starts; measured from the folder's own Back up action. This
    // scenario has a second drive and Connect, so the sheet is at its fullest.
    id: "files/protect-open",
    group: "files",
    covers: [],
    scenario: { id: "files/protect-new", url: "/files/d1?path=Documents" },
    settle: 2000,
    ms: 900,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page
        .getByRole("button", { name: "Back up Documents", exact: true })
        .first()
        .dispatchEvent("click");
    },
  },
  {
    // Row press. The list is the 5,000-file folder so the row is a real one in
    // a heavy list. The pointer is held for the whole window and released after
    // it, so the click that would open the file never lands inside the sample.
    // Hover is checked in setup: the name underlines instantly, and nothing on
    // the row animates (hover is colour/decoration only, never motion).
    id: "files/row-press",
    group: "files",
    covers: ["m-press-row"],
    scenario: { id: "files/thousands", url: "/files/d1?path=Big" },
    settle: 2000,
    ms: 400,
    async setup(page) {
      await wide(page);
      await page.mouse.up().catch(() => {});
      // A previous run may have left the pointer on this row; start clear of it.
      await page.mouse.move(5, 5);
      await page.waitForTimeout(120);
      const row = page.locator("li[data-file-path]").first();
      const name = row.locator("a, button").first();
      const before = await name.evaluate((el) => getComputedStyle(el).textDecorationLine);
      const box = await row.boundingBox();
      if (!box) throw new Error("file row not laid out");
      await page.mouse.move(box.x + box.width * 0.45, box.y + box.height / 2);
      await page.waitForTimeout(120);
      const after = await name.evaluate((el) => getComputedStyle(el).textDecorationLine);
      if (before === after) throw new Error("hover did not underline the file name");
      if (!after.includes("underline")) throw new Error(`hover decoration is ${after}, not an underline`);
      const animations = await row.evaluate((el) => el.getAnimations().length);
      if (animations !== 0) throw new Error(`hover started ${animations} animation(s) on the row`);
    },
    async trigger(page) {
      const row = page.locator("li[data-file-path]").first();
      const box = await row.boundingBox();
      if (!box) throw new Error("file row not laid out");
      await page.mouse.move(box.x + box.width * 0.45, box.y + box.height / 2);
      await page.mouse.down();
      // Outlast the 400ms sample so the click opens nothing inside it.
      await page.waitForTimeout(650);
      await page.mouse.up().catch(() => {});
    },
  },
  {
    // The shell under a viewer: a row click opens the viewer dialog while the
    // list stays put. The list is memoized, so its part of the window is
    // measured here (the dialog itself is group 14's).
    id: "files/viewer-open",
    group: "files",
    covers: [],
    scenario: { id: "files/overview", url: "/files/d1?path=Photos/2024/Spain" },
    settle: 2000,
    ms: 700,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page
        .locator('li[data-file-path="Photos/2024/Spain/beach.jpg"] a')
        .first()
        .dispatchEvent("click");
    },
  },
  {
    id: "files/viewer-full-open",
    group: "files",
    covers: ["m-layer"],
    scenario: { id: "files/overview", url: "/files/d1?path=Photos/2024/Spain" },
    settle: 2000,
    ms: 600,
    async setup(page) {
      await wide(page);
      await openPhoto(page);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Full view" }).first().dispatchEvent("click");
    },
  },
  {
    id: "files/viewer-full-close",
    group: "files",
    covers: ["m-layer"],
    scenario: { id: "files/overview", url: "/files/d1?path=Photos/2024/Spain" },
    settle: 2000,
    ms: 600,
    async setup(page) {
      await wide(page);
      await openPhoto(page);
      await page.getByRole("button", { name: "Full view" }).first().dispatchEvent("click");
      await page.waitForTimeout(450);
    },
    async trigger(page) {
      await page.keyboard.press("Escape");
    },
  },
  {
    // The route itself: Files arriving from the navbar. The page's drive cards
    // carry m-late, so a cached drive list also proves that recipe.
    id: "files/route-enter",
    group: "files",
    covers: ["m-page-enter", "m-late"],
    scenario: { id: "dashboard/calm", url: "/" },
    ms: 900,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page.getByRole("link", { name: "Files", exact: true }).dispatchEvent("click");
    },
  },
  {
    // Group 04's hand-off: Properties opening on its loading skeleton, with a
    // real stat latency so the skeleton is the thing on screen while the sheet
    // mounts (the content commit lands after it, still inside the window).
    id: "files/properties-open",
    group: "files",
    covers: [],
    scenario: DOCUMENTS,
    settle: 2000,
    ms: 1100,
    async setup(page) {
      await wide(page);
      await page.evaluate(() => /** @type {any} */ (window).__lunaFake.setLatency(600));
      // The fake persists its world 300ms after any change; keep that JSON
      // stringify out of the measured window so the task is the sheet's.
      await page.waitForTimeout(450);
    },
    async trigger(page) {
      await page
        .getByRole("button", { name: "Properties for Documents", exact: true })
        .first()
        .dispatchEvent("click");
    },
  },
  {
    // The route step from Files into a drive: FilesPage unmounts and the whole
    // FilePage tree (header, explorer, browser, rows) mounts in one commit.
    id: "files/route-open-drive",
    group: "files",
    covers: [],
    scenario: { id: "files/overview", url: "/files" },
    settle: 2000,
    ms: 900,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page.getByRole("link", { name: "Open", exact: true }).first().dispatchEvent("click");
    },
  },
  {
    // Opening a folder from the drive root: the path change re-derives the
    // listing, the breadcrumb, and the row window in one commit. Four files,
    // so the rows are not the cost; the shell around them is.
    id: "files/folder-open",
    group: "files",
    // No recipe: this case measures the folder-open commit, not a motion. The
    // old listing is replaced in one commit (m-fade is proven on
    // 23/storage-cleanup and 30-viewers' mermaid case).
    covers: [],
    scenario: { id: "files/overview", url: "/files/d1" },
    settle: 2000,
    ms: 900,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page.locator('li[data-file-path="Documents"] a').first().dispatchEvent("click");
    },
  },
  {
    // The same path change into the 5,000-file folder, where the row window
    // mounts a full screen of rows in the same commit.
    id: "files/folder-open-big",
    group: "files",
    covers: [],
    scenario: { id: "files/thousands", url: "/files/d1" },
    settle: 2000,
    ms: 900,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page.locator('li[data-file-path="Big"] a').first().dispatchEvent("click");
    },
  },
  {
    // The drop box (a Member who can upload but not list): the upload panel is
    // wrapped in m-late and appears when the access check answers. The fake's
    // own latency is raised and the tab reloaded so the answer really lands
    // inside the window rather than before it.
    id: "files/upload-panel",
    group: "files",
    covers: ["m-late"],
    scenario: { id: "files/member-upload-only", url: "/files/d1?path=Documents" },
    ms: 2000,
    async setup(page) {
      await wide(page);
      await page.evaluate(() => /** @type {any} */ (window).__lunaFake.setLatency(1500));
      await page.waitForTimeout(450);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => document.querySelector("#root")?.children.length > 0);
      await page.waitForSelector('[data-slot="page"]');
    },
    async trigger(page) {
      await page.getByText("Choose files or drop them here").waitFor({ timeout: 4000 });
    },
  },
];

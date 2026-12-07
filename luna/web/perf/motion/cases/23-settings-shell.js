// Group 23 — the settings shell and Appearance.
//
// Surfaces: `pages/SettingsPage.jsx` (the two-column desktop shell, the phone
// rail/page swap, the search that replaces the category), `settings/
// SettingsContent.jsx` (a category change), `settings/useSettingsSearch.jsx`
// (the filter), `categories/AppearanceCategory.jsx` (the theme, the palette
// chips, the live colour picker, the two preference toggles),
// `categories/StorageBreakdown.jsx` (late content) and
// `categories/AccessCategory.jsx`.
//
// Recipes: `m-page-enter` (a route opening, a category arriving), `m-late`
// (a card's data arriving), `m-fade` (a loading label), `m-indicator` (the
// rail's chevron when a phone category is picked), `m-switch-thumb` (a
// preference toggle) and `js:appearance-preview` (a colour drag recolouring
// the page).
//
// One case per interaction. Setup does the cheap opening (open a panel, build
// the search index) so the measured window holds the animation and its tail.

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 800 };

/** The desktop settings scroller (SettingsPage.jsx, the second column). */
const SETTINGS_SCROLLER = ".settings-scroll-clearance.flex-1";

async function viewport(page, size) {
  await page.setViewportSize(size);
  await page.waitForTimeout(200);
}

/** The rail row for a category (the desktop and the phone rail are one list). */
function railRow(page, label) {
  return page
    .locator('[data-slot="settings-sidebar"] [data-slot="card-button"]')
    .filter({ hasText: label })
    .first();
}

/**
 * Scroll the settings pane so a control sits at `top` in the viewport. Done in
 * setup so the measured window holds the interaction, not a scroll.
 * @param {import("@playwright/test").Page} page
 * @param {import("@playwright/test").Locator} control
 * @param {number} [top]
 */
async function bringIntoView(page, control, top = 240) {
  await control.waitFor({ state: "attached" });
  const box = await control.boundingBox();
  if (!box) throw new Error("control has no box");
  await page.evaluate(
    ({ sel, delta }) => {
      const pane = document.querySelector(sel);
      if (pane) pane.scrollTop += delta;
    },
    { sel: SETTINGS_SCROLLER, delta: box.y - top },
  );
  await page.waitForTimeout(150);
}

/**
 * Build the search index before the measured typing. The first focus starts the
 * index build (every category is rendered once); typing before it lands would
 * measure the build, not the filter.
 * @param {import("@playwright/test").Page} page
 */
async function prepareSearch(page) {
  const box = page.getByRole("searchbox", { name: "Search settings" });
  await box.click();
  // A throwaway query waits for the index, then clears itself and its results.
  await page.keyboard.type("theme");
  await page
    .locator('[data-slot="settings-search-results"] button')
    .first()
    .waitFor({ state: "visible", timeout: 20_000 });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
}

/**
 * Watch `transitionrun` on everything matching `selector`, from now on. Called
 * in `setup` (outside the measured window) so `trigger` can prove the animation
 * it claims actually started, with the DOM state to explain it when it did not.
 * @param {import("@playwright/test").Page} page
 * @param {string} selector
 */
async function watchTransitions(page, selector) {
  await page.evaluate((sel) => {
    /** @type {any} */ (window).__g23Transitions = [];
    document.addEventListener(
      "transitionrun",
      (event) => {
        const target = event.target;
        if (!(target instanceof Element) || !target.closest(sel)) return;
        /** @type {any} */ (window).__g23Transitions.push({
          property: event.propertyName,
          class: target.getAttribute("class"),
          at: Math.round(performance.now()),
        });
      },
      true,
    );
  }, selector);
}

/**
 * Wait (inside the measured window, so the sampler still sees the animation)
 * for the transition `watchTransitions` was armed for. Returns the recorded
 * events, or null when nothing started. On a build where it does not, it prints
 * the live DOM state to the run's output and lets the sampler fail the recipe
 * claim - it must not throw, because a thrown step aborts the rest of the suite
 * instead of reporting one row.
 * @param {import("@playwright/test").Page} page
 * @param {string} selector
 * @param {string} what
 * @param {() => Promise<any>} [diagnose]
 */
async function recordTransition(page, selector, what, diagnose = async () => null) {
  const seen = await page.evaluate(async ({ ms }) => {
    const started = performance.now();
    while (performance.now() - started < ms) {
      const events = /** @type {any} */ (window).__g23Transitions;
      if (events && events.length) return events;
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    return null;
  }, { ms: 500 });
  if (seen) return seen;
  const state = await diagnose();
  console.warn(`[23] ${what}: transitionrun never fired on ${selector}; ${JSON.stringify(state)}`);
  return null;
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  // ── m-page-enter: entering Settings ──────────────────────────────────────
  {
    // Dashboard -> Settings over the desktop nav: the route fades in over its
    // whole shell (the rail, the search box and the Appearance cards). This is
    // the same route group 08 measures as `08/page-enter-settings`; it is kept
    // because the brief makes the settings entrance this group's proof too.
    id: "23/settings-enter",
    group: "23",
    covers: ["m-page-enter"],
    scenario: { id: "dashboard/calm", url: "/" },
    settle: 1800,
    ms: 1200,
    async setup(page) {
      await viewport(page, DESKTOP);
    },
    async trigger(page) {
      await page.getByRole("link", { name: "Settings", exact: true }).dispatchEvent("click");
    },
  },

  // ── m-page-enter + m-late: a category change ─────────────────────────────
  {
    // Appearance -> About in the rail. The content change fades through, and
    // About is the category that mounts late content: system updates, the
    // system checks list and its storage breakdown (`m-late`), so this is the
    // heaviest category swap the fake can make. About is a lazy chunk too, so
    // setup visits it once and comes back: otherwise the window measures the
    // chunk download, not the change.
    id: "23/category-change-about",
    group: "23",
    covers: ["m-page-enter", "m-late"],
    scenario: { id: "settings/appearance", url: "/settings#appearance" },
    settle: 1800,
    ms: 1200,
    async setup(page) {
      await viewport(page, DESKTOP);
      await page.locator('[data-slot="settings-sidebar"]').waitFor({ state: "visible" });
      // Warm the About chunk and its queries, then come back to Appearance.
      await railRow(page, "About").dispatchEvent("click");
      await page.locator('[data-slot="about-category"]').waitFor({ state: "visible", timeout: 20_000 });
      await railRow(page, "Appearance").dispatchEvent("click");
      await page.locator('[data-slot="appearance-category"]').waitFor({ state: "visible" });
      await page.waitForTimeout(700);
    },
    async trigger(page) {
      await railRow(page, "About").dispatchEvent("click");
    },
  },
  {
    // The phone rail is the page: a tap on Security replaces the category list
    // with the category. The rail stays mounted underneath (the fix in
    // SettingsPage.jsx), so its chevron glides (`m-indicator`) while the page
    // fades in over it (`m-page-enter`); before the fix the rail unmounted in
    // the same commit and the chevron never painted (group 07's finding).
    //
    // Setup visits Security and Appearance first: the tap then measures the
    // rail and the category, not the lazy chunk download and its eval. The case
    // also records `transitionrun` on the chevron, so a build where it never
    // paints says so (and says whether the rail is even in the DOM).
    id: "23/rail-phone-category",
    group: "23",
    covers: ["m-page-enter", "m-indicator"],
    scenario: { id: "settings/search", url: "/settings" },
    settle: 2200,
    ms: 900,
    async setup(page) {
      await viewport(page, PHONE);
      await page.locator('[data-slot="settings-sidebar"]').waitFor({ state: "visible" });
      // Warm the Security chunk and its queries, then come back to the list.
      // Without this the window measures the lazy chunk download and eval
      // instead of the rail's tap.
      await railRow(page, "Security").dispatchEvent("click");
      await page.locator('[data-slot="settings-content"]').waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(600);
      await page.getByRole("button", { name: "Back", exact: true }).dispatchEvent("click");
      await page.locator('[data-slot="settings-sidebar"]').waitFor({ state: "visible" });
      await railRow(page, "Appearance").dispatchEvent("click");
      await page.locator('[data-slot="settings-content"]').waitFor({ state: "visible" });
      await page.waitForTimeout(500);
      await page.getByRole("button", { name: "Back", exact: true }).dispatchEvent("click");
      await page.locator('[data-slot="settings-sidebar"]').waitFor({ state: "visible" });
      await page.waitForTimeout(500);
      await watchTransitions(page, '[data-slot="settings-sidebar"] svg.m-indicator');
    },
    async trigger(page) {
      await railRow(page, "Security").dispatchEvent("click");
      // The claim is the rail's chevron gliding under the arriving category. If
      // it does not start, say why (already active? desktop rail? no rail?).
      await recordTransition(page, '[data-slot="settings-sidebar"] svg.m-indicator', "the phone rail's chevron", () =>
        page.evaluate(() => {
          const rows = [...document.querySelectorAll('[data-slot="settings-sidebar"] [data-slot="card-button"]')];
          return {
            phone: !window.matchMedia("(min-width: 768px)").matches,
            rows: rows.map((row) => ({
              name: row.textContent.trim().slice(0, 24),
              current: row.getAttribute("aria-current"),
              chevron: row.querySelector("svg.m-indicator")
                ? getComputedStyle(row.querySelector("svg.m-indicator")).translate
                : null,
            })),
            listInert: Boolean(document.querySelector('[data-slot="settings-sidebar"]')?.closest("[inert]")),
            categoryLayer: [...document.querySelectorAll("div.m-page-enter")].length,
          };
        }),
      );
    },
  },

  // ── m-fade: the storage cleanup's button label ───────────────────────────
  {
    // StorageBreakdown's "Free up space" (About -> System checks -> Storage
    // details). Pressing it starts a cleanup; the button's label fades out
    // under a spinner (`m-fade`) while the request runs, then the list and the
    // freed space update and a toast reports it. The fake's own latency makes
    // the loading state last long enough to see, the way a slow disk does.
    id: "23/storage-cleanup",
    group: "23",
    covers: ["m-fade"],
    scenario: { id: "settings/about-versions", url: "/settings#about" },
    settle: 2200,
    ms: 900,
    async setup(page) {
      await viewport(page, DESKTOP);
      const details = page.getByRole("button", { name: "Storage details" });
      await bringIntoView(page, details, 320);
      await details.dispatchEvent("click");
      await page.getByRole("button", { name: "Free up space" }).waitFor({ state: "visible" });
      await page.waitForTimeout(600);
      await page.evaluate(() => /** @type {any} */ (window).__lunaFake?.setLatency(600));
      await watchTransitions(page, '[data-slot="storage-breakdown"] button span.m-fade');
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Free up space" }).dispatchEvent("click");
      // Prove the label's `m-fade` started, and say what the button did if it
      // did not (an instant reply would leave no loading frame to fade).
      await recordTransition(page, '[data-slot="storage-breakdown"] button span.m-fade', "the cleanup button's label", () =>
        page.evaluate(() => {
          const button = document.querySelector('[data-slot="storage-breakdown"] button');
          return {
            busy: button?.getAttribute("aria-busy"),
            disabled: /** @type {HTMLButtonElement | null} */ (button)?.disabled ?? null,
            text: button?.textContent?.trim().slice(0, 40) ?? null,
            latency: /** @type {any} */ (window).__lunaFake?.snapshot?.().latency ?? null,
            labelOpacity: button?.querySelector("span.m-fade")
              ? getComputedStyle(/** @type {Element} */ (button.querySelector("span.m-fade"))).opacity
              : null,
          };
        }),
      );
    },
  },

  // ── m-late: the settings search filtering ────────────────────────────────
  {
    // Type a word into the settings search: the category is replaced by the
    // result list, which arrives with `m-late` and is filtered per keystroke
    // (the row FLIP belongs to group 09's `useFlipList`). The index is built in
    // setup so the window measures filtering, not the one-time build.
    id: "23/search-filter",
    group: "23",
    covers: ["m-late"],
    scenario: { id: "settings/search", url: "/settings" },
    settle: 1600,
    ms: 900,
    async setup(page) {
      await viewport(page, DESKTOP);
      await prepareSearch(page);
    },
    async trigger(page) {
      await page.getByRole("searchbox", { name: "Search settings" }).pressSequentially("pass", {
        delay: 0,
      });
    },
  },

  // ── m-switch-thumb: a preference toggle in Appearance ────────────────────
  {
    // The Vibration feedback toggle. The switch itself is one translate on a
    // 20x20 handle (group 02 owns that recipe); this case exists because the
    // click used to rebuild the whole Appearance category (palette chips, theme
    // control, both cards) on the dev server. It measures the host, not the
    // switch: see the report's D1.
    id: "23/appearance-haptics-toggle",
    group: "23",
    covers: ["m-switch-thumb"],
    scenario: { id: "settings/appearance", url: "/settings#appearance" },
    settle: 1600,
    ms: 600,
    async setup(page) {
      await viewport(page, DESKTOP);
      const toggle = page.getByRole("switch", { name: "Vibration feedback" });
      await bringIntoView(page, toggle, 300);
    },
    async trigger(page) {
      await page.getByRole("switch", { name: "Vibration feedback" }).dispatchEvent("click");
    },
  },
  {
    // The other preference in the category, "Show tips on Home": same cost
    // question, a different store (the tips preference).
    id: "23/appearance-tips-toggle",
    group: "23",
    covers: ["m-switch-thumb"],
    scenario: { id: "settings/appearance", url: "/settings#appearance" },
    settle: 1600,
    ms: 600,
    async setup(page) {
      await viewport(page, DESKTOP);
      const toggle = page.getByRole("switch", { name: "Show tips on Home" });
      await bringIntoView(page, toggle, 300);
    },
    async trigger(page) {
      await page.getByRole("switch", { name: "Show tips on Home" }).dispatchEvent("click");
    },
  },

  // ── js:appearance-preview: dragging a palette colour ─────────────────────
  {
    // The live colour picker. A native colour input fires a stream of `input`
    // events while the pointer drags inside it (dozens a second); each one is a
    // palette change the product previews. Playwright cannot drive the OS
    // colour chooser, so the drag is the input stream the chooser produces: one
    // event per animation frame for 500ms on the Background swatch, after the
    // custom panel is open.
    //
    // The drag is a JS-driven preview, not a Web Animation: nothing in
    // `document.getAnimations()` exists while it runs, so the case declares
    // `allowNoAnimation` (the harness still enforces frame pacing, and the row
    // is marked js_driven). The palette commits 150ms after the last change -
    // past this window - and that one restyle is reported separately in
    // reports/23-settings-shell.md, because it is a single style change, not an
    // animation in the window.
    id: "23/palette-drag",
    group: "23",
    covers: ["js:appearance-preview"],
    allowNoAnimation: true,
    scenario: { id: "settings/appearance", url: "/settings#appearance" },
    settle: 1600,
    ms: 600,
    async setup(page) {
      await viewport(page, DESKTOP);
      // Open the custom colour panel (the swatches only exist once custom).
      const ocean = page.getByRole("button", { name: "Apply Ocean preset" });
      await bringIntoView(page, ocean, 300);
      await ocean.dispatchEvent("click");
      await page.locator('input[aria-label="Choose Background color"]').waitFor({ state: "attached" });
      // The chip's check and the panel fold are group 08's m-slide; let them land.
      await page.waitForTimeout(900);
    },
    async trigger(page) {
      const result = await page.evaluate(async () => {
        const input = document.querySelector('input[aria-label="Choose Background color"]');
        if (!(input instanceof HTMLInputElement)) throw new Error("no colour input");
        input.focus();
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        const from = [0xcc, 0xe7, 0xf5];
        const to = [0x5c, 0x1d, 0x0a];
        const duration = 500;
        const start = performance.now();
        await new Promise((resolve) => {
          const step = () => {
            const t = Math.min(1, (performance.now() - start) / duration);
            const hex = `#${from
              .map((channel, i) => Math.round(channel + (to[i] - channel) * t).toString(16).padStart(2, "0"))
              .join("")}`;
            setValue.call(input, hex);
            input.dispatchEvent(new Event("input", { bubbles: true }));
            if (t < 1) requestAnimationFrame(step);
            else resolve();
          };
          step();
        });
        // The swatch must show the colour the picker is on without a React
        // render; a controlled input would be reset to the old value here.
        return { swatch: input.value, expected: "#5c1d0a" };
      });
      // The preview itself has no Web Animation for the sampler to check, so
      // this is a warning, not a row failure: the probe in the report reads the
      // same value, and a build without the fix ends on an intermediate colour.
      if (result.swatch.toLowerCase() !== result.expected) {
        console.warn(`[23] the swatch did not follow the drag: ${result.swatch} (expected ${result.expected})`);
      }
    },
  },
];

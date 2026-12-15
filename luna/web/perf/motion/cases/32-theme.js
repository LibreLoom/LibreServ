// Group 32 - Motion system and global.
//
// The theme change is the one global animation. `ThemeContext` writes a new
// palette into `--primary`/`--secondary`/`--accent` on `html` in one frame and
// fades a single full-viewport veil (the old page colour) over it for 250ms;
// `motion.css` owns the duration and easing. There is no `m-` recipe on `html`:
// the animation is the JS path `js:theme-transition` (coverage.json).
//
// Three directions, because they take different code paths:
//   - the Color scheme control (`setTheme`), light to dark and back: the fade;
//   - a palette chip (`setColors`), which is the click group 08 measured as
//     failing in 08/slide-theme-colors-open and 08/slide-custom-theme-close:
//     the palette melts through the root variables on the slow effects-slow
//     spring, while the chip's width spring and tick run on fast spatial.
//
// The window is 600ms: the 250ms fade, the swap frame before it, and the tail.
// These cases used a 1900ms window before this group's fix, because the fade
// was 1.5s (see reports/32-theme.md for the same click at both windows).
//
// First paint and reduced motion are not cases here: the harness fails a case
// that measures no animation (budgets.json min_animations), and both of those
// states must measure exactly zero. They are proved by the probes in
// reports/32-theme.md instead (load with a stored palette, and a reduce-motion
// window that asserts nothing is running and nothing is left invisible).

/** The Appearance page, at the scheme control and the palette chips. */
const SETTINGS_APPEARANCE = { id: "settings/appearance", url: "/settings#appearance" };

/** The settings scroller (SettingsPage.jsx, the second column). */
const SETTINGS_SCROLLER = ".settings-scroll-clearance.flex-1";

/**
 * Bring a control into view in the settings pane without scrolling inside the
 * measured window.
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
 * Put the app in a known scheme, then let its fade finish. The harness reuses
 * one browser page for every case, so `localStorage` from an earlier case is
 * real state, not noise.
 * @param {import("@playwright/test").Page} page
 * @param {"System" | "Light" | "Dark"} name
 */
async function setScheme(page, name) {
  const radio = page.getByRole("radio", { name, exact: true }).first();
  await bringIntoView(page, radio);
  if ((await radio.getAttribute("aria-checked")) !== "true") {
    await radio.dispatchEvent("click");
    await page.waitForTimeout(900);
  }
}

/** Clear a palette a previous case left behind, and let its fade finish. */
async function resetPalette(page) {
  const def = page.getByRole("button", { name: "Use the default colors" });
  if ((await def.count()) > 0 && (await def.getAttribute("aria-pressed")) !== "true") {
    await def.dispatchEvent("click");
    await page.waitForTimeout(500);
  }
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    // Settings -> Appearance: the Color scheme control goes light to dark.
    id: "32/theme-light-to-dark",
    group: "32",
    covers: ["js:theme-transition", "m-indicator"],
    scenario: SETTINGS_APPEARANCE,
    settle: 1500,
    ms: 600,
    async setup(page) {
      await setScheme(page, "Light");
      await resetPalette(page);
      await bringIntoView(page, page.getByRole("radio", { name: "Dark", exact: true }).first());
    },
    async trigger(page) {
      await page.getByRole("radio", { name: "Dark", exact: true }).first().dispatchEvent("click");
    },
  },
  {
    // The same control, dark to light.
    id: "32/theme-dark-to-light",
    group: "32",
    covers: ["js:theme-transition", "m-indicator"],
    scenario: SETTINGS_APPEARANCE,
    settle: 1500,
    ms: 600,
    async setup(page) {
      await setScheme(page, "Dark");
      await resetPalette(page);
      await bringIntoView(page, page.getByRole("radio", { name: "Light", exact: true }).first());
    },
    async trigger(page) {
      await page.getByRole("radio", { name: "Light", exact: true }).first().dispatchEvent("click");
    },
  },
  {
    // A palette chip (setColors) rather than the scheme: the exact click
    // group 08 measured, so the two reports' numbers are comparable.
    id: "32/theme-preset-ocean",
    group: "32",
    covers: ["js:theme-transition"],
    scenario: SETTINGS_APPEARANCE,
    settle: 1500,
    ms: 600,
    async setup(page) {
      await setScheme(page, "Light");
      const ocean = page.getByRole("button", { name: "Apply Ocean preset" });
      await bringIntoView(page, ocean, 320);
      await resetPalette(page);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Apply Ocean preset" }).dispatchEvent("click");
    },
  },
];

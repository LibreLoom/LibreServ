// Smoke cases: one route change, one dialog, one dropdown. They exist to keep
// the runner itself honest (open, trigger, sample, report) and to calibrate
// budgets on a machine before adding the rest of the pass.

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    id: "smoke/route-change",
    group: "smoke",
    covers: ["m-page-enter"],
    scenario: { id: "dashboard/calm", url: "/" },
    ms: 800,
    async trigger(page) {
      await page.getByRole("link", { name: "Files", exact: true }).dispatchEvent("click");
    },
  },
  {
    id: "smoke/shortcuts-dialog",
    group: "smoke",
    covers: ["m-dialog", "m-scrim"],
    scenario: { id: "dashboard/calm", url: "/" },
    ms: 800,
    async trigger(page) {
      await page.keyboard.press("?");
    },
  },
  {
    id: "smoke/user-menu",
    group: "smoke",
    covers: ["m-menu"],
    scenario: { id: "dashboard/calm", url: "/" },
    ms: 800,
    async trigger(page) {
      await page.locator('button[aria-label="User menu"]').first().dispatchEvent("click");
    },
  },
];

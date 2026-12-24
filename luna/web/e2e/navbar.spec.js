import { expect, test } from "@playwright/test";

test("system health stays above primary navigation on a short screen", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 360 });
  await page.goto("/?__mock=dashboard/system-check-failed");
  await page.getByRole("button", { name: /Click to view details/ }).click();

  const panel = page.getByRole("dialog", { name: "System health problems" });
  const nav = page.getByRole("navigation", { name: "Primary" });
  await expect(panel).toBeVisible();
  await expect(nav).toBeVisible();
  const bar = await nav.boundingBox();
  const box = await panel.boundingBox();
  expect(box.y + box.height).toBeLessThanOrEqual(bar.y);

  await panel.getByRole("link", { name: "Open system checks in Settings" }).click();
  await expect(page).toHaveURL(/\/settings#about/);
});

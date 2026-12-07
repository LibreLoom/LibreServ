import { defineConfig } from "@playwright/test";

// The animation pass (perf/motion.spec.js). Same shape as the journey config:
// no webServer, because the target is a running dev server (or a preview of a
// development-mode build) with the fake lunad behind it.
//
//   cd luna/web && npm run dev
//   LUNA_MOTION_BASE_URL=http://127.0.0.1:5199 npm run perf:motion
//
// One worker: frame pacing is only comparable when nothing else is drawing.
const baseURL = process.env.LUNA_MOTION_BASE_URL || "http://127.0.0.1:5199";

export default defineConfig({
  testDir: "./perf",
  testMatch: "motion.spec.js",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  expect: { timeout: 5_000 },
  timeout: 90_000,
  use: {
    baseURL,
    browserName: "chromium",
    headless: process.env.LUNA_MOTION_HEADED !== "1",
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 800 },
  },
});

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

// Headless Chromium defaults to SwiftShader (software rasterization), which
// makes every masked or large composited layer look far worse than it does on
// a real machine. These flags give it the host GPU through ANGLE when there is
// one; LUNA_MOTION_SOFTWARE=1 keeps the software path for comparison.
const SOFTWARE = process.env.LUNA_MOTION_SOFTWARE === "1";
const GPU_ARGS = ["--use-gl=angle", "--use-angle=gl", "--ignore-gpu-blocklist", "--enable-gpu-rasterization"];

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
    launchOptions: { args: SOFTWARE ? [] : GPU_ARGS },
    // A trigger whose selector never matches should fail that case, not wait
    // for the two-hour test timeout and take the rest of the suite with it.
    actionTimeout: 20_000,
  },
});

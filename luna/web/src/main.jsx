import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.jsx";
import { initPerf } from "./lib/perf.js";
import { initMotionPreference } from "@libreloom/ui/lib/motionPreference.js";
import "./index.css";

async function start() {
  // Apply the saved animations setting before the first render so nothing
  // animates on a reload.
  initMotionPreference();
  // Journey timing for luna/perf (devtools and the perf spec only; no UI).
  initPerf();
  const isShareRoute = window.location.pathname.startsWith("/s/");
  // A guest's share link: ask for its meta and listing now (W15). In dev the
  // fake Luna must be installed first, or the early request goes to a dev
  // server with no lunad behind it and the page opens with an error banner.
  // Non-share routes never import shareEarly.js or access.js.
  if (!import.meta.env.DEV && isShareRoute) {
    void import("./lib/shareEarly.js")
      .then(({ startShareEarly }) => startShareEarly())
      .catch(() => {});
  }
  // Dev only: the testing gallery (/__states) and the fake Luna it drives. Both
  // sit behind import.meta.env.DEV so production builds drop them.
  if (import.meta.env.DEV) {
    if (window.location.pathname.startsWith("/__states")) {
      const { mountGallery } = await import("./dev/gallery/mount.jsx");
      mountGallery();
      return;
    }
    const { bootMock } = await import("./dev/boot.js");
    bootMock();
    if (isShareRoute) {
      const { startShareEarly } = await import("./lib/shareEarly.js");
      startShareEarly();
    }
    if (new URLSearchParams(window.location.search).has("__motionAudit")) {
      const { installMotionAudit } = await import("./dev/motionAudit.js");
      installMotionAudit();
    }
  }
  // Start the current route's page code now: its download runs alongside the
  // sign-in check instead of waiting for it (W1/W2, and /setup, /login, /s/).
  App.preloadRoute?.();
  createRoot(document.getElementById("root")).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}

start();

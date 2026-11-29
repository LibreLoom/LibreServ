import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import sharedFonts from "../../../shared/ui/vite/sharedFonts.js";
import { testBudget } from "../../../shared/ui/vite/testBudget.js";

// One reading for both budgets, so test and hook timeouts agree.
const budget = testBudget(20_000);

export default defineConfig({
  plugins: [react(), tailwindcss(), sharedFonts()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // Icons and the small UI parts load as one chunk instead of ~15
    // sub-kilobyte ones: each was its own request, and on HTTP/1.1 they
    // queued behind each other (C3 onboarding cold load, luna/perf/budgets.json).
    // One chunk, not two: the UI parts use icons and the split came out circular.
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("/node_modules/lucide-react/") || id.includes("/src/components/ui/")) return "ui";
          return undefined;
        },
      },
    },
  },
  // Packages shared/ui imports resolve from this app's node_modules (shared/ui is never installed here).
  resolve: {
    dedupe: ["react", "react-dom", "react-router-dom", "lucide-react", "prop-types", "clsx", "class-variance-authority", "tailwind-merge", "@noble/ciphers", "@noble/curves", "@noble/hashes", "@noble/post-quantum", "@scure/bip39"],
  },
  server: {
    port: 3012,
    // Repo root: serves the symlinked @libreloom/ui package (shared/ui/)
    fs: { allow: ["../../.."] },
    proxy: { "/api": { target: "http://localhost:8092", changeOrigin: true } },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.js"],
    // Heavy pages take about a second alone and several times that when every
    // worker is busy; the 5s vitest default flaked the release gate while
    // builds shared the machine. The budget stretches (up to 2x, logged) under
    // load and is capped so a real hang still fails promptly.
    testTimeout: budget,
    hookTimeout: budget,
    // Fewer forks beat many forks fighting for the CPU when the gate shares
    // the box. This suite never needs more than four at a time.
    maxWorkers: 4,
  },
});

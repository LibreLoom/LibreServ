import { defineConfig } from "vite";
import base from "./vite.config.js";

// A production bundle that still carries the dev-only fake lunad, for the
// animation pass (`npm run perf:motion:build`).
//
// `vite build` always resolves `import.meta.env.DEV` to false, which strips
// the fake (and the state gallery) out. For measuring animation cost we want
// the real, minified, non-StrictMode bundle with the fake data behind it, so
// this config re-enables DEV for that build only. It is never used by
// `npm run build`, lunad, or a release.
export default defineConfig(async (env) => {
  const config = typeof base === "function" ? await base(env) : base;
  return {
    ...config,
    define: { ...(config.define || {}), "import.meta.env.DEV": "true" },
    build: {
      ...(config.build || {}),
      // The pass does not care about the size of the fake's data tables.
      chunkSizeWarningLimit: 10_000,
    },
  };
});

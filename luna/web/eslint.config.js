import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import { defineConfig, globalIgnores } from "eslint/config";

export default defineConfig([
  globalIgnores(["dist", "dist-perf", "node_modules"]),
  {
    files: ["**/*.{js,jsx}"],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
      parserOptions: {
        ecmaVersion: "latest",
        ecmaFeatures: { jsx: true },
        sourceType: "module",
      },
    },
    rules: {
      "no-unused-vars": [
        "error",
        { argsIgnorePattern: "^[A-Z_]", varsIgnorePattern: "^[A-Z_]" },
      ],
      // refs are intentionally accessed during render for the useAnimatedHeight hook pattern
      "react-hooks/refs": "off",
    },
  },
  {
    files: ["**/*.test.{js,jsx}", "src/test/**"],
    languageOptions: {
      globals: {
        ...globals.browser,
        vi: "readonly",
        describe: "readonly",
        it: "readonly",
        expect: "readonly",
        beforeEach: "readonly",
        afterEach: "readonly",
        beforeAll: "readonly",
        afterAll: "readonly",
      },
    },
  },
  {
    files: ["scripts/**/*.js", "vite.config.js", "eslint.config.js"],
    languageOptions: { globals: globals.node },
  },
  {
    // Playwright specs run in Node, not the browser: they read files and build
    // Buffers. Without this the whole web lane dies at `npm run lint`, which
    // sits before `npm test` in luna/ci.sh, so no web test ever ran.
    files: ["e2e/**/*.js"],
    languageOptions: { globals: globals.node },
  },
  {
    // The perf journey spec and Playwright configs run in Node too (the spec's
    // page.evaluate callbacks keep the browser globals from the block above).
    files: ["perf/**/*.js", "playwright.*.config.js"],
    languageOptions: { globals: globals.node },
  },
]);

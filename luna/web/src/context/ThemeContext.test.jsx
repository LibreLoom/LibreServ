import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, act } from "@testing-library/react";
import { ThemeProvider } from"@libreloom/ui/context/ThemeContext.jsx";
import { useTheme } from "@libreloom/ui/hooks/useTheme.jsx";

function Probe({ onReady }) {
  const theme = useTheme();
  onReady(theme);
  return null;
}

describe("ThemeProvider", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove("dark");
    document.documentElement.style.removeProperty("--primary");
    delete document.documentElement.dataset.noThemeTransition;
    delete document.documentElement.dataset.themeTransitioning;
    window.matchMedia = (query) => ({
      matches: String(query).includes("prefers-color-scheme: dark"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    });
  });

  afterEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove("dark");
  });

  it("defaults to system and applies resolved class", () => {
    /** @type {ReturnType<typeof useTheme>} */
    let api;
    render(
      <ThemeProvider>
        <Probe onReady={(t) => { api = t; }} />
      </ThemeProvider>,
    );
    expect(api.theme).toBe("system");
    expect(api.resolvedTheme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("persists theme choice to localStorage", () => {
    /** @type {ReturnType<typeof useTheme>} */
    let api;
    render(
      <ThemeProvider>
        <Probe onReady={(t) => { api = t; }} />
      </ThemeProvider>,
    );

    act(() => {
      api.setTheme("light");
    });

    expect(localStorage.getItem("theme")).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    // color-scan: ignore-next-line -- asserting theme CSS variable value
    expect(document.documentElement.style.getPropertyValue("--primary")).toBe("#ffffff");
  });

  it("restores stored theme on mount", () => {
    localStorage.setItem("theme", "dark");
    /** @type {ReturnType<typeof useTheme>} */
    let api;
    render(
      <ThemeProvider>
        <Probe onReady={(t) => { api = t; }} />
      </ThemeProvider>,
    );
    expect(api.theme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    // color-scan: ignore-next-line -- asserting theme CSS variable value
    expect(document.documentElement.style.getPropertyValue("--primary")).toBe("#000000");
  });

  it("applies a scheme change directly so the root palette transition fades it", () => {
    const animate = vi.fn();
    const originalAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = /** @type {any} */ (animate);
    try {
      /** @type {ReturnType<typeof useTheme>} */
      let api;
      render(
        <ThemeProvider>
          <Probe onReady={(t) => { api = t; }} />
        </ThemeProvider>,
      );

      act(() => {
        api.setTheme("light");
      });

      // Light/dark takes the same direct fade as a palette change: the new
      // variables are written to the root and the app's CSS transition
      // interpolates them. No veil flashes the old page color over the content.
      expect(document.querySelector("[data-theme-veil]")).toBeNull();
      expect(animate).not.toHaveBeenCalled();
      // color-scan: ignore-next-line -- asserting theme CSS variable value
      expect(document.documentElement.style.getPropertyValue("--primary")).toBe("#ffffff");
      // color-scan: ignore-next-line -- asserting theme CSS variable value
      expect(document.documentElement.style.getPropertyValue("--secondary")).toBe("#000000");
      expect(document.documentElement.style.getPropertyValue("transition")).toBe("");
    } finally {
      if (originalAnimate) HTMLElement.prototype.animate = originalAnimate;
      else delete HTMLElement.prototype.animate;
    }
  });

  it("keeps the first paint instant and lets later changes use the root transition", () => {
    /** @type {ReturnType<typeof useTheme>} */
    let api;
    render(
      <ThemeProvider>
        <Probe onReady={(t) => { api = t; }} />
      </ThemeProvider>,
    );
    // The palette the page opens with is painted directly, never faded into.
    expect(document.documentElement.dataset).toHaveProperty("noThemeTransition");

    act(() => {
      api.setTheme("light");
    });

    // A later change is written to the root, where the CSS transition fades
    // the palette variables directly with no veil or per-element suppressor.
    expect(document.documentElement.dataset.noThemeTransition).toBeUndefined();
    expect(document.documentElement.dataset.themeTransitioning).toBeUndefined();
    expect(document.querySelector("[data-theme-veil]")).toBeNull();
    expect(document.documentElement.style.getPropertyValue("transition")).toBe("");
    // color-scan: ignore-next-line -- asserting theme CSS variable value
    expect(document.documentElement.style.getPropertyValue("--primary")).toBe("#ffffff");
  });
});

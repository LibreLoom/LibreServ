import { describe, it, expect, beforeEach, afterEach } from "vitest";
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

  it("keeps the color fade for later changes but not the first paint", () => {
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

    // A later change takes no per-element transition: the palette swaps in one
    // frame and, where Web Animations exists, fades behind one veil layer.
    // jsdom has no Element.animate, so the palette is simply applied here.
    expect(document.documentElement.dataset.noThemeTransition).toBeUndefined();
    expect(document.documentElement.dataset.themeTransitioning).toBeUndefined();
    expect(document.querySelector("[data-theme-veil]")).toBeNull();
    // color-scan: ignore-next-line -- asserting theme CSS variable value
    expect(document.documentElement.style.getPropertyValue("--primary")).toBe("#ffffff");
  });
});

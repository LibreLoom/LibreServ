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

  it("fades a scheme change behind a veil with the final palette applied at once", () => {
    const animate = vi.fn(() => ({
      finished: { catch: () => ({ finally: () => {} }) },
    }));
    const originalAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = /** @type {any} */ (animate);
    try {
      /** @type {ReturnType<typeof useTheme>} */
      let api;
      const { unmount } = render(
        <ThemeProvider>
          <Probe onReady={(t) => { api = t; }} />
        </ThemeProvider>,
      );

      act(() => {
        api.setTheme("light");
      });

      // A scheme swap uses one veil, never the root's variable melt: fading
      // --primary and --secondary through each other crosses every icon with
      // its own background on an inversion.
      const veil = document.querySelector("[data-theme-veil]");
      expect(veil).not.toBeNull();
      expect(veil?.getAttribute("aria-hidden")).toBe("true");
      expect(animate).toHaveBeenCalledTimes(1);
      // color-scan: ignore-next-line -- asserting theme CSS variable value
      expect(document.documentElement.style.getPropertyValue("--primary")).toBe("#ffffff");
      expect(document.documentElement.style.getPropertyValue("transition")).toBe("");
      unmount();
      expect(document.querySelector("[data-theme-veil]")).toBeNull();
    } finally {
      if (originalAnimate) HTMLElement.prototype.animate = originalAnimate;
      else delete HTMLElement.prototype.animate;
    }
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

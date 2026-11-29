// color-scan: ignore-file -- palette hex values are the data under test
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import { ThemeProvider } from "@libreloom/ui/context/ThemeContext.jsx";
import useFaviconColor from "./useFaviconColor.js";

function wrapper({ children }) {
  return <ThemeProvider>{children}</ThemeProvider>;
}

function iconFill() {
  const href = document.getElementById("favicon").getAttribute("href");
  return decodeURIComponent(href.split(",")[1] ?? "");
}

const OCEAN = { primary: "#cce7f5", secondary: "#0c4a6e", accent: "#1888b8" };

describe("useFaviconColor", () => {
  beforeEach(() => {
    localStorage.clear();
    document.head.innerHTML = '<link rel="icon" href="/favicon.svg" id="favicon" />';
  });

  afterEach(() => {
    localStorage.clear();
    document.head.innerHTML = "";
  });

  it("uses the default text color in light mode", () => {
    renderHook(() => useFaviconColor(), { wrapper });
    expect(iconFill()).toContain('fill="#000000"');
  });

  it("uses a custom palette's secondary color", () => {
    localStorage.setItem("theme-colors", JSON.stringify(OCEAN));
    renderHook(() => useFaviconColor(), { wrapper });
    expect(iconFill()).toContain(`fill="${OCEAN.secondary}"`);
  });

  it("swaps background and text in flipped dark mode", () => {
    localStorage.setItem("theme", "dark");
    localStorage.setItem("theme-colors", JSON.stringify(OCEAN));
    renderHook(() => useFaviconColor(), { wrapper });
    expect(iconFill()).toContain(`fill="${OCEAN.primary}"`);
  });

  it("uses the separate dark palette when one is set", () => {
    localStorage.setItem("theme", "dark");
    localStorage.setItem("theme-colors", JSON.stringify(OCEAN));
    localStorage.setItem("theme-separate-dark", "true");
    localStorage.setItem("theme-dark-colors", JSON.stringify({ ...OCEAN, secondary: "#e9d5fa" }));
    renderHook(() => useFaviconColor(), { wrapper });
    expect(iconFill()).toContain('fill="#e9d5fa"');
  });
});

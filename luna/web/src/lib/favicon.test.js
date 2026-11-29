// color-scan: ignore-file -- palette hex values are the data under test
import { beforeEach, describe, expect, it } from "vitest";
import { applyFaviconColor, faviconHref, faviconSvg } from "./favicon.js";

function decodedFill(href) {
  return decodeURIComponent(href.split(",")[1] ?? "");
}

describe("faviconSvg", () => {
  it("fills the whole mark with the color", () => {
    const svg = faviconSvg("#0c4a6e");
    expect(svg.match(/fill="#0c4a6e"/g)).toHaveLength(2);
  });
});

describe("faviconHref", () => {
  it("is a self-contained SVG data URL", () => {
    const href = faviconHref("#14532d");
    expect(href.startsWith("data:image/svg+xml,")).toBe(true);
    expect(decodedFill(href)).toContain('fill="#14532d"');
  });
});

describe("applyFaviconColor", () => {
  beforeEach(() => {
    document.head.innerHTML = '<link rel="icon" href="/favicon.svg" id="favicon" />';
  });

  it("repaints the existing icon", () => {
    applyFaviconColor("#5c1d0a");
    const fill = decodedFill(document.getElementById("favicon").getAttribute("href"));
    expect(fill).toContain('fill="#5c1d0a"');
  });

  it("does nothing without an icon", () => {
    document.head.innerHTML = "";
    expect(() => applyFaviconColor("#000000")).not.toThrow();
  });

  it("does nothing without a color", () => {
    applyFaviconColor("");
    expect(document.getElementById("favicon").getAttribute("href")).toBe("/favicon.svg");
  });
});

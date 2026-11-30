import { describe, expect, it } from "vitest";
import {
  CURRENCY_EXPONENTS,
  MAX_AMOUNT_MINOR,
  convertMinor,
  currencyExponent,
  isValidAmountMinor,
  majorTextToMinor,
  minAmountMinor,
  minorToMajorText,
} from "./formCurrency.js";

describe("formCurrency", () => {
  it("keeps the exponent table lunad mirrors", () => {
    // Keep in step with `currency_exponent` in crates/lunad/src/api/forms/shape.rs.
    expect(CURRENCY_EXPONENTS).toEqual({ usd: 2, eur: 2, gbp: 2, cad: 2, aud: 2, chf: 2, jpy: 0 });
    expect(currencyExponent("JPY")).toBe(0);
    expect(currencyExponent("usd")).toBe(2);
    expect(currencyExponent("xyz")).toBeNull();
    expect(currencyExponent(undefined)).toBeNull();
    expect(currencyExponent("constructor")).toBeNull();
  });

  it("parses typed amounts into whole minor units without floats", () => {
    expect(majorTextToMinor("19.99", "usd")).toEqual({ ok: true, minor: 1999 });
    expect(majorTextToMinor("0.1", "usd")).toEqual({ ok: true, minor: 10 });
    expect(majorTextToMinor("0.50", "usd")).toEqual({ ok: true, minor: 50 });
    expect(majorTextToMinor("12.", "usd")).toEqual({ ok: true, minor: 1200 });
    expect(majorTextToMinor("1,250.00", "eur")).toEqual({ ok: true, minor: 125000 });
    expect(majorTextToMinor("500", "jpy")).toEqual({ ok: true, minor: 500 });
    expect(majorTextToMinor("", "usd")).toEqual({ ok: true, minor: null });
    expect(majorTextToMinor("   ", "usd")).toEqual({ ok: true, minor: null });
  });

  it("refuses amounts a payment cannot take", () => {
    expect(majorTextToMinor("12.345", "usd").ok).toBe(false);
    expect(majorTextToMinor("12.5", "jpy").ok).toBe(false);
    expect(majorTextToMinor("-3", "usd").ok).toBe(false);
    expect(majorTextToMinor("abc", "usd").ok).toBe(false);
    expect(majorTextToMinor("1e3", "usd").ok).toBe(false);
    expect(majorTextToMinor("0", "usd").ok).toBe(false);
    expect(majorTextToMinor("0.00", "usd").ok).toBe(false);
    expect(majorTextToMinor("1000000", "usd").ok).toBe(false);
    expect(majorTextToMinor("5", "xyz").ok).toBe(false);
    expect(majorTextToMinor("999999.99", "usd")).toEqual({ ok: true, minor: MAX_AMOUNT_MINOR });
  });

  it("writes minor units back as text", () => {
    expect(minorToMajorText(1999, "usd")).toBe("19.99");
    expect(minorToMajorText(5, "usd")).toBe("0.05");
    expect(minorToMajorText(500, "jpy")).toBe("500");
    expect(minorToMajorText(0, "usd")).toBe("");
    expect(minorToMajorText(-4, "usd")).toBe("");
    expect(minorToMajorText(12.5, "usd")).toBe("");
    expect(minorToMajorText(Number.NaN, "usd")).toBe("");
    expect(minorToMajorText(Infinity, "usd")).toBe("");
    expect(minorToMajorText(100, "xyz")).toBe("");
  });

  it("checks amounts", () => {
    expect(isValidAmountMinor(1)).toBe(true);
    expect(isValidAmountMinor(MAX_AMOUNT_MINOR)).toBe(true);
    expect(isValidAmountMinor(MAX_AMOUNT_MINOR + 1)).toBe(false);
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, "5", null, undefined]) {
      expect(isValidAmountMinor(bad)).toBe(false);
    }
  });

  it("converts only when the typed amount survives", () => {
    expect(convertMinor(1999, "usd", "eur")).toBe(1999);
    expect(convertMinor(500, "jpy", "usd")).toBe(50000);
    expect(convertMinor(1250, "usd", "jpy")).toBeNull();
    expect(convertMinor(1200, "usd", "jpy")).toBe(12);
    expect(convertMinor(null, "usd", "eur")).toBeNull();
  });
});

describe("minAmountMinor", () => {
  it("knows each currency minimum", () => {
    expect(minAmountMinor("usd")).toBe(50);
    expect(minAmountMinor("GBP")).toBe(30);
    expect(minAmountMinor("xyz")).toBeNull();
  });
});

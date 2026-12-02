import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  etaSecondsFromSamples,
  formatEta,
  formatEtaShort,
  useIndexEta,
} from "./indexEta.js";

describe("etaSecondsFromSamples", () => {
  it("needs two samples over enough time", () => {
    expect(etaSecondsFromSamples([])).toBeNull();
    expect(etaSecondsFromSamples([{ at: 0, left: 100 }])).toBeNull();
    expect(
      etaSecondsFromSamples([
        { at: 0, left: 100 },
        { at: 4_000, left: 90 },
      ]),
    ).toBeNull();
  });

  it("uses the window's steady drop", () => {
    expect(
      etaSecondsFromSamples([
        { at: 0, left: 100 },
        { at: 10_000, left: 80 },
        { at: 20_000, left: 60 },
      ]),
    ).toBeCloseTo(30);
  });

  it("stays quiet when the count stalls or grows", () => {
    expect(
      etaSecondsFromSamples([
        { at: 0, left: 100 },
        { at: 20_000, left: 100 },
      ]),
    ).toBeNull();
    expect(
      etaSecondsFromSamples([
        { at: 0, left: 100 },
        { at: 20_000, left: 140 },
      ]),
    ).toBeNull();
  });
});

describe("formatEta", () => {
  it("keeps a short countdown readable", () => {
    expect(formatEta(30)).toBe("Less than a minute left");
    expect(formatEta(60)).toBe("About 1 minute left");
    expect(formatEta(120)).toBe("About 2 minutes left");
    expect(formatEta(3_600)).toBe("About 1 hour left");
    expect(formatEta(null)).toBeNull();
  });

  it("has an even shorter form for the chip", () => {
    expect(formatEtaShort(30)).toBe("<1 min");
    expect(formatEtaShort(120)).toBe("~2 min");
    expect(formatEtaShort(3_600)).toBe("~1 hr");
    expect(formatEtaShort(null)).toBeNull();
  });
});

describe("useIndexEta", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for a steady drop, then resets when the count rises", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { result, rerender } = renderHook(
      ({ left }) => useIndexEta(left, { active: true, id: "photos" }),
      { initialProps: { left: 100 } },
    );
    expect(result.current.etaText).toBeNull();

    vi.setSystemTime(5_000);
    rerender({ left: 90 });
    expect(result.current.etaText).toBeNull();

    vi.setSystemTime(10_000);
    rerender({ left: 80 });
    expect(result.current.etaText).toBe("Less than a minute left");

    // New work queued: the old rate no longer applies.
    vi.setSystemTime(15_000);
    rerender({ left: 100 });
    expect(result.current.etaText).toBeNull();
  });
});

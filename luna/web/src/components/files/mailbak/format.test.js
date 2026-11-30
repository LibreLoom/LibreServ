import { describe, expect, it } from "vitest";
import { formatAgo, formatBytes, formatWhen, initials } from "./format.js";

const at = (year, month, day, hour = 12) =>
  Math.floor(new Date(year, month - 1, day, hour, 0, 0).getTime() / 1000);
const NOV_29_2026 = new Date(2026, 10, 29, 12, 0, 0).getTime();

describe("formatBytes", () => {
  it("uses binary units and whole kilobytes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(973)).toBe("973 B");
    expect(formatBytes(217088)).toBe("212 KB");
  });

  it("keeps one decimal from a megabyte up, but not a trailing .0", () => {
    expect(formatBytes(1258291)).toBe("1.2 MB");
    expect(formatBytes(1048576)).toBe("1 MB");
    expect(formatBytes(406847488)).toBe("388 MB");
    expect(formatBytes(1181116006)).toBe("1.1 GB");
    expect(formatBytes(13314398208)).toBe("12.4 GB");
  });

  it("is empty when the size is unknown", () => {
    expect(formatBytes(null)).toBe("");
    expect(formatBytes(undefined)).toBe("");
    expect(formatBytes(Number.NaN)).toBe("");
  });
});

describe("formatWhen", () => {
  it("names today and yesterday", () => {
    expect(formatWhen(at(2026, 11, 29, 9), NOV_29_2026)).toBe("Today");
    expect(formatWhen(at(2026, 11, 28, 18), NOV_29_2026)).toBe("Yesterday");
  });

  it("uses a short date this year and adds the year before", () => {
    expect(formatWhen(at(2026, 11, 27, 9), NOV_29_2026)).toBe("Nov 27");
    expect(formatWhen(at(2025, 11, 27, 9), NOV_29_2026)).toBe("Nov 27, 2025");
  });

  it("is empty when the time is unknown", () => {
    expect(formatWhen(0, NOV_29_2026)).toBe("");
  });
});

describe("formatAgo", () => {
  const minutesAgo = (n) => Math.floor((NOV_29_2026 - n * 60_000) / 1000);
  const hoursAgo = (n) => Math.floor((NOV_29_2026 - n * 3_600_000) / 1000);

  it("counts minutes and hours", () => {
    expect(formatAgo(minutesAgo(0), NOV_29_2026)).toBe("Just now");
    expect(formatAgo(minutesAgo(4), NOV_29_2026)).toBe("4 min ago");
    expect(formatAgo(hoursAgo(1), NOV_29_2026)).toBe("1 hour ago");
    expect(formatAgo(hoursAgo(2), NOV_29_2026)).toBe("2 hours ago");
  });

  it("falls back to the day once a day has passed", () => {
    expect(formatAgo(hoursAgo(26), NOV_29_2026)).toBe("Yesterday");
    expect(formatAgo(at(2025, 11, 27), NOV_29_2026)).toBe("Nov 27, 2025");
  });

  it("is empty when the time is unknown", () => {
    expect(formatAgo(0, NOV_29_2026)).toBe("");
  });
});

describe("initials", () => {
  it("takes the first letter of the first and last words", () => {
    expect(initials("Maria Chen")).toBe("MC");
    expect(initials("The Daily Brief")).toBe("TB");
  });

  it("takes two letters from a single word", () => {
    expect(initials("Landlord")).toBe("LA");
  });

  it("is empty for an empty name", () => {
    expect(initials("")).toBe("");
    expect(initials(null)).toBe("");
  });
});

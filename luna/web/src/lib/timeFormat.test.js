import { describe, expect, it } from "vitest";
import { formatDateTime, formatTimeOfDay } from "./timeFormat.js";

describe("formatTimeOfDay", () => {
  const morning = new Date(2026, 0, 2, 9, 5);
  const afternoon = new Date(2026, 0, 2, 14, 30);

  it("uses 24-hour time by default", () => {
    expect(formatTimeOfDay(morning)).toBe("09:05");
    expect(formatTimeOfDay(afternoon)).toBe("14:30");
  });

  it("uses 12-hour time when asked", () => {
    expect(formatTimeOfDay(morning, true)).toBe("9:05 AM");
    expect(formatTimeOfDay(afternoon, true)).toBe("2:30 PM");
  });

  it("handles midnight and noon in 12-hour time", () => {
    expect(formatTimeOfDay(new Date(2026, 0, 2, 0, 0), true)).toBe("12:00 AM");
    expect(formatTimeOfDay(new Date(2026, 0, 2, 12, 0), true)).toBe("12:00 PM");
  });

  it("formats times in an explicit time zone", () => {
    const date = new Date(Date.UTC(2026, 0, 2, 14, 30));
    expect(formatTimeOfDay(date, false, { timeZone: "UTC" })).toBe("14:30");
    expect(formatTimeOfDay(date, true, { timeZone: "UTC" })).toBe("2:30 PM");
  });

  it("returns an empty string for missing or invalid dates", () => {
    expect(formatTimeOfDay(null)).toBe("");
    expect(formatTimeOfDay("not a date")).toBe("");
  });
});

describe("formatDateTime", () => {
  it("joins the locale date with the chosen time format", () => {
    const date = new Date(2026, 0, 2, 14, 5);
    const datePart = date.toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
    expect(formatDateTime(date, false, { year: "numeric", month: "short", day: "numeric" })).toBe(
      `${datePart}, 14:05`,
    );
    expect(formatDateTime(date, true, { year: "numeric", month: "short", day: "numeric" })).toBe(
      `${datePart}, 2:05 PM`,
    );
  });
});

import { describe, expect, it } from "vitest";
import { OPERATORS, evaluateCondition, operatorsForType } from "./formConditions.js";

/** Local 29 Nov 2026, mid-afternoon, so day counts do not depend on the time zone. */
const NOW = new Date(2026, 10, 29, 15, 30);

/**
 * @param {string} op
 * @param {object} [extra]
 * @returns {import("./formConditions.js").Condition}
 */
const cond = (op, extra = {}) => ({ type: "condition", questionId: "q1", op, ...extra });

describe("OPERATORS", () => {
  it("lists every operator with plain labels", () => {
    expect(Object.fromEntries(Object.entries(OPERATORS).map(([id, o]) => [id, o.label]))).toEqual({
      equals: "is",
      not_equals: "is not",
      contains: "contains",
      not_contains: "does not contain",
      starts_with: "starts with",
      ends_with: "ends with",
      is_empty: "is empty",
      is_not_empty: "is not empty",
      length_equals: "length is",
      length_greater: "length is more than",
      length_less: "length is less than",
      greater_than: "is greater than",
      less_than: "is less than",
      greater_equal: "is at least",
      less_equal: "is at most",
      is_checked: "is checked",
      is_not_checked: "is not checked",
      before: "is before",
      after: "is after",
      on_or_before: "is on or before",
      on_or_after: "is on or after",
      within_days: "is within N days of today",
    });
  });

  it("marks only the operators without a comparison value as not needing one", () => {
    const noValue = Object.keys(OPERATORS).filter((id) => !OPERATORS[id].needsValue);
    expect(noValue.sort()).toEqual(["is_checked", "is_empty", "is_not_checked", "is_not_empty"]);
  });
});

describe("operatorsForType", () => {
  it("gives text types the text list", () => {
    for (const type of ["short_text", "long_text", "email", "phone", "url", "password"]) {
      expect(operatorsForType(type)).toEqual([
        "equals",
        "not_equals",
        "contains",
        "not_contains",
        "starts_with",
        "ends_with",
        "is_empty",
        "is_not_empty",
        "length_equals",
        "length_greater",
        "length_less",
      ]);
    }
  });

  it("gives number types the numeric list", () => {
    for (const type of ["number", "rating", "scale", "slider"]) {
      expect(operatorsForType(type)).toEqual([
        "equals",
        "not_equals",
        "greater_than",
        "less_than",
        "greater_equal",
        "less_equal",
        "is_empty",
        "is_not_empty",
      ]);
    }
  });

  it("gives choice types the choice list", () => {
    for (const type of ["choice", "dropdown", "yes_no"]) {
      expect(operatorsForType(type)).toEqual(["equals", "not_equals", "is_empty", "is_not_empty"]);
    }
  });

  it("gives checkbox and ranking types the contains list", () => {
    for (const type of ["multi_choice", "ranking"]) {
      expect(operatorsForType(type)).toEqual(["contains", "not_contains", "is_empty", "is_not_empty"]);
    }
  });

  it("gives agree and toggle the checked pair", () => {
    for (const type of ["agree", "toggle"]) {
      expect(operatorsForType(type)).toEqual(["is_checked", "is_not_checked"]);
    }
  });

  it("gives date, time and date range the date list", () => {
    for (const type of ["date", "time", "date_range"]) {
      expect(operatorsForType(type)).toEqual([
        "equals",
        "not_equals",
        "before",
        "after",
        "on_or_before",
        "on_or_after",
        "within_days",
        "is_empty",
        "is_not_empty",
      ]);
    }
  });

  it("falls back to the basic list for unknown or missing types", () => {
    const basic = ["equals", "not_equals", "is_empty", "is_not_empty"];
    expect(operatorsForType("future_type")).toEqual(basic);
    expect(operatorsForType(undefined)).toEqual(basic);
    expect(operatorsForType("constructor")).toEqual(basic);
  });

  it("returns a fresh array each call", () => {
    const list = operatorsForType("choice");
    list.push("contains");
    expect(operatorsForType("choice")).toEqual(["equals", "not_equals", "is_empty", "is_not_empty"]);
  });
});

describe("evaluateCondition: text operators", () => {
  it("equals ignores case and surrounding spaces", () => {
    expect(evaluateCondition(cond("equals", { value: "Ada" }), " ada ")).toBe(true);
    expect(evaluateCondition(cond("equals", { value: "Ada" }), "Grace")).toBe(false);
  });

  it("equals is false for an empty or list answer", () => {
    expect(evaluateCondition(cond("equals", { value: "" }), "")).toBe(false);
    expect(evaluateCondition(cond("equals", { value: "x" }), ["x"])).toBe(false);
  });

  it("not_equals is the opposite of equals, so an empty answer passes", () => {
    expect(evaluateCondition(cond("not_equals", { value: "Ada" }), "Grace")).toBe(true);
    expect(evaluateCondition(cond("not_equals", { value: "Ada" }), "ada")).toBe(false);
    expect(evaluateCondition(cond("not_equals", { value: "Ada" }), undefined)).toBe(true);
  });

  it("contains matches a substring of a text answer", () => {
    expect(evaluateCondition(cond("contains", { value: "lov" }), "I LOVE it")).toBe(true);
    expect(evaluateCondition(cond("contains", { value: "hate" }), "I love it")).toBe(false);
  });

  it("not_contains is true when the substring is missing or the answer is empty", () => {
    expect(evaluateCondition(cond("not_contains", { value: "hate" }), "I love it")).toBe(true);
    expect(evaluateCondition(cond("not_contains", { value: "love" }), "I love it")).toBe(false);
    expect(evaluateCondition(cond("not_contains", { value: "love" }), "")).toBe(true);
  });

  it("starts_with and ends_with match the ends of a text answer", () => {
    expect(evaluateCondition(cond("starts_with", { value: "Ma" }), "maple")).toBe(true);
    expect(evaluateCondition(cond("starts_with", { value: "ple" }), "maple")).toBe(false);
    expect(evaluateCondition(cond("ends_with", { value: "ple" }), "Maple")).toBe(true);
    expect(evaluateCondition(cond("ends_with", { value: "Ma" }), "Maple")).toBe(false);
  });

  it("starts_with and ends_with are false for an empty answer", () => {
    expect(evaluateCondition(cond("starts_with", { value: "" }), "")).toBe(false);
    expect(evaluateCondition(cond("ends_with", { value: "a" }), "   ")).toBe(false);
  });

  it("is_empty counts null, undefined, blank text and empty lists as empty", () => {
    for (const empty of [null, undefined, "", "   ", []]) {
      expect(evaluateCondition(cond("is_empty"), empty)).toBe(true);
      expect(evaluateCondition(cond("is_not_empty"), empty)).toBe(false);
    }
  });

  it("is_empty is false for filled answers, including zero and false", () => {
    for (const filled of ["a", 0, false, ["a"]]) {
      expect(evaluateCondition(cond("is_empty"), filled)).toBe(false);
      expect(evaluateCondition(cond("is_not_empty"), filled)).toBe(true);
    }
  });

  it("length_equals compares the character count", () => {
    expect(evaluateCondition(cond("length_equals", { value: 4 }), "Luna")).toBe(true);
    expect(evaluateCondition(cond("length_equals", { value: "4" }), " Luna ")).toBe(true);
    expect(evaluateCondition(cond("length_equals", { value: 3 }), "Luna")).toBe(false);
  });

  it("length_greater and length_less compare the character count", () => {
    expect(evaluateCondition(cond("length_greater", { value: 3 }), "Luna")).toBe(true);
    expect(evaluateCondition(cond("length_greater", { value: 4 }), "Luna")).toBe(false);
    expect(evaluateCondition(cond("length_less", { value: 5 }), "Luna")).toBe(true);
    expect(evaluateCondition(cond("length_less", { value: 4 }), "Luna")).toBe(false);
  });

  it("counts an empty answer as length 0", () => {
    expect(evaluateCondition(cond("length_equals", { value: 0 }), "")).toBe(true);
    expect(evaluateCondition(cond("length_less", { value: 1 }), undefined)).toBe(true);
  });

  it("length operators are false when the value is not a number", () => {
    expect(evaluateCondition(cond("length_equals", { value: "many" }), "Luna")).toBe(false);
    expect(evaluateCondition(cond("length_greater", { value: "" }), "Luna")).toBe(false);
    expect(evaluateCondition(cond("length_less", { value: undefined }), "Luna")).toBe(false);
  });
});

describe("evaluateCondition: number operators", () => {
  it("greater_than and less_than compare numbers", () => {
    expect(evaluateCondition(cond("greater_than", { value: 10 }), 11)).toBe(true);
    expect(evaluateCondition(cond("greater_than", { value: 10 }), 10)).toBe(false);
    expect(evaluateCondition(cond("less_than", { value: "10" }), 9)).toBe(true);
    expect(evaluateCondition(cond("less_than", { value: "10" }), 10)).toBe(false);
  });

  it("greater_equal and less_equal include the boundary", () => {
    expect(evaluateCondition(cond("greater_equal", { value: 10 }), 10)).toBe(true);
    expect(evaluateCondition(cond("greater_equal", { value: 10 }), 9)).toBe(false);
    expect(evaluateCondition(cond("less_equal", { value: 10 }), "10")).toBe(true);
    expect(evaluateCondition(cond("less_equal", { value: 10 }), 11)).toBe(false);
  });

  it("equals and not_equals on numbers compare the text form", () => {
    expect(evaluateCondition(cond("equals", { value: 5 }), 5)).toBe(true);
    expect(evaluateCondition(cond("not_equals", { value: 5 }), 6)).toBe(true);
  });

  it("returns false when the answer is blank, not a number, or the value is NaN", () => {
    expect(evaluateCondition(cond("greater_than", { value: 1 }), "")).toBe(false);
    expect(evaluateCondition(cond("less_than", { value: 1 }), undefined)).toBe(false);
    expect(evaluateCondition(cond("greater_equal", { value: 1 }), "abc")).toBe(false);
    expect(evaluateCondition(cond("less_equal", { value: 1 }), NaN)).toBe(false);
    expect(evaluateCondition(cond("greater_than", { value: "x" }), 5)).toBe(false);
    expect(evaluateCondition(cond("less_than", { value: 10 }), true)).toBe(false);
    expect(evaluateCondition(cond("greater_than", { value: 1 }), ["5"])).toBe(false);
  });

  it("returns false for a stored NaN answer", () => {
    expect(evaluateCondition(cond("greater_than", { value: 1 }), Number.NaN)).toBe(false);
    expect(evaluateCondition(cond("less_equal", { value: 1 }), Number.NaN)).toBe(false);
  });
});

describe("evaluateCondition: checkbox operators", () => {
  it("is_checked is true for true, 'yes' and 'true'", () => {
    expect(evaluateCondition(cond("is_checked"), true)).toBe(true);
    expect(evaluateCondition(cond("is_checked"), "yes")).toBe(true);
    expect(evaluateCondition(cond("is_checked"), "true")).toBe(true);
    expect(evaluateCondition(cond("is_checked"), "YES")).toBe(true);
  });

  it("is_checked is false for false, 'no', empty and list answers", () => {
    expect(evaluateCondition(cond("is_checked"), false)).toBe(false);
    expect(evaluateCondition(cond("is_checked"), "no")).toBe(false);
    expect(evaluateCondition(cond("is_checked"), undefined)).toBe(false);
    expect(evaluateCondition(cond("is_checked"), ["yes"])).toBe(false);
  });

  it("is_not_checked is the opposite of is_checked", () => {
    expect(evaluateCondition(cond("is_not_checked"), false)).toBe(true);
    expect(evaluateCondition(cond("is_not_checked"), "no")).toBe(true);
    expect(evaluateCondition(cond("is_not_checked"), "yes")).toBe(false);
    expect(evaluateCondition(cond("is_not_checked"), true)).toBe(false);
  });
});

describe("evaluateCondition: list answers", () => {
  it("contains is true when some item equals the value", () => {
    expect(evaluateCondition(cond("contains", { value: "Cat" }), ["Bird", "cat"])).toBe(true);
    expect(evaluateCondition(cond("contains", { value: "Dog" }), ["Bird", "Cat"])).toBe(false);
  });

  it("contains does not match a part of an item in a list", () => {
    expect(evaluateCondition(cond("contains", { value: "Re" }), ["Cat"])).toBe(false);
  });

  it("not_contains is true when no item equals the value", () => {
    expect(evaluateCondition(cond("not_contains", { value: "Dog" }), ["Bird", "Cat"])).toBe(true);
    expect(evaluateCondition(cond("not_contains", { value: "Cat" }), ["Bird", "Cat"])).toBe(false);
    expect(evaluateCondition(cond("not_contains", { value: "Cat" }), [])).toBe(true);
  });

  it("contains is false for an empty list", () => {
    expect(evaluateCondition(cond("contains", { value: "Cat" }), [])).toBe(false);
  });

  it("is_empty and is_not_empty read a list's length", () => {
    expect(evaluateCondition(cond("is_empty"), [])).toBe(true);
    expect(evaluateCondition(cond("is_not_empty"), ["Cat"])).toBe(true);
  });
});

describe("evaluateCondition: date operators", () => {
  it("before and after compare 'YYYY-MM-DD' strings", () => {
    expect(evaluateCondition(cond("before", { value: "2026-02-01" }), "2026-01-15")).toBe(true);
    expect(evaluateCondition(cond("before", { value: "2026-02-01" }), "2026-02-01")).toBe(false);
    expect(evaluateCondition(cond("after", { value: "2026-02-01" }), "2026-03-01")).toBe(true);
    expect(evaluateCondition(cond("after", { value: "2026-02-01" }), "2026-02-01")).toBe(false);
  });

  it("on_or_before and on_or_after include the same day", () => {
    expect(evaluateCondition(cond("on_or_before", { value: "2026-02-01" }), "2026-02-01")).toBe(true);
    expect(evaluateCondition(cond("on_or_before", { value: "2026-02-01" }), "2026-02-02")).toBe(false);
    expect(evaluateCondition(cond("on_or_after", { value: "2026-02-01" }), "2026-02-01")).toBe(true);
    expect(evaluateCondition(cond("on_or_after", { value: "2026-02-01" }), "2026-01-31")).toBe(false);
  });

  it("equals and not_equals compare dates as text", () => {
    expect(evaluateCondition(cond("equals", { value: "2026-11-29" }), "2026-11-29")).toBe(true);
    expect(evaluateCondition(cond("not_equals", { value: "2026-11-29" }), "2026-11-30")).toBe(true);
  });

  it("date comparisons are false for an empty or non-text answer or value", () => {
    expect(evaluateCondition(cond("before", { value: "2026-02-01" }), "")).toBe(false);
    expect(evaluateCondition(cond("after", { value: "2026-02-01" }), undefined)).toBe(false);
    expect(evaluateCondition(cond("on_or_after", { value: 20260201 }), "2026-03-01")).toBe(false);
    expect(evaluateCondition(cond("before", {}), "2026-01-01")).toBe(false);
  });

  it("within_days is true when the date is within N whole days of today, either side", () => {
    expect(evaluateCondition(cond("within_days", { value: 4 }), "2026-11-25", undefined, NOW)).toBe(true);
    expect(evaluateCondition(cond("within_days", { value: 3 }), "2026-11-25", undefined, NOW)).toBe(false);
    expect(evaluateCondition(cond("within_days", { value: 3 }), "2026-12-02", undefined, NOW)).toBe(true);
    expect(evaluateCondition(cond("within_days", { value: 2 }), "2026-12-02", undefined, NOW)).toBe(false);
    expect(evaluateCondition(cond("within_days", { value: 0 }), "2026-11-29", undefined, NOW)).toBe(true);
  });

  it("within_days ignores the time of day", () => {
    const lateNight = new Date(2026, 10, 29, 23, 59);
    const earlyMorning = new Date(2026, 10, 29, 0, 1);
    expect(evaluateCondition(cond("within_days", { value: 0 }), "2026-11-29", undefined, lateNight)).toBe(true);
    expect(evaluateCondition(cond("within_days", { value: 0 }), "2026-11-29", undefined, earlyMorning)).toBe(true);
  });

  it("within_days is false for a bad date, a bad N, or a bad now", () => {
    expect(evaluateCondition(cond("within_days", { value: 4 }), "2026-13-01", undefined, NOW)).toBe(false);
    expect(evaluateCondition(cond("within_days", { value: 4 }), "2026-02-30", undefined, NOW)).toBe(false);
    expect(evaluateCondition(cond("within_days", { value: 4 }), "", undefined, NOW)).toBe(false);
    expect(evaluateCondition(cond("within_days", { value: "soon" }), "2026-11-29", undefined, NOW)).toBe(false);
    expect(evaluateCondition(cond("within_days", { value: 4 }), "2026-11-29", undefined, "not a date")).toBe(false);
  });
});

describe("evaluateCondition: valueQuestionId", () => {
  it("compares with the other question's answer instead of value", () => {
    const c = cond("equals", { value: "Ada", valueQuestionId: "q2" });
    expect(evaluateCondition(c, "Grace", "grace")).toBe(true);
    expect(evaluateCondition(c, "Ada", "Grace")).toBe(false);
  });

  it("uses the other answer for number comparisons", () => {
    const c = cond("greater_than", { value: 100, valueQuestionId: "q2" });
    expect(evaluateCondition(c, 50, 20)).toBe(true);
    expect(evaluateCondition(c, 50, 80)).toBe(false);
  });

  it("uses the other answer for date comparisons", () => {
    const c = cond("before", { value: "2000-01-01", valueQuestionId: "q2" });
    expect(evaluateCondition(c, "2026-01-01", "2027-01-01")).toBe(true);
    expect(evaluateCondition(c, "2026-01-01", "2025-01-01")).toBe(false);
  });

  it("treats a missing other answer as no value", () => {
    const c = cond("equals", { value: "Ada", valueQuestionId: "q2" });
    expect(evaluateCondition(c, "Ada", undefined)).toBe(false);
  });
});

describe("evaluateCondition: edge cases", () => {
  it("returns false for an unknown operator without throwing", () => {
    expect(evaluateCondition(cond("regex_match", { value: "x" }), "x")).toBe(false);
    expect(evaluateCondition(cond(undefined), "x")).toBe(false);
  });

  it("returns false for a missing or malformed condition", () => {
    expect(evaluateCondition(null, "x")).toBe(false);
    expect(evaluateCondition(undefined, "x")).toBe(false);
    expect(evaluateCondition(/** @type {any} */ ("equals"), "x")).toBe(false);
  });

  it("does not treat prototype names as operators", () => {
    expect(evaluateCondition(cond("constructor", { value: "x" }), "x")).toBe(false);
    expect(evaluateCondition(cond("toString", { value: "x" }), "x")).toBe(false);
  });
});

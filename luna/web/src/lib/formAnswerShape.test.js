import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMask, checkAnswer, cleanList, maskRegex, urlOk } from "./formAnswerShape.js";

const q = (type, config = {}) => ({ id: "q1", type, config });

/** Local-time noon on a fixed day, so the date rules compare against a known today. */
const TODAY = new Date(2026, 2, 14, 12, 0, 0);
const TODAY_ISO = "2026-03-14";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(TODAY);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("checkAnswer: valid answers pass", () => {
  it.each([
    ["short_text", "Ada Lovelace"],
    ["long_text", "A few sentences.\n\nAnd a second paragraph."],
    ["password", "correct horse battery staple"],
    ["phone", "+1 (555) 010-9999"],
    ["phone", "555.010.9999"],
    ["url", "https://example.org/path?q=1"],
    ["url", "http://192.168.1.10:8090"],
    ["barcode", "0123456789012"],
    ["agree", true],
    ["agree", false],
    ["toggle", true],
    ["rating", 1],
    ["rating", 5],
    ["scale", 3],
    ["slider", 42.5],
    ["time", "09:30"],
    ["time", "23:59"],
    ["time", "00:00"],
    ["date", "2026-03-14"],
    ["date_range", { start: "2026-01-01", end: "2026-01-31" }],
    ["date_range", { start: "2026-02-10", end: "2026-02-10" }],
    ["signature", "data/signature.png"],
    ["multi_file", ["a.pdf"]],
    ["multi_file", ["a.pdf", "b.jpg"]],
  ])("%s accepts %j", (type, value) => {
    expect(checkAnswer(q(type), value)).toBeNull();
  });

  it.each([
    ["ranking", ["Tea", "Coffee"], { options: ["Tea", "Coffee"] }],
    ["rating", 3, { max: 10 }],
    ["scale", 0, { min: 0, max: 10 }],
    ["slider", 10, { min: 0, max: 100, step: 5 }],
    ["slider", 0.3, { min: 0, max: 1, step: 0.1 }],
    ["slider", 7, { min: 1, max: 10 }],
  ])("%s with config %j accepts %j", (type, value, config) => {
    expect(checkAnswer(q(type, config), value)).toBeNull();
  });
});

describe("checkAnswer: absent answers pass", () => {
  it.each([null, undefined, "", "   ", []])("passes %j for every rule type", (value) => {
    for (const type of ["phone", "url", "rating", "date", "matrix", "ranking", "multi_file", "signature"]) {
      expect(checkAnswer(q(type), value)).toBeNull();
    }
  });
});

describe("checkAnswer: invalid answers name the problem", () => {
  it.each(/** @type {[string, unknown, string][]} */ ([
    ["phone", "12 3", "phone too short"],
    ["phone", "555-010-9999-0000-1111-22", "phoneLength too long"],
    ["phone", "555 abc 9999", "phoneChars letters"],
    ["phone", "+1 555 010 9999 x", "phoneChars extension letter"],
    ["url", "ftp://example.org", "url wrong scheme"],
    ["url", "example.org", "url no scheme"],
    ["url", "https://", "url no host"],
    ["url", "javascript:alert(1)", "url not http"],
    ["barcode", "x".repeat(513), "barcode too long"],
    ["agree", "yes", "agree not boolean"],
    ["toggle", 1, "toggle not boolean"],
    ["rating", 0, "rating below 1"],
    ["rating", 6, "rating above default max 5"],
    ["rating", 2.5, "rating not integer"],
    ["rating", "3", "rating string"],
    ["scale", 11, "scale above max"],
    ["scale", 0, "scale below min"],
    ["scale", 2.5, "scale not integer"],
    ["slider", 101, "slider above max"],
    ["slider", -1, "slider below min"],
    ["slider", Number.NaN, "slider NaN"],
    ["slider", Infinity, "slider infinite"],
    ["slider", "50", "slider string"],
    ["time", "24:00", "time hour out of range"],
    ["time", "9:30", "time missing leading zero"],
    ["time", "12:60", "time minute out of range"],
    ["time", "12:30 PM", "time with suffix"],
    ["date", "2026-02-30", "date not a real day"],
    ["date", "14/03/2026", "date wrong format"],
    ["date", 20260314, "date number"],
    ["date_range", { start: "2026-01-01" }, "range missing end"],
    ["date_range", { start: "2026-03-02", end: "2026-03-01" }, "range reversed"],
    ["date_range", { start: "2026-13-01", end: "2026-13-02" }, "range bad month"],
    ["date_range", "2026-01-01", "range not object"],
    ["signature", "sig.jpg", "signature not png"],
    ["signature", "sig.PNG", "signature uppercase extension"],
    ["multi_file", ["a.pdf", "a.pdf"], "multi_file duplicate"],
    ["multi_file", ["a.pdf", 3], "multi_file non-string"],
    ["multi_file", "a.pdf", "multi_file not array"],
    ["ranking", ["Tea"], "ranking too short"],
    ["ranking", ["Tea", "Tea"], "ranking repeats an option"],
    ["ranking", ["Tea", "Juice"], "ranking unknown option"],
    ["short_text", 42, "short_text not string"],
    ["long_text", ["a"], "long_text array"],
    ["password", 1234, "password not string"],
  ]))("rejects %s (%s)", (type, value) => {
    const error = checkAnswer(q(type, { options: ["Tea", "Coffee"], rows: [], columns: [] }), value);
    expect(typeof error).toBe("string");
    expect(error.length).toBeGreaterThan(0);
  });

  it("keeps the url message exactly as written for users", () => {
    expect(checkAnswer(q("url"), "example.org")).toBe(
      "Enter a valid web address starting with http:// or https://.",
    );
  });

  it("never echoes the answer in the error", () => {
    const secret = "hunter2-secret-value";
    const error = checkAnswer(q("url", { maxLength: 5 }), secret);
    expect(error).not.toContain(secret);
    expect(checkAnswer(q("phone"), "secret!!")).not.toContain("secret");
  });
});

describe("checkAnswer: maxLength counts characters for text types", () => {
  it.each(["short_text", "long_text", "phone", "url", "password", "barcode"])(
    "%s honors maxLength",
    (type) => {
      const value = type === "url" ? "https://a.io/xxxxxx" : type === "phone" ? "555 010 9999" : "abcdef";
      const limit = value.length;
      expect(checkAnswer(q(type, { maxLength: limit }), value)).toBeNull();
      expect(checkAnswer(q(type, { maxLength: limit - 1 }), value)).toMatch(/characters or fewer/);
    },
  );

  it("counts an emoji as one character", () => {
    expect(checkAnswer(q("short_text", { maxLength: 2 }), "a\u{1F600}")).toBeNull();
    expect(checkAnswer(q("short_text", { maxLength: 1 }), "a\u{1F600}")).toMatch(/1 characters/);
  });

  it("ignores a maxLength that is not a positive number", () => {
    expect(checkAnswer(q("short_text", { maxLength: 0 }), "abc")).toBeNull();
    expect(checkAnswer(q("short_text", { maxLength: null }), "abc")).toBeNull();
  });
});

describe("checkAnswer: masks", () => {
  it.each([
    ["phone", "(555) 010-9999", "(999) 999-9999", true],
    ["phone", "555 010 9999", "(999) 999-9999", false],
    ["short_text", "AB-12", "aa-99", true],
    ["short_text", "A1-12", "aa-99", false],
    ["short_text", "AB-1", "aa-99", false],
    ["barcode", "A1x9", "a*a9", true],
    ["barcode", "A1x-", "a*a9", false],
    ["password", "1234", "9999", true],
  ])("%s %j against %s -> valid %s", (type, value, mask, ok) => {
    const result = checkAnswer(q(type, { mask }), value);
    if (ok) expect(result).toBeNull();
    else expect(result).toMatch(/^Enter it in this format: /);
  });

  it("shows the format with sample characters, not the mask codes", () => {
    expect(checkAnswer(q("short_text", { mask: "(999) 999-9999" }), "x")).toBe(
      "Enter it in this format: (000) 000-0000.",
    );
    expect(checkAnswer(q("short_text", { mask: "aa-99" }), "x")).toBe(
      "Enter it in this format: AA-00.",
    );
  });

  it("requires the whole value to match, not a part of it", () => {
    expect(checkAnswer(q("short_text", { mask: "99" }), "123")).not.toBeNull();
    expect(checkAnswer(q("short_text", { mask: "99" }), "12")).toBeNull();
  });

  it("treats mask characters other than 9, a and * as literals", () => {
    expect(maskRegex("#9.a")).toBeInstanceOf(RegExp);
    expect(maskRegex("#9.a").test("#1.b")).toBe(true);
    expect(maskRegex("#9.a").test("#1xb")).toBe(false);
  });

  it("returns null from maskRegex when there is no mask", () => {
    expect(maskRegex(undefined)).toBeNull();
    expect(maskRegex("")).toBeNull();
  });
});

describe("applyMask", () => {
  it.each([
    ["5550109999", "(999) 999-9999", "(555) 010-9999"],
    ["555", "(999) 999-9999", "(555"],
    ["(555) 010-9999", "(999) 999-9999", "(555) 010-9999"],
    ["555 010 9999 extra", "(999) 999-9999", "(555) 010-9999"],
    ["ab12", "aa-99", "ab-12"],
    ["a1b2", "99", "12"],
    ["", "(999) 999-9999", ""],
    ["12", "", "12"],
    ["12", undefined, "12"],
  ])("applyMask(%j, %j) -> %j", (value, mask, expected) => {
    expect(applyMask(value, mask)).toBe(expected);
  });

  it("produces a value that the mask regex accepts once complete", () => {
    const typed = applyMask("5550109999", "(999) 999-9999");
    expect(maskRegex("(999) 999-9999").test(typed)).toBe(true);
    expect(checkAnswer(q("phone", { mask: "(999) 999-9999" }), typed)).toBeNull();
  });

  it("handles a null value as empty text", () => {
    expect(applyMask(null, "99")).toBe("");
  });
});

describe("checkAnswer: time and date rules", () => {
  it.each([
    ["date", "2026-03-14", {}, null],
    ["date", "2026-03-13", { noPast: true }, "Pick today or a later date."],
    ["date", "2026-03-14", { noPast: true }, null],
    ["date", "2026-03-15", { noPast: true }, null],
    ["date", "2026-03-15", { noFuture: true }, "Pick today or an earlier date."],
    ["date", "2026-03-14", { noFuture: true }, null],
    ["date", "2026-03-13", { noFuture: true }, null],
    ["date", "2025-03-14", { noPast: true, noFuture: true }, "Pick today or a later date."],
  ])("date %s with %j -> %s", (type, value, config, expected) => {
    expect(checkAnswer(q(type, config), value)).toBe(expected);
  });

  it("accepts a leap day in a leap year and rejects it otherwise", () => {
    expect(checkAnswer(q("date"), "2028-02-29")).toBeNull();
    expect(checkAnswer(q("date"), "2026-02-29")).not.toBeNull();
  });

  it("keeps the date check on the same day in the device's local time", () => {
    vi.setSystemTime(new Date(2026, 2, 14, 0, 5, 0));
    expect(checkAnswer(q("date", { noPast: true }), TODAY_ISO)).toBeNull();
    expect(checkAnswer(q("date", { noPast: true }), "2026-03-13")).not.toBeNull();
  });
});

describe("checkAnswer: date with a time", () => {
  it.each([
    ["2026-03-14T09:30", { includeTime: true }, null],
    ["2026-03-14", { includeTime: true }, null],
    ["2026-03-14T24:00", { includeTime: true }, "Enter a time in 24-hour form, like 09:30 or 18:05."],
    ["2026-03-14T", { includeTime: true }, "Enter a time in 24-hour form, like 09:30 or 18:05."],
    ["2026-02-30T09:30", { includeTime: true }, "Enter a date like 2026-03-14."],
    ["2026-03-14T09:30", {}, "Enter a date like 2026-03-14."],
    ["2026-03-13T23:59", { includeTime: true, noPast: true }, "Pick today or a later date."],
    ["2026-03-14T00:00", { includeTime: true, noPast: true }, null],
    ["2026-03-15T08:00", { includeTime: true, noFuture: true }, "Pick today or an earlier date."],
  ])("date %s with %j -> %s", (value, config, expected) => {
    expect(checkAnswer(q("date", config), value)).toBe(expected);
  });
});

describe("checkAnswer: shared vectors with lunad's shape.rs", () => {
  it.each([
    ["HTTP://Example.com", true],
    [" https://x.com ", true],
    ["Https://x.com:8080/a", true],
    ["http://u@h/", true],
    ["http:example.com", false],
    ["https://", false],
    ["ftp://x.com", false],
    ["https://a b.com", false],
    ["http://:80", false],
    ["x.com", false],
  ])("url %j -> %s", (value, ok) => {
    expect(urlOk(value)).toBe(ok);
    expect(checkAnswer(q("url"), value) === null).toBe(ok);
  });

  it("drops blank and repeated labels from rows, columns and options", () => {
    expect(cleanList(["A", "", " ", "A", "B", 3])).toEqual(["A", "B"]);
    expect(cleanList(undefined)).toEqual([]);
    const grid = { rows: ["A", "", "A", "B"], columns: ["x", " "] };
    expect(checkAnswer(q("matrix", grid), { A: "x", B: "x" })).toBeNull();
    expect(checkAnswer(q("matrix", grid), { A: "x", B: " " })).not.toBeNull();
    const ranking = { options: ["a", "a", " ", "b"] };
    expect(checkAnswer(q("ranking", ranking), ["b", "a"])).toBeNull();
    expect(checkAnswer(q("ranking", ranking), ["a", "a"])).not.toBeNull();
    expect(checkAnswer(q("ranking", ranking), ["a", "a", "b"])).not.toBeNull();
  });
});

describe("checkAnswer: matrix", () => {
  const config = {
    rows: ["Speed", "Cost"],
    columns: ["Poor", "Fine", "Great"],
  };

  it.each([
    [{ Speed: "Great", Cost: "Fine" }, null],
    [{ Speed: "Poor" }, "Answer each row once, and only the rows this question lists."],
    [{ Speed: "Great", Cost: "Fine", Extra: "Poor" }, "Answer each row once, and only the rows this question lists."],
    [{ Speed: "Great", Cost: "Meh" }, "Pick one of the listed columns for each row."],
    [{ Speed: "Great", Cost: 2 }, "Pick one of the listed columns for each row."],
    [["Great", "Fine"], "Answer this question in the form it asks for."],
  ])("matrix %j -> %s", (value, expected) => {
    expect(checkAnswer(q("matrix", config), value)).toBe(expected);
  });
});

describe("checkAnswer: ranking and multi_file limits", () => {
  it.each([
    [["Coffee", "Tea"], null],
    [["Tea", "Coffee", "Juice"], "Put every option in order, once each."],
    [["Tea", "Tea"], "Put every option in order, once each."],
    [["Tea", "Water"], "Put every option in order, once each."],
  ])("ranking %j against [Tea, Coffee] -> %s", (value, expected) => {
    expect(checkAnswer(q("ranking", { options: ["Tea", "Coffee"] }), value)).toBe(expected);
  });

  it("allows up to maxFiles files and no more", () => {
    const config = { maxFiles: 2 };
    expect(checkAnswer(q("multi_file", config), ["a.pdf", "b.pdf"])).toBeNull();
    expect(checkAnswer(q("multi_file", config), ["a.pdf", "b.pdf", "c.pdf"])).toBe(
      "Attach no more than 2 files.",
    );
  });
});

describe("checkAnswer: unknown and unruled types", () => {
  it.each([
    ["choice", "anything"],
    ["yes_no", "yes"],
    ["number", "not a number"],
    ["email", "not an email"],
    ["some_future_type", { any: "shape" }],
  ])("%s passes through without a rule", (type, value) => {
    expect(checkAnswer(q(type), value)).toBeNull();
  });

  it("does not treat inherited object keys as rule types", () => {
    expect(checkAnswer(q("constructor"), "x")).toBeNull();
    expect(checkAnswer(q("toString"), "x")).toBeNull();
  });

  it("tolerates a missing question", () => {
    expect(checkAnswer(null, "x")).toBeNull();
    expect(checkAnswer(undefined, "x")).toBeNull();
  });
});

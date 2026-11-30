import { describe, expect, it } from "vitest";
import { itemStates } from "./formLogic.js";
import {
  buildPages,
  isBackwardJump,
  nextPageIndex,
  reachablePages,
} from "./formRouting.js";

/** Shorthand builders. */
const text = (id, extra = {}) => ({ id, type: "short_text", ...extra });
const section = (id, extra = {}) => ({ id, type: "section", label: id, ...extra });
const choice = (id, routes, extra = {}) => ({
  id,
  type: "choice",
  config: { options: ["Yes", "No", "Maybe"] },
  routes,
  ...extra,
});

/** Show an item only when the question `questionId` has an answer. */
const showWhenAnswered = (questionId) => ({
  conditions: {
    type: "group",
    operator: "and",
    items: [{ type: "condition", questionId, op: "is_not_empty" }],
  },
  actions: ["show"],
});

const hiddenState = { visible: false, required: false, enabled: true };

describe("buildPages", () => {
  it("makes one page with no section when there are no sections", () => {
    const items = [text("a"), text("b")];
    const pages = buildPages(items);
    expect(pages).toHaveLength(1);
    expect(pages[0].sectionId).toBeNull();
    expect(pages[0].section).toBeNull();
    expect(pages[0].items.map((item) => item.id)).toEqual(["a", "b"]);
  });

  it("puts items before the first section on an implicit page 0", () => {
    const s1 = section("s1");
    const pages = buildPages([text("a"), s1, text("b")]);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toEqual({ sectionId: null, section: null, items: [pages[0].items[0]] });
    expect(pages[0].items[0].id).toBe("a");
    expect(pages[1].sectionId).toBe("s1");
    expect(pages[1].section).toBe(s1);
    expect(pages[1].items.map((item) => item.id)).toEqual(["b"]);
  });

  it("keeps page order and leaves section items out of page items", () => {
    const pages = buildPages([section("s1"), text("a"), section("s2"), text("b")]);
    expect(pages.map((page) => page.sectionId)).toEqual([null, "s1", "s2"]);
    expect(pages[0].items).toEqual([]);
    expect(pages[1].items.map((item) => item.id)).toEqual(["a"]);
    expect(pages[2].items.map((item) => item.id)).toEqual(["b"]);
  });

  it("keeps an empty section as a page with no items", () => {
    const pages = buildPages([text("a"), section("s1"), section("s2"), text("b")]);
    expect(pages).toHaveLength(3);
    expect(pages[1].items).toEqual([]);
  });
});

describe("nextPageIndex with afterSection", () => {
  const items = [
    text("q1"),
    section("s1", { afterSection: "continue" }),
    text("q2"),
    section("s2"),
    text("q3"),
  ];
  const pages = buildPages(items);

  it("continues to the next page by default and submits after the last", () => {
    expect(nextPageIndex(pages, 0, {}, undefined)).toBe(1);
    expect(nextPageIndex(pages, 1, {}, undefined)).toBe(2);
    expect(nextPageIndex(pages, 2, {}, undefined)).toBe("submit");
  });

  it("submits straight away when afterSection is submit", () => {
    const withSubmit = buildPages([
      text("q1"),
      section("s1", { afterSection: "submit" }),
      text("q2"),
      section("s2"),
      text("q3"),
    ]);
    expect(nextPageIndex(withSubmit, 1, {}, undefined)).toBe("submit");
    expect(nextPageIndex(withSubmit, 0, {}, undefined)).toBe(1);
  });

  it("jumps forward to the page of the named section", () => {
    const jump = buildPages([
      text("q1"),
      section("s1", { afterSection: "s3" }),
      text("q2"),
      section("s2"),
      text("q3"),
      section("s3"),
      text("q4"),
    ]);
    expect(nextPageIndex(jump, 1, {}, undefined)).toBe(3);
  });

  it("jumps back to an earlier section", () => {
    const back = buildPages([
      text("q1"),
      section("s1"),
      text("q2"),
      section("s2", { afterSection: "s1" }),
      text("q3"),
    ]);
    expect(nextPageIndex(back, 2, {}, undefined)).toBe(1);
  });

  it("treats a target that names no section as continue", () => {
    const missing = buildPages([
      text("q1"),
      section("s1", { afterSection: "gone" }),
      text("q2"),
    ]);
    expect(nextPageIndex(missing, 1, {}, undefined)).toBe("submit");
    expect(nextPageIndex(missing, 0, {}, undefined)).toBe(1);

    const missingMid = buildPages([
      text("q1"),
      section("s1", { afterSection: "gone" }),
      text("q2"),
      section("s2"),
      text("q3"),
    ]);
    expect(nextPageIndex(missingMid, 1, {}, undefined)).toBe(2);
  });

  it("returns submit for a page index past the end", () => {
    expect(nextPageIndex(pages, 99, {}, undefined)).toBe("submit");
  });
});

describe("nextPageIndex with answer routes", () => {
  it("sends the person to the routed section for that answer", () => {
    const pages = buildPages([
      choice("c1", { Yes: "s3", No: "submit" }),
      section("s1"),
      text("q2"),
      section("s2"),
      text("q3"),
      section("s3"),
      text("q4"),
    ]);
    expect(nextPageIndex(pages, 0, { c1: "Yes" }, undefined)).toBe(3);
  });

  it("submits when the answer routes to submit", () => {
    const pages = buildPages([
      choice("c1", { Yes: "s3", No: "submit" }),
      section("s1"),
      text("q2"),
    ]);
    expect(nextPageIndex(pages, 0, { c1: "No" }, undefined)).toBe("submit");
  });

  it("falls back to afterSection when the answer is not a route key", () => {
    const pages = buildPages([
      choice("c1", { Yes: "s3", No: "submit" }),
      section("s1"),
      text("q2"),
      section("s2"),
      text("q3"),
      section("s3"),
      text("q4"),
    ]);
    expect(nextPageIndex(pages, 0, { c1: "Maybe" }, undefined)).toBe(1);
    expect(nextPageIndex(pages, 0, {}, undefined)).toBe(1);
  });

  it("overrides afterSection of the page with a route", () => {
    const pages = buildPages([
      text("q1"),
      section("s1", { afterSection: "submit" }),
      choice("c2", { Yes: "s2" }),
      section("s2"),
      text("q3"),
    ]);
    expect(nextPageIndex(pages, 1, { c2: "Yes" }, undefined)).toBe(2);
  });

  it("uses the first routed question in display order when several match", () => {
    const pages = buildPages([
      choice("c1", { Yes: "submit" }),
      choice("c2", { Yes: "s2" }),
      section("s1"),
      text("q2"),
      section("s2"),
      text("q3"),
    ]);
    expect(nextPageIndex(pages, 0, { c1: "Yes", c2: "Yes" }, undefined)).toBe("submit");
  });

  it("skips a routed question with no answer and uses a later one", () => {
    const pages = buildPages([
      choice("c1", { Yes: "submit" }),
      choice("c2", { Yes: "s2" }),
      section("s1"),
      text("q2"),
      section("s2"),
      text("q3"),
    ]);
    expect(nextPageIndex(pages, 0, { c1: "", c2: "Yes" }, undefined)).toBe(2);
  });

  it("ignores a routed question that is hidden", () => {
    const pages = buildPages([
      choice("c1", { Yes: "submit" }),
      section("s1"),
      text("q2"),
      section("s2"),
      text("q3"),
    ]);
    const states = new Map([["c1", hiddenState]]);
    expect(nextPageIndex(pages, 0, { c1: "Yes" }, states)).toBe(1);
  });

  it("treats a route to a missing section as continue", () => {
    const pages = buildPages([
      choice("c1", { Yes: "gone" }),
      section("s1"),
      text("q2"),
      section("s2"),
      text("q3"),
    ]);
    expect(nextPageIndex(pages, 0, { c1: "Yes" }, undefined)).toBe(1);
  });

  it("reads dropdown routes the same way", () => {
    const pages = buildPages([
      { id: "d1", type: "dropdown", config: { options: ["A"] }, routes: { A: "s2" } },
      section("s1"),
      text("q2"),
      section("s2"),
      text("q3"),
    ]);
    expect(nextPageIndex(pages, 0, { d1: "A" }, undefined)).toBe(2);
  });
});

describe("skipped sections and pages", () => {
  it("skips a page whose section is hidden", () => {
    const items = [
      text("q0"),
      section("s1", { logic: showWhenAnswered("q0") }),
      text("qa"),
      section("s2"),
      text("qb"),
    ];
    const pages = buildPages(items);

    const hiddenStates = itemStates(items, {});
    expect(nextPageIndex(pages, 0, {}, hiddenStates)).toBe(2);
    expect([...reachablePages(pages, {}, hiddenStates)].sort()).toEqual([0, 2]);

    const shownStates = itemStates(items, { q0: "yes" });
    expect(nextPageIndex(pages, 0, { q0: "yes" }, shownStates)).toBe(1);
    expect([...reachablePages(pages, { q0: "yes" }, shownStates)].sort()).toEqual([0, 1, 2]);
  });

  it("skips a page with no visible items and applies that page's own rule", () => {
    const items = [
      text("q0"),
      section("s1", { afterSection: "submit" }),
      section("s2"),
      text("qb"),
    ];
    const pages = buildPages(items);
    // s1 has no items at all, so it is skipped and its afterSection applies.
    expect(nextPageIndex(pages, 0, {}, undefined)).toBe("submit");
  });

  it("lands on the next visible page past an empty section", () => {
    const pages = buildPages([
      text("q0"),
      section("s1"),
      section("s2"),
      text("qb"),
    ]);
    expect(nextPageIndex(pages, 0, {}, undefined)).toBe(2);
    expect([...reachablePages(pages, {}, undefined)].sort()).toEqual([0, 2]);
  });

  it("does not count a page whose items are all hidden as reachable", () => {
    const items = [
      text("q0"),
      section("s1"),
      text("qa", { logic: showWhenAnswered("q0") }),
      section("s2"),
      text("qb"),
    ];
    const pages = buildPages(items);
    const states = itemStates(items, {});
    expect(nextPageIndex(pages, 0, {}, states)).toBe(2);
    expect([...reachablePages(pages, {}, states)].sort()).toEqual([0, 2]);
  });
});

describe("loop protection", () => {
  it("submits when skipped pages cycle through each other", () => {
    const pages = buildPages([
      text("q0"),
      section("s1", { afterSection: "s2" }),
      section("s2", { afterSection: "s1" }),
    ]);
    expect(nextPageIndex(pages, 0, {}, undefined)).toBe("submit");
    expect([...reachablePages(pages, {}, undefined)]).toEqual([0]);
  });

  it("ends the walk when a visible page jumps back to an earlier page", () => {
    const pages = buildPages([
      text("q0"),
      section("s1"),
      text("q1"),
      section("s2", { afterSection: "s1" }),
      text("q2"),
    ]);
    const reachable = reachablePages(pages, {}, undefined);
    expect([...reachable].sort()).toEqual([0, 1, 2]);
  });

  it("ends the walk when a route points back to the same page", () => {
    const pages = buildPages([
      text("q0"),
      section("s1"),
      choice("c1", { Yes: "s1" }),
      section("s2"),
      text("q2"),
    ]);
    expect(nextPageIndex(pages, 1, { c1: "Yes" }, undefined)).toBe(1);
    expect([...reachablePages(pages, { c1: "Yes" }, undefined)].sort()).toEqual([0, 1]);
  });
});

describe("reachablePages", () => {
  it("returns the single page when there are no sections", () => {
    const pages = buildPages([text("a"), text("b")]);
    expect([...reachablePages(pages, {}, undefined)]).toEqual([0]);
  });

  it("returns an empty set for no pages", () => {
    expect(reachablePages([], {}, undefined).size).toBe(0);
  });

  it("stops at submit so later pages are not reachable", () => {
    const pages = buildPages([
      text("q0"),
      choice("c1", { No: "submit" }),
      section("s1"),
      text("q1"),
      section("s2"),
      text("q2"),
    ]);
    expect([...reachablePages(pages, { c1: "No" }, undefined)]).toEqual([0]);
    expect([...reachablePages(pages, {}, undefined)].sort()).toEqual([0, 1, 2]);
  });
});

describe("isBackwardJump", () => {
  const pages = buildPages([text("a"), section("s1"), section("s2"), section("s3")]);

  it("is true when the target is earlier or the same page", () => {
    expect(isBackwardJump(pages, 3, 1)).toBe(true);
    expect(isBackwardJump(pages, 2, 2)).toBe(true);
  });

  it("is false when the target is later", () => {
    expect(isBackwardJump(pages, 1, 3)).toBe(false);
    expect(isBackwardJump(pages, 0, 1)).toBe(false);
  });

  it("is false for submit or an out-of-range index", () => {
    expect(isBackwardJump(pages, 2, "submit")).toBe(false);
    expect(isBackwardJump(pages, 2, 99)).toBe(false);
    expect(isBackwardJump(pages, 99, 1)).toBe(false);
  });
});

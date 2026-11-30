import { describe, expect, it } from "vitest";
import {
  ADDABLE_GROUPS,
  INPUT_TYPE_IDS,
  QUESTION_TYPES,
  buildItemStates,
  buildQuestionVisibility,
  canTriggerLogic,
  canTriggerSkip,
  defaultConfig,
  isAnswered,
  isEmailAddress,
  isInputType,
  isLayoutType,
  isSectionType,
  summarizeAnswers,
  visibleQuestions,
} from "./questionTypes.js";

/** @returns {any} */
const when = (questionId, value) => ({
  conditions: { type: "group", operator: "and", children: [{ type: "condition", questionId, op: "contains", value }] },
  actions: ["hide"],
});

const questions = [
  { id: "q1", type: "yes_no", label: "Coming?" },
  { id: "q2", type: "short_text", label: "Name", logic: when("q1", "no") },
  { id: "q3", type: "email", label: "Email", logic: when("q2", "skip-me") },
];

describe("item visibility helpers", () => {
  it("re-exports the logic visibility helpers under the question names", () => {
    expect(visibleQuestions(questions, { q1: "no" }).map((q) => q.id)).toEqual(["q1", "q3"]);
    expect(visibleQuestions(questions, { q1: "yes" }).map((q) => q.id)).toEqual(["q1", "q2", "q3"]);
    expect(isEmailAddress("ada@example.com")).toBe(true);
    expect(isEmailAddress("not an email")).toBe(false);
  });

  it("reuses the item states as answers change", () => {
    const states = buildItemStates(questions);
    const answers = { q1: "no" };
    const first = states(answers);
    expect(states(answers)).toBe(first);
    expect(first.get("q2")?.visible).toBe(false);
    expect(first.get("q3")?.visible).toBe(true);
  });

  it("returns the visible items from a cached visibility function", () => {
    const visibility = buildQuestionVisibility(questions);
    const answers = { q1: "no" };
    const first = visibility(answers);
    expect(first.map((q) => q.id)).toEqual(["q1", "q3"]);
    expect(visibility(answers)).toBe(first);
    expect(visibility({ q1: "yes" }).map((q) => q.id)).toEqual(["q1", "q2", "q3"]);
  });

  it("hides the items after a section whose rule hides it, until the next section", () => {
    const items = [
      { id: "q1", type: "yes_no", label: "Coming?" },
      { id: "s1", type: "section", label: "Details", logic: when("q1", "no") },
      { id: "q2", type: "short_text", label: "Name" },
    ];
    expect(visibleQuestions(items, { q1: "no" }).map((q) => q.id)).toEqual(["q1"]);
    expect(visibleQuestions(items, { q1: "yes" }).map((q) => q.id)).toEqual(["q1", "s1", "q2"]);
  });
});

describe("item kinds", () => {
  it("marks every existing type as an input", () => {
    for (const id of ["short_text", "long_text", "choice", "multi_choice", "dropdown", "date", "yes_no", "number", "email", "file"]) {
      expect(QUESTION_TYPES[id].kind).toBe("input");
      expect(isInputType(id)).toBe(true);
    }
  });

  it("treats layout types as not inputs", () => {
    for (const id of ["text", "heading", "divider", "image", "video"]) {
      expect(QUESTION_TYPES[id].kind).toBe("layout");
      expect(isLayoutType(id)).toBe(true);
      expect(isInputType(id)).toBe(false);
      expect(canTriggerLogic(id)).toBe(false);
      expect(INPUT_TYPE_IDS).not.toContain(id);
    }
  });

  it("treats section as its own kind, not an input or a layout block", () => {
    expect(QUESTION_TYPES.section.kind).toBe("section");
    expect(QUESTION_TYPES.section.label).toBe("Section");
    expect(QUESTION_TYPES.section.hint).toBe("Starts a new page.");
    expect(isSectionType("section")).toBe(true);
    expect(isInputType("section")).toBe(false);
    expect(isLayoutType("section")).toBe(false);
    expect(canTriggerLogic("section")).toBe(false);
  });

  it("keeps unknown types as inputs through the fallback", () => {
    expect(isInputType("some_future_type")).toBe(true);
    expect(isLayoutType("some_future_type")).toBe(false);
    expect(isSectionType("some_future_type")).toBe(false);
    expect(canTriggerLogic("some_future_type")).toBe(true);
  });

  it("can trigger a skip only from types with a fixed set of answers", () => {
    expect(canTriggerSkip("yes_no")).toBe(true);
    expect(canTriggerSkip("choice")).toBe(true);
    expect(canTriggerSkip("dropdown")).toBe(true);
    expect(canTriggerSkip("short_text")).toBe(false);
    expect(canTriggerSkip("heading")).toBe(false);
    expect(canTriggerSkip("some_future_type")).toBe(false);
  });

  it("can trigger logic from input types only", () => {
    expect(canTriggerLogic("yes_no")).toBe(true);
    expect(canTriggerLogic("choice")).toBe(true);
    expect(canTriggerLogic("heading")).toBe(false);
  });

  it("uses the layout labels and hints", () => {
    expect(QUESTION_TYPES.text.label).toBe("Text block");
    expect(QUESTION_TYPES.heading.label).toBe("Heading");
    expect(QUESTION_TYPES.divider.label).toBe("Divider");
    expect(QUESTION_TYPES.image.label).toBe("Image");
    expect(QUESTION_TYPES.video.label).toBe("Video");
    for (const id of ["text", "heading", "divider", "image", "video"]) {
      expect(QUESTION_TYPES[id].hint.length).toBeGreaterThan(0);
    }
  });

  it("gives section and layout blocks no per-type config", () => {
    expect(defaultConfig("section")).toEqual({});
    expect(defaultConfig("heading")).toEqual({});
    expect(defaultConfig("text")).toEqual({});
  });

  it("lists the input types in INPUT_TYPE_IDS", () => {
    expect(INPUT_TYPE_IDS).toEqual([
      "short_text",
      "long_text",
      "choice",
      "multi_choice",
      "dropdown",
      "date",
      "yes_no",
      "number",
      "email",
      "file",
    ]);
  });

  it("groups the add menu into Questions and Layout, with section under Layout", () => {
    expect(ADDABLE_GROUPS.map((group) => group.title)).toEqual(["Questions", "Layout"]);
    expect(ADDABLE_GROUPS[0].types).toEqual(INPUT_TYPE_IDS);
    expect(ADDABLE_GROUPS[1].types).toContain("section");
    expect(ADDABLE_GROUPS[1].types).toEqual(expect.arrayContaining(["text", "heading", "divider", "image", "video"]));
  });
});

describe("answers for non-input items", () => {
  it("never counts a layout block or section as unanswered", () => {
    expect(isAnswered({ id: "h1", type: "heading" }, "")).toBe(true);
    expect(isAnswered({ id: "s1", type: "section" }, undefined)).toBe(true);
    expect(isAnswered({ id: "q1", type: "short_text" }, "")).toBe(false);
    expect(isAnswered({ id: "q1", type: "short_text" }, "Ada")).toBe(true);
  });

  it("summarizes layout blocks and sections to none", () => {
    const responses = [{ answers: { h1: "x", s1: "y" } }];
    expect(summarizeAnswers({ id: "h1", type: "heading" }, responses)).toEqual({ kind: "none" });
    expect(summarizeAnswers({ id: "s1", type: "section" }, responses)).toEqual({ kind: "none" });
  });
});

describe("summaries", () => {
  it("totals number answers", () => {
    const summary = summarizeAnswers(
      { id: "n", type: "number" },
      [
        { answers: { n: 2 } },
        { answers: { n: "3" } },
        { answers: { n: "" } },
      ],
    );
    expect(summary).toEqual({ kind: "number", total: 5, count: 2, answered: 2 });
  });
});

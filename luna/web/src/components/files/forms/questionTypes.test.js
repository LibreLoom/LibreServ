import { describe, expect, it } from "vitest";
import {
  ADDABLE_GROUPS,
  INPUT_TYPE_IDS,
  QUESTION_TYPES,
  SCALE_DEFAULTS,
  buildItemStates,
  buildQuestionVisibility,
  canTriggerLogic,
  canTriggerSkip,
  defaultConfig,
  formatAnswer,
  hasEditableOptions,
  incompleteAnswerMessage,
  isAnswered,
  isEmailAddress,
  isGeneratedType,
  isInputType,
  isLayoutType,
  isSectionType,
  scaleRange,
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
      "phone",
      "url",
      "password",
      "agree",
      "toggle",
      "rating",
      "scale",
      "slider",
      "time",
      "file",
      "matrix",
      "ranking",
      "date_range",
      "multi_file",
      "signature",
      "barcode",
      "auto_id",
      "uuid",
    ]);
  });

  it("registers the grid, ranking, range, file, signature, scan and generated types", () => {
    for (const id of ["matrix", "ranking", "date_range", "multi_file", "signature", "barcode", "auto_id", "uuid"]) {
      expect(QUESTION_TYPES[id].icon).toBeTruthy();
      expect(QUESTION_TYPES[id].hint.length).toBeGreaterThan(0);
      expect(isInputType(id)).toBe(true);
    }
    expect(QUESTION_TYPES.rich_text.kind).toBe("layout");
    expect(ADDABLE_GROUPS[1].types).toContain("rich_text");
    expect(isGeneratedType("auto_id")).toBe(true);
    expect(isGeneratedType("uuid")).toBe(true);
    expect(isGeneratedType("short_text")).toBe(false);
    expect(canTriggerLogic("uuid")).toBe(false);
    // A ranking has options the owner writes, but a rule cannot pick one of them.
    expect(hasEditableOptions("ranking")).toBe(true);
    expect(canTriggerSkip("ranking")).toBe(false);
    expect(defaultConfig("ranking")).toEqual({ options: ["Option 1"] });
    expect(defaultConfig("matrix")).toEqual({ rows: ["Row 1"], columns: ["Column 1", "Column 2"] });
  });

  it("keeps the same default range as lunad when a limit is left empty", () => {
    expect(scaleRange({ type: "scale", config: {} })).toEqual({ min: 1, max: 5 });
    expect(scaleRange({ type: "scale" })).toEqual({ min: 1, max: 5 });
    expect(scaleRange({ type: "scale", config: { min: 0, max: 10 } })).toEqual({ min: 0, max: 10 });
    expect(scaleRange({ type: "rating", config: { max: 0 } })).toEqual({ min: 1, max: 5 });
    expect(scaleRange({ type: "rating", config: { max: 7 } })).toEqual({ min: 1, max: 7 });
    expect(defaultConfig("scale")).toEqual(SCALE_DEFAULTS.scale);
  });

  it("answers for grids, ranges and checkbox words", () => {
    const grid = { id: "m", type: "matrix", config: { rows: ["A", "B"], columns: ["x", "y"] } };
    expect(isAnswered(grid, {})).toBe(false);
    expect(isAnswered(grid, { A: "x", B: "y" })).toBe(true);
    expect(incompleteAnswerMessage(grid, { A: "x" })).toMatch(/every row/);
    expect(incompleteAnswerMessage(grid, { A: "x", B: "y" })).toBe("");
    expect(incompleteAnswerMessage(grid, {})).toBe("");
    const range = { id: "d", type: "date_range" };
    expect(isAnswered(range, { start: "2026-01-01", end: "" })).toBe(false);
    expect(isAnswered(range, { start: "2026-01-01", end: "2026-01-02" })).toBe(true);
    expect(incompleteAnswerMessage(range, { start: "2026-01-01", end: "" })).toMatch(/start date and an end date/);
    expect(formatAnswer(range, { start: "2026-01-01", end: "2026-01-02" })).toBe("2026-01-01 to 2026-01-02");
    expect(formatAnswer(grid, { A: "x", B: "y" })).toBe("A: x, B: y");
    expect(formatAnswer({ type: "agree" }, true)).toBe("Checked");
    expect(formatAnswer({ type: "toggle" }, false)).toBe("Off");
  });

  it("summarizes a checkbox as two bars and a rating as an average with a row per number", () => {
    const agree = summarizeAnswers({ id: "a", type: "agree" }, [{ answers: { a: true } }, { answers: { a: false } }, { answers: { a: true } }]);
    expect(agree).toEqual({
      kind: "bars",
      rows: [
        { label: "Checked", count: 2 },
        { label: "Not checked", count: 1 },
      ],
      answered: 3,
    });
    const rating = summarizeAnswers({ id: "r", type: "rating", config: { max: 3 } }, [{ answers: { r: 3 } }, { answers: { r: 1 } }]);
    expect(rating.kind).toBe("rating");
    expect(rating.average).toBe(2);
    expect(rating.rows).toEqual([
      { label: "1", count: 1 },
      { label: "2", count: 0 },
      { label: "3", count: 1 },
    ]);
  });

  it("registers the text, scale and toggle input types with their labels, hints and summaries", () => {
    expect(QUESTION_TYPES.phone).toMatchObject({ kind: "input", label: "Phone number", hint: "A phone number, like a mobile or home line.", summary: "list" });
    expect(QUESTION_TYPES.url).toMatchObject({ kind: "input", label: "Web address", hint: "A web address, like a website or a profile link.", summary: "list" });
    expect(QUESTION_TYPES.password).toMatchObject({
      kind: "input",
      label: "Password",
      hint: "Shows dots as people type. Use it for a PIN, not for real passwords.",
      summary: "list",
    });
    expect(QUESTION_TYPES.agree).toMatchObject({ kind: "input", label: "Single checkbox", hint: "One box, like agreeing to terms.", summary: "bars" });
    expect(QUESTION_TYPES.toggle).toMatchObject({ kind: "input", label: "Switch", hint: "An on or off switch.", summary: "bars" });
    expect(QUESTION_TYPES.rating).toMatchObject({ kind: "input", label: "Rating", hint: "Stars, like a score out of five.", summary: "rating" });
    expect(QUESTION_TYPES.scale).toMatchObject({
      kind: "input",
      label: "Scale",
      hint: "A row of numbers, like 1 to 10, with a label at each end.",
      summary: "rating",
    });
    expect(QUESTION_TYPES.slider).toMatchObject({ kind: "input", label: "Slider", hint: "A bar to drag to a number.", summary: "number" });
    expect(QUESTION_TYPES.time).toMatchObject({ kind: "input", label: "Time", hint: "A time of day, like 14:30.", summary: "list" });
  });

  it("gives every new input type an icon and a one-line hint", () => {
    for (const id of ["phone", "url", "password", "agree", "toggle", "rating", "scale", "slider", "time"]) {
      expect(QUESTION_TYPES[id].icon).toBeTruthy();
      expect(QUESTION_TYPES[id].hint.length).toBeGreaterThan(0);
      expect(QUESTION_TYPES[id].hint).not.toMatch(/[←-⇿]/);
      expect(isInputType(id)).toBe(true);
      expect(canTriggerSkip(id)).toBe(false);
    }
  });

  it("gives the rating, scale and slider types their default settings", () => {
    expect(defaultConfig("rating")).toEqual({ max: 5 });
    expect(defaultConfig("scale")).toEqual({ min: 1, max: 5 });
    expect(defaultConfig("slider")).toEqual({ min: 0, max: 100, step: 1 });
  });

  it("gives the new text, agree and toggle types no default settings", () => {
    for (const id of ["phone", "url", "password", "agree", "toggle", "time"]) {
      expect(defaultConfig(id)).toEqual({});
    }
  });

  it("returns a fresh default config object each time", () => {
    const first = defaultConfig("scale");
    first.max = 99;
    expect(defaultConfig("scale")).toEqual({ min: 1, max: 5 });
  });

  it("only counts a single checkbox as answered once it is ticked", () => {
    expect(isAnswered({ id: "a1", type: "agree" }, true)).toBe(true);
    expect(isAnswered({ id: "a1", type: "agree" }, false)).toBe(false);
    expect(isAnswered({ id: "a1", type: "agree" }, undefined)).toBe(false);
  });

  it("counts a switch or scale answer of zero or false as answered", () => {
    expect(isAnswered({ id: "t1", type: "toggle" }, false)).toBe(true);
    expect(isAnswered({ id: "r1", type: "rating" }, 0)).toBe(true);
    expect(isAnswered({ id: "r1", type: "rating" }, undefined)).toBe(false);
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

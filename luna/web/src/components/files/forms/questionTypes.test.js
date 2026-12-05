import { describe, expect, it } from "vitest";
import {
  ADDABLE_GROUPS,
  INPUT_TYPE_IDS,
  answerOptions,
  booleanLabels,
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
  conditions: { type: "group", operator: "and", items: [{ type: "condition", questionId, op: "contains", value }] },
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
      "payment",
    ]);
  });

  it("registers the grid, ranking, range, file, signature, scan and generated types", () => {
    for (const id of ["matrix", "ranking", "date_range", "multi_file", "signature", "barcode", "auto_id", "uuid"]) {
      expect(QUESTION_TYPES[id].icon).toBeTruthy();
      expect(QUESTION_TYPES[id].hint.length).toBeGreaterThan(0);
      expect(isInputType(id)).toBe(true);
    }
    expect(QUESTION_TYPES.rich_text.kind).toBe("layout");
    expect(layoutGroup().types).toContain("rich_text");
    expect(isGeneratedType("auto_id")).toBe(true);
    expect(isGeneratedType("uuid")).toBe(true);
    expect(isGeneratedType("short_text")).toBe(false);
    expect(canTriggerLogic("uuid")).toBe(false);
    // A ranking has options the owner writes, but a rule cannot pick one of them.
    expect(hasEditableOptions("ranking")).toBe(true);
    expect(canTriggerSkip("ranking")).toBe(false);
    expect(defaultConfig("ranking")).toEqual({ options: ["Option 1", "Option 2"] });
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
    expect(formatAnswer({ type: "agree" }, true)).toBe("Yes");
    expect(formatAnswer({ type: "toggle" }, false)).toBe("No");
  });

  it("summarizes a checkbox as Yes and No bars and a rating as an average with a distribution", () => {
    const agree = summarizeAnswers({ id: "a", type: "agree" }, [{ answers: { a: true } }, { answers: { a: false } }, { answers: { a: true } }]);
    expect(agree).toEqual({
      kind: "bars",
      rows: [
        { label: "Yes", count: 2 },
        { label: "No", count: 1 },
      ],
      answered: 3,
    });
    const rating = summarizeAnswers({ id: "r", type: "rating", config: { max: 3 } }, [{ answers: { r: 3 } }, { answers: { r: 1 } }]);
    expect(rating).toEqual({
      kind: "rating",
      answered: 2,
      average: 2,
      distribution: [
        { value: 1, count: 1 },
        { value: 2, count: 0 },
        { value: 3, count: 1 },
      ],
    });
  });

  it("summarizes a switch as Yes and No bars and ignores non-boolean values", () => {
    const toggle = summarizeAnswers({ id: "t", type: "toggle" }, [
      { answers: { t: true } },
      { answers: { t: "on" } },
      { answers: { t: false } },
      { answers: { t: false } },
    ]);
    expect(toggle).toEqual({
      kind: "bars",
      rows: [
        { label: "Yes", count: 1 },
        { label: "No", count: 2 },
      ],
      answered: 4,
    });
    const empty = summarizeAnswers({ id: "t", type: "toggle" }, []);
    expect(empty).toEqual({
      kind: "bars",
      rows: [
        { label: "Yes", count: 0 },
        { label: "No", count: 0 },
      ],
      answered: 0,
    });
  });

  it("maps stored yes and no answers to the Yes and No rows of a yes or no question", () => {
    const summary = summarizeAnswers({ id: "y", type: "yes_no" }, [
      { answers: { y: "yes" } },
      { answers: { y: "no" } },
      { answers: { y: "yes" } },
    ]);
    expect(summary).toEqual({
      kind: "bars",
      rows: [
        { label: "Yes", count: 2 },
        { label: "No", count: 1 },
      ],
      answered: 3,
    });
  });

  it("gives a scale its own range in the distribution and leaves out the numbers nobody picked for a huge range", () => {
    const scale = summarizeAnswers({ id: "s", type: "scale", config: { min: 0, max: 2 } }, [{ answers: { s: 0 } }, { answers: { s: "2" } }]);
    expect(scale).toEqual({
      kind: "rating",
      answered: 2,
      average: 1,
      distribution: [
        { value: 0, count: 1 },
        { value: 1, count: 0 },
        { value: 2, count: 1 },
      ],
    });
    const huge = summarizeAnswers({ id: "h", type: "rating", config: { max: 500 } }, [{ answers: { h: 400 } }]);
    expect(huge.distribution).toEqual([{ value: 400, count: 1 }]);
    expect(huge.average).toBe(400);
  });

  it("gives a rating no average and zero counts when no answer is a number", () => {
    const summary = summarizeAnswers({ id: "r", type: "rating", config: { max: 2 } }, [{ answers: { r: "great" } }, { answers: { r: true } }]);
    expect(summary).toEqual({
      kind: "rating",
      answered: 2,
      average: null,
      distribution: [
        { value: 1, count: 0 },
        { value: 2, count: 0 },
      ],
    });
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
      expect(QUESTION_TYPES[id].hint).not.toMatch(/[\u2190-\u21FF]/);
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

  it("only counts a switch as answered once it is on", () => {
    expect(isAnswered({ id: "t1", type: "toggle" }, true)).toBe(true);
    expect(isAnswered({ id: "t1", type: "toggle" }, false)).toBe(false);
    expect(isAnswered({ id: "t1", type: "toggle" }, undefined)).toBe(false);
  });

  it("counts a scale answer of zero as answered", () => {
    expect(isAnswered({ id: "r1", type: "rating" }, 0)).toBe(true);
    expect(isAnswered({ id: "r1", type: "rating" }, undefined)).toBe(false);
  });

  it("groups the add menu into Text, Choice, Scale, Date and time, Files, Other and Layout", () => {
    expect(ADDABLE_GROUPS.map((group) => group.title)).toEqual([
      "Text",
      "Choice",
      "Scale",
      "Date and time",
      "Files",
      "Other",
      "Layout",
    ]);
    expect(ADDABLE_GROUPS[0].types).toEqual(["short_text", "long_text", "email", "phone", "url", "password"]);
    expect(ADDABLE_GROUPS[1].types).toEqual(["choice", "multi_choice", "dropdown", "yes_no", "agree", "toggle", "matrix", "ranking"]);
    expect(ADDABLE_GROUPS[2].types).toEqual(["number", "rating", "scale", "slider"]);
    expect(ADDABLE_GROUPS[3].types).toEqual(["date", "time", "date_range"]);
    expect(ADDABLE_GROUPS[4].types).toEqual(["file", "multi_file", "signature"]);
    expect(ADDABLE_GROUPS[5].types).toEqual(["barcode", "auto_id", "uuid", "payment"]);
  });

  it("puts every input type in exactly one add menu group", () => {
    const grouped = ADDABLE_GROUPS.filter((group) => group.title !== "Layout").flatMap((group) => group.types);
    expect(new Set(grouped).size).toBe(grouped.length);
    expect([...grouped].sort()).toEqual([...INPUT_TYPE_IDS].sort());
  });

  it("puts section and every layout block under Layout, and nothing else there", () => {
    const layoutIds = Object.keys(QUESTION_TYPES).filter((id) => isLayoutType(id));
    expect([...layoutGroup().types].sort()).toEqual([...layoutIds, "section"].sort());
  });
});

describe("registry entries for the grid, ranking, range, file, signature, scan and generated types", () => {
  it("registers the grid as a matrix input with a matrix summary", () => {
    expect(QUESTION_TYPES.matrix).toMatchObject({ kind: "input", label: "Grid", summary: "matrix" });
    expect(QUESTION_TYPES.matrix.options).toBeUndefined();
    expect(QUESTION_TYPES.matrix.generated).toBeUndefined();
    expect(hasEditableOptions("matrix")).toBe(false);
    expect(canTriggerSkip("matrix")).toBe(false);
  });

  it("registers ranking as an options input with a ranking summary", () => {
    expect(QUESTION_TYPES.ranking).toMatchObject({ kind: "input", label: "Ranking", options: true, noOther: true, summary: "ranking" });
  });

  it("registers date range as an input with a list summary", () => {
    expect(QUESTION_TYPES.date_range).toMatchObject({ kind: "input", label: "Date range", summary: "list" });
  });

  it("registers several files as an input with a list summary", () => {
    expect(QUESTION_TYPES.multi_file).toMatchObject({ kind: "input", label: "Several files", summary: "list" });
  });

  it("registers signature as an input with a list summary", () => {
    expect(QUESTION_TYPES.signature).toMatchObject({ kind: "input", label: "Signature", summary: "list" });
  });

  it("registers barcode scan as an input with a list summary", () => {
    expect(QUESTION_TYPES.barcode).toMatchObject({ kind: "input", label: "Barcode scan", summary: "list" });
  });

  it("registers auto number and unique ID as generated inputs with a list summary", () => {
    expect(QUESTION_TYPES.auto_id).toMatchObject({ kind: "input", label: "Auto number", generated: true, summary: "list" });
    expect(QUESTION_TYPES.uuid).toMatchObject({ kind: "input", label: "Unique ID", generated: true, summary: "list" });
  });

  it("registers formatted text as a layout block with no answer", () => {
    expect(QUESTION_TYPES.rich_text).toMatchObject({ kind: "layout", label: "Formatted text", summary: "list" });
    expect(isInputType("rich_text")).toBe(false);
    expect(isAnswered({ id: "rt", type: "rich_text" }, undefined)).toBe(true);
    expect(summarizeAnswers({ id: "rt", type: "rich_text" }, [{ answers: {} }])).toEqual({ kind: "none" });
  });

  it("gives only the auto number and unique ID the generated flag", () => {
    for (const id of Object.keys(QUESTION_TYPES)) {
      if (id === "auto_id" || id === "uuid") continue;
      expect(isGeneratedType(id)).toBe(false);
    }
    expect(isGeneratedType("auto_id")).toBe(true);
    expect(isGeneratedType("uuid")).toBe(true);
  });

  it("returns false for generated checks on unknown types", () => {
    expect(isGeneratedType("some_future_type")).toBe(false);
    expect(isGeneratedType(undefined)).toBe(false);
  });

  it("gives the ranking two default options and the multi-file type five files", () => {
    expect(defaultConfig("ranking")).toEqual({ options: ["Option 1", "Option 2"] });
    expect(defaultConfig("multi_file")).toEqual({ maxFiles: 5 });
  });

  it("returns fresh default config objects for the new types", () => {
    const first = defaultConfig("multi_file");
    first.maxFiles = 99;
    expect(defaultConfig("multi_file")).toEqual({ maxFiles: 5 });
    const ranking = defaultConfig("ranking");
    ranking.options.push("Option 3");
    expect(defaultConfig("ranking")).toEqual({ options: ["Option 1", "Option 2"] });
  });

  it("summarizes a grid as a row by column count table", () => {
    const grid = { id: "g", type: "matrix", config: { rows: ["R1", "R2"], columns: ["X", "Y"] } };
    const summary = summarizeAnswers(grid, [
      { answers: { g: { R1: "X", R2: "Y" } } },
      { answers: { g: { R1: "X", R2: "X" } } },
      { answers: { g: { R1: "Y" } } },
    ]);
    expect(summary).toEqual({
      kind: "matrix",
      rows: ["R1", "R2"],
      columns: ["X", "Y"],
      counts: [
        [2, 1],
        [1, 1],
      ],
      answered: 3,
    });
  });

  it("summarizes a ranking by average position, rounded and best first", () => {
    const rk = { id: "k", type: "ranking", config: { options: ["A", "B", "C"] } };
    const summary = summarizeAnswers(rk, [
      { answers: { k: ["B", "A"] } },
      { answers: { k: ["B", "A"] } },
      { answers: { k: ["A", "B", "C"] } },
    ]);
    expect(summary).toEqual({
      kind: "ranking",
      rows: [
        { label: "B", averagePosition: 1.33, count: 3 },
        { label: "A", averagePosition: 1.67, count: 3 },
        { label: "C", averagePosition: 3, count: 1 },
      ],
      answered: 3,
    });
  });

  it("ignores grid and ranking answers of the wrong shape without throwing", () => {
    const grid = { id: "g", type: "matrix", config: { rows: ["R1"], columns: ["X"] } };
    expect(summarizeAnswers(grid, [{ answers: { g: ["X"] } }, { answers: { g: "X" } }]).counts).toEqual([[0]]);
    const rk = { id: "k", type: "ranking", config: { options: ["A"] } };
    expect(summarizeAnswers(rk, [{ answers: { k: "A" } }, { answers: { k: [null, {}, "A"] } }]).rows).toEqual([
      { label: "A", averagePosition: 3, count: 1 },
    ]);
  });

  it("ignores blank and repeated rows and options when asking for answers", () => {
    const grid = { id: "m", type: "matrix", config: { rows: ["A", "", " ", "A", "B"], columns: ["x"] } };
    expect(isAnswered(grid, { A: "x" })).toBe(false);
    expect(isAnswered(grid, { A: "x", B: "x" })).toBe(true);
    const ranking = { id: "rk", type: "ranking", config: { options: ["A", "A", " ", "B"] } };
    expect(isAnswered(ranking, ["B"])).toBe(false);
    expect(isAnswered(ranking, ["B", "A"])).toBe(true);
    expect(isAnswered({ id: "o", type: "short_text" }, {})).toBe(false);
    expect(isAnswered({ id: "d", type: "date_range" }, {})).toBe(false);
  });

  it("answers a ranking only once every option has an order", () => {
    const ranking = { id: "rk", type: "ranking", config: { options: ["A", "B"] } };
    expect(isAnswered(ranking, [])).toBe(false);
    expect(isAnswered(ranking, ["B"])).toBe(false);
    expect(isAnswered(ranking, ["B", "A"])).toBe(true);
    expect(incompleteAnswerMessage(ranking, ["B"])).toBe("Put every option in order, once each.");
    expect(incompleteAnswerMessage(ranking, [])).toBe("");
    expect(incompleteAnswerMessage(ranking, ["B", "A"])).toBe("");
    expect(formatAnswer(ranking, ["B", "A"])).toBe("1. B, 2. A");
    expect(answerOptions(ranking)).toEqual(["A", "B"]);
    expect(answerOptions({ type: "ranking", config: { options: ["B", "A", "B", " "] } })).toEqual(["B", "A"]);
  });

  it("answers a multi-file question with a list of server file names", () => {
    const files = { id: "mf", type: "multi_file", config: { maxFiles: 5 } };
    expect(isAnswered(files, [])).toBe(false);
    expect(isAnswered(files, ["a.jpg", "b.pdf"])).toBe(true);
    expect(formatAnswer(files, ["a.jpg", "b.pdf"])).toBe("a.jpg, b.pdf");
  });

  it("answers a signature and a barcode scan with one string", () => {
    expect(isAnswered({ id: "sg", type: "signature" }, "signature-1.png")).toBe(true);
    expect(isAnswered({ id: "sg", type: "signature" }, "")).toBe(false);
    expect(isAnswered({ id: "bc", type: "barcode" }, "0123456789")).toBe(true);
    expect(isAnswered({ id: "bc", type: "barcode" }, undefined)).toBe(false);
  });

  it("answers a unique ID and an auto number, counting zero as answered", () => {
    expect(isAnswered({ id: "u", type: "uuid" }, "3f2a9c")).toBe(true);
    expect(isAnswered({ id: "n", type: "auto_id" }, 0)).toBe(true);
    expect(isAnswered({ id: "n", type: "auto_id" }, undefined)).toBe(false);
  });

  it("keeps generated types out of logic triggers and skip triggers", () => {
    expect(canTriggerLogic("auto_id")).toBe(false);
    expect(canTriggerSkip("auto_id")).toBe(false);
    expect(canTriggerLogic("multi_file")).toBe(true);
    expect(canTriggerLogic("signature")).toBe(true);
  });

  it("reports a half-filled grid or date range in plain words", () => {
    const grid = { id: "m", type: "matrix", config: { rows: ["Ada", "Ben"], columns: ["Yes", "No"] } };
    expect(incompleteAnswerMessage(grid, { Ada: "Yes" })).toBe("Pick one choice in every row.");
    expect(incompleteAnswerMessage(grid, { Ada: "Yes", Ben: "No" })).toBe("");
    expect(formatAnswer(grid, { Ada: "Yes", Ben: "No" }, "\n")).toBe("Ada: Yes\nBen: No");
  });
});

/** The add menu group with the Layout title. */
function layoutGroup() {
  const group = ADDABLE_GROUPS.find((g) => g.title === "Layout");
  if (!group) throw new Error("no Layout group in ADDABLE_GROUPS");
  return group;
}

describe("display and required rules for the new answer types", () => {
  it("shows a checkbox or switch as Yes or No", () => {
    expect(formatAnswer({ type: "agree" }, true)).toBe("Yes");
    expect(formatAnswer({ type: "agree" }, false)).toBe("No");
    expect(formatAnswer({ type: "toggle" }, true)).toBe("Yes");
    expect(formatAnswer({ type: "toggle" }, false)).toBe("No");
  });

  it("shows a date range as start to end", () => {
    const range = { id: "d", type: "date_range" };
    expect(formatAnswer(range, { start: "2026-01-02", end: "2026-01-09" })).toBe("2026-01-02 to 2026-01-09");
    expect(formatAnswer(range, undefined)).toBe("");
  });

  it("shows a grid as one Row: Column pair per row, joined by the separator", () => {
    const grid = { id: "m", type: "matrix", config: { rows: ["Ada", "Ben"], columns: ["Yes", "No"] } };
    expect(formatAnswer(grid, { Ada: "Yes", Ben: "No" })).toBe("Ada: Yes, Ben: No");
    expect(formatAnswer(grid, { Ada: "Yes", Ben: "No" }, "; ")).toBe("Ada: Yes; Ben: No");
    expect(formatAnswer(grid, { Ada: "Yes", Ben: "No" }, "\n")).toBe("Ada: Yes\nBen: No");
  });

  it("shows a ranking as numbered places in the order given", () => {
    const ranking = { id: "k", type: "ranking", config: { options: ["A", "B", "C"] } };
    expect(formatAnswer(ranking, ["A", "B", "C"])).toBe("1. A, 2. B, 3. C");
    expect(formatAnswer(ranking, ["C", "A", "B"], "\n")).toBe("1. C\n2. A\n3. B");
    expect(formatAnswer(ranking, [])).toBe("");
  });

  it("shows a multi-file answer as the file names joined by the separator", () => {
    const files = { id: "mf", type: "multi_file", config: { maxFiles: 3 } };
    expect(formatAnswer(files, ["scan-1.pdf", "photo.jpg"])).toBe("scan-1.pdf, photo.jpg");
    expect(formatAnswer(files, ["scan-1.pdf", "photo.jpg"], "\n")).toBe("scan-1.pdf\nphoto.jpg");
  });

  it("masks a password unless reveal is set", () => {
    const password = { id: "p", type: "password" };
    expect(formatAnswer(password, "hunter2")).toBe("********");
    expect(formatAnswer(password, "hunter2", ", ", {})).toBe("********");
    expect(formatAnswer(password, "hunter2", ", ", { reveal: false })).toBe("********");
    expect(formatAnswer(password, "hunter2", ", ", { reveal: true })).toBe("hunter2");
    expect(formatAnswer(password, "")).toBe("");
    expect(formatAnswer(password, undefined)).toBe("");
  });

  it("shows a time answer as stored", () => {
    expect(formatAnswer({ id: "t", type: "time" }, "09:30")).toBe("09:30");
    expect(formatAnswer({ id: "t", type: "time" }, "")).toBe("");
  });

  it("counts a toggle as answered only when it is on, like lunad", () => {
    const toggle = { id: "t", type: "toggle" };
    expect(isAnswered(toggle, true)).toBe(true);
    expect(isAnswered(toggle, false)).toBe(false);
    expect(isAnswered(toggle, undefined)).toBe(false);
    expect(isAnswered(toggle, null)).toBe(false);
  });

  it("needs both ends of a date range before it counts as answered", () => {
    const range = { id: "d", type: "date_range" };
    expect(isAnswered(range, { start: "2026-01-02", end: "2026-01-09" })).toBe(true);
    expect(isAnswered(range, { start: "2026-01-02", end: "" })).toBe(false);
    expect(isAnswered(range, { start: "", end: "2026-01-09" })).toBe(false);
    expect(isAnswered(range, undefined)).toBe(false);
  });

  it("needs a pick in every row of a grid before it counts as answered", () => {
    const grid = { id: "m", type: "matrix", config: { rows: ["Ada", "Ben"], columns: ["Yes", "No"] } };
    expect(isAnswered(grid, { Ada: "Yes" })).toBe(false);
    expect(isAnswered(grid, { Ada: "Yes", Ben: "" })).toBe(false);
    expect(isAnswered(grid, { Ada: "Yes", Ben: "No" })).toBe(true);
    expect(isAnswered(grid, undefined)).toBe(false);
    expect(isAnswered(grid, "Yes")).toBe(false);
  });

  it("needs a full order before a ranking counts as answered", () => {
    const ranking = { id: "k", type: "ranking", config: { options: ["A", "B", "C"] } };
    expect(isAnswered(ranking, ["A", "B"])).toBe(false);
    expect(isAnswered(ranking, ["C", "A", "B"])).toBe(true);
  });

  it("counts a single checkbox as answered only when true", () => {
    const agree = { id: "a", type: "agree" };
    expect(isAnswered(agree, true)).toBe(true);
    expect(isAnswered(agree, false)).toBe(false);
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
    expect(summary).toEqual({
      kind: "number",
      total: 5,
      count: 2,
      answered: 2,
      average: 2.5,
      min: 2,
      max: 3,
      median: 2.5,
    });
  });

  it("gives the median from the middle of an odd count and skips answers that are not numbers", () => {
    const summary = summarizeAnswers(
      { id: "n", type: "slider" },
      [
        { answers: { n: 10 } },
        { answers: { n: "4" } },
        { answers: { n: "not a number" } },
        { answers: { n: true } },
        { answers: { n: { low: 1 } } },
        { answers: { n: 7 } },
      ],
    );
    expect(summary).toEqual({
      kind: "number",
      total: 21,
      count: 3,
      answered: 6,
      average: 7,
      min: 4,
      max: 10,
      median: 7,
    });
  });

  it("gives null for every statistic when no answer is a number", () => {
    const summary = summarizeAnswers({ id: "n", type: "number" }, [{ answers: { n: "abc" } }]);
    expect(summary).toEqual({
      kind: "number",
      total: 0,
      count: 0,
      answered: 1,
      average: null,
      min: null,
      max: null,
      median: null,
    });
  });

  it("returns a summary and never throws for missing or malformed responses", () => {
    const number = { id: "n", type: "number" };
    expect(summarizeAnswers(number, undefined)).toEqual({
      kind: "number",
      total: 0,
      count: 0,
      answered: 0,
      average: null,
      min: null,
      max: null,
      median: null,
    });
    const junk = /** @type {any} */ ([null, "text", 5, { answers: null }]);
    expect(summarizeAnswers(number, junk)).toMatchObject({ kind: "number", answered: 0 });
    expect(summarizeAnswers(null, [])).toEqual({ kind: "none" });
    expect(summarizeAnswers(undefined, [])).toEqual({ kind: "none" });
    expect(summarizeAnswers({ id: "c", type: "choice", config: null }, [{ answers: { c: { nested: 1 } } }])).toEqual({
      kind: "bars",
      rows: [],
      answered: 1,
    });
    expect(summarizeAnswers({ id: "d", type: "date_range" }, [{ answers: { d: 42 } }])).toEqual({
      kind: "list",
      items: ["42"],
      answered: 1,
    });
  });

  it("keeps date, time and barcode answers as a plain list", () => {
    const responses = [{ answers: { t: "09:30" } }, { answers: { t: "" } }, { answers: { t: "17:00" } }];
    expect(summarizeAnswers({ id: "t", type: "time" }, responses)).toEqual({
      kind: "list",
      items: ["09:30", "17:00"],
      answered: 2,
    });
    expect(summarizeAnswers({ id: "b", type: "barcode" }, [{ answers: { b: "0012" } }])).toEqual({
      kind: "list",
      items: ["0012"],
      answered: 1,
    });
    expect(summarizeAnswers({ id: "dr", type: "date_range" }, [{ answers: { dr: { start: "2026-01-01", end: "2026-01-05" } } }])).toEqual({
      kind: "list",
      items: ["2026-01-01 to 2026-01-05"],
      answered: 1,
    });
  });
});

describe("booleanLabels", () => {
  it("uses one Yes and No vocabulary for checkboxes and switches, and nothing for other types", () => {
    expect(booleanLabels("agree")).toEqual({ yes: "Yes", no: "No" });
    expect(booleanLabels("toggle")).toEqual({ yes: "Yes", no: "No" });
    expect(booleanLabels("choice")).toBeNull();
    // The table and the detail view say the same words the summary rows do.
    expect(formatAnswer({ type: "agree" }, true)).toBe(booleanLabels("agree").yes);
    expect(formatAnswer({ type: "toggle" }, false)).toBe(booleanLabels("toggle").no);
  });
});

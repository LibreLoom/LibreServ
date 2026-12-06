import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { CollabDocSync } from "../components/files/collabDocSync.js";
import {
  blankFormDocument,
  canonicalSettings,
  newVariableId,
  parseFormDocument,
  serializeFormDocument,
} from "./formDocument.js";
import {
  addFormOption,
  addFormQuestion,
  addFormVariable,
  patchFormVariable,
  removeFormVariable,
  formCollabAdapter,
  formMap,
  moveFormQuestion,
  observeForm,
  patchFormQuestion,
  readForm,
  removeFormQuestion,
  formIsEmpty,
  removeFormOption,
  repairQuestionIds,
  seedForm,
  seedFormSnapshot,
  serializeForm,
  setFormField,
  setFormOptionLabel,
  setFormRoute,
  setFormSetting,
  setFormTitle,
} from "./formYDoc.js";

/** A logic group of AND conditions. */
function group(items, operator = "and") {
  return { type: "group", operator, items };
}

/** A condition on one earlier question. */
function cond(questionId, op = "equals", value = "no") {
  return { type: "condition", questionId, op, value };
}

/** The logic Y.Map of the question at `index`. */
function logicMapAt(doc, index) {
  return formMap(doc).get("questions").get(index).get("logic");
}

describe("formYDoc", () => {
  it("reuses unchanged questions across local and remote edits", () => {
    const doc = new Y.Doc();
    const peer = new Y.Doc();
    seedForm(doc, JSON.stringify({ questions: [
      { id: "a", type: "choice", label: "First", config: { options: ["Yes"] } },
      { id: "b", type: "short_text", label: "Second" },
    ] }));
    const form = observeForm(doc);
    const initial = form.read();
    setFormTitle(doc, "New title");
    expect(form.read().questions).toBe(initial.questions);
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    const option = initial.questions[0].config.optionIds[0];
    setFormOptionLabel(peer, "a", option, "Maybe");
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)));
    const next = form.read();
    expect(next).toEqual(readForm(doc, { withIds: true }));
    expect(next.questions[0].config.options).toEqual(["Maybe"]);
    expect(next.questions[1]).toBe(initial.questions[1]);
    form.dispose();
    doc.destroy();
    peer.destroy();
  });

  it("round-trips a form, including fields the editor does not draw", () => {
    const raw = JSON.stringify({
      version: 1,
      title: "RSVP",
      description: "Saturday",
      extra: { keep: true },
      settings: {
        collecting: false,
        thankYou: "See you there",
        closeOn: "2026-09-25",
        maxResponses: 12,
        theme: "later",
      },
      questions: [
        {
          v: 1,
          id: "q_1",
          type: "choice",
          label: "Coming?",
          help: "One pick",
          required: true,
          image: "photos/cake.jpg",
          imageAlt: "A layered cake",
          config: { options: ["Yes", "No"], allowOther: true },
          logic: { conditions: group([cond("q_0", "equals", "yes")]), actions: ["hide"] },
        },
      ],
    });
    const doc = new Y.Doc();
    seedForm(doc, raw);
    const again = serializeForm(doc);
    expect(again).toBe(seedFormSnapshot(raw));
    const read = readForm(doc);
    expect(read.title).toBe("RSVP");
    expect(read.extra).toEqual({ keep: true });
    expect(read.settings.collecting).toBe(false);
    expect(read.settings.thankYou).toBe("See you there");
    expect(read.settings.closeOn).toBe("2026-09-25");
    expect(read.settings.maxResponses).toBe(12);
    expect(read.settings.theme).toBe("later");
    expect(read.settings.allowEdits).toBe(true);
    expect(read.questions[0].help).toBe("One pick");
    expect(read.questions[0].image).toBe("photos/cake.jpg");
    expect(read.questions[0].imageAlt).toBe("A layered cake");
    expect(read.questions[0].config.allowOther).toBe(true);
    expect(read.questions[0].config.options).toEqual(["Yes", "No"]);
    expect(read.questions[0].logic).toEqual({ conditions: group([cond("q_0", "equals", "yes")]), actions: ["hide"] });
    doc.destroy();
  });

  it("patches one question and leaves the other alone", () => {
    const doc = new Y.Doc();
    seedForm(doc, serializeFormDocument(blankFormDocument("Hi")));
    addFormQuestion(doc, { v: 1, id: "a", type: "short_text", label: "A", config: {} });
    addFormQuestion(doc, { v: 1, id: "b", type: "number", label: "B", config: { min: 1, max: 5 } });
    patchFormQuestion(doc, "a", { label: "Name", help: "First name", required: true });
    setFormTitle(doc, "Hello");
    const read = readForm(doc);
    expect(read.title).toBe("Hello");
    expect(read.questions.map((q) => q.id)).toEqual(["a", "b"]);
    expect(read.questions[0].label).toBe("Name");
    expect(read.questions[0].help).toBe("First name");
    expect(read.questions[0].required).toBe(true);
    expect(read.questions[1].config).toEqual({ min: 1, max: 5 });
    expect(read.settings.maxResponses).toBe(null);
    doc.destroy();
  });

  it("seeds a solo collab session from the file", () => {
    const raw = serializeFormDocument(blankFormDocument("Hi"));
    const sync = new CollabDocSync({
      driveId: "d",
      path: "hi.lunaform",
      solo: true,
      adapter: formCollabAdapter(),
    });
    sync.connect();
    sync.adoptContent(raw);
    expect(sync.hydrated).toBe(true);
    expect(sync.serialize()).toBe(seedFormSnapshot(raw));
    sync.destroy();
  });

  it("moves a question without losing anything on it", () => {
    const doc = new Y.Doc();
    seedForm(doc, serializeFormDocument(blankFormDocument("Hi")));
    addFormQuestion(doc, {
      v: 1, id: "a", type: "choice", label: "Coming?", help: "Pick one", required: true,
      config: { options: ["Yes", "No"], allowOther: true },
    });
    addFormQuestion(doc, { v: 1, id: "b", type: "long_text", label: "Notes", config: {} });
    const before = readForm(doc, { withIds: true }).questions[0].config.optionIds;
    moveFormQuestion(doc, 0, 1);
    const read = readForm(doc, { withIds: true });
    expect(read.questions.map((q) => q.id)).toEqual(["b", "a"]);
    expect(read.questions[1]).toMatchObject({
      label: "Coming?", help: "Pick one", required: true, type: "choice",
      config: { options: ["Yes", "No"], allowOther: true },
    });
    // Option ids survive so the builder's rows don't remount.
    expect(read.questions[1].config.optionIds).toEqual(before);
    doc.destroy();
  });

  it("drops skip rules that would point forward or at a removed question", () => {
    const doc = new Y.Doc();
    seedForm(doc, serializeFormDocument(blankFormDocument("Hi")));
    addFormQuestion(doc, { v: 1, id: "a", type: "yes_no", label: "Coming?", config: {} });
    addFormQuestion(doc, { v: 1, id: "b", type: "short_text", label: "Meal", config: {}, logic: { conditions: group([cond("a")]), actions: ["hide"] } });
    addFormQuestion(doc, { v: 1, id: "c", type: "short_text", label: "Car", config: {}, logic: { conditions: group([cond("a")]), actions: ["hide"] } });
    moveFormQuestion(doc, 1, 0); // b now before its trigger
    expect(readForm(doc).questions.find((q) => q.id === "b").logic).toBeUndefined();
    const removed = removeFormQuestion(doc, "a");
    expect(removed.index).toBe(1);
    expect(readForm(doc).questions.find((q) => q.id === "c").logic).toBeUndefined();
    // Undo puts it back where it was.
    addFormQuestion(doc, removed.question, removed.index);
    expect(readForm(doc).questions.map((q) => q.id)).toEqual(["b", "a", "c"]);
    doc.destroy();
  });

  it("prunes a rule when its trigger is deleted, and keeps the conditions that still resolve", () => {
    const doc = new Y.Doc();
    seedForm(doc, serializeFormDocument(blankFormDocument("Hi")));
    addFormQuestion(doc, { v: 1, id: "a", type: "yes_no", label: "A", config: {} });
    addFormQuestion(doc, { v: 1, id: "b", type: "yes_no", label: "B", config: {} });
    addFormQuestion(doc, {
      v: 1, id: "c", type: "short_text", label: "C", config: {},
      logic: { conditions: group([cond("a"), cond("b")]), actions: ["show"] },
    });
    removeFormQuestion(doc, "a");
    const c = readForm(doc).questions.find((q) => q.id === "c");
    expect(c.logic).toEqual({ conditions: group([cond("b")]), actions: ["show"] });
    // The stored copy was rewritten, not just filtered on read.
    expect(JSON.parse(logicMapAt(doc, 1).get("conditions"))).toEqual(group([cond("b")]));
    doc.destroy();
  });

  it("keeps a rule on a variable when questions are added, moved or removed", () => {
    const doc = new Y.Doc();
    seedForm(doc, serializeFormDocument(blankFormDocument("Hi")));
    addFormVariable(doc, { id: "v_total", name: "Total", expression: "1" });
    const rule = { conditions: group([cond("v_total", "greater_than", "5")]), actions: ["show"] };
    addFormQuestion(doc, { v: 1, id: "a", type: "short_text", label: "A", config: {}, logic: rule });
    addFormQuestion(doc, { v: 1, id: "b", type: "short_text", label: "B", config: {} });
    moveFormQuestion(doc, 1, 0);
    removeFormQuestion(doc, "b");
    expect(readForm(doc).questions.find((q) => q.id === "a").logic).toEqual(rule);
    doc.destroy();
  });

  it("prunes a rule when its trigger is moved after the dependent", () => {
    const doc = new Y.Doc();
    seedForm(doc, serializeFormDocument(blankFormDocument("Hi")));
    addFormQuestion(doc, { v: 1, id: "a", type: "yes_no", label: "A", config: {} });
    addFormQuestion(doc, { v: 1, id: "b", type: "short_text", label: "B", config: {}, logic: { conditions: group([cond("a")]), actions: ["hide"] } });
    expect(readForm(doc).questions[1].logic).toBeDefined();
    moveFormQuestion(doc, 0, 1); // a moves after b, so b can no longer read it
    const read = readForm(doc);
    expect(read.questions.map((q) => q.id)).toEqual(["b", "a"]);
    expect(read.questions[0]).not.toHaveProperty("logic");
    expect(formMap(doc).get("questions").get(0).has("logic")).toBe(false);
    doc.destroy();
  });

  it("keeps a half-built rule when another question is added, moved or removed", () => {
    const doc = new Y.Doc();
    seedForm(doc, serializeFormDocument(blankFormDocument("Hi")));
    addFormQuestion(doc, { v: 1, id: "a", type: "short_text", label: "A", config: {} });
    addFormQuestion(doc, { v: 1, id: "b", type: "short_text", label: "B", config: {} });
    const noConditions = { conditions: group([]), actions: ["show"] };
    patchFormQuestion(doc, "b", { logic: noConditions });
    addFormQuestion(doc, { v: 1, id: "c", type: "short_text", label: "C", config: {} });
    expect(readForm(doc).questions[1].logic).toEqual(noConditions);
    const noActions = { conditions: group([cond("a")]), actions: [] };
    patchFormQuestion(doc, "b", { logic: noActions });
    addFormQuestion(doc, { v: 1, id: "d", type: "short_text", label: "D", config: {} });
    moveFormQuestion(doc, 3, 2);
    removeFormQuestion(doc, "c");
    expect(readForm(doc).questions.find((q) => q.id === "b").logic).toEqual(noActions);
    doc.destroy();
  });

  it("prunes a rule that points forward when it is added", () => {
    const doc = new Y.Doc();
    seedForm(doc, serializeFormDocument(blankFormDocument("Hi")));
    addFormQuestion(doc, { v: 1, id: "a", type: "short_text", label: "A", config: {}, logic: { conditions: group([cond("later")]), actions: ["hide"] } });
    expect(readForm(doc).questions[0]).not.toHaveProperty("logic");
    doc.destroy();
  });

  it("merges two people typing in the same label", () => {
    const one = new Y.Doc();
    const two = new Y.Doc();
    seedForm(one, serializeFormDocument(blankFormDocument("Hi")));
    addFormQuestion(one, { v: 1, id: "a", type: "choice", label: "Coming", config: { options: ["Yes"] } });
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    patchFormQuestion(one, "a", { label: "Coming Saturday" });
    patchFormQuestion(two, "a", { label: "Are you Coming" });
    const optionId = readForm(one, { withIds: true }).questions[0].config.optionIds[0];
    setFormOptionLabel(one, "a", optionId, "Yes!");
    addFormOption(two, "a", "No");
    Y.applyUpdate(one, Y.encodeStateAsUpdate(two));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    const a = readForm(one).questions[0];
    expect(a.label).toBe("Are you Coming Saturday");
    expect(a.config.options).toEqual(["Yes!", "No"]);
    expect(serializeForm(one)).toBe(serializeForm(two));
    one.destroy();
    two.destroy();
  });

  it("gives questions that share an id their own", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({
      version: 1,
      questions: [
        { id: "", type: "long_text", label: "One" },
        { id: "", type: "long_text", label: "Two" },
        { id: "q_1", type: "short_text", label: "Three" },
        { id: "q_1", type: "short_text", label: "Four" },
      ],
    }));
    let n = 0;
    expect(repairQuestionIds(doc, () => `q_new${(n += 1)}`)).toBe(true);
    const ids = readForm(doc).questions.map((q) => q.id);
    expect(new Set(ids).size).toBe(4);
    expect(ids[2]).toBe("q_1");
    expect(repairQuestionIds(doc, () => "unused")).toBe(false);
    doc.destroy();
  });

  it("leaves an unseeded doc empty when repairing ids, so the file can still seed", () => {
    const doc = new Y.Doc();
    expect(repairQuestionIds(doc, () => "unused")).toBe(false);
    expect(formIsEmpty(doc)).toBe(true);
    doc.destroy();
  });
  it("keeps new question keys, config keys and form variables as their own entries", () => {
    const doc = new Y.Doc();
    const orGroup = group([{ type: "condition", questionId: "a", op: "is_empty" }], "or");
    seedForm(doc, JSON.stringify({
      version: 2,
      title: "T",
      variables: [{ id: "v_1", name: "Total", expression: "1 + 1" }],
      questions: [
        { id: "a", type: "short_text", label: "A", config: {} },
        { id: "s", type: "section", label: "Page", afterSection: "submit", width: "half" },
        {
          id: "m",
          type: "matrix",
          label: "M",
          config: {
            rows: ["R1"], columns: ["C1", "C2"], step: 5, maxLength: 20, mask: "99-99",
            url: "https://example.com", routes: { Yes: "s" },
          },
          logic: { conditions: orGroup, actions: ["require", "enable"] },
        },
      ],
    }));
    const read = readForm(doc);
    expect(read.variables).toEqual([{ id: "v_1", name: "Total", expression: "1 + 1" }]);
    expect(read.questions[1].afterSection).toBe("submit");
    expect(read.questions[1].width).toBe("half");
    expect(read.questions[2].config).toMatchObject({ rows: ["R1"], columns: ["C1", "C2"], step: 5, maxLength: 20, mask: "99-99" });
    expect(read.questions[2].config.url).toBe("https://example.com");
    expect(read.questions[2].config.routes).toEqual({ Yes: "s" });
    expect(read.questions[2]).not.toHaveProperty("routes");
    expect(read.questions[2].logic).toEqual({ conditions: orGroup, actions: ["require", "enable"] });
    doc.destroy();
  });

  it("merges two people changing different keys of one question", () => {
    const first = new Y.Doc();
    seedForm(first, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "s", type: "section", label: "Page" },
      { id: "m", type: "choice", label: "M", config: { options: ["Yes", "No"], rows: ["R"], columns: ["C"] } },
    ] }));
    const second = new Y.Doc();
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first));
    patchFormQuestion(first, "m", { config: { rows: ["R", "R2"] }, width: "half" });
    patchFormQuestion(second, "m", { config: { columns: ["C", "C2"], routes: { Yes: "s" } } });
    Y.applyUpdate(first, Y.encodeStateAsUpdate(second));
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first));
    const read = readForm(first).questions[1];
    expect(read.config.rows).toEqual(["R", "R2"]);
    expect(read.config.columns).toEqual(["C", "C2"]);
    expect(read.width).toBe("half");
    expect(read.config.routes).toEqual({ Yes: "s" });
    expect(readForm(second)).toEqual(readForm(first));
    first.destroy();
    second.destroy();
  });

  it("patches logic, extras and form fields, and clears them with null", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [{ id: "a", type: "short_text", label: "A", config: {} }] }));
    const logic = { conditions: group([]), actions: ["hide"] };
    patchFormQuestion(doc, "a", { logic, afterSection: "submit", config: { step: 2 } });
    setFormField(doc, "custom", [{ id: "v", name: "N" }]);
    setFormField(doc, "variables", [{ id: "ignored", expression: "1" }]);
    let read = readForm(doc);
    expect(read.questions[0].logic).toEqual(logic);
    expect(read.questions[0].afterSection).toBe("submit");
    expect(read.questions[0].config.step).toBe(2);
    expect(read.custom).toHaveLength(1);
    expect(read.variables).toEqual([]);
    patchFormQuestion(doc, "a", { logic: null, afterSection: null, config: { step: null } });
    setFormField(doc, "custom", null);
    read = readForm(doc);
    expect(read.questions[0]).not.toHaveProperty("logic");
    expect(read.questions[0]).not.toHaveProperty("afterSection");
    expect(read.questions[0].config).not.toHaveProperty("step");
    expect(read).not.toHaveProperty("custom");
    doc.destroy();
  });

  it("stores a rule as a JSON string of its conditions and a list of actions", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 4, title: "T", questions: [
      { id: "a", type: "yes_no", label: "A", config: {} },
      { id: "b", type: "short_text", label: "B", config: {} },
    ] }));
    const rule = { conditions: group([cond("a", "equals", "yes")]), actions: ["show", "require"] };
    patchFormQuestion(doc, "b", { logic: rule });
    const map = logicMapAt(doc, 1);
    expect(map).toBeInstanceOf(Y.Map);
    expect(typeof map.get("conditions")).toBe("string");
    expect(JSON.parse(map.get("conditions"))).toEqual(rule.conditions);
    expect(map.get("actions")).toBeInstanceOf(Y.Array);
    expect(map.get("actions").toArray()).toEqual(["show", "require"]);
    expect(readForm(doc).questions[1].logic).toEqual(rule);
    doc.destroy();
  });

  it("merges two people toggling different actions on one rule", () => {
    const first = new Y.Doc();
    seedForm(first, JSON.stringify({ version: 4, title: "T", questions: [
      { id: "a", type: "yes_no", label: "A", config: {} },
      { id: "b", type: "short_text", label: "B", config: {} },
    ] }));
    patchFormQuestion(first, "b", { logic: { conditions: group([cond("a")]), actions: ["hide", "enable"] } });
    const second = new Y.Doc();
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first));
    // Each person edits the action list directly, as the rule editor does.
    first.transact(() => logicMapAt(first, 1).get("actions").push(["require"]));
    second.transact(() => logicMapAt(second, 1).get("actions").delete(0, 1));
    Y.applyUpdate(first, Y.encodeStateAsUpdate(second));
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first));
    expect(readForm(first).questions[1].logic.actions).toEqual(["enable", "require"]);
    expect(readForm(second)).toEqual(readForm(first));
    first.destroy();
    second.destroy();
  });

  it("last writer wins on the whole conditions text of one rule", () => {
    const first = new Y.Doc();
    seedForm(first, JSON.stringify({ version: 4, title: "T", questions: [
      { id: "a", type: "yes_no", label: "A", config: {} },
      { id: "b", type: "yes_no", label: "B", config: {} },
      { id: "c", type: "short_text", label: "C", config: {}, logic: { conditions: group([cond("a")]), actions: ["show"] } },
    ] }));
    const second = new Y.Doc();
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first));
    patchFormQuestion(first, "c", { logic: { conditions: group([cond("a", "equals", "yes")]), actions: ["show"] } });
    patchFormQuestion(second, "c", { logic: { conditions: group([cond("b", "equals", "no")]), actions: ["hide"] } });
    Y.applyUpdate(first, Y.encodeStateAsUpdate(second));
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first));
    const read = readForm(first).questions[2].logic;
    // The whole rule comes from one writer, never a mix of the two.
    expect([
      { conditions: group([cond("a", "equals", "yes")]), actions: ["show"] },
      { conditions: group([cond("b", "equals", "no")]), actions: ["hide"] },
    ]).toContainEqual(read);
    expect(readForm(second)).toEqual(readForm(first));
    first.destroy();
    second.destroy();
  });

  it("omits a rule whose stored conditions are not valid JSON", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 4, title: "T", questions: [
      { id: "a", type: "yes_no", label: "A", config: {} },
      { id: "b", type: "short_text", label: "B", config: {}, logic: { conditions: group([cond("a")]), actions: ["hide"] } },
    ] }));
    logicMapAt(doc, 1).set("conditions", "{not json");
    expect(readForm(doc).questions[1]).not.toHaveProperty("logic");
    doc.destroy();
  });

  it("clears a rule with null and rebuilds it from a new object", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 4, title: "T", questions: [
      { id: "a", type: "yes_no", label: "A", config: {} },
      { id: "b", type: "short_text", label: "B", config: {}, logic: { conditions: group([cond("a")]), actions: ["hide"] } },
    ] }));
    patchFormQuestion(doc, "b", { logic: { conditions: group([cond("a", "equals", "yes")]), actions: ["show"] } });
    expect(readForm(doc).questions[1].logic.actions).toEqual(["show"]);
    expect(JSON.parse(logicMapAt(doc, 1).get("conditions"))).toEqual(group([cond("a", "equals", "yes")]));
    patchFormQuestion(doc, "b", { logic: null });
    expect(readForm(doc).questions[1]).not.toHaveProperty("logic");
    expect(formMap(doc).get("questions").get(1).has("logic")).toBe(false);
    doc.destroy();
  });

  it("keeps variables as a shared list so edits to different ones merge", () => {
    const first = new Y.Doc();
    seedForm(first, JSON.stringify({ version: 3, title: "T", variables: [
      { id: "v_a", name: "A", expression: "1" },
      { id: "v_b", name: "B", expression: "2" },
    ], questions: [] }));
    const second = new Y.Doc();
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first));

    patchFormVariable(first, "v_a", { expression: "10" });
    patchFormVariable(second, "v_b", { name: "Bee" });
    addFormVariable(second, { id: "v_c", name: "C", expression: "3" });
    Y.applyUpdate(first, Y.encodeStateAsUpdate(second));
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first));

    const expected = [
      { id: "v_a", name: "A", expression: "10" },
      { id: "v_b", name: "Bee", expression: "2" },
      { id: "v_c", name: "C", expression: "3" },
    ];
    expect(readForm(first).variables).toEqual(expected);
    expect(readForm(second).variables).toEqual(expected);
    first.destroy();
    second.destroy();
  });

  it("adds a variable once, removes it and round-trips through the file", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 3, title: "T", questions: [] }));
    expect(readForm(doc).variables).toEqual([]);
    addFormVariable(doc, { id: "v_a", name: "Total", expression: "1" });
    addFormVariable(doc, { id: "v_a", name: "Again", expression: "2" });
    expect(readForm(doc).variables).toEqual([{ id: "v_a", name: "Total", expression: "1" }]);
    expect(JSON.parse(serializeForm(doc)).variables).toEqual([{ id: "v_a", name: "Total", expression: "1" }]);
    expect(removeFormVariable(doc, "v_a")).toEqual({ id: "v_a", name: "Total", expression: "1" });
    expect(removeFormVariable(doc, "v_a")).toBeNull();
    expect(readForm(doc).variables).toEqual([]);
    doc.destroy();
  });

  it("starts a blank form with no variables at version 4", () => {
    const blank = blankFormDocument("Hi");
    expect(blank.version).toBe(4);
    expect(blank.variables).toEqual([]);
    const doc = new Y.Doc();
    seedForm(doc, serializeFormDocument(blank));
    expect(readForm(doc).variables).toEqual([]);
    doc.destroy();
  });

  it("mints variable ids as v_ plus six hex digits", () => {
    const seen = new Set();
    for (let i = 0; i < 50; i += 1) {
      const id = newVariableId();
      expect(id).toMatch(/^v_[0-9a-f]{6}$/);
      seen.add(id);
    }
    expect(seen.size).toBeGreaterThan(40);
  });

  it("keeps only well-formed variables when a file is parsed", () => {
    const parsed = parseFormDocument(JSON.stringify({ version: 4, variables: [
      { id: "v_good01", name: "Good", expression: "1" },
      { id: "q_wrong1", name: "Question id", expression: "2" },
      { id: "v_noname", expression: "3" },
      { id: "v_badexp", name: "Bad", expression: 4 },
      { id: "v_good01", name: "Repeat", expression: "5" },
      "not an object",
      null,
    ] }));
    expect(parsed.ok).toBe(true);
    expect(parsed.doc.variables).toEqual([{ id: "v_good01", name: "Good", expression: "1" }]);
  });

  it("writes variables as a Y.Array of Y.Map with Y.Text fields, and reads them back", () => {
    const doc = new Y.Doc();
    seedForm(doc, serializeFormDocument({
      ...blankFormDocument("T"),
      variables: [{ id: "v_a1b2c3", name: "Total", expression: "{q_1} * 2" }],
    }));
    const list = formMap(doc).get("variables");
    expect(list).toBeInstanceOf(Y.Array);
    expect(list.get(0)).toBeInstanceOf(Y.Map);
    expect(list.get(0).get("id")).toBe("v_a1b2c3");
    expect(list.get(0).get("name")).toBeInstanceOf(Y.Text);
    expect(list.get(0).get("expression")).toBeInstanceOf(Y.Text);
    const read = readForm(doc);
    expect(read.variables).toEqual([{ id: "v_a1b2c3", name: "Total", expression: "{q_1} * 2" }]);
    expect(JSON.parse(serializeForm(doc)).variables).toEqual(read.variables);
    doc.destroy();
  });

  it("ignores a variable id that does not start with v_", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 4, title: "T", questions: [] }));
    addFormVariable(doc, { id: "q_nope", name: "Nope", expression: "1" });
    expect(readForm(doc).variables).toEqual([]);
    doc.destroy();
  });

  it("merges two people typing into one variable's formula", () => {
    const one = new Y.Doc();
    const two = new Y.Doc();
    seedForm(one, JSON.stringify({ version: 4, title: "T", variables: [
      { id: "v_a", name: "Total", expression: "1 + 2" },
    ], questions: [] }));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    // One person types at the end, the other at the start; both edits survive.
    patchFormVariable(one, "v_a", { expression: "1 + 2 + 3" });
    patchFormVariable(two, "v_a", { expression: "10 + 2" });
    Y.applyUpdate(one, Y.encodeStateAsUpdate(two));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    expect(readForm(one).variables).toEqual([{ id: "v_a", name: "Total", expression: "10 + 2 + 3" }]);
    expect(readForm(two)).toEqual(readForm(one));
    expect(serializeForm(two)).toBe(serializeForm(one));
    one.destroy();
    two.destroy();
  });

  it("merges a rename with another person's add and remove of other variables", () => {
    const one = new Y.Doc();
    const two = new Y.Doc();
    seedForm(one, JSON.stringify({ version: 4, title: "T", variables: [
      { id: "v_a", name: "A", expression: "1" },
      { id: "v_b", name: "B", expression: "2" },
    ], questions: [] }));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    patchFormVariable(two, "v_a", { name: "Sum" });
    removeFormVariable(one, "v_b");
    addFormVariable(one, { id: "v_c", name: "C", expression: "3" });
    Y.applyUpdate(one, Y.encodeStateAsUpdate(two));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    const expected = [
      { id: "v_a", name: "Sum", expression: "1" },
      { id: "v_c", name: "C", expression: "3" },
    ];
    expect(readForm(one).variables).toEqual(expected);
    expect(readForm(two)).toEqual(readForm(one));
    one.destroy();
    two.destroy();
  });

  it("drops routes and sections that point at a removed section", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({
      version: 2,
      title: "T",
      questions: [
        { id: "q", type: "choice", label: "Q", config: { options: ["Yes", "No"], routes: { Yes: "s2", No: "submit" } } },
        { id: "s1", type: "section", label: "One", afterSection: "s2" },
        { id: "s2", type: "section", label: "Two" },
      ],
    }));
    removeFormQuestion(doc, "s2");
    const read = readForm(doc);
    expect(read.questions[0].config.routes).toEqual({ No: "submit" });
    expect(read.questions[1]).not.toHaveProperty("afterSection");
    doc.destroy();
  });

  it("round-trips width and afterSection, and stores neither at its default", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [] }));
    addFormQuestion(doc, { v: 1, id: "s1", type: "section", label: "One", width: "half", afterSection: "submit", config: {} });
    addFormQuestion(doc, { v: 1, id: "a", type: "short_text", label: "A", width: "full", afterSection: "continue", config: {} });
    const stored = formMap(doc).get("questions");
    expect(stored.get(0).get("width")).toBe("half");
    expect(stored.get(0).get("afterSection")).toBe("submit");
    expect(stored.get(1).has("width")).toBe(false);
    expect(stored.get(1).has("afterSection")).toBe(false);
    const read = readForm(doc);
    expect(read.questions[0]).toMatchObject({ width: "half", afterSection: "submit" });
    expect(read.questions[1]).not.toHaveProperty("width");
    expect(read.questions[1]).not.toHaveProperty("afterSection");
    patchFormQuestion(doc, "a", { width: "half", afterSection: "s1" });
    expect(readForm(doc).questions[1]).toMatchObject({ width: "half", afterSection: "s1" });
    patchFormQuestion(doc, "a", { width: "full", afterSection: "continue" });
    expect(readForm(doc).questions[1]).not.toHaveProperty("width");
    expect(readForm(doc).questions[1]).not.toHaveProperty("afterSection");
    doc.destroy();
  });

  it("round-trips a video url and clears it with null", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "v", type: "video", label: "Watch", config: { url: "https://example.com/a.mp4" } },
    ] }));
    expect(readForm(doc).questions[0].config.url).toBe("https://example.com/a.mp4");
    patchFormQuestion(doc, "v", { config: { url: "https://example.com/b.mp4" } });
    expect(readForm(doc).questions[0].config.url).toBe("https://example.com/b.mp4");
    patchFormQuestion(doc, "v", { config: { url: null } });
    expect(readForm(doc).questions[0].config).not.toHaveProperty("url");
    doc.destroy();
  });

  it("stores routes as a Y.Map from option label to target and round-trips them", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "s1", type: "section", label: "One" },
      { id: "s2", type: "section", label: "Two" },
      { id: "q", type: "choice", label: "Q", config: { options: ["Yes", "No", "Maybe"] } },
    ] }));
    setFormRoute(doc, "q", "Yes", "s2");
    setFormRoute(doc, "q", "No", "submit");
    const routes = formMap(doc).get("questions").get(2).get("config").get("routes");
    expect(routes).toBeInstanceOf(Y.Map);
    expect(routes.get("Yes")).toBe("s2");
    expect(readForm(doc).questions[2].config.routes).toEqual({ Yes: "s2", No: "submit" });
    setFormRoute(doc, "q", "Yes", null);
    expect(readForm(doc).questions[2].config.routes).toEqual({ No: "submit" });
    setFormRoute(doc, "q", "No", null);
    expect(readForm(doc).questions[2].config).not.toHaveProperty("routes");
    expect(formMap(doc).get("questions").get(2).get("config").has("routes")).toBe(false);
    doc.destroy();
  });

  it("ignores setFormRoute targets that are not a section or submit, and labels that are not options", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "s1", type: "section", label: "One" },
      { id: "q", type: "choice", label: "Q", config: { options: ["Yes"] } },
    ] }));
    setFormRoute(doc, "q", "Yes", "missing");
    setFormRoute(doc, "q", "Yes", "continue");
    setFormRoute(doc, "q", "Yes", "q");
    setFormRoute(doc, "q", "Nope", "s1");
    expect(readForm(doc).questions[1].config).not.toHaveProperty("routes");
    setFormRoute(doc, "q", "Yes", "s1");
    expect(readForm(doc).questions[1].config.routes).toEqual({ Yes: "s1" });
    doc.destroy();
  });

  it("sets and replaces the whole route map through patchFormQuestion, and clears it with null", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "s1", type: "section", label: "One" },
      { id: "s2", type: "section", label: "Two" },
      { id: "q", type: "choice", label: "Q", config: { options: ["Yes", "No"], routes: { Yes: "s1" } } },
    ] }));
    patchFormQuestion(doc, "q", { config: { routes: { No: "s2" } } });
    expect(readForm(doc).questions[2].config.routes).toEqual({ No: "s2" });
    patchFormQuestion(doc, "q", { config: { routes: null } });
    expect(readForm(doc).questions[2].config).not.toHaveProperty("routes");
    doc.destroy();
  });

  it("keeps items on a removed section and merges them into the page before it", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "a", type: "short_text", label: "A" },
      { id: "s1", type: "section", label: "One" },
      { id: "b", type: "short_text", label: "B" },
      { id: "s2", type: "section", label: "Two", afterSection: "submit" },
    ] }));
    removeFormQuestion(doc, "s1");
    const read = readForm(doc);
    expect(read.questions.map((q) => q.id)).toEqual(["a", "b", "s2"]);
    doc.destroy();
  });

  it("prunes routes and afterSection when their section is removed, and keeps the rest", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "s1", type: "section", label: "One" },
      { id: "s2", type: "section", label: "Two" },
      { id: "q", type: "choice", label: "Q", config: { options: ["Yes", "No"], routes: { Yes: "s1", No: "s2" } } },
      { id: "t", type: "section", label: "Three", afterSection: "s2" },
      { id: "u", type: "section", label: "Four", afterSection: "s1" },
    ] }));
    removeFormQuestion(doc, "s1");
    const read = readForm(doc);
    expect(read.questions.find((q) => q.id === "q").config.routes).toEqual({ No: "s2" });
    expect(read.questions.find((q) => q.id === "u")).not.toHaveProperty("afterSection");
    expect(read.questions.find((q) => q.id === "t").afterSection).toBe("s2");
    doc.destroy();
  });

  it("allows a backward jump and keeps it across unrelated edits", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "s1", type: "section", label: "One" },
      { id: "s2", type: "section", label: "Two", afterSection: "s1" },
    ] }));
    addFormQuestion(doc, { v: 1, id: "x", type: "short_text", label: "X", config: {} });
    moveFormQuestion(doc, 2, 0);
    expect(readForm(doc).questions.find((q) => q.id === "s2").afterSection).toBe("s1");
    doc.destroy();
  });

  it("prunes a route whose option is removed, and keeps the rest", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "s1", type: "section", label: "One" },
      { id: "q", type: "choice", label: "Q", config: { options: ["Yes", "No"], routes: { Yes: "s1", No: "submit" } } },
    ] }));
    const yes = readForm(doc, { withIds: true }).questions[1].config.optionIds[0];
    removeFormOption(doc, "q", yes);
    expect(readForm(doc).questions[1].config.routes).toEqual({ No: "submit" });
    doc.destroy();
  });

  it("moves a route to the new label when an option is renamed", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "s1", type: "section", label: "One" },
      { id: "q", type: "choice", label: "Q", config: { options: ["Yes", "No"], routes: { Yes: "s1" } } },
    ] }));
    const yes = readForm(doc, { withIds: true }).questions[1].config.optionIds[0];
    setFormOptionLabel(doc, "q", yes, "Yes, please");
    expect(readForm(doc).questions[1].config.options).toEqual(["Yes, please", "No"]);
    expect(readForm(doc).questions[1].config.routes).toEqual({ "Yes, please": "s1" });
    doc.destroy();
  });

  it("keeps a route through an undo of its question's removal", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "s1", type: "section", label: "One" },
      { id: "q", type: "choice", label: "Q", width: "half", config: { options: ["Yes"], routes: { Yes: "s1" }, url: "https://example.com" } },
    ] }));
    const removed = removeFormQuestion(doc, "q");
    addFormQuestion(doc, removed.question, removed.index);
    expect(readForm(doc).questions[1]).toMatchObject({
      width: "half",
      config: { options: ["Yes"], routes: { Yes: "s1" }, url: "https://example.com" },
    });
    doc.destroy();
  });

  it("round-trips the question and config scalars the builder adds", () => {
    const doc = new Y.Doc();
    const config = {
      placeholder: "Your name", mask: "99-99", minLabel: "Low", maxLabel: "High", maxLength: 20, step: 5,
      multiline: true, includeTime: true, noPast: true, noFuture: true, prefillToday: true, shuffle: true,
      maxFiles: 3, maxFileMb: 10, allowedFiles: "pdf", min: 0, max: 9, allowOther: true,
    };
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "q", type: "short_text", label: "Name", hideLabel: true, helpPosition: "above", prefill: "Type your name", config },
      { id: "p", type: "short_text", label: "Plain", helpPosition: "below", config: { allowedFiles: "both", shuffle: false, maxLength: 0 } },
    ] }));
    const read = readForm(doc).questions;
    expect(read[0]).toMatchObject({ hideLabel: true, helpPosition: "above", prefill: "Type your name" });
    expect(read[0].config).toEqual(config);
    expect(read[1]).not.toHaveProperty("hideLabel");
    expect(read[1]).not.toHaveProperty("helpPosition");
    expect(read[1]).not.toHaveProperty("prefill");
    expect(read[1].config).toEqual({});
    // A stored question keeps its scalars when it is copied by a move.
    moveFormQuestion(doc, 0, 1);
    expect(readForm(doc).questions[1]).toMatchObject({ hideLabel: true, helpPosition: "above", prefill: "Type your name" });
    expect(readForm(doc).questions[1].config).toEqual(config);
    doc.destroy();
  });

  it("patches each new scalar, and clears it with null, empty or false", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [{ id: "a", type: "short_text", label: "A", config: {} }] }));
    patchFormQuestion(doc, "a", {
      hideLabel: true,
      helpPosition: "above",
      prefill: "Hi",
      config: /** @type {any} */ ({
        placeholder: "Name", mask: "99", minLabel: "Lo", maxLabel: "Hi", maxLength: 12, step: 0.5,
        multiline: true, includeTime: true, noPast: true, noFuture: true, prefillToday: true, shuffle: true,
        maxFiles: 2, maxFileMb: 5, allowedFiles: "images", min: 1,
      }),
    });
    let q = readForm(doc).questions[0];
    expect(q).toMatchObject({ hideLabel: true, helpPosition: "above", prefill: "Hi" });
    expect(q.config).toEqual({
      placeholder: "Name", mask: "99", minLabel: "Lo", maxLabel: "Hi", maxLength: 12, step: 0.5,
      multiline: true, includeTime: true, noPast: true, noFuture: true, prefillToday: true, shuffle: true,
      maxFiles: 2, maxFileMb: 5, allowedFiles: "images", min: 1,
    });
    patchFormQuestion(doc, "a", {
      hideLabel: false,
      helpPosition: "below",
      prefill: "",
      config: {
        placeholder: "", mask: null, minLabel: "", maxLabel: null, maxLength: 0, step: null,
        multiline: false, includeTime: false, noPast: false, noFuture: null, prefillToday: false,
        shuffle: false, maxFiles: null, maxFileMb: 0, allowedFiles: "both", min: null,
      },
    });
    q = readForm(doc).questions[0];
    expect(q).not.toHaveProperty("hideLabel");
    expect(q).not.toHaveProperty("helpPosition");
    expect(q).not.toHaveProperty("prefill");
    expect(q.config).toEqual({});
    expect(formMap(doc).get("questions").get(0).get("config").has("placeholder")).toBe(false);
    doc.destroy();
  });

  it("merges two people typing into one placeholder", () => {
    const one = new Y.Doc();
    const two = new Y.Doc();
    seedForm(one, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "a", type: "short_text", label: "A", config: { placeholder: "Name" } },
    ] }));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    patchFormQuestion(one, "a", { config: { placeholder: "Your name" } });
    patchFormQuestion(two, "a", { config: { placeholder: "Name here" } });
    Y.applyUpdate(one, Y.encodeStateAsUpdate(two));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    expect(readForm(one).questions[0].config.placeholder).toBe("Your name here");
    expect(readForm(two)).toEqual(readForm(one));
    one.destroy();
    two.destroy();
  });

  it("stores matrix rows and columns as Y.Array of Y.Map with a Y.Text label, and reads them back with ids", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "m", type: "matrix", label: "M", config: { rows: ["Food", "Travel"], columns: ["Yes", "No"] } },
    ] }));
    const config = formMap(doc).get("questions").get(0).get("config");
    expect(config.get("rows")).toBeInstanceOf(Y.Array);
    expect(config.get("columns")).toBeInstanceOf(Y.Array);
    expect(config.get("rows").get(0)).toBeInstanceOf(Y.Map);
    expect(config.get("rows").get(0).get("label")).toBeInstanceOf(Y.Text);
    expect(readForm(doc).questions[0].config).toEqual({ rows: ["Food", "Travel"], columns: ["Yes", "No"] });
    const withIds = readForm(doc, { withIds: true }).questions[0].config;
    expect(withIds.rowIds).toHaveLength(2);
    expect(new Set(withIds.rowIds).size).toBe(2);
    expect(withIds.columnIds).toHaveLength(2);
    expect(withIds.rowIds.every((id) => id.length > 0)).toBe(true);
    doc.destroy();
  });

  it("adds, renames and removes rows and columns by id, and leaves options alone", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "m", type: "matrix", label: "M", config: { rows: ["Food"], columns: ["Yes", "No"] } },
    ] }));
    const rowAdded = addFormOption(doc, "m", "Travel", "rows");
    expect(rowAdded).not.toBe("");
    let config = readForm(doc, { withIds: true }).questions[0].config;
    expect(config.rows).toEqual(["Food", "Travel"]);
    expect(config.rowIds[1]).toBe(rowAdded);
    setFormOptionLabel(doc, "m", config.rowIds[0], "Groceries", "rows");
    expect(readForm(doc).questions[0].config.rows).toEqual(["Groceries", "Travel"]);
    removeFormOption(doc, "m", config.columnIds[1], "columns");
    expect(readForm(doc).questions[0].config.columns).toEqual(["Yes"]);
    // Without a list key the helpers still work on options, as before.
    addFormOption(doc, "m", "Maybe");
    const after = readForm(doc).questions[0].config;
    expect(after.options).toEqual(["Maybe"]);
    expect(after.rows).toEqual(["Groceries", "Travel"]);
    expect(after.columns).toEqual(["Yes"]);
    doc.destroy();
  });

  it("removes a middle column and keeps the other columns in order with their ids", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "m", type: "matrix", label: "M", config: { rows: ["R"], columns: ["A", "B", "C"] } },
    ] }));
    const before = readForm(doc, { withIds: true }).questions[0].config;
    removeFormOption(doc, "m", before.columnIds[1], "columns");
    const after = readForm(doc, { withIds: true }).questions[0].config;
    expect(after.columns).toEqual(["A", "C"]);
    expect(after.columnIds).toEqual([before.columnIds[0], before.columnIds[2]]);
    doc.destroy();
  });

  it("reorders rows and columns through a patch, and each label keeps its id", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "m", type: "matrix", label: "M", config: { rows: ["A", "B", "C"], columns: ["X", "Y"] } },
    ] }));
    const idsByLabel = (labels, ids) => Object.fromEntries(labels.map((label, i) => [label, ids[i]]));
    const before = readForm(doc, { withIds: true }).questions[0].config;
    patchFormQuestion(doc, "m", { config: { rows: ["C", "A", "B"], columns: ["Y", "X"] } });
    const after = readForm(doc, { withIds: true }).questions[0].config;
    expect(after.rows).toEqual(["C", "A", "B"]);
    expect(after.columns).toEqual(["Y", "X"]);
    expect(idsByLabel(after.rows, after.rowIds)).toEqual(idsByLabel(before.rows, before.rowIds));
    expect(idsByLabel(after.columns, after.columnIds)).toEqual(idsByLabel(before.columns, before.columnIds));
    doc.destroy();
  });

  it("drops blank and repeated labels from a replaced list, and drops routes to labels that are gone", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "s", type: "section", label: "S" },
      { id: "q", type: "choice", label: "Q", config: { options: ["Yes", "No"], routes: { Yes: "s", No: "submit" } } },
    ] }));
    patchFormQuestion(doc, "q", { config: { options: ["Yes", " ", "Yes", "Maybe"] } });
    const config = readForm(doc).questions[1].config;
    expect(config.options).toEqual(["Yes", "Maybe"]);
    // "No" left the list, so its route went with it; "Yes" keeps its route.
    expect(config.routes).toEqual({ Yes: "s" });
    patchFormQuestion(doc, "q", { config: { options: [] } });
    expect(readForm(doc).questions[1].config.routes).toBeUndefined();
    // A value that is not a list changes nothing.
    patchFormQuestion(doc, "q", /** @type {any} */ ({ config: { options: "Yes" } }));
    expect(readForm(doc).questions[1].config.options).toEqual([]);
    doc.destroy();
  });

  it("clears rows or columns with a null patch and leaves the other list", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "m", type: "matrix", label: "M", config: { rows: ["A"], columns: ["X"] } },
    ] }));
    patchFormQuestion(doc, "m", { config: { columns: null } });
    expect(readForm(doc).questions[0].config).toEqual({ rows: ["A"] });
    doc.destroy();
  });

  it("keeps row and column ids when the matrix question is moved", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "s", type: "section", label: "Page" },
      { id: "m", type: "matrix", label: "M", config: { rows: ["A", "B"], columns: ["X"] } },
    ] }));
    const before = readForm(doc, { withIds: true }).questions[1].config;
    moveFormQuestion(doc, 1, 0);
    const after = readForm(doc, { withIds: true }).questions[0].config;
    expect(after.rowIds).toEqual(before.rowIds);
    expect(after.columnIds).toEqual(before.columnIds);
    expect(after.rows).toEqual(["A", "B"]);
    doc.destroy();
  });

  it("merges a row rename from each of two people when they rename different rows", () => {
    const one = new Y.Doc();
    const two = new Y.Doc();
    seedForm(one, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "m", type: "matrix", label: "M", config: { rows: ["Food", "Travel"], columns: ["Yes"] } },
    ] }));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    const rowIds = readForm(one, { withIds: true }).questions[0].config.rowIds;
    setFormOptionLabel(one, "m", rowIds[0], "Groceries", "rows");
    setFormOptionLabel(two, "m", rowIds[1], "Holidays", "rows");
    Y.applyUpdate(one, Y.encodeStateAsUpdate(two));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    expect(readForm(one).questions[0].config.rows).toEqual(["Groceries", "Holidays"]);
    expect(readForm(two)).toEqual(readForm(one));
    expect(serializeForm(two)).toBe(serializeForm(one));
    one.destroy();
    two.destroy();
  });

  it("converges when two people rename the same row at once", () => {
    const one = new Y.Doc();
    const two = new Y.Doc();
    seedForm(one, JSON.stringify({ version: 2, title: "T", questions: [
      { id: "m", type: "matrix", label: "M", config: { rows: ["Food"], columns: ["Yes"] } },
    ] }));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    const rowId = readForm(one, { withIds: true }).questions[0].config.rowIds[0];
    setFormOptionLabel(one, "m", rowId, "Alpha", "rows");
    setFormOptionLabel(two, "m", rowId, "Apple", "rows");
    Y.applyUpdate(one, Y.encodeStateAsUpdate(two));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    const rows = readForm(one).questions[0].config.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].startsWith("A")).toBe(true);
    expect(readForm(two)).toEqual(readForm(one));
    expect(serializeForm(two)).toBe(serializeForm(one));
    one.destroy();
    two.destroy();
  });

  it("round-trips a payment question's config, with the formula as text and the amount as whole smallest units", () => {
    const config = {
      amountMode: "formula",
      amountMinor: 1250,
      amountFormula: "{q_1} * 2 + {v_fee}",
      currency: "eur",
      publishableKey: "pk_test_51Example",
    };
    const raw = JSON.stringify({ version: 4, title: "T", questions: [
      { id: "q_1", type: "number", label: "Seats", config: {} },
      { id: "p", type: "payment", label: "Pay", config },
    ] });
    const doc = new Y.Doc();
    seedForm(doc, raw);
    const stored = formMap(doc).get("questions").get(1).get("config");
    expect(stored.get("amountMode")).toBe("formula");
    expect(stored.get("amountMinor")).toBe(1250);
    expect(stored.get("amountFormula")).toBeInstanceOf(Y.Text);
    expect(stored.get("currency")).toBe("eur");
    expect(stored.get("publishableKey")).toBe("pk_test_51Example");
    const read = readForm(doc).questions[1];
    expect(read.type).toBe("payment");
    expect(read.config).toEqual(config);
    expect(JSON.parse(serializeForm(doc)).questions[1].config).toEqual(config);
    doc.destroy();
  });

  it("stores a fixed amount mode as no key, and drops an amount that is not above zero", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 4, title: "T", questions: [
      { id: "p", type: "payment", label: "Pay", config: { amountMode: "fixed", amountMinor: 0, currency: "usd" } },
    ] }));
    const config = formMap(doc).get("questions").get(0).get("config");
    expect(config.has("amountMode")).toBe(false);
    expect(config.has("amountMinor")).toBe(false);
    expect(readForm(doc).questions[0].config).toEqual({ currency: "usd" });
    doc.destroy();
  });

  it("drops a fractional amountMinor and keeps a zero-decimal amount whole", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 4, title: "T", questions: [
      { id: "a", type: "payment", label: "Pay", config: { amountMinor: 12.5, currency: "usd" } },
      { id: "b", type: "payment", label: "Pay", config: { amountMinor: 500, currency: "jpy" } },
    ] }));
    const questions = formMap(doc).get("questions");
    expect(questions.get(0).get("config").has("amountMinor")).toBe(false);
    expect(questions.get(1).get("config").get("amountMinor")).toBe(500);
    expect(readForm(doc).questions[1].config).toEqual({ amountMinor: 500, currency: "jpy" });
    doc.destroy();
  });

  it("patches each payment config key, and clears it with null, empty or an invalid value", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({ version: 4, title: "T", questions: [
      { id: "p", type: "payment", label: "Pay", config: {} },
    ] }));
    patchFormQuestion(doc, "p", {
      config: /** @type {any} */ ({
        amountMode: "formula", amountMinor: 2500, amountFormula: "{q_1} * 5", currency: "gbp", publishableKey: "pk_test_abc",
      }),
    });
    let config = readForm(doc).questions[0].config;
    expect(config).toEqual({
      amountMode: "formula", amountMinor: 2500, amountFormula: "{q_1} * 5", currency: "gbp", publishableKey: "pk_test_abc",
    });
    patchFormQuestion(doc, "p", {
      config: /** @type {any} */ ({
        amountMode: "fixed", amountMinor: -3, amountFormula: "", currency: "", publishableKey: null,
      }),
    });
    expect(readForm(doc).questions[0].config).toEqual({});
    patchFormQuestion(doc, "p", {
      config: /** @type {any} */ ({ amountMode: "sometimes", amountMinor: 999 }),
    });
    config = readForm(doc).questions[0].config;
    expect(config).toEqual({ amountMinor: 999 });
    doc.destroy();
  });

  it("merges two people typing into one payment formula", () => {
    const one = new Y.Doc();
    const two = new Y.Doc();
    seedForm(one, JSON.stringify({ version: 4, title: "T", questions: [
      { id: "p", type: "payment", label: "Pay", config: { amountMode: "formula", amountFormula: "{q_1} * 2" } },
    ] }));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    patchFormQuestion(one, "p", { config: { amountFormula: "{q_1} * 2 + 1" } });
    patchFormQuestion(two, "p", { config: { amountFormula: "{q_2} * 2" } });
    Y.applyUpdate(one, Y.encodeStateAsUpdate(two));
    Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
    expect(readForm(one).questions[0].config.amountFormula).toBe("{q_2} * 2 + 1");
    expect(readForm(two)).toEqual(readForm(one));
    one.destroy();
    two.destroy();
  });

  describe("form behavior settings", () => {
    const custom = {
      submitText: "Send it",
      redirectUrl: "https://example.org/thanks",
      allowRefill: true,
      refillText: "Send another",
      prefillFromUrl: true,
      autoDeleteDays: 30,
      closedMessage: "Closed for now",
      fullMessage: "All spots are taken",
      autoSave: false,
    };

    it("round-trips every new setting from a file through the shared map", () => {
      const base = blankFormDocument("Hi");
      const raw = serializeFormDocument({ ...base, settings: { ...base.settings, ...custom } });
      const doc = new Y.Doc();
      seedForm(doc, raw);
      const read = readForm(doc).settings;
      for (const [key, value] of Object.entries(custom)) {
        expect(read[key], key).toEqual(value);
      }
      expect(read).toEqual(canonicalSettings({ ...base.settings, ...custom }));
      doc.destroy();
    });

    it("stores the new settings as plain primitives, not Y.Text", () => {
      const base = blankFormDocument("Hi");
      const doc = new Y.Doc();
      seedForm(doc, serializeFormDocument({ ...base, settings: { ...base.settings, ...custom } }));
      const settings = formMap(doc).get("settings");
      expect(settings.get("submitText")).toBe("Send it");
      expect(settings.get("redirectUrl")).toBe("https://example.org/thanks");
      expect(settings.get("allowRefill")).toBe(true);
      expect(settings.get("prefillFromUrl")).toBe(true);
      expect(settings.get("autoDeleteDays")).toBe(30);
      expect(settings.get("autoSave")).toBe(false);
      doc.destroy();
    });

    it("reads a blank form back with the same defaults the envelope writes", () => {
      const doc = new Y.Doc();
      seedForm(doc, serializeFormDocument(blankFormDocument("Hi")));
      expect(readForm(doc).settings).toEqual(blankFormDocument("Hi").settings);
      doc.destroy();
    });

    it("keeps autoDeleteDays 0 as 0 on write and on read", () => {
      const base = blankFormDocument("Hi");
      const doc = new Y.Doc();
      seedForm(doc, serializeFormDocument({ ...base, settings: { ...base.settings, autoDeleteDays: 0 } }));
      expect(formMap(doc).get("settings").get("autoDeleteDays")).toBe(0);
      expect(readForm(doc).settings.autoDeleteDays).toBe(0);
      doc.destroy();
    });

    it("cleans a bad redirect and day count on write", () => {
      const base = blankFormDocument("Hi");
      const doc = new Y.Doc();
      seedForm(doc, serializeFormDocument({
        ...base,
        settings: { ...base.settings, redirectUrl: "javascript:alert(1)", autoDeleteDays: 7.9 },
      }));
      const read = readForm(doc).settings;
      expect(read.redirectUrl).toBe("");
      expect(read.autoDeleteDays).toBe(7);
      doc.destroy();
    });

    it("sets each new setting through setFormSetting", () => {
      const doc = new Y.Doc();
      seedForm(doc, serializeFormDocument(blankFormDocument("Hi")));
      for (const [key, value] of Object.entries(custom)) {
        setFormSetting(doc, key, value);
        expect(readForm(doc).settings[key], key).toEqual(value);
      }
      doc.destroy();
    });

    it("clears a text setting through setFormSetting with null, back to its default", () => {
      const doc = new Y.Doc();
      seedForm(doc, serializeFormDocument(blankFormDocument("Hi")));
      setFormSetting(doc, "submitText", "Send it");
      setFormSetting(doc, "submitText", null);
      expect(readForm(doc).settings.submitText).toBe("");
      doc.destroy();
    });

    it("keeps autoDeleteDays 0 through setFormSetting and caps it at ten years", () => {
      const doc = new Y.Doc();
      seedForm(doc, serializeFormDocument(blankFormDocument("Hi")));
      setFormSetting(doc, "autoDeleteDays", 0);
      expect(formMap(doc).get("settings").get("autoDeleteDays")).toBe(0);
      expect(readForm(doc).settings.autoDeleteDays).toBe(0);
      setFormSetting(doc, "autoDeleteDays", 99999);
      expect(readForm(doc).settings.autoDeleteDays).toBe(3650);
      doc.destroy();
    });

    it("cleans bad values written through setFormSetting", () => {
      const doc = new Y.Doc();
      seedForm(doc, serializeFormDocument(blankFormDocument("Hi")));
      setFormSetting(doc, "autoDeleteDays", "soon");
      expect(formMap(doc).get("settings").get("autoDeleteDays")).toBe(0);
      setFormSetting(doc, "autoDeleteDays", 7.9);
      expect(formMap(doc).get("settings").get("autoDeleteDays")).toBe(7);
      setFormSetting(doc, "redirectUrl", "javascript:alert(1)");
      expect(formMap(doc).get("settings").get("redirectUrl")).toBe("");
      setFormSetting(doc, "redirectUrl", "  https://example.org/a  ");
      expect(formMap(doc).get("settings").get("redirectUrl")).toBe("https://example.org/a");
      setFormSetting(doc, "allowRefill", "yes");
      expect(formMap(doc).get("settings").get("allowRefill")).toBe(false);
      doc.destroy();
    });

    it("still writes maxResponses as a whole number, with 0 for no limit", () => {
      const doc = new Y.Doc();
      seedForm(doc, serializeFormDocument(blankFormDocument("Hi")));
      setFormSetting(doc, "maxResponses", 5.7);
      expect(readForm(doc).settings.maxResponses).toBe(5);
      setFormSetting(doc, "maxResponses", 0);
      expect(formMap(doc).get("settings").get("maxResponses")).toBe(0);
      expect(readForm(doc).settings.maxResponses).toBe(null);
      doc.destroy();
    });

    it("converges when two people set different new settings at once", () => {
      const one = new Y.Doc();
      const two = new Y.Doc();
      seedForm(one, serializeFormDocument(blankFormDocument("Hi")));
      Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
      setFormSetting(one, "submitText", "Send");
      setFormSetting(one, "autoDeleteDays", 30);
      setFormSetting(two, "closedMessage", "Closed");
      setFormSetting(two, "autoSave", false);
      Y.applyUpdate(one, Y.encodeStateAsUpdate(two));
      Y.applyUpdate(two, Y.encodeStateAsUpdate(one));
      const read = readForm(one).settings;
      expect(read.submitText).toBe("Send");
      expect(read.autoDeleteDays).toBe(30);
      expect(read.closedMessage).toBe("Closed");
      expect(read.autoSave).toBe(false);
      expect(readForm(two)).toEqual(readForm(one));
      one.destroy();
      two.destroy();
    });
  });

  describe("collab adapter", () => {
    it("matches the exact seed and can clear the form", () => {
      const adapter = formCollabAdapter();
      const doc = new Y.Doc();
      const raw = serializeFormDocument(blankFormDocument("Hi"));
      adapter.seed(doc, raw);
      expect(adapter.matchesSeed(doc, raw)).toBe(true);
      setFormTitle(doc, "Changed");
      expect(adapter.matchesSeed(doc, raw)).toBe(false);
      adapter.clear(doc);
      expect(formIsEmpty(doc)).toBe(true);
      doc.destroy();
    });

    it("merges a seed by question id instead of replacing the list", () => {
      const doc = new Y.Doc();
      seedForm(doc, JSON.stringify({ questions: [
        { id: "a", type: "short_text", label: "A" },
      ] }));
      addFormQuestion(doc, { v: 1, id: "b", type: "short_text", label: "B" });
      seedForm(doc, JSON.stringify({ questions: [
        { id: "a", type: "short_text", label: "A from disk" },
        { id: "c", type: "short_text", label: "C" },
      ] }));
      const read = readForm(doc);
      expect(read.questions.map((question) => question.id)).toEqual(["a", "b", "c"]);
      expect(read.questions.find((question) => question.id === "a").label).toBe("A");
      doc.destroy();
    });

    it("does not seed beside peers", () => {
      expect(formCollabAdapter().seedBesidePeers).toBe(false);
    });
  });
});

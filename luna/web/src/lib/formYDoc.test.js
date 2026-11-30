import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { CollabDocSync } from "../components/files/collabDocSync.js";
import {
  blankFormDocument,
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
  repairQuestionIds,
  seedForm,
  seedFormSnapshot,
  serializeForm,
  setFormField,
  setFormOptionLabel,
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
          config: { rows: ["R1"], columns: ["C1", "C2"], step: 5, maxLength: 20, mask: "99-99", url: "https://example.com" },
          routes: { Yes: "s" },
          logic: { conditions: orGroup, actions: ["require", "enable"] },
        },
      ],
    }));
    const read = readForm(doc);
    expect(read.variables).toEqual([{ id: "v_1", name: "Total", expression: "1 + 1" }]);
    expect(read.questions[1].afterSection).toBe("submit");
    expect(read.questions[1].width).toBe("half");
    expect(read.questions[2].config).toMatchObject({ rows: ["R1"], columns: ["C1", "C2"], step: 5, maxLength: 20, mask: "99-99" });
    expect(read.questions[2].routes).toEqual({ Yes: "s" });
    expect(read.questions[2].logic).toEqual({ conditions: orGroup, actions: ["require", "enable"] });
    doc.destroy();
  });

  it("merges two people changing different keys of one question", () => {
    const first = new Y.Doc();
    seedForm(first, JSON.stringify({ version: 2, title: "T", questions: [{ id: "m", type: "matrix", label: "M", config: { rows: ["R"], columns: ["C"] } }] }));
    const second = new Y.Doc();
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first));
    patchFormQuestion(first, "m", { config: { rows: ["R", "R2"] }, width: "half" });
    patchFormQuestion(second, "m", { config: { columns: ["C", "C2"] }, routes: { Yes: "s" } });
    Y.applyUpdate(first, Y.encodeStateAsUpdate(second));
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first));
    const read = readForm(first).questions[0];
    expect(read.config.rows).toEqual(["R", "R2"]);
    expect(read.config.columns).toEqual(["C", "C2"]);
    expect(read.width).toBe("half");
    expect(read.routes).toEqual({ Yes: "s" });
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

  it("drops routes and sections that point at a removed section", () => {
    const doc = new Y.Doc();
    seedForm(doc, JSON.stringify({
      version: 2,
      title: "T",
      questions: [
        { id: "q", type: "choice", label: "Q", config: { options: ["Yes", "No"] }, routes: { Yes: "s2", No: "submit" } },
        { id: "s1", type: "section", label: "One", afterSection: "s2" },
        { id: "s2", type: "section", label: "Two" },
      ],
    }));
    removeFormQuestion(doc, "s2");
    const read = readForm(doc);
    expect(read.questions[0].routes).toEqual({ No: "submit" });
    expect(read.questions[1]).not.toHaveProperty("afterSection");
    doc.destroy();
  });
});

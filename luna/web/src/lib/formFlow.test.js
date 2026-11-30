import { describe, expect, it } from "vitest";

import { evaluateGroup, pruneGroup, resolveLogic } from "./formConditions.js";
import { computeFlow, isLayoutType } from "./formFlow.js";
import vectors from "./formFlow.vectors.json";

/** @returns {any} */
const eq = (questionId, value) => ({ type: "condition", questionId, op: "equals", value });
/** @returns {any} */
const group = (operator, ...children) => ({ type: "group", operator, children });

describe("evaluateGroup", () => {
  it("joins children with and or or", () => {
    const answers = { a: "yes", b: "no" };
    expect(evaluateGroup(group("and", eq("a", "yes"), eq("b", "no")), answers)).toBe(true);
    expect(evaluateGroup(group("and", eq("a", "yes"), eq("b", "yes")), answers)).toBe(false);
    expect(evaluateGroup(group("or", eq("a", "no"), eq("b", "no")), answers)).toBe(true);
  });

  it("handles nested groups and treats an empty group as true", () => {
    const answers = { a: "yes", b: "no" };
    expect(evaluateGroup(group("and", group("or", eq("a", "no"), eq("b", "no")), eq("a", "yes")), answers)).toBe(true);
    expect(evaluateGroup(group("and"), answers)).toBe(true);
  });

  it("compares against another answer", () => {
    /** @type {any} */
    const node = { type: "condition", questionId: "a", op: "equals", valueQuestionId: "b" };
    expect(evaluateGroup(node, { a: "x", b: "x" })).toBe(true);
    expect(evaluateGroup(node, { a: "x", b: "y" })).toBe(false);
  });
});

describe("pruneGroup", () => {
  it("drops conditions on missing questions and empty groups", () => {
    const tree = group("and", eq("gone", "x"), group("or", eq("gone", "y")), eq("kept", "z"));
    expect(pruneGroup(tree, (id) => id === "kept")).toEqual(group("and", eq("kept", "z")));
    expect(pruneGroup(group("and", eq("gone", "x")), () => false)).toBeNull();
  });
});

describe("resolveLogic", () => {
  /** @returns {any} */
  const logic = (actions, cond = group("and", eq("a", "yes"))) => ({ conditions: cond, actions });

  it("shows only when matched with a show action", () => {
    expect(resolveLogic({ logic: logic(["show"]) }, { a: "yes" }).visible).toBe(true);
    expect(resolveLogic({ logic: logic(["show"]) }, { a: "no" }).visible).toBe(false);
  });

  it("hides, requires and disables when matched", () => {
    expect(resolveLogic({ logic: logic(["hide"]) }, { a: "yes" }).visible).toBe(false);
    expect(resolveLogic({ logic: logic(["require"]) }, { a: "yes" }).required).toBe(true);
    expect(resolveLogic({ required: true, logic: logic(["optional"]) }, { a: "yes" }).required).toBe(false);
    expect(resolveLogic({ logic: logic(["disable"]) }, { a: "yes" }).enabled).toBe(false);
    expect(resolveLogic({ logic: logic(["enable"]) }, { a: "no" }).enabled).toBe(false);
  });

  it("leaves a question without logic alone", () => {
    expect(resolveLogic({ required: true }, {})).toEqual({ visible: true, required: true, enabled: true });
  });
});

describe("computeFlow", () => {
  const questions = [
    { id: "q1", type: "choice", config: { routes: { Skip: "s3" } } },
    { id: "s2", type: "section" },
    { id: "q2", type: "short_text", required: true },
    { id: "s3", type: "section", afterSection: "submit" },
    { id: "q3", type: "short_text", required: true },
    { id: "s4", type: "section" },
    { id: "q4", type: "short_text", required: true },
  ];

  it("walks pages in order and stops at submit", () => {
    const flow = computeFlow(questions, { q1: "Go" });
    expect(flow.get("q2").visible).toBe(true);
    expect(flow.get("q3").visible).toBe(true);
    expect(flow.get("q4")).toEqual({ visible: false, required: false, enabled: false });
  });

  it("jumps by a route and skips the pages between", () => {
    const flow = computeFlow(questions, { q1: "Skip" });
    expect(flow.get("q2").visible).toBe(false);
    expect(flow.get("q2").required).toBe(false);
    expect(flow.get("q3").visible).toBe(true);
  });

  it("passes over a hidden section", () => {
    const withHidden = questions.map((q) =>
      q.id === "s2"
        ? { ...q, logic: { conditions: { type: "group", operator: "and", items: [eq("q1", "Never")] }, actions: ["show"] } }
        : q,
    );
    const flow = computeFlow(withHidden, { q1: "Go" });
    expect(flow.get("q2").visible).toBe(false);
    expect(flow.get("q3").visible).toBe(true);
  });

  it("does not loop when sections route back", () => {
    const loop = [
      { id: "s1", type: "section", afterSection: "s2" },
      { id: "a", type: "short_text" },
      { id: "s2", type: "section", afterSection: "s1" },
      { id: "b", type: "short_text" },
    ];
    const flow = computeFlow(loop, {});
    expect(flow.get("a").visible).toBe(true);
    expect(flow.get("b").visible).toBe(true);
  });

  it("never requires a layout block", () => {
    expect(isLayoutType("heading")).toBe(true);
    expect(isLayoutType("short_text")).toBe(false);
    const flow = computeFlow([{ id: "h", type: "heading", required: true }], {});
    expect(flow.get("h").required).toBe(false);
  });
});

describe("computeFlow shared vectors", () => {
  for (const { name, questions, answers, variables, expect: want } of /** @type {any[]} */ (vectors)) {
    it(name, () => {
      const flow = computeFlow(questions, answers, undefined, variables ?? []);
      for (const [id, [visible, required, enabled]] of Object.entries(want)) {
        expect(flow.get(id), id).toEqual({ visible, required, enabled });
      }
    });
  }

  it("lets a rule read a variable", () => {
    const questions = [
      { id: "q_a", type: "number" },
      {
        id: "q_b",
        type: "short_text",
        logic: {
          conditions: {
            type: "group",
            operator: "and",
            items: [{ type: "condition", questionId: "v_double", op: "greater_than", value: 5 }],
          },
          actions: ["show"],
        },
      },
    ];
    const variables = [{ id: "v_double", name: "Double", expression: "{q_a} * 2" }];
    expect(computeFlow(questions, { q_a: 9 }, undefined, variables).get("q_b")?.visible).toBe(true);
    expect(computeFlow(questions, { q_a: 1 }, undefined, variables).get("q_b")?.visible).toBe(false);
  });
});

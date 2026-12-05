import { describe, expect, it } from "vitest";
import {
  ACTIONS,
  buildItemStates,
  emptyLogic,
  evaluateGroup,
  itemStates,
  newCondition,
  newGroup,
  sanitizeLogic,
  visibleItems,
} from "./formLogic.js";

const NOW = new Date(2026, 10, 29);

/** Shorthand builders. */
const text = (id, extra = {}) => ({ id, type: "short_text", ...extra });
const section = (id, extra = {}) => ({ id, type: "section", ...extra });
const cond = (questionId, op, value, extra = {}) => ({
  type: "condition",
  questionId,
  op,
  ...(value === undefined ? {} : { value }),
  ...extra,
});
const group = (operator, items) => ({ type: "group", operator, items });
const rule = (conditions, actions) => ({ conditions, actions });

/** Shortcut: the state of one item id. */
const stateOf = (items, answers, id) => itemStates(items, answers, NOW).get(id);

describe("ACTIONS", () => {
  it("gives every action its plain label", () => {
    expect(ACTIONS).toEqual({
      show: "Show",
      hide: "Hide",
      require: "Make required",
      optional: "Make optional",
      enable: "Enable",
      disable: "Disable",
    });
  });
});

describe("builders", () => {
  it("newGroup is an empty AND group", () => {
    expect(newGroup()).toEqual({ type: "group", operator: "and", items: [] });
  });

  it("newCondition starts as is not empty on the given question", () => {
    expect(newCondition("q1")).toEqual({ type: "condition", questionId: "q1", op: "is_not_empty" });
  });

  it("newCondition with no question gives an empty id", () => {
    expect(newCondition().questionId).toBe("");
  });

  it("emptyLogic is an empty AND group with the Show action", () => {
    expect(emptyLogic()).toEqual({
      conditions: { type: "group", operator: "and", items: [] },
      actions: ["show"],
    });
  });

  it("emptyLogic returns a fresh object each time", () => {
    const a = emptyLogic();
    const b = emptyLogic();
    expect(a).not.toBe(b);
    expect(a.conditions).not.toBe(b.conditions);
  });
});

describe("base state", () => {
  it("an item without logic is visible, enabled and takes its own required flag", () => {
    const items = [text("a", { required: true }), text("b")];
    expect(stateOf(items, {}, "a")).toEqual({ visible: true, required: true, enabled: true });
    expect(stateOf(items, {}, "b")).toEqual({ visible: true, required: false, enabled: true });
  });

  it("an item with required set to a non-true value is not required", () => {
    const items = [text("a", { required: "yes" })];
    expect(stateOf(items, {}, "a").required).toBe(false);
  });

  it("items without an id are skipped in the map but still processed", () => {
    const items = [{ type: "short_text" }, text("b")];
    const map = itemStates(items, {}, NOW);
    expect([...map.keys()]).toEqual(["b"]);
  });

  it("handles missing items and answers without throwing", () => {
    expect(itemStates(undefined, undefined, NOW).size).toBe(0);
    expect(visibleItems(null, null)).toEqual([]);
  });
});

describe("evaluateGroup", () => {
  const allReadable = () => ({ id: "any" });
  const noneReadable = () => undefined;

  it("an empty group is true", () => {
    expect(evaluateGroup(newGroup(), {}, allReadable, NOW)).toBe(true);
  });

  it("an empty group is true even when the reader refuses everything", () => {
    expect(evaluateGroup(newGroup(), {}, noneReadable, NOW)).toBe(true);
  });

  it("AND needs every child to hold", () => {
    const g = group("and", [cond("a", "equals", "x"), cond("b", "equals", "y")]);
    expect(evaluateGroup(g, { a: "x", b: "y" }, allReadable, NOW)).toBe(true);
    expect(evaluateGroup(g, { a: "x", b: "z" }, allReadable, NOW)).toBe(false);
  });

  it("OR needs one child to hold", () => {
    const g = group("or", [cond("a", "equals", "x"), cond("b", "equals", "y")]);
    expect(evaluateGroup(g, { a: "x", b: "z" }, allReadable, NOW)).toBe(true);
    expect(evaluateGroup(g, { a: "q", b: "z" }, allReadable, NOW)).toBe(false);
  });

  it("a group with an unknown operator is treated as AND", () => {
    const g = group("xor", [cond("a", "equals", "x"), cond("b", "equals", "y")]);
    expect(evaluateGroup(g, { a: "x", b: "z" }, allReadable, NOW)).toBe(false);
  });

  it("nests groups: or(and(a, b), c)", () => {
    const g = group("or", [
      group("and", [cond("a", "equals", "x"), cond("b", "equals", "y")]),
      cond("c", "is_not_empty"),
    ]);
    expect(evaluateGroup(g, { a: "x", b: "y" }, allReadable, NOW)).toBe(true);
    expect(evaluateGroup(g, { a: "x", b: "n" }, allReadable, NOW)).toBe(false);
    expect(evaluateGroup(g, { a: "x", b: "n", c: "hello" }, allReadable, NOW)).toBe(true);
  });

  it("an empty group nested inside an AND does not make the AND false", () => {
    const g = group("and", [group("or", []), cond("a", "equals", "x")]);
    expect(evaluateGroup(g, { a: "x" }, allReadable, NOW)).toBe(true);
  });

  it("nesting deeper than eight levels is false", () => {
    let node = /** @type {any} */ (cond("a", "is_not_empty"));
    for (let i = 0; i < 10; i += 1) node = group("and", [node]);
    expect(evaluateGroup(node, { a: "x" }, allReadable, NOW)).toBe(false);
  });

  it("a condition the reader refuses is false, even when the answer would match", () => {
    expect(evaluateGroup(cond("a", "equals", "x"), { a: "x" }, noneReadable, NOW)).toBe(false);
  });

  it("a condition whose valueQuestionId is refused is false", () => {
    const readable = (id) => (id === "a" ? { id: "a" } : undefined);
    const c = cond("a", "equals", undefined, { valueQuestionId: "b" });
    expect(evaluateGroup(c, { a: "x", b: "x" }, readable, NOW)).toBe(false);
  });

  it("a malformed node is false", () => {
    expect(evaluateGroup(null, {}, allReadable, NOW)).toBe(false);
    expect(evaluateGroup({ type: "nope" }, {}, allReadable, NOW)).toBe(false);
  });
});

describe("actions on a matching rule", () => {
  // Trigger answers 'yes' in a yes/no style short text; the rule fires on equals 'yes'.
  const trigger = text("t");
  const fires = (actions, extra = {}) =>
    text("target", {
      logic: rule(group("and", [cond("t", "equals", "yes")]), actions),
      ...extra,
    });

  it("show makes the item visible when the group is true", () => {
    const items = [trigger, fires(["show"])];
    expect(stateOf(items, { t: "yes" }, "target").visible).toBe(true);
  });

  it("show hides the item when the group is false", () => {
    const items = [trigger, fires(["show"])];
    expect(stateOf(items, { t: "no" }, "target").visible).toBe(false);
  });

  it("hide hides the item when the group is true", () => {
    const items = [trigger, fires(["hide"])];
    expect(stateOf(items, { t: "yes" }, "target").visible).toBe(false);
  });

  it("hide does nothing when the group is false", () => {
    const items = [trigger, fires(["hide"])];
    expect(stateOf(items, { t: "no" }, "target").visible).toBe(true);
  });

  it("require makes the item required when the group is true", () => {
    const items = [trigger, fires(["require"])];
    expect(stateOf(items, { t: "yes" }, "target").required).toBe(true);
  });

  it("require does nothing when the group is false", () => {
    const items = [trigger, fires(["require"])];
    expect(stateOf(items, { t: "no" }, "target").required).toBe(false);
  });

  it("optional clears required when the group is true", () => {
    const items = [trigger, fires(["optional"], { required: true })];
    expect(stateOf(items, { t: "yes" }, "target").required).toBe(false);
  });

  it("optional does nothing when the group is false", () => {
    const items = [trigger, fires(["optional"], { required: true })];
    expect(stateOf(items, { t: "no" }, "target").required).toBe(true);
  });

  it("enable turns the item on when the group is true", () => {
    const items = [trigger, fires(["enable"])];
    expect(stateOf(items, { t: "yes" }, "target").enabled).toBe(true);
  });

  it("enable turns the item off when the group is false", () => {
    const items = [trigger, fires(["enable"])];
    expect(stateOf(items, { t: "no" }, "target").enabled).toBe(false);
  });

  it("disable turns the item off when the group is true", () => {
    const items = [trigger, fires(["disable"])];
    expect(stateOf(items, { t: "yes" }, "target").enabled).toBe(false);
  });

  it("disable does nothing when the group is false", () => {
    const items = [trigger, fires(["disable"])];
    expect(stateOf(items, { t: "no" }, "target").enabled).toBe(true);
  });

  it("applies every action in list order, so a later one wins", () => {
    const items = [trigger, fires(["hide", "show"])];
    expect(stateOf(items, { t: "yes" }, "target").visible).toBe(true);
    const reversed = [trigger, fires(["show", "hide"])];
    expect(stateOf(reversed, { t: "yes" }, "target").visible).toBe(false);
  });

  it("an item with no actions is unchanged", () => {
    const items = [trigger, fires([])];
    expect(stateOf(items, { t: "yes" }, "target")).toEqual({
      visible: true,
      required: false,
      enabled: true,
    });
  });

  it("an unknown action does nothing", () => {
    const items = [trigger, fires(["explode"])];
    expect(stateOf(items, { t: "yes" }, "target").visible).toBe(true);
  });

  it("a condition with no logic actions array is ignored", () => {
    const items = [trigger, text("target", { logic: { conditions: group("and", []) } })];
    expect(stateOf(items, {}, "target").visible).toBe(true);
  });
});

describe("the earlier-trigger rule", () => {
  it("a trigger that comes later in the list evaluates false", () => {
    const items = [
      text("target", {
        logic: rule(group("and", [cond("later", "equals", "x")]), ["show"]),
      }),
      text("later"),
    ];
    expect(stateOf(items, { later: "x" }, "target").visible).toBe(false);
  });

  it("the item's own answer cannot trigger itself", () => {
    const items = [
      text("self", { logic: rule(group("and", [cond("self", "equals", "x")]), ["show"]) }),
    ];
    expect(stateOf(items, { self: "x" }, "self").visible).toBe(false);
  });

  it("a missing trigger evaluates false", () => {
    const items = [
      text("target", {
        logic: rule(group("and", [cond("ghost", "is_not_empty")]), ["show"]),
      }),
    ];
    expect(stateOf(items, { ghost: "boo" }, "target").visible).toBe(false);
  });

  it("a section cannot be a trigger, even when it has an answer", () => {
    const items = [
      section("s1"),
      text("target", {
        logic: rule(group("and", [cond("s1", "equals", "x")]), ["show"]),
      }),
    ];
    expect(stateOf(items, { s1: "x" }, "target").visible).toBe(false);
  });

  it("a layout block cannot be a trigger", () => {
    const items = [
      { id: "h1", type: "heading" },
      text("target", {
        logic: rule(group("and", [cond("h1", "is_not_empty")]), ["show"]),
      }),
    ];
    expect(stateOf(items, { h1: "x" }, "target").visible).toBe(false);
  });

  it("a later valueQuestionId evaluates the condition false", () => {
    const items = [
      text("a"),
      text("target", {
        logic: rule(
          group("and", [cond("a", "equals", undefined, { valueQuestionId: "later" })]),
          ["show"],
        ),
      }),
      text("later"),
    ];
    expect(stateOf(items, { a: "x", later: "x" }, "target").visible).toBe(false);
  });

  it("an earlier valueQuestionId is read as the comparison value", () => {
    const items = [
      text("other"),
      text("a"),
      text("target", {
        logic: rule(
          group("and", [cond("a", "equals", undefined, { valueQuestionId: "other" })]),
          ["show"],
        ),
      }),
    ];
    expect(stateOf(items, { other: "x", a: "X" }, "target").visible).toBe(true);
    expect(stateOf(items, { other: "x", a: "y" }, "target").visible).toBe(false);
  });

  it("a trigger that is hidden by its own rule cannot fire", () => {
    const items = [
      text("a", {
        logic: rule(group("and", [cond("zz", "equals", "never")]), ["show"]),
      }),
      text("b", {
        logic: rule(group("and", [cond("a", "is_not_empty")]), ["show"]),
      }),
    ];
    const map = itemStates(items, { a: "hello", zz: "x" }, NOW);
    expect(map.get("a").visible).toBe(false);
    expect(map.get("b").visible).toBe(false);
  });

  it("a trigger that is hidden by a hidden section cannot fire", () => {
    const items = [
      text("gate"),
      section("s1", {
        logic: rule(group("and", [cond("gate", "equals", "open")]), ["show"]),
      }),
      text("hidden"),
      section("s2"),
      text("after", {
        logic: rule(group("and", [cond("hidden", "is_not_empty")]), ["show"]),
      }),
    ];
    const map = itemStates(items, { gate: "closed", hidden: "x" }, NOW);
    expect(map.get("hidden").visible).toBe(false);
    expect(map.get("after").visible).toBe(false);
  });

  it("a trigger that is disabled but answered still fires", () => {
    const items = [
      text("a", { logic: rule(newGroup(), ["disable"]) }),
      text("b", {
        logic: rule(group("and", [cond("a", "is_not_empty")]), ["show"]),
      }),
    ];
    const map = itemStates(items, { a: "hello" }, NOW);
    expect(map.get("a").enabled).toBe(false);
    expect(map.get("a").visible).toBe(true);
    expect(map.get("b").visible).toBe(true);
  });
});

describe("hidden sections", () => {
  const items = [
    text("q1", { logic: undefined }),
    section("s1", {
      logic: rule(group("and", [cond("q1", "equals", "yes")]), ["show"]),
    }),
    text("q2"),
    section("s2"),
    text("q3"),
  ];

  it("a hidden section hides the items up to the next section", () => {
    const map = itemStates(items, { q1: "no" }, NOW);
    expect(map.get("s1").visible).toBe(false);
    expect(map.get("q2").visible).toBe(false);
  });

  it("a hidden section does not hide the next section or what follows it", () => {
    const map = itemStates(items, { q1: "no" }, NOW);
    expect(map.get("s2").visible).toBe(true);
    expect(map.get("q3").visible).toBe(true);
  });

  it("a visible section shows its items", () => {
    const map = itemStates(items, { q1: "yes" }, NOW);
    expect(map.get("s1").visible).toBe(true);
    expect(map.get("q2").visible).toBe(true);
  });

  it("items before the section are not affected by it", () => {
    const map = itemStates(items, { q1: "no" }, NOW);
    expect(map.get("q1").visible).toBe(true);
  });

  it("visibleItems leaves out a hidden section's items", () => {
    const visible = visibleItems(items, { q1: "no" });
    expect(visible.map((item) => item.id)).toEqual(["q1", "s2", "q3"]);
  });
});

describe("empty groups", () => {
  it("an item whose conditions group is empty always matches", () => {
    const items = [
      text("target", { logic: rule(newGroup(), ["show", "require"]) }),
    ];
    expect(stateOf(items, {}, "target")).toEqual({
      visible: true,
      required: true,
      enabled: true,
    });
  });

  it("an empty group with a hide action always hides", () => {
    const items = [text("target", { logic: rule(newGroup(), ["hide"]) })];
    expect(stateOf(items, {}, "target").visible).toBe(false);
  });
});

describe("sanitizeLogic", () => {
  const items = [
    text("a"),
    text("b"),
    section("s1"),
    text("c"),
  ];

  it("keeps a condition on an earlier input", () => {
    const logic = rule(group("and", [cond("a", "is_not_empty")]), ["show"]);
    expect(sanitizeLogic(logic, items, 1)).toEqual(logic);
  });

  it("drops a condition whose trigger is later", () => {
    const logic = rule(group("and", [cond("c", "is_not_empty")]), ["show"]);
    expect(sanitizeLogic(logic, items, 1)).toBeNull();
  });

  it("drops a condition whose trigger is missing", () => {
    const logic = rule(group("and", [cond("ghost", "is_not_empty")]), ["show"]);
    expect(sanitizeLogic(logic, items, 3)).toBeNull();
  });

  it("drops a condition whose trigger is a section", () => {
    const logic = rule(group("and", [cond("s1", "is_not_empty")]), ["show"]);
    expect(sanitizeLogic(logic, items, 3)).toBeNull();
  });

  it("drops a condition whose valueQuestionId is later", () => {
    const logic = rule(
      group("and", [cond("a", "equals", undefined, { valueQuestionId: "c" })]),
      ["show"],
    );
    expect(sanitizeLogic(logic, items, 1)).toBeNull();
  });

  it("drops invalid conditions but keeps the valid ones", () => {
    const logic = rule(
      group("or", [
        cond("a", "is_not_empty"),
        cond("c", "is_not_empty"),
        group("and", [cond("ghost", "is_not_empty")]),
      ]),
      ["show"],
    );
    expect(sanitizeLogic(logic, items, 2)).toEqual(
      rule(group("or", [cond("a", "is_not_empty")]), ["show"]),
    );
  });

  it("removes a nested group that becomes empty after pruning", () => {
    const logic = rule(
      group("and", [
        cond("a", "is_not_empty"),
        group("or", [cond("c", "is_not_empty")]),
      ]),
      ["show"],
    );
    expect(sanitizeLogic(logic, items, 2)).toEqual(
      rule(group("and", [cond("a", "is_not_empty")]), ["show"]),
    );
  });

  it("keeps a nested group that was empty to begin with", () => {
    const logic = rule(group("and", [cond("a", "is_not_empty"), group("or", [])]), ["show"]);
    expect(sanitizeLogic(logic, items, 2)).toEqual(logic);
  });

  it("keeps a rule whose conditions group has no items yet", () => {
    const logic = rule(newGroup(), ["show"]);
    expect(sanitizeLogic(logic, items, 2)).toEqual(logic);
  });

  it("keeps a rule whose actions were all switched off", () => {
    const logic = rule(group("and", [cond("a", "is_not_empty")]), []);
    expect(sanitizeLogic(logic, items, 2)).toEqual(logic);
  });

  it("returns null when every stored action is unknown", () => {
    const logic = rule(group("and", [cond("a", "is_not_empty")]), ["explode"]);
    expect(sanitizeLogic(logic, items, 2)).toBeNull();
  });

  it("drops unknown actions and keeps the known ones", () => {
    const logic = rule(group("and", [cond("a", "is_not_empty")]), ["show", "explode", 7]);
    expect(sanitizeLogic(logic, items, 2).actions).toEqual(["show"]);
  });

  it("returns null for a missing or non-object logic", () => {
    expect(sanitizeLogic(null, items, 2)).toBeNull();
    expect(sanitizeLogic(undefined, items, 2)).toBeNull();
    expect(sanitizeLogic(/** @type {any} */ ("show"), items, 2)).toBeNull();
  });
});

describe("visibleItems", () => {
  it("returns the visible items in display order", () => {
    const items = [
      text("a"),
      text("b", {
        logic: rule(group("and", [cond("a", "equals", "x")]), ["show"]),
      }),
      text("c", {
        logic: rule(group("and", [cond("a", "equals", "x")]), ["hide"]),
      }),
    ];
    expect(visibleItems(items, { a: "x" }).map((item) => item.id)).toEqual(["a", "b"]);
    expect(visibleItems(items, { a: "y" }).map((item) => item.id)).toEqual(["a", "c"]);
  });
});

describe("buildItemStates", () => {
  const items = [
    text("a"),
    text("b", {
      logic: rule(group("and", [cond("a", "equals", "x")]), ["show"]),
    }),
  ];

  it("returns the same Map for the same answers object", () => {
    const read = buildItemStates(items);
    const answers = { a: "x" };
    expect(read(answers)).toBe(read(answers));
  });

  it("recomputes for a different answers object", () => {
    const read = buildItemStates(items);
    const first = read({ a: "x" });
    const second = read({ a: "x" });
    expect(second).not.toBe(first);
    expect(second.get("b").visible).toBe(true);
  });

  it("gives the right states for each answers object", () => {
    const read = buildItemStates(items);
    expect(read({ a: "x" }).get("b").visible).toBe(true);
    expect(read({ a: "y" }).get("b").visible).toBe(false);
  });
});

describe("variables as condition sources", () => {
  // Total = q_a + q_b, computed from every answer, not only the earlier ones.
  const variables = [{ id: "v_total", name: "Total", expression: "{q_a} + {q_b}" }];
  const totalOver = (threshold) =>
    rule(group("and", [cond("v_total", "greater_than", threshold)]), ["show"]);

  it("a variable condition fires when the variable's value matches", () => {
    const items = [text("q_a"), text("q_b"), text("target", { logic: totalOver(5) })];
    expect(itemStates(items, { q_a: "2", q_b: "4" }, NOW, variables).get("target").visible).toBe(
      true,
    );
    expect(itemStates(items, { q_a: "1", q_b: "1" }, NOW, variables).get("target").visible).toBe(
      false,
    );
  });

  it("a variable is computed from answers that come after the item", () => {
    // q_b is later in the list, yet the variable still sees it.
    const items = [text("q_a"), text("target", { logic: totalOver(5) }), text("q_b")];
    expect(itemStates(items, { q_a: 3, q_b: 4 }, NOW, variables).get("target").visible).toBe(true);
  });

  it("a variable condition is not blocked by the earlier-input rule", () => {
    const items = [text("target", { logic: totalOver(5) }), text("q_a"), text("q_b")];
    expect(itemStates(items, { q_a: 3, q_b: 4 }, NOW, variables).get("target").visible).toBe(true);
  });

  it("a variable that is not in the variable list is never readable", () => {
    const items = [
      text("q_a"),
      text("target", {
        logic: rule(group("and", [cond("v_ghost", "is_not_empty")]), ["show"]),
      }),
    ];
    expect(itemStates(items, { q_a: "x" }, NOW, variables).get("target").visible).toBe(false);
    expect(itemStates(items, { q_a: "x" }, NOW).get("target").visible).toBe(false);
  });

  it("a cycle of variables evaluates to 0 and its conditions use that value", () => {
    const cyclic = [
      { id: "v_x", expression: "{v_y} + 1" },
      { id: "v_y", expression: "{v_x}" },
    ];
    const items = [
      text("target", {
        logic: rule(group("and", [cond("v_x", "equals", 0)]), ["show"]),
      }),
    ];
    expect(itemStates(items, {}, NOW, cyclic).get("target").visible).toBe(true);
  });

  it("a variable can fire actions on a section, which then hides its items", () => {
    const items = [
      text("q_a"),
      text("q_b"),
      section("s1", { logic: rule(group("and", [cond("v_total", "greater_than", 5)]), ["show"]) }),
      text("inside"),
    ];
    const map = itemStates(items, { q_a: 1, q_b: 1 }, NOW, variables);
    expect(map.get("s1").visible).toBe(false);
    expect(map.get("inside").visible).toBe(false);
  });

  it("a variable can be the comparison value of a condition", () => {
    const items = [
      text("q_a"),
      text("target", {
        logic: rule(
          group("and", [cond("q_a", "greater_than", undefined, { valueQuestionId: "v_total" })]),
          ["show"],
        ),
      }),
    ];
    expect(itemStates(items, { q_a: 7, q_b: -3 }, NOW, variables).get("target").visible).toBe(true);
    expect(itemStates(items, { q_a: 1, q_b: 2 }, NOW, variables).get("target").visible).toBe(false);
  });

  it("buildItemStates passes variables through and keeps the same-object cache", () => {
    const items = [text("q_a"), text("q_b"), text("target", { logic: totalOver(5) })];
    const read = buildItemStates(items, variables);
    const answers = { q_a: 2, q_b: 4 };
    expect(read(answers).get("target").visible).toBe(true);
    expect(read(answers)).toBe(read(answers));
    expect(read({ q_a: 0, q_b: 0 }).get("target").visible).toBe(false);
  });

  it("visibleItems uses variables when they are given", () => {
    const items = [text("q_a"), text("q_b"), text("target", { logic: totalOver(5) })];
    expect(visibleItems(items, { q_a: 2, q_b: 4 }, variables).map((i) => i.id)).toEqual([
      "q_a",
      "q_b",
      "target",
    ]);
    expect(visibleItems(items, { q_a: 2, q_b: 4 }).map((i) => i.id)).toEqual(["q_a", "q_b"]);
  });

  it("sanitizeLogic keeps a condition whose source is a known variable", () => {
    const items = [text("q_a"), text("q_b"), text("target")];
    const logic = rule(group("and", [cond("v_total", "is_not_empty")]), ["show"]);
    expect(sanitizeLogic(logic, items, 2, variables)).toEqual(logic);
  });

  it("sanitizeLogic drops a condition whose variable is unknown", () => {
    const items = [text("q_a"), text("q_b"), text("target")];
    const logic = rule(group("and", [cond("v_ghost", "is_not_empty")]), ["show"]);
    expect(sanitizeLogic(logic, items, 2, variables)).toBeNull();
    expect(sanitizeLogic(logic, items, 2)).toBeNull();
  });
});

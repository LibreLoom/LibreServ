import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import LogicEditor from "./LogicEditor.jsx";

// The contrast check installed by the test setup runs after every render, so
// rendering each state is the contrast test.

const earlier = [
  { id: "q_1", label: "Your name", type: "short_text" },
  { id: "q_2", label: "Favorite color", type: "choice", config: { options: ["Cat", "Bird"] } },
  { id: "q_3", label: "Age", type: "number" },
];

const condition = { type: "condition", questionId: "q_1", op: "equals", value: "Max" };
const oneCondition = {
  conditions: { type: "group", operator: "and", items: [condition] },
  actions: ["show"],
};
const nestedRule = {
  conditions: {
    type: "group",
    operator: "and",
    items: [
      condition,
      {
        type: "group",
        operator: "or",
        items: [{ type: "condition", questionId: "q_3", op: "is_not_empty" }],
      },
    ],
  },
  actions: ["show", "require"],
};

function setup(logic, props = {}) {
  const onChange = vi.fn();
  const utils = render(
    <LogicEditor item={{ id: "q_9", logic }} earlier={earlier} canWrite onChange={onChange} {...props} />,
  );
  return { onChange, ...utils };
}

describe("LogicEditor", () => {
  it("offers to add logic when there is none", () => {
    const { onChange } = setup(null);
    expect(screen.getByText("Logic")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Add logic/ }));
    const next = onChange.mock.calls[0][0];
    expect(next.actions).toEqual(["show"]);
    expect(next.conditions.items).toEqual([]);
  });

  it("says what to do when there is no earlier question", () => {
    setup(null, { earlier: [] });
    expect(screen.getByText("Add a question above this one to use it in a rule.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Add logic/ })).toBeNull();
  });

  it("renders a rule with one condition", () => {
    setup(oneCondition);
    expect(screen.getByText("When")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Question to check/ })).toBeInTheDocument();
    expect(screen.getByLabelText("Value to compare")).toHaveValue("Max");
    expect(screen.getByRole("button", { name: "Show" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Hide" })).toHaveAttribute("aria-pressed", "false");
  });

  it("renders a nested group and its actions", () => {
    setup(nestedRule);
    expect(screen.getByText("Group where")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Add condition" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Add group" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Make required" })).toHaveAttribute("aria-pressed", "true");
  });

  it("hides the value field for operators that need none", () => {
    setup({
      ...oneCondition,
      conditions: { ...oneCondition.conditions, items: [{ type: "condition", questionId: "q_1", op: "is_empty" }] },
    });
    expect(screen.queryByLabelText("Value to compare")).toBeNull();
  });

  it("emits the new operator when one is picked", async () => {
    const { onChange } = setup(oneCondition);
    fireEvent.click(screen.getByRole("button", { name: /How to compare/ }));
    fireEvent.click(await screen.findByRole("option", { name: "is empty" }));
    const next = onChange.mock.calls[0][0];
    expect(next.conditions.items[0]).toEqual({ type: "condition", questionId: "q_1", op: "is_empty" });
  });

  it("shows the options of a choice question as a dropdown", () => {
    setup({
      ...oneCondition,
      conditions: { ...oneCondition.conditions, items: [{ ...condition, questionId: "q_2", value: "Cat" }] },
    });
    expect(screen.getByRole("button", { name: /Answer to compare/ })).toBeInTheDocument();
    expect(screen.queryByLabelText("Value to compare")).toBeNull();
  });

  it("swaps the value for a question when comparing to another question", () => {
    const { onChange } = setup(oneCondition);
    fireEvent.click(screen.getByRole("switch", { name: "Compare to another question" }));
    const next = onChange.mock.calls[0][0].conditions.items[0];
    expect(next.valueQuestionId).toBe("q_2");
    expect(next.value).toBeUndefined();
  });

  it("toggles an action and turns its opposite off", () => {
    const { onChange } = setup(oneCondition);
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(onChange).toHaveBeenCalledWith({ ...oneCondition, actions: ["hide"] });
  });

  it("adds a condition and a group", () => {
    const { onChange } = setup(oneCondition);
    fireEvent.click(screen.getByRole("button", { name: "Add group" }));
    expect(onChange.mock.calls[0][0].conditions.items[1]).toMatchObject({ type: "group", items: [] });
    fireEvent.click(screen.getByRole("button", { name: "Add condition" }));
    expect(onChange.mock.calls[1][0].conditions.items).toHaveLength(2);
  });

  it("removes the whole rule", () => {
    const { onChange } = setup(oneCondition);
    fireEvent.click(screen.getByRole("button", { name: "Remove logic" }));
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it("is read only without write access", () => {
    setup(oneCondition, { canWrite: false });
    expect(screen.queryByRole("button", { name: "Remove logic" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add condition" })).toBeNull();
  });

  it("picks a calculated value as the condition source", async () => {
    const { onChange } = setup(oneCondition, { variables: [{ id: "v_total", name: "Total price" }] });
    fireEvent.click(screen.getByRole("button", { name: /Question to check/ }));
    expect(await screen.findByText("Calculated values")).toBeInTheDocument();
    fireEvent.click(await screen.findByText("Total price"));
    const next = onChange.mock.calls[0][0].conditions.items[0];
    expect(next).toEqual({ type: "condition", questionId: "v_total", op: "equals" });
  });
});

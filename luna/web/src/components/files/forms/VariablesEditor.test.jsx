import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import VariablesEditor from "./VariablesEditor.jsx";

const questions = [
  { id: "q_price", label: "Price", type: "number" },
  { id: "q_qty", label: "Quantity", type: "number" },
];

function setup(props = {}) {
  const handlers = { onAdd: vi.fn(), onPatch: vi.fn(), onRemove: vi.fn() };
  const utils = render(
    <VariablesEditor
      variables={[
        { id: "v_total", name: "Total", expression: "{q_price} * {q_qty}" },
        { id: "v_tax", name: "Tax", expression: "{v_total} * 0.2" },
      ]}
      questions={questions}
      canWrite
      {...handlers}
      {...props}
    />,
  );
  return { ...handlers, ...utils };
}

describe("VariablesEditor", () => {
  it("shows the title and one row per value", () => {
    const { container } = setup();
    expect(screen.getByText("Calculated values")).toBeInTheDocument();
    expect(container.querySelectorAll("[data-variable]")).toHaveLength(2);
  });

  it("shows an empty state with an add button", () => {
    const { onAdd } = setup({ variables: [] });
    expect(screen.getByText("No calculated values yet.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Add a calculated value/ }));
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it("shows a plain message under an invalid formula", () => {
    setup({ variables: [{ id: "v_bad", name: "Bad", expression: "sum(" }] });
    expect(screen.getByRole("alert").textContent.length).toBeGreaterThan(0);
    expect(screen.getByLabelText("Formula")).toHaveAttribute("aria-invalid", "true");
  });

  it("shows no error for a valid formula", () => {
    setup();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("warns when a value depends on itself", () => {
    setup({ variables: [{ id: "v_loop", name: "Loop", expression: "{v_loop} + 1" }] });
    expect(screen.getByText("This value depends on itself.")).toBeInTheDocument();
  });

  it("patches the name and formula as you type", () => {
    const { onPatch } = setup();
    fireEvent.change(screen.getAllByLabelText("Value name")[0], { target: { value: "Sum" } });
    expect(onPatch).toHaveBeenCalledWith("v_total", { name: "Sum" });
    fireEvent.change(screen.getAllByLabelText("Formula")[0], { target: { value: "1" } });
    expect(onPatch).toHaveBeenCalledWith("v_total", { expression: "1" });
  });

  it("inserts an answer at the end of the formula", async () => {
    const { onPatch } = setup();
    fireEvent.click(screen.getByRole("button", { name: /Insert answer into Total/ }));
    fireEvent.click(await screen.findByText("Price"));
    expect(onPatch).toHaveBeenCalledWith("v_total", { expression: "{q_price} * {q_qty} {q_price}" });
  });

  it("inserts another value at the end of the formula", async () => {
    const { onPatch } = setup();
    fireEvent.click(screen.getByRole("button", { name: /Insert value into Tax/ }));
    fireEvent.click(await screen.findByText("Total"));
    expect(onPatch).toHaveBeenCalledWith("v_tax", { expression: "{v_total} * 0.2 {v_total}" });
  });

  it("removes a value", () => {
    const { onRemove } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Remove Total" }));
    expect(onRemove).toHaveBeenCalledWith("v_total");
  });

  it("is read only without write access", () => {
    setup({ canWrite: false });
    expect(screen.getAllByLabelText("Formula")[0]).toBeDisabled();
    expect(screen.queryByRole("button", { name: /Add a calculated value/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Insert answer/ })).toBeNull();
  });
});

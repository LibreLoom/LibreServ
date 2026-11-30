import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import MatrixOptions from "./MatrixOptions.jsx";

const ROWS = [
  { id: "r1", label: "Speed" },
  { id: "r2", label: "Price" },
];
const COLUMNS = [
  { id: "c1", label: "Bad" },
  { id: "c2", label: "Good" },
  { id: "c3", label: "Great" },
];

function setup(props = {}) {
  const handlers = { onAdd: vi.fn(), onRename: vi.fn(), onRemove: vi.fn() };
  render(
    <div className="surface-primary p-4">
      <MatrixOptions rows={ROWS} columns={COLUMNS} canWrite {...handlers} {...props} />
    </div>,
  );
  return handlers;
}

describe("MatrixOptions", () => {
  it("renders both cards", () => {
    setup();
    expect(screen.getByText("Rows")).toBeInTheDocument();
    expect(screen.getByText("Columns")).toBeInTheDocument();
  });

  it("adds a row and a column", () => {
    const h = setup();
    fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    expect(h.onAdd).toHaveBeenLastCalledWith("rows");
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    expect(h.onAdd).toHaveBeenLastCalledWith("columns");
  });

  it("renames a row and a column", () => {
    const h = setup();
    fireEvent.change(screen.getByLabelText("Row 1"), { target: { value: "Cost" } });
    expect(h.onRename).toHaveBeenLastCalledWith("rows", "r1", "Cost");
    fireEvent.change(screen.getByLabelText("Column 2"), { target: { value: "Fine" } });
    expect(h.onRename).toHaveBeenLastCalledWith("columns", "c2", "Fine");
  });

  it("removes a row and a column", () => {
    const h = setup();
    fireEvent.click(screen.getByRole("button", { name: "Remove row 2" }));
    expect(h.onRemove).toHaveBeenLastCalledWith("rows", "r2");
    fireEvent.click(screen.getByRole("button", { name: "Remove column 3" }));
    expect(h.onRemove).toHaveBeenLastCalledWith("columns", "c3");
  });

  it("disables remove at the minimum", () => {
    const h = setup({ rows: [ROWS[0]], columns: COLUMNS.slice(0, 2) });
    const row = screen.getByRole("button", { name: "Remove row 1" });
    const col = screen.getByRole("button", { name: "Remove column 1" });
    expect(row).toBeDisabled();
    expect(col).toBeDisabled();
    fireEvent.click(row);
    expect(h.onRemove).not.toHaveBeenCalled();
  });

  it("warns about duplicate names", () => {
    setup({ rows: [ROWS[0], { id: "r2", label: "Speed" }] });
    expect(screen.getByText("Each row needs a different name.")).toBeInTheDocument();
    expect(screen.queryByText("Each column needs a different name.")).toBeNull();
  });

  it("hides editing controls without write access", () => {
    setup({ canWrite: false });
    expect(screen.queryByRole("button", { name: "Add row" })).toBeNull();
    expect(screen.getByLabelText("Row 1")).toBeDisabled();
  });
});

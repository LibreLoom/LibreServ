import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import ResponsesToolbar from "./ResponsesToolbar.jsx";

const COLUMNS = [
  { id: "q1", label: "Name" },
  { id: "q2", label: "Coming?" },
];

// The contrast check installed by the test setup runs after every render, so
// rendering on the page surface is the contrast test.
function setup(props = {}) {
  const handlers = {
    onQuery: vi.fn(),
    onAddFilter: vi.fn(),
    onChangeFilter: vi.fn(),
    onRemoveFilter: vi.fn(),
    onClearAll: vi.fn(),
    onDateRange: vi.fn(),
    onClearSelection: vi.fn(),
    onDeleteSelected: vi.fn(),
  };
  const utils = render(
    <div className="surface-primary p-4">
      <ResponsesToolbar
        query=""
        filters={[]}
        columns={COLUMNS}
        dateRange={{ from: "", to: "" }}
        total={40}
        filteredTotal={12}
        selectedCount={0}
        canDelete
        {...handlers}
        {...props}
      />
    </div>,
  );
  return { ...utils, ...handlers };
}

describe("ResponsesToolbar", () => {
  it("shows the result count", () => {
    setup();
    expect(screen.getByText("Showing 12 of 40")).toBeTruthy();
  });

  it("reports typing and clears the search", () => {
    const { onQuery } = setup({ query: "ada" });
    fireEvent.change(screen.getByPlaceholderText("Search answers"), { target: { value: "bob" } });
    expect(onQuery).toHaveBeenCalledWith("bob");
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(onQuery).toHaveBeenLastCalledWith("");
  });

  it("hides the clear button when the search is empty", () => {
    setup();
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
  });

  it("adds, edits and removes filters", () => {
    const filters = [{ id: "f1", questionId: "q1", op: "contains", text: "a" }];
    const { onAddFilter, onChangeFilter, onRemoveFilter } = setup({ filters });
    fireEvent.click(screen.getByRole("button", { name: "Add filter" }));
    expect(onAddFilter).toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Question to filter"), { target: { value: "q2" } });
    expect(onChangeFilter).toHaveBeenCalledWith("f1", { questionId: "q2" });
    fireEvent.change(screen.getByLabelText("How to match"), { target: { value: "is" } });
    expect(onChangeFilter).toHaveBeenCalledWith("f1", { op: "is" });
    fireEvent.change(screen.getByLabelText("Answer to match"), { target: { value: "yes" } });
    expect(onChangeFilter).toHaveBeenCalledWith("f1", { text: "yes" });
    fireEvent.click(screen.getByRole("button", { name: "Remove filter" }));
    expect(onRemoveFilter).toHaveBeenCalledWith("f1");
  });

  it("offers Clear all only when something is active", () => {
    const first = setup();
    expect(screen.queryByRole("button", { name: "Clear all" })).toBeNull();
    first.unmount();
    const { onClearAll } = setup({ query: "x" });
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect(onClearAll).toHaveBeenCalled();
  });

  it("sets the date range from the popover", () => {
    const { onDateRange } = setup({ dateRange: { from: "2026-01-01", to: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Dates set" }));
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-02-01" } });
    expect(onDateRange).toHaveBeenCalledWith({ from: "2026-01-01", to: "2026-02-01" });
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2025-12-01" } });
    expect(onDateRange).toHaveBeenCalledWith({ from: "2025-12-01", to: "" });
    fireEvent.click(screen.getByRole("button", { name: "Clear dates" }));
    expect(onDateRange).toHaveBeenLastCalledWith({ from: "", to: "" });
  });

  it("shows the selection bar and its actions", () => {
    const { onDeleteSelected, onClearSelection } = setup({ selectedCount: 3 });
    expect(screen.getByText("3 selected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
    expect(onDeleteSelected).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
    expect(onClearSelection).toHaveBeenCalled();
  });

  it("hides the selection bar with nothing selected and Delete without permission", () => {
    const first = setup();
    expect(screen.queryByText(/selected/)).toBeNull();
    first.unmount();
    setup({ selectedCount: 2, canDelete: false });
    expect(screen.queryByRole("button", { name: "Delete selected" })).toBeNull();
    expect(screen.getByRole("button", { name: "Clear selection" })).toBeTruthy();
  });

  it("renders the export menu slot", () => {
    setup({ exportMenu: <button type="button">Export</button> });
    expect(screen.getByRole("button", { name: "Export" })).toBeTruthy();
  });
});

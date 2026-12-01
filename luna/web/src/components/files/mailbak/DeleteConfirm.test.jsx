import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import DeleteConfirm from "./DeleteConfirm.jsx";

describe("DeleteConfirm", () => {
  it("says what the delete removes and confirms it", () => {
    const onConfirm = vi.fn();
    render(
      <DeleteConfirm open title="Delete from backup?" onClose={() => {}} onConfirm={onConfirm}>
        All 311 messages from Climbing Gym (24 MB) will be deleted from this backup when you
        save.
      </DeleteConfirm>,
    );

    expect(screen.getByText("Delete from backup?")).toBeInTheDocument();
    expect(screen.getByText(/All 311 messages from Climbing Gym/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Delete from backup" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import PendingBanner from "./PendingBanner.jsx";

describe("PendingBanner", () => {
  it("renders nothing when nothing is staged", () => {
    render(
      <div className="surface-primary">
        <PendingBanner count={0} />
      </div>,
    );
    expect(screen.queryByText(/will be deleted when you save/)).toBeNull();
  });

  it("counts one message in the singular", () => {
    render(
      <div className="surface-primary">
        <PendingBanner count={1} />
      </div>,
    );
    expect(screen.getByText("1 message will be deleted when you save")).toBeInTheDocument();
  });

  it("undoes the staged delete", () => {
    const onUndo = vi.fn();
    render(
      <div className="surface-primary">
        <PendingBanner count={311} onUndo={onUndo} />
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onUndo).toHaveBeenCalledTimes(1);
  });

  it("uses the bulk label when one is given", () => {
    render(
      <div className="surface-primary">
        <PendingBanner
          count={1840}
          label="All 1,840 messages from The Daily Brief will be deleted when you save"
        />
      </div>,
    );
    expect(
      screen.getByText("All 1,840 messages from The Daily Brief will be deleted when you save"),
    ).toBeInTheDocument();
  });
});

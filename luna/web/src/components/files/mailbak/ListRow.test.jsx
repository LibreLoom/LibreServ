import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import ListRow from "./ListRow.jsx";

describe("ListRow", () => {
  it("marks the selected row for assistive tech", () => {
    render(
      <div className="surface-primary">
        <ListRow selected title="Maria Chen" subtitle="Kitchen quote" onClick={() => {}} />
      </div>,
    );
    expect(screen.getByRole("button")).toHaveAttribute("aria-current", "true");
    expect(screen.getByText("Maria Chen")).toBeInTheDocument();
  });

  it("strikes a row staged for deletion and swaps its subtitle", () => {
    render(
      <div className="surface-primary">
        <ListRow struck title="City Library" subtitle="Hold ready for pickup" />
      </div>,
    );
    expect(screen.getByText("City Library").className).toContain("line-through");
    expect(screen.getByText("Deleted from this backup when you save")).toBeInTheDocument();
    expect(screen.queryByText("Hold ready for pickup")).toBeNull();
  });

  it("runs its click handler", () => {
    const onClick = vi.fn();
    render(
      <div className="surface-primary">
        <ListRow title="Inbox" onClick={onClick} />
      </div>,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

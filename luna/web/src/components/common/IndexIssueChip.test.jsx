import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import IndexIssueChip from "./IndexIssueChip.jsx";

describe("IndexIssueChip", () => {
  it("names the failed drive and rescans it", async () => {
    const onRescan = vi.fn();
    render(
      <div className="surface-primary p-4">
        <div className="@container">
          <IndexIssueChip
            failedDrives={[{ id: "d1", label: "Family photos" }]}
            onRescan={onRescan}
          />
        </div>
      </div>,
    );
    expect(screen.getByRole("status", { name: /couldn't finish reading Family photos/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Rescan Family photos" }));
    expect(onRescan).toHaveBeenCalledWith(["d1"]);
  });

  it("renders nothing without failed drives", () => {
    const { container } = render(
      <div className="surface-primary p-4">
        <IndexIssueChip failedDrives={[]} onRescan={vi.fn()} />
      </div>,
    );
    expect(container.querySelector("[data-slot=index-issue-chip]")).toBeNull();
  });
});

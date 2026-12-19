import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import DriveStorageBar from "./DriveStorageBar.jsx";

describe("DriveStorageBar loading", () => {
  it("keeps the storage shape with a skeleton while checking space", () => {
    render(
      <div className="surface-primary">
        <DriveStorageBar summary={{ isLoading: true }} />
      </div>,
    );

    const status = screen.getByRole("status", { name: "Checking space…" });
    expect(status).toHaveAttribute("data-slot", "drive-storage-bar-loading");
    expect(status.querySelectorAll(".m-skeleton")).toHaveLength(1);
    expect(screen.getByText("Available storage")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("still shows the loading shape on a quiet card", () => {
    render(
      <div className="surface-primary">
        <DriveStorageBar summary={{ isLoading: true }} quiet />
      </div>,
    );

    expect(screen.getByRole("status", { name: "Checking space…" })).toBeInTheDocument();
  });
});

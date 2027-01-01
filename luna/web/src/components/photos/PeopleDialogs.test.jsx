import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DeleteFaceDataDialog, TurnOffPeopleDialog } from "./PeopleDialogs.jsx";

describe("PeopleDialogs", () => {
  it("confirms turning people off and names pending drives", async () => {
    const onConfirm = vi.fn();
    render(
      <TurnOffPeopleDialog
        open
        pendingDrives={["Backup B"]}
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );
    await screen.findByRole("dialog", { name: "Turn off people" });
    expect(screen.getByText(/Backup B/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("confirms deleting face data and shows errors", async () => {
    const onConfirm = vi.fn();
    render(
      <DeleteFaceDataDialog
        open
        error="Some drives could not be reached."
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );
    await screen.findByRole("dialog", { name: "Delete face data" });
    expect(screen.getByText("Some drives could not be reached.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete face data" }));
    expect(onConfirm).toHaveBeenCalledOnce();
  });
});

import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import MoreSheet from "./MoreSheet.jsx";

describe("MoreSheet", () => {
  it("lists the views behind More with the left count", () => {
    render(
      <MoreSheet open onClose={vi.fn()} onPick={vi.fn()} leftCount={214} />,
    );

    const sheet = screen.getByRole("dialog");
    expect(within(sheet).getByText("Subscriptions")).toBeInTheDocument();
    expect(within(sheet).getByText("Calendar")).toBeInTheDocument();
    expect(within(sheet).getByText("Storage")).toBeInTheDocument();
    expect(within(sheet).getByText("Left your folders")).toBeInTheDocument();
    expect(within(sheet).getByText("214")).toBeInTheDocument();
  });

  it("opens above the fullscreen editor frame", () => {
    render(<MoreSheet open onClose={vi.fn()} onPick={vi.fn()} />);
    expect(document.querySelector("[data-slot='dialog-overlay']")).toHaveClass("z-[90]");
  });

  it("picks a view and closes the sheet", async () => {
    const onPick = vi.fn();
    const onClose = vi.fn();
    render(<MoreSheet open onClose={onClose} onPick={onPick} />);

    fireEvent.click(screen.getByRole("button", { name: /Subscriptions/ }));

    expect(onPick).toHaveBeenCalledWith("subscriptions");
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});

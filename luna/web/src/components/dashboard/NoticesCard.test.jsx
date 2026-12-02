import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import NoticesCard from "./NoticesCard.jsx";

/** @param {Record<string, any>} [over] */
function notice(over = {}) {
  return {
    id: "n1",
    kind: "drive_repair",
    drive_id: "d1",
    drive_label: "Photos",
    data: { outcome: "repaired" },
    ...over,
  };
}

describe("NoticesCard", () => {
  it("shows nothing when there are no notices", () => {
    const { container } = render(<NoticesCard notices={[]} onDismiss={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the notice with the drive's name in a pill and a Dismiss button", () => {
    render(<NoticesCard notices={[notice()]} onDismiss={vi.fn()} />);
    expect(screen.getByText("Notices")).toBeInTheDocument();
    expect(screen.getByText("Photos")).toBeInTheDocument();
    expect(screen.getByText(/wasn't shut down properly/)).toBeInTheDocument();
    expect(screen.getByText(/fixed what it found/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
  });

  it("hands the whole notice to the page when Dismiss is pressed", async () => {
    const onDismiss = vi.fn();
    const item = notice();
    render(<NoticesCard notices={[item]} onDismiss={onDismiss} />);
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledWith(item);
  });

  it("skips a notice kind this build cannot word, without hiding the rest", () => {
    render(
      <NoticesCard
        notices={[notice({ id: "n2", kind: "something_new" }), notice({ id: "n3", drive_label: "Backup" })]}
        onDismiss={vi.fn()}
      />,
    );
    expect(screen.getAllByRole("button", { name: "Dismiss" })).toHaveLength(1);
    expect(screen.queryByText("Photos")).not.toBeInTheDocument();
    expect(screen.getByText("Backup")).toBeInTheDocument();
  });
});

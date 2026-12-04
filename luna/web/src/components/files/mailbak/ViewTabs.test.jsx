import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import ViewTabs from "./ViewTabs.jsx";

const LABELS = [
  "Mail",
  "People",
  "Attachments",
  "Subscriptions",
  "Calendar",
  "Storage",
  "Left your folders",
];

describe("ViewTabs", () => {
  it("shows every view and marks the active one", () => {
    render(<div className="surface-primary"><ViewTabs view="mail" onPick={vi.fn()} /></div>);

    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(LABELS.length);
    for (const label of LABELS) {
      expect(screen.getByRole("tab", { name: new RegExp(label) })).toBeInTheDocument();
    }
    expect(screen.getByRole("tab", { name: "Mail" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "People" })).toHaveAttribute("aria-selected", "false");
  });

  it("picks a view when its tab is clicked", () => {
    const onPick = vi.fn();
    render(<div className="surface-primary"><ViewTabs view="mail" onPick={onPick} /></div>);

    fireEvent.click(screen.getByRole("tab", { name: "Attachments" }));

    expect(onPick).toHaveBeenCalledWith("attachments");
  });

  it("moves to the next tab with the arrow keys", () => {
    const onPick = vi.fn();
    render(<div className="surface-primary"><ViewTabs view="mail" onPick={onPick} /></div>);

    fireEvent.keyDown(screen.getByRole("tab", { name: "Mail" }), { key: "ArrowRight" });

    expect(onPick).toHaveBeenCalledWith("people");
    expect(screen.getByRole("tab", { name: "People" })).toHaveFocus();

    fireEvent.keyDown(screen.getByRole("tab", { name: "People" }), { key: "ArrowLeft" });
    expect(onPick).toHaveBeenLastCalledWith("mail");
  });

  it("shows the count of messages that left their folders", () => {
    render(<div className="surface-primary"><ViewTabs view="mail" onPick={vi.fn()} leftCount={214} /></div>);

    const left = screen.getByRole("tab", { name: /Left your folders/ });
    expect(within(left).getByText("214")).toBeInTheDocument();
  });
});

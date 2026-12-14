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
  "Moved or deleted",
];

describe("ViewTabs", () => {
  it("shows every view as one multiselector and marks the active one", () => {
    render(<div className="surface-primary"><ViewTabs view="mail" onPick={vi.fn()} /></div>);

    const group = screen.getByRole("radiogroup", { name: "Email backup views" });
    const tabs = within(group).getAllByRole("radio");
    expect(tabs).toHaveLength(LABELS.length);
    for (const label of LABELS) {
      expect(within(group).getByRole("radio", { name: new RegExp(label) })).toBeInTheDocument();
    }
    expect(within(group).getByRole("radio", { name: "Mail" })).toHaveAttribute("aria-checked", "true");
    expect(within(group).getByRole("radio", { name: "People" })).toHaveAttribute("aria-checked", "false");
  });

  it("sizes its segments to their labels so nothing truncates", () => {
    const { container } = render(
      <div className="surface-primary"><ViewTabs view="mail" onPick={vi.fn()} /></div>
    );

    const track = container.querySelector('[data-slot="segmented-control"]');
    expect(track).toHaveAttribute("data-layout", "fit");
    expect(track).toHaveClass("inline-flex");

    const people = screen.getByRole("radio", { name: "People" });
    expect(people).toHaveClass("shrink-0");
    expect(people.querySelector("span")).toHaveClass("whitespace-nowrap");
  });

  it("picks a view when its tab is clicked", () => {
    const onPick = vi.fn();
    render(<div className="surface-primary"><ViewTabs view="mail" onPick={onPick} /></div>);

    fireEvent.click(screen.getByRole("radio", { name: "Attachments" }));

    expect(onPick).toHaveBeenCalledWith("attachments");
  });

  it("moves to the next view with the arrow keys", () => {
    const onPick = vi.fn();
    render(<div className="surface-primary"><ViewTabs view="mail" onPick={onPick} /></div>);

    fireEvent.keyDown(screen.getByRole("radio", { name: "Mail" }), { key: "ArrowRight" });

    expect(onPick).toHaveBeenCalledWith("people");
    expect(screen.getByRole("radio", { name: "People" })).toHaveFocus();

    fireEvent.keyDown(screen.getByRole("radio", { name: "People" }), { key: "ArrowLeft" });
    expect(onPick).toHaveBeenLastCalledWith("mail");
  });

  it("shows the count of messages that left their folders", () => {
    render(<div className="surface-primary"><ViewTabs view="mail" onPick={vi.fn()} leftCount={214} /></div>);

    const left = screen.getByRole("radio", { name: /Moved or deleted/ });
    expect(within(left).getByText("214")).toBeInTheDocument();
  });
});

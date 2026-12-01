import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import PhoneNav from "./PhoneNav.jsx";

function renderNav(props = {}) {
  return render(
    <div className="surface-primary">
      <PhoneNav view="mail" onPick={vi.fn()} onMore={vi.fn()} {...props} />
    </div>,
  );
}

describe("PhoneNav", () => {
  it("shows the three views and More", () => {
    renderNav();

    expect(screen.getByRole("button", { name: "Mail" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "People" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Attachments" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More" })).toBeInTheDocument();
  });

  it("marks the active view", () => {
    renderNav({ view: "people" });

    expect(screen.getByRole("button", { name: "People" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Mail" })).not.toHaveAttribute("aria-current");
  });

  it("picks a view and opens More", () => {
    const onPick = vi.fn();
    const onMore = vi.fn();
    renderNav({ onPick, onMore });

    fireEvent.click(screen.getByRole("button", { name: "Attachments" }));
    expect(onPick).toHaveBeenCalledWith("attachments");

    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(onMore).toHaveBeenCalledTimes(1);
  });
});

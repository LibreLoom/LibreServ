import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import CheckMore from "./CheckMore.jsx";

describe("CheckMore", () => {
  it("uses the standard pill disclosure and its M3 motion recipes", () => {
    const { container } = render(
      <div className="surface-secondary">
        <CheckMore text="The details stay one step in." />
      </div>,
    );
    const button = screen.getByRole("button", { name: "Details" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveClass("m-press-row");
    const wrapper = button.closest("[data-slot=collapsible]");
    expect(wrapper).toHaveClass("rounded-large-element");
    expect(button.querySelector(".m-chevron")).toBeInTheDocument();
    const panel = container.querySelector('[data-slot="collapsible-panel"]');
    expect(panel).toHaveAttribute("data-open", "false");

    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(panel).toHaveAttribute("data-open", "true");
    expect(button.querySelector(".m-chevron")).toBeInTheDocument();
    expect(screen.getByText("The details stay one step in.")).toBeInTheDocument();
  });

  it("draws a server path with PathTrail instead of ASCII arrows", () => {
    const { container } = render(
      <div className="surface-secondary">
        <CheckMore text="Check it in Settings -> About -> Advanced -> Device token." />
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const panel = container.querySelector('[data-slot="collapsible-panel"]');
    expect(panel.querySelector('[data-slot="path-trail"]')).toBeInTheDocument();
    expect(screen.getByText("Device token")).toBeInTheDocument();
    expect(panel.textContent).not.toContain("->");
  });
});

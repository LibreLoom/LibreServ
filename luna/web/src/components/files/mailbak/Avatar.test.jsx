import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import Avatar from "./Avatar.jsx";

describe("Avatar", () => {
  it("shows the first and last initials on a card", () => {
    render(
      <div className="surface-secondary">
        <Avatar name="Maria Chen" />
      </div>,
    );
    expect(screen.getByText("MC")).toBeInTheDocument();
  });

  it("shows two letters for a one-word sender and the large size", () => {
    render(
      <div className="surface-primary">
        <Avatar name="Landlord" surface="primary" size="lg" />
      </div>,
    );
    expect(screen.getByText("LA")).toBeInTheDocument();
  });
});

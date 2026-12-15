import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import Callout from "./Callout";

describe("Callout", () => {
  it("draws a settings path in a string message with PathTrail", () => {
    const { container } = render(
      <Callout tone="warning">{"Fix this in Settings -> About -> Advanced."}</Callout>,
    );
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(container.querySelector('[data-slot="path-trail"]')).toBeInTheDocument();
    expect(container.textContent).not.toContain("->");
  });
});

import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import StepDots from "./StepDots.jsx";

describe("StepDots", () => {
  it("marks the current step and shows the N / M counter", () => {
    render(<StepDots steps={["Account", "Sign in", "Start"]} current={1} />);

    const group = screen.getByRole("group", { name: "Step 2 of 3: Sign in" });
    expect(group).toHaveTextContent("2 / 3");
    const bars = group.querySelectorAll(".m-dot");
    expect(bars[0]).toHaveClass("bg-primary/40");
    expect(bars[1]).toHaveClass("surface-primary", "w-5");
    expect(bars[2]).toHaveClass("bg-primary/15");
  });

  it("accepts { id, label } steps with a string current id", () => {
    render(
      <StepDots
        steps={[
          { id: "welcome", label: "Welcome" },
          { id: "done", label: "Done" },
        ]}
        current="done"
      />,
    );

    expect(screen.getByRole("group", { name: "Step 2 of 2: Done" })).toHaveTextContent("2 / 2");
  });

  it("renders nothing when current is outside steps", () => {
    const { container } = render(<StepDots steps={["A"]} current={3} />);
    expect(container).toBeEmptyDOMElement();
  });
});

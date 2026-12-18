import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import ChoiceIcon from "./ChoiceIcon.jsx";

describe("ChoiceIcon", () => {
  it.each(["confirm", "replace", "keep_both", "skip"])("draws the %s choice", (choice) => {
    const { container } = render(<ChoiceIcon choice={choice} />);
    expect(container.querySelector("svg")).toBeTruthy();
  });

  it("draws nothing for a choice it does not know", () => {
    const { container } = render(<ChoiceIcon choice="unknown" />);
    expect(container.querySelector("svg")).toBeNull();
  });
});

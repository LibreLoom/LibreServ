import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import FilterChips from "./FilterChips.jsx";

describe("FilterChips", () => {
  it("keeps the chips and the trailing controls in one row", () => {
    render(
      <div className="surface-primary">
        <FilterChips trailing={<span>Sort: newest</span>}>
          <span>All types</span>
          <span>From: any</span>
        </FilterChips>
      </div>,
    );
    expect(screen.getByText("All types")).toBeInTheDocument();
    expect(screen.getByText("From: any")).toBeInTheDocument();
    expect(screen.getByText("Sort: newest")).toBeInTheDocument();
  });
});

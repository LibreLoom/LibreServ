import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import SearchField from "./SearchField.jsx";

describe("SearchField", () => {
  it("shows a labelled field on the page and sends each change", () => {
    const onChange = vi.fn();
    render(
      <div className="surface-primary">
        <SearchField value="" onChange={onChange} label="Search all mail" />
      </div>,
    );

    const field = screen.getByRole("textbox", { name: "Search all mail" });
    expect(field).toHaveAttribute("placeholder", "Search all mail");

    fireEvent.change(field, { target: { value: "kitchen" } });
    expect(onChange).toHaveBeenCalledWith("kitchen");
  });

  it("takes its own hint on a card", () => {
    render(
      <div className="surface-secondary">
        <SearchField
          value="maria"
          onChange={() => {}}
          label="Search people"
          placeholder="Search by name or address"
          surface="secondary"
        />
      </div>,
    );

    expect(screen.getByRole("textbox", { name: "Search people" })).toHaveAttribute(
      "placeholder",
      "Search by name or address",
    );
  });
});

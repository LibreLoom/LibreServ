import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import PeopleRow from "./PeopleRow.jsx";

const cover = { thumb: "/thumb", x1: 0.1, y1: 0.1, x2: 0.5, y2: 0.5, width: 640, height: 480 };
/** @type {import("./PeopleRow.jsx").PersonEntry} */
const NAMED = { id: "p:1", kind: "person", name: "Emma", count: 3, can_edit: true, cover };
/** @type {import("./PeopleRow.jsx").PersonEntry} */
const UNNAMED = { id: "g:d1:g1", kind: "group", name: null, count: 2, can_edit: true, cover };

describe("PeopleRow", () => {
  it("renders nothing without people", () => {
    const { container } = render(<PeopleRow people={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("opens named people and names unnamed groups", () => {
    const onOpenPerson = vi.fn();
    const onNameGroup = vi.fn();
    const onShowAll = vi.fn();
    render(
      <PeopleRow
        people={[NAMED, UNNAMED]}
        onOpenPerson={onOpenPerson}
        onNameGroup={onNameGroup}
        onShowAll={onShowAll}
      />,
    );
    expect(screen.getByRole("region", { name: "People" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Emma" }));
    expect(onOpenPerson).toHaveBeenCalledWith(NAMED);
    fireEvent.click(screen.getByRole("button", { name: "Add name" }));
    expect(onNameGroup).toHaveBeenCalledWith(UNNAMED);
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(onShowAll).toHaveBeenCalledOnce();
  });
});

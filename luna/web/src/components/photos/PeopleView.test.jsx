import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import PeopleView from "./PeopleView.jsx";

const cover = { thumb: "/thumb", x1: 0.1, y1: 0.1, x2: 0.5, y2: 0.5, width: 640, height: 480 };
/** @type {import("./PeopleRow.jsx").PersonEntry} */
const EMMA = { id: "p:1", kind: "person", name: "Emma", count: 3, can_edit: true, cover };
/** @type {import("./PeopleRow.jsx").PersonEntry} */
const LIAM = { id: "p:2", kind: "person", name: "Liam", count: 1, can_edit: true, cover };
/** @type {import("./PeopleRow.jsx").PersonEntry} */
const GROUP = { id: "g:d1:g1", kind: "group", name: null, count: 2, can_edit: true, cover };
/** @type {import("./PeopleRow.jsx").PersonEntry} */
const HIDDEN = { id: "p:3", kind: "person", name: "Ana", count: 4, hidden: true, can_edit: true, cover };

describe("PeopleView", () => {
  it("shows an empty state when there are no people", () => {
    render(<PeopleView />);
    expect(screen.getByText("No people yet")).toBeInTheDocument();
    expect(screen.queryByLabelText("Search people")).not.toBeInTheDocument();
  });

  it("filters people by name and opens the chosen person", () => {
    const onOpenPerson = vi.fn();
    render(<PeopleView people={[EMMA, LIAM]} onOpenPerson={onOpenPerson} />);
    const search = screen.getByLabelText("Search people");
    fireEvent.change(search, { target: { value: "emm" } });
    expect(screen.getByRole("button", { name: "Emma" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Liam" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Emma" }));
    expect(onOpenPerson).toHaveBeenCalledWith(EMMA);

    fireEvent.change(search, { target: { value: "zzz" } });
    expect(screen.getByText("No people match")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Clear search" })[0]);
    expect(screen.getByRole("button", { name: "Liam" })).toBeInTheDocument();
  });

  it("names unnamed groups and reveals hidden people for unhiding", () => {
    const onNameGroup = vi.fn();
    const onUnhide = vi.fn();
    render(
      <PeopleView
        people={[GROUP]}
        hiddenPeople={[HIDDEN]}
        onNameGroup={onNameGroup}
        onUnhide={onUnhide}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add name" }));
    expect(onNameGroup).toHaveBeenCalledWith(GROUP);
    expect(screen.queryByText("Ana")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Show hidden people/ }));
    expect(screen.getByText("Ana")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(onUnhide).toHaveBeenCalledWith(HIDDEN);
    fireEvent.click(screen.getByRole("button", { name: /Hide hidden people/ }));
    expect(screen.queryByText("Ana")).not.toBeInTheDocument();
  });
});

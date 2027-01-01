import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import MergePeopleModal from "./MergePeopleModal.jsx";

const cover = { thumb: "/thumb", x1: 0.1, y1: 0.1, x2: 0.5, y2: 0.5, width: 640, height: 480 };
/** @type {import("./PeopleRow.jsx").PersonEntry} */
const PERSON = { id: "p:1", kind: "person", name: "Emma", count: 3, can_edit: true, cover };
/** @type {import("./PeopleRow.jsx").PersonEntry} */
const LIAM = { id: "p:2", kind: "person", name: "Liam", count: 1, can_edit: true, cover };
/** @type {import("./PeopleRow.jsx").PersonEntry} */
const ANA = { id: "p:3", kind: "person", name: "Ana", count: 2, can_edit: true, cover };

describe("MergePeopleModal", () => {
  it("excludes the current person, filters candidates, and merges", async () => {
    const onMerge = vi.fn();
    render(
      <MergePeopleModal
        open
        person={PERSON}
        candidates={[PERSON, LIAM, ANA]}
        onMerge={onMerge}
        onClose={vi.fn()}
      />,
    );
    await screen.findByRole("dialog", { name: "Merge with another person" });
    expect(screen.queryByRole("button", { name: "Merge with Emma" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search people"), { target: { value: "li" } });
    expect(screen.getByRole("button", { name: "Merge with Liam" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Merge with Ana" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Merge with Liam" }));
    expect(onMerge).toHaveBeenCalledWith(LIAM);
    fireEvent.change(screen.getByLabelText("Search people"), { target: { value: "zzz" } });
    expect(screen.getByText(/No people match/)).toBeInTheDocument();
  });

  it("says when there is nobody to merge with and shows errors", async () => {
    render(
      <MergePeopleModal
        open
        person={PERSON}
        candidates={[PERSON]}
        error="The merge did not finish."
        onClose={vi.fn()}
      />,
    );
    await screen.findByRole("dialog", { name: "Merge with another person" });
    expect(screen.getByText("No other people to merge with.")).toBeInTheDocument();
    expect(screen.getByText("The merge did not finish.")).toBeInTheDocument();
  });
});

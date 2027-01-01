import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import PersonFacesModal from "./PersonFacesModal.jsx";

const FACES = [
  { id: "f1", cover: { thumb: "/one", x1: 0.1, y1: 0.1, x2: 0.4, y2: 0.4, width: 100, height: 100 } },
  { id: "f2", cover: { thumb: "/two", x1: 0.2, y1: 0.2, x2: 0.5, y2: 0.5, width: 100, height: 100 } },
];

describe("PersonFacesModal", () => {
  it("selects faces and removes them from the person", async () => {
    const onRemove = vi.fn();
    render(
      <PersonFacesModal
        open
        person={{ id: "p:1", name: "Emma" }}
        faces={FACES}
        onRemove={onRemove}
        onClose={vi.fn()}
      />,
    );
    await screen.findByRole("dialog", { name: "Faces of Emma" });
    const remove = screen.getByRole("button", { name: "Remove from Emma" });
    expect(remove).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Face 1" }));
    expect(remove).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Face 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Face 1" }));
    expect(screen.getByRole("button", { name: "Face 1" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "Face 2" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(remove);
    expect(onRemove).toHaveBeenCalledWith(["f2"]);
  });

  it("handles an unnamed person, no faces, and errors", async () => {
    render(
      <PersonFacesModal
        open
        person={{ id: "p:2", name: null }}
        faces={[]}
        error="Could not load faces."
        onClose={vi.fn()}
      />,
    );
    await screen.findByRole("dialog", { name: "Faces of this person" });
    expect(screen.getByText("No faces to pick.")).toBeInTheDocument();
    expect(screen.getByText("Could not load faces.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove from this person" })).toBeDisabled();
  });
});

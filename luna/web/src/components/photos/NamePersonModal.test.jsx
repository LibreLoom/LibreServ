import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import NamePersonModal from "./NamePersonModal.jsx";

const cover = { thumb: "/thumb", x1: 0.1, y1: 0.1, x2: 0.5, y2: 0.5, width: 640, height: 480 };
/** @type {import("./PeopleRow.jsx").PersonEntry} */
const TARGET = { id: "g:d1:g1", kind: "group", name: null, count: 2, can_edit: true, cover };
/** @type {import("./PeopleRow.jsx").PersonEntry} */
const SUGGESTION = { id: "p:1", kind: "person", name: "Emma", count: 4, can_edit: true, cover };

describe("NamePersonModal", () => {
  it("names a group with the trimmed value", async () => {
    const onSave = vi.fn();
    render(<NamePersonModal open target={TARGET} onSave={onSave} onClose={vi.fn()} />);
    const dialog = await screen.findByRole("dialog", { name: "Name this person" });
    expect(dialog).toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "  Emma  " } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledWith("Emma");
  });

  it("prefills rename and offers a suggestion merge", async () => {
    const onSave = vi.fn();
    const onMerge = vi.fn();
    render(
      <NamePersonModal
        open
        mode="rename"
        target={{ ...TARGET, name: "Em" }}
        suggestions={[SUGGESTION]}
        onSave={onSave}
        onMerge={onMerge}
        onClose={vi.fn()}
      />,
    );
    await screen.findByRole("dialog", { name: "Rename person" });
    const input = screen.getByLabelText("Name");
    expect(input).toHaveValue("Em");
    fireEvent.click(screen.getByRole("button", { name: "Merge with Emma" }));
    expect(onMerge).toHaveBeenCalledWith(SUGGESTION);
    expect(screen.getByText("Looks like the same person")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith("Em");
  });

  it("shows an error and keeps Save disabled while busy", async () => {
    render(
      <NamePersonModal
        open
        target={TARGET}
        error="Could not save the name."
        busy
        onClose={vi.fn()}
      />,
    );
    await screen.findByRole("dialog", { name: "Name this person" });
    expect(screen.getByText("Could not save the name.")).toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  });
});

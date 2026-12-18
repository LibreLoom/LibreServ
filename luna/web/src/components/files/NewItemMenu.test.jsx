import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import NewItemMenu from "./NewItemMenu.jsx";
import { clearCreateUses, recordCreateUse } from "../../lib/createUsage.js";

const DAY = 24 * 60 * 60 * 1000;

describe("NewItemMenu", () => {
  beforeEach(() => clearCreateUses());

  it("opens a New menu with folder and text file", async () => {
    const onPick = vi.fn();
    render(<NewItemMenu onPick={onPick} />);
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    expect(await screen.findByRole("menuitem", { name: "Folder" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Text file" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Text file" }));
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: "text" }));
  });

  it("lists kinds alphabetically when nothing was used this week", async () => {
    render(<NewItemMenu onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Database",
      "Diagram",
      "Document",
      "Email backup",
      "Folder",
      "Form",
      "Presentation",
      "Spreadsheet",
      "Text file",
      "Whiteboard",
    ]);
  });

  it("puts the most used kinds first, then alphabetically", async () => {
    const now = Date.now();
    recordCreateUse("text", now);
    recordCreateUse("text", now);
    recordCreateUse("document", now);
    recordCreateUse("text", now - 8 * DAY);

    render(<NewItemMenu onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.slice(0, 4).map((item) => item.textContent)).toEqual([
      "Text file",
      "Document",
      "Database",
      "Diagram",
    ]);
  });

  it("skips the menu when only one kind is offered", () => {
    const onPick = vi.fn();
    render(<NewItemMenu ids={["folder"]} onPick={onPick} />);
    fireEvent.click(screen.getByRole("button", { name: "New folder" }));
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: "folder" }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("hides the Private kind by default", async () => {
    render(<NewItemMenu onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    await screen.findByRole("menuitem", { name: "Folder" });
    expect(screen.queryByRole("menuitem", { name: "Private folder" })).not.toBeInTheDocument();
  });

  it("offers Private folder when private folders are allowed (everyone but link guests)", async () => {
    const onPick = vi.fn();
    render(<NewItemMenu onPick={onPick} allowPrivate />);
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Private folder" }));
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: "private-folder", private: true }));
  });

  it("never adds Private to a folder-only picker", () => {
    render(<NewItemMenu ids={["folder"]} allowPrivate onPick={vi.fn()} />);
    expect(screen.getByRole("button", { name: "New folder" })).toBeInTheDocument();
  });
});

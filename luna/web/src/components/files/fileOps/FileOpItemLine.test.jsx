import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import FileOpItemLine from "./FileOpItemLine.jsx";
import { fileClash, folderClash, renderWithOps } from "./fileOpsTestUtils.jsx";

function line(ops, itemIndex = 0) {
  const result = renderWithOps(null, ops);
  const op = result.store.getState().ops[0];
  result.unmount();
  const again = renderWithOps(<div className="surface-primary p-3"><FileOpItemLine op={op} item={op.items[itemIndex]} /></div>, ops);
  return again;
}

const base = { id: "op1", kind: "upload", state: "running", destLabel: "Inbox" };

describe("FileOpItemLine", () => {
  it("shows a running upload with its percent and a cancel button", () => {
    line([{ ...base, items: [{ id: "i1", name: "a.txt", state: "uploading", size: 100, received: 40 }] }]);
    expect(screen.getByText("a.txt")).toBeTruthy();
    // The percentage is an odometer now, so its DOM text is every digit.
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("40");
    expect(screen.getByRole("button", { name: "Cancel uploading a.txt" })).toBeTruthy();
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("40");
  });

  it("asks what to do about a file that is already there", () => {
    line([{ ...base, state: "waiting", items: [fileClash("i1", "a.txt")] }]);
    expect(screen.getByText(/is already in/)).toBeTruthy();
    for (const label of ["Replace", "Keep both", "Skip"]) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
    }
  });

  it("puts each explanation on its button, not a separate info icon", () => {
    // A little ⓘ between the buttons broke the row into button-icon-button and
    // read as five things instead of three. The button itself is the term now.
    const { container } = line([{ ...base, state: "waiting", items: [fileClash("i1", "a.txt")] }]);
    expect(container.querySelector("[data-slot='info-hint']")).toBeNull();
    // Every button is still exactly one button — no control nested in another.
    for (const label of ["Replace", "Keep both", "Skip"]) {
      expect(screen.getAllByRole("button", { name: label })).toHaveLength(1);
    }
    expect(container.querySelectorAll("button button")).toHaveLength(0);
    // Replace and Keep both carry a definition; Skip has nothing to explain.
    expect(container.querySelectorAll("[data-slot='tooltip']")).toHaveLength(2);
    expect(container.querySelectorAll("span.underline")).toHaveLength(2);
  });

  it("opens a button's explanation from the button itself", async () => {
    line([{ ...base, state: "waiting", items: [fileClash("i1", "a.txt")] }]);
    fireEvent.pointerEnter(screen.getByRole("button", { name: "Replace" }), { pointerType: "mouse" });
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "The file that's there now is overwritten.",
    );
  });

  it("answers through the store", () => {
    const { store } = line([{ ...base, state: "waiting", items: [fileClash("i1", "a.txt")] }]);
    expect(() => fireEvent.click(screen.getByRole("button", { name: "Skip" }))).not.toThrow();
    expect(store.getState().ops).toHaveLength(1);
  });

  it("offers no Replace when a folder is in the way", () => {
    line([{ ...base, state: "waiting", items: [folderClash("i1", "Photos")] }]);
    expect(screen.queryByRole("button", { name: "Replace" })).toBeNull();
    expect(screen.getByRole("button", { name: "Keep both" })).toBeTruthy();
    expect(screen.getByText(/A folder named/)).toBeTruthy();
  });

  it("offers Try again for a failure that can be retried", () => {
    line([
      {
        ...base,
        state: "partial",
        items: [{ id: "i1", name: "a.txt", state: "failed", retryable: true, offline: true, error: null }],
      },
    ]);
    expect(screen.getByText(/Couldn't reach Luna/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
  });

  it("retries a refused upload in the same folder with the name entered in the dialog", async () => {
    const file = new File(["draft"], ".draft.part");
    const uploadFile = vi.fn(async (_drive, _file, _path, name) => ({ name }));
    const { store } = line([{
      ...base,
      driveId: "d1",
      state: "failed",
      source: { uploadFile },
      items: [{
        id: "i1", name: file.name, file, destPath: "Trip/Lisbon",
        state: "failed", renameable: true, error: "That file name can't be used. Try renaming it.",
      }],
    }]);
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const input = await screen.findByRole("textbox", { name: "File name" });
    const submit = screen.getByRole("button", { name: "Rename and upload" });
    fireEvent.change(input, { target: { value: "another/draft.txt" } });
    fireEvent.click(submit);
    expect(await screen.findByText("Enter a file name without slashes or hidden characters.")).toBeTruthy();
    expect(uploadFile).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "draft.txt" } });
    fireEvent.click(submit);
    await waitFor(() => expect(store.getState().ops[0].items[0].state).toBe("done"));
    expect(uploadFile).toHaveBeenCalledWith("d1", file, "Trip/Lisbon", "draft.txt", expect.objectContaining({ onConflict: undefined }));
  });

  it("gives the Remove button a body", () => {
    // It was a ghost: bare text with no chrome, sitting beside outlined
    // buttons, so it read as a label rather than something you could press.
    line([
      {
        ...base,
        state: "partial",
        items: [{ id: "i1", name: "locked.pdf", state: "failed", retryable: true, error: null }],
      },
    ]);
    const remove = screen.getByRole("button", { name: "Remove" });
    expect(remove.getAttribute("data-variant")).toBe("outline");
    expect(screen.getByRole("button", { name: "Try again" }).getAttribute("data-variant")).toBe("outline");
  });

  it("shows Luna's own words for a failed copy and no Try again when it can't be retried", () => {
    line([
      {
        ...base,
        kind: "copy",
        state: "failed",
        items: [{ id: "i1", name: "big.iso", state: "failed", retryable: false, error: "Inbox is full. Free up some space on it and try again." }],
      },
    ]);
    expect(screen.getByText(/Inbox is full/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

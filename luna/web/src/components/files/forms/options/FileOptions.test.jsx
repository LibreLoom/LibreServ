import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import FileOptions from "./FileOptions.jsx";

function setup(question, canWrite = true) {
  const onPatch = vi.fn();
  render(
    <div className="surface-primary p-4">
      <FileOptions question={{ id: "q1", ...question }} canWrite={canWrite} onPatch={onPatch} />
    </div>,
  );
  return onPatch;
}

describe("FileOptions", () => {
  it("patches allowedFiles from the segmented control", () => {
    const onPatch = setup({ type: "file", config: {} });
    fireEvent.click(screen.getByRole("radio", { name: "Photos only" }));
    expect(onPatch).toHaveBeenLastCalledWith({ config: { allowedFiles: "images" } });
    fireEvent.click(screen.getByRole("radio", { name: "PDFs only" }));
    expect(onPatch).toHaveBeenLastCalledWith({ config: { allowedFiles: "pdf" } });
    fireEvent.click(screen.getByRole("radio", { name: "Photos and PDFs" }));
    expect(onPatch).toHaveBeenLastCalledWith({ config: { allowedFiles: "both" } });
  });

  it("shows 10 MB by default and patches maxFileMb within 1 to 10", () => {
    const onPatch = setup({ type: "file", config: {} });
    const input = /** @type {HTMLInputElement} */ (screen.getByLabelText("Largest file (MB)"));
    expect(input.value).toBe("10");
    fireEvent.change(input, { target: { value: "5" } });
    expect(onPatch).toHaveBeenLastCalledWith({ config: { maxFileMb: 5 } });
    onPatch.mockClear();
    fireEvent.change(input, { target: { value: "0" } });
    fireEvent.change(input, { target: { value: "11" } });
    expect(onPatch).not.toHaveBeenCalled();
  });

  it("hides Most files for a single file question", () => {
    setup({ type: "file", config: {} });
    expect(screen.queryByLabelText("Most files")).toBeNull();
  });

  it("patches maxFiles within 1 to 20 for multi_file", () => {
    const onPatch = setup({ type: "multi_file", config: { maxFiles: 3 } });
    const input = /** @type {HTMLInputElement} */ (screen.getByLabelText("Most files"));
    expect(input.value).toBe("3");
    fireEvent.change(input, { target: { value: "20" } });
    expect(onPatch).toHaveBeenLastCalledWith({ config: { maxFiles: 20 } });
    onPatch.mockClear();
    fireEvent.change(input, { target: { value: "21" } });
    fireEvent.change(input, { target: { value: "0" } });
    expect(onPatch).not.toHaveBeenCalled();
  });

  it("does not patch without write access", () => {
    const onPatch = setup({ type: "multi_file", config: {} }, false);
    fireEvent.click(screen.getByRole("radio", { name: "PDFs only" }));
    expect(onPatch).not.toHaveBeenCalled();
    expect(/** @type {HTMLInputElement} */ (screen.getByLabelText("Most files")).disabled).toBe(true);
  });
});

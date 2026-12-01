import { describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import GeneralOptions from "./GeneralOptions.jsx";

function setup(question, canWrite = true) {
  const onPatch = vi.fn();
  render(
    <div className="surface-primary p-4">
      <GeneralOptions question={{ id: "q1", ...question }} canWrite={canWrite} onPatch={onPatch} />
    </div>,
  );
  fireEvent.click(screen.getByRole("button", { name: /More options/ }));
  return onPatch;
}

describe("GeneralOptions", () => {
  it("toggles hide the label", () => {
    const onPatch = setup({ type: "short_text", config: {} });
    fireEvent.click(screen.getByRole("switch", { name: "Hide the label" }));
    expect(onPatch).toHaveBeenCalledWith({ hideLabel: true });
  });

  it("writes the help text position", () => {
    const onPatch = setup({ type: "short_text", config: {} });
    fireEvent.click(screen.getByRole("radio", { name: "Above" }));
    expect(onPatch).toHaveBeenCalledWith({ helpPosition: "above" });
  });

  it("writes and clears a text starting answer", () => {
    const onPatch = setup({ type: "short_text", config: {} });
    const input = screen.getByLabelText("Starting answer");
    fireEvent.change(input, { target: { value: "Hello" } });
    expect(onPatch).toHaveBeenCalledWith({ prefill: "Hello" });
  });

  it("clears a text starting answer to null", () => {
    const onPatch = setup({ type: "short_text", config: {}, prefill: "Hello" });
    fireEvent.change(screen.getByLabelText("Starting answer"), { target: { value: "" } });
    expect(onPatch).toHaveBeenLastCalledWith({ prefill: null });
  });

  it("picks a starting answer from a choice question's options", () => {
    const onPatch = setup({ type: "choice", config: { options: ["Cat", "Bird"] } });
    fireEvent.click(screen.getByRole("button", { name: /Starting answer/ }));
    fireEvent.click(screen.getByText("Bird"));
    expect(onPatch).toHaveBeenCalledWith({ prefill: "Bird" });
  });

  it("hides the starting answer for types that cannot have one", () => {
    for (const type of ["file", "multi_file", "signature", "uuid", "auto_id", "matrix", "ranking"]) {
      cleanup();
      setup({ type, config: {} });
      expect(screen.queryByText("Starting answer")).toBeNull();
    }
  });

  it("shows shuffle for option types and patches config", () => {
    const onPatch = setup({ type: "dropdown", config: { options: ["A"] } });
    fireEvent.click(screen.getByRole("switch", { name: "Shuffle options" }));
    expect(onPatch).toHaveBeenCalledWith({ config: { shuffle: true } });
  });

  it("has no shuffle for text", () => {
    setup({ type: "short_text", config: {} });
    expect(screen.queryByRole("switch", { name: "Shuffle options" })).toBeNull();
  });

  it("writes the date options", () => {
    const onPatch = setup({ type: "date", config: {} });
    fireEvent.click(screen.getByRole("switch", { name: "Include the time" }));
    expect(onPatch).toHaveBeenLastCalledWith({ config: { includeTime: true } });
    fireEvent.click(screen.getByRole("switch", { name: "Block past dates" }));
    expect(onPatch).toHaveBeenLastCalledWith({ config: { noPast: true } });
    fireEvent.click(screen.getByRole("switch", { name: "Block future dates" }));
    expect(onPatch).toHaveBeenLastCalledWith({ config: { noFuture: true } });
    fireEvent.click(screen.getByRole("switch", { name: "Start with today's date" }));
    expect(onPatch).toHaveBeenLastCalledWith({ config: { prefillToday: true } });
  });

  it("omits include the time for date ranges", () => {
    setup({ type: "date_range", config: {} });
    expect(screen.queryByRole("switch", { name: "Include the time" })).toBeNull();
    expect(screen.getByRole("switch", { name: "Block past dates" })).toBeTruthy();
  });

  it("disables controls without write access", () => {
    setup({ type: "short_text", config: {} }, false);
    expect(/** @type {HTMLInputElement} */ (screen.getByLabelText("Starting answer")).disabled).toBe(true);
  });
});

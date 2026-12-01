import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import ScaleOptions from "./ScaleOptions.jsx";

function setup(question, canWrite = true) {
  const onPatch = vi.fn();
  render(
    <div className="surface-primary p-4">
      <ScaleOptions question={{ id: "q1", ...question }} canWrite={canWrite} onPatch={onPatch} />
    </div>,
  );
  return onPatch;
}

const RANGE_ERROR = "The lowest value has to be smaller than the highest.";

describe("ScaleOptions", () => {
  it("patches the number of stars within 3 to 10", () => {
    const onPatch = setup({ type: "rating", config: { max: 5 } });
    const input = screen.getByLabelText("Number of stars");
    fireEvent.change(input, { target: { value: "7" } });
    expect(onPatch).toHaveBeenCalledWith({ config: { max: 7 } });
    onPatch.mockClear();
    fireEvent.change(input, { target: { value: "2" } });
    fireEvent.change(input, { target: { value: "11" } });
    expect(onPatch).not.toHaveBeenCalled();
  });

  it("patches the scale lowest number from the segmented control", () => {
    const onPatch = setup({ type: "scale", config: { min: 1, max: 5 } });
    fireEvent.click(screen.getByRole("radio", { name: "0" }));
    expect(onPatch).toHaveBeenCalledWith({ config: { min: 0 } });
  });

  it("patches the scale highest number and labels", () => {
    const onPatch = setup({ type: "scale", config: { min: 1, max: 5 } });
    fireEvent.change(screen.getByLabelText("Highest number"), { target: { value: "10" } });
    expect(onPatch).toHaveBeenCalledWith({ config: { max: 10 } });
    fireEvent.change(screen.getByLabelText("Label for lowest"), { target: { value: "Bad" } });
    expect(onPatch).toHaveBeenLastCalledWith({ config: { minLabel: "Bad" } });
  });

  it("clears the highest label to null", () => {
    const onPatch = setup({ type: "scale", config: { min: 1, max: 5, maxLabel: "Top" } });
    fireEvent.change(screen.getByLabelText("Label for highest"), { target: { value: "" } });
    expect(onPatch).toHaveBeenLastCalledWith({ config: { maxLabel: null } });
  });

  it("rejects a scale highest number of 1 with the range error", () => {
    const onPatch = setup({ type: "scale", config: { min: 1, max: 5 } });
    fireEvent.change(screen.getByLabelText("Highest number"), { target: { value: "1" } });
    expect(onPatch).not.toHaveBeenCalled();
    expect(screen.getByText(RANGE_ERROR)).toBeTruthy();
  });

  it("patches slider minimum, maximum and step", () => {
    const onPatch = setup({ type: "slider", config: { min: 0, max: 100, step: 1 } });
    fireEvent.change(screen.getByLabelText("Minimum"), { target: { value: "10" } });
    expect(onPatch).toHaveBeenLastCalledWith({ config: { min: 10 } });
    fireEvent.change(screen.getByLabelText("Maximum"), { target: { value: "200" } });
    expect(onPatch).toHaveBeenLastCalledWith({ config: { max: 200 } });
    fireEvent.change(screen.getByLabelText("Step"), { target: { value: "5" } });
    expect(onPatch).toHaveBeenLastCalledWith({ config: { step: 5 } });
  });

  it("does not patch an invalid slider range and shows an error", () => {
    const onPatch = setup({ type: "slider", config: { min: 0, max: 100, step: 1 } });
    fireEvent.change(screen.getByLabelText("Minimum"), { target: { value: "100" } });
    expect(onPatch).not.toHaveBeenCalled();
    expect(screen.getByText(RANGE_ERROR)).toBeTruthy();
  });

  it("does not patch a step of zero or less", () => {
    const onPatch = setup({ type: "slider", config: { min: 0, max: 100, step: 1 } });
    fireEvent.change(screen.getByLabelText("Step"), { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText("Step"), { target: { value: "-2" } });
    expect(onPatch).not.toHaveBeenCalled();
  });

  it("shows no error for a valid range", () => {
    setup({ type: "slider", config: { min: 0, max: 10, step: 1 } });
    expect(screen.queryByText(RANGE_ERROR)).toBeNull();
  });

  it("disables controls without write access", () => {
    setup({ type: "slider", config: {} }, false);
    expect(/** @type {HTMLInputElement} */ (screen.getByLabelText("Minimum")).disabled).toBe(true);
  });
});

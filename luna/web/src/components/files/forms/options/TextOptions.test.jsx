import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import TextOptions from "./TextOptions.jsx";

function setup(question, canWrite = true) {
  const onPatch = vi.fn();
  render(
    <div className="surface-primary p-4">
      <TextOptions question={{ id: "q1", ...question }} canWrite={canWrite} onPatch={onPatch} />
    </div>,
  );
  return onPatch;
}

describe("TextOptions", () => {
  it("patches the placeholder and clears it when empty", () => {
    const onPatch = setup({ type: "short_text", config: { placeholder: "Hi" } });
    const input = screen.getByLabelText("Placeholder");
    fireEvent.change(input, { target: { value: "Your name" } });
    expect(onPatch).toHaveBeenCalledWith({ config: { placeholder: "Your name" } });
    fireEvent.change(input, { target: { value: "" } });
    expect(onPatch).toHaveBeenLastCalledWith({ config: { placeholder: null } });
  });

  it("patches maximum characters and clears when empty", () => {
    const onPatch = setup({ type: "long_text", config: { maxLength: 50 } });
    const input = screen.getByLabelText("Maximum characters");
    fireEvent.change(input, { target: { value: "120" } });
    expect(onPatch).toHaveBeenCalledWith({ config: { maxLength: 120 } });
    fireEvent.change(input, { target: { value: "" } });
    expect(onPatch).toHaveBeenLastCalledWith({ config: { maxLength: null } });
  });

  it("toggles several lines for short text", () => {
    const onPatch = setup({ type: "short_text", config: {} });
    fireEvent.click(screen.getByRole("switch", { name: "Several lines" }));
    expect(onPatch).toHaveBeenCalledWith({ config: { multiline: true } });
  });

  it("writes a preset mask from the format dropdown", () => {
    const onPatch = setup({ type: "short_text", config: {} });
    fireEvent.click(screen.getByRole("button", { name: /Input format/ }));
    fireEvent.click(screen.getByText("ZIP code 99999"));
    expect(onPatch).toHaveBeenCalledWith({ config: { mask: "99999" } });
  });

  it("reveals a custom format input and writes its mask", () => {
    const onPatch = setup({ type: "short_text", config: {} });
    expect(screen.queryByLabelText("Custom format")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Input format/ }));
    fireEvent.click(screen.getByText("Custom"));
    fireEvent.change(screen.getByLabelText("Custom format"), { target: { value: "aa-99" } });
    expect(onPatch).toHaveBeenCalledWith({ config: { mask: "aa-99" } });
  });

  it("shows a saved non-preset mask as custom", () => {
    setup({ type: "short_text", config: { mask: "aa-99" } });
    expect(/** @type {HTMLInputElement} */ (screen.getByLabelText("Custom format")).value).toBe("aa-99");
  });

  it("shows only placeholder and maximum characters for other types", () => {
    setup({ type: "email", config: {} });
    expect(screen.getByLabelText("Placeholder")).toBeTruthy();
    expect(screen.getByLabelText("Maximum characters")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByText("Input format")).toBeNull();
  });

  it("disables controls without write access", () => {
    setup({ type: "short_text", config: {} }, false);
    expect(/** @type {HTMLInputElement} */ (screen.getByLabelText("Placeholder")).disabled).toBe(true);
  });
});

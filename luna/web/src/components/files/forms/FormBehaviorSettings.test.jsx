import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import FormBehaviorSettings from "./FormBehaviorSettings.jsx";

function setup(settings = {}, props = {}) {
  const onSetting = vi.fn();
  render(<FormBehaviorSettings settings={settings} canWrite onSetting={onSetting} {...props} />);
  return { onSetting };
}

describe("FormBehaviorSettings", () => {
  it("edits the submit button text", () => {
    const { onSetting } = setup();
    const input = screen.getByLabelText("Submit button text");
    expect(input).toHaveAttribute("placeholder", "Submit");
    fireEvent.change(input, { target: { value: "Send" } });
    expect(onSetting).toHaveBeenCalledWith("submitText", "Send");
  });

  it("saves a valid redirect address and clears it when emptied", () => {
    const { onSetting } = setup({ redirectUrl: "https://a.example" });
    const input = screen.getByLabelText("Go to a web address after sending");
    fireEvent.change(input, { target: { value: "https://example.com/thanks" } });
    expect(onSetting).toHaveBeenCalledWith("redirectUrl", "https://example.com/thanks");
    fireEvent.change(input, { target: { value: "" } });
    expect(onSetting).toHaveBeenLastCalledWith("redirectUrl", "");
  });

  it("shows an error and does not save an invalid redirect address", () => {
    const { onSetting } = setup();
    fireEvent.change(screen.getByLabelText("Go to a web address after sending"), {
      target: { value: "javascript:alert(1)" },
    });
    expect(screen.getByText("Use a web address that starts with https:// or http://.")).toBeInTheDocument();
    expect(onSetting).not.toHaveBeenCalled();
  });

  it("toggles another response and shows its button text only when on", () => {
    const { onSetting } = setup();
    expect(screen.queryByLabelText("Button text")).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Allow another response" }));
    expect(onSetting).toHaveBeenCalledWith("allowRefill", true);
  });

  it("edits the refill button text when another response is allowed", () => {
    const { onSetting } = setup({ allowRefill: true });
    fireEvent.change(screen.getByLabelText("Button text"), { target: { value: "Again" } });
    expect(onSetting).toHaveBeenCalledWith("refillText", "Again");
  });

  it("toggles filling answers from the link", () => {
    const { onSetting } = setup({ prefillFromUrl: false });
    fireEvent.click(screen.getByRole("switch", { name: "Fill answers from the link" }));
    expect(onSetting).toHaveBeenCalledWith("prefillFromUrl", true);
  });

  it("saves the number of days only when the field is left or Enter is pressed", () => {
    const { onSetting } = setup({ autoDeleteDays: 7 });
    const input = screen.getByLabelText("Delete answers after");
    fireEvent.change(input, { target: { value: "3" } });
    fireEvent.change(input, { target: { value: "30" } });
    expect(onSetting).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(onSetting).toHaveBeenCalledTimes(1);
    expect(onSetting).toHaveBeenCalledWith("autoDeleteDays", 30);
    fireEvent.change(input, { target: { value: "99999" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSetting).toHaveBeenLastCalledWith("autoDeleteDays", 3650);
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(onSetting).toHaveBeenLastCalledWith("autoDeleteDays", 0);
  });

  it("asks before turning automatic deletion on, and saves only after a yes", () => {
    const { onSetting } = setup({ autoDeleteDays: 0 });
    const input = screen.getByLabelText("Delete answers after");
    fireEvent.change(input, { target: { value: "7" } });
    fireEvent.blur(input);
    expect(onSetting).not.toHaveBeenCalled();
    expect(screen.getByText("Delete old answers automatically?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    expect(onSetting).toHaveBeenCalledTimes(1);
    expect(onSetting).toHaveBeenCalledWith("autoDeleteDays", 7);
  });

  it("puts the old number back when the person says no to automatic deletion", async () => {
    const { onSetting } = setup({ autoDeleteDays: 30 });
    const input = screen.getByLabelText("Delete answers after");
    fireEvent.change(input, { target: { value: "7" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("Delete old answers automatically?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    // The dialog closes with an exit animation, so the number goes back a moment later.
    await waitFor(() => expect(input).toHaveValue("30"));
    expect(onSetting).not.toHaveBeenCalled();
  });

  it("edits the closed and full messages", () => {
    const { onSetting } = setup();
    fireEvent.change(screen.getByLabelText("Closed message"), { target: { value: "Closed" } });
    expect(onSetting).toHaveBeenCalledWith("closedMessage", "Closed");
    fireEvent.change(screen.getByLabelText("Full message"), { target: { value: "Full" } });
    expect(onSetting).toHaveBeenCalledWith("fullMessage", "Full");
  });

  it("toggles saving unfinished answers, on by default", () => {
    const { onSetting } = setup();
    const toggle = screen.getByRole("switch", { name: "Save unfinished answers on this device" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    expect(onSetting).toHaveBeenCalledWith("autoSave", false);
  });

  it("disables every control for readers", () => {
    setup({ allowRefill: true }, { canWrite: false });
    expect(screen.getByLabelText("Submit button text")).toBeDisabled();
    expect(screen.getByRole("switch", { name: "Allow another response" })).toBeDisabled();
    expect(screen.getByLabelText("Delete answers after")).toBeDisabled();
  });
});

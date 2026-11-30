import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import PaymentKeyCard, { ASK_CHATGPT_URL, FIXED_PROMPT, STRIPE_KEY_GUIDE_URL } from "./PaymentKeyCard.jsx";

function setup(props = {}) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  const onRemove = vi.fn();
  render(
    <PaymentKeyCard status={{ saved: false, mode: null }} canWrite onSave={onSave} onRemove={onRemove} {...props} />,
  );
  return { onSave, onRemove };
}

describe("PaymentKeyCard", () => {
  it("shows not saved and no Replace or Remove", () => {
    setup();
    expect(screen.getByText("Not saved")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save key" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Replace" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("shows saved in test and live mode", () => {
    const { unmount } = render(
      <PaymentKeyCard status={{ saved: true, mode: "test" }} canWrite onSave={vi.fn()} onRemove={vi.fn()} />,
    );
    expect(screen.getByText("Saved, test mode")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Replace" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();
    unmount();
    render(<PaymentKeyCard status={{ saved: true, mode: "live" }} canWrite onSave={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.getByText("Saved, live mode")).toBeInTheDocument();
  });

  it("hides the input and buttons for readers but keeps the status and links", () => {
    setup({ canWrite: false, status: { saved: true, mode: "live" } });
    expect(screen.getByText("Saved, live mode")).toBeInTheDocument();
    expect(screen.queryByLabelText("Stripe key")).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(screen.getByRole("link", { name: "Stripe key guide" })).toBeInTheDocument();
  });

  it("saves the key from a password input and clears it", async () => {
    const { onSave } = setup();
    const input = screen.getByLabelText("Stripe key");
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveAttribute("autocomplete", "off");
    fireEvent.change(input, { target: { value: "rk_test_123" } });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("rk_test_123"));
    expect(input).toHaveValue("");
    expect(document.body.textContent).not.toContain("rk_test_123");
  });

  it("keeps the pasted key when the save fails", async () => {
    const { onSave } = setup();
    onSave.mockResolvedValueOnce(false);
    const input = screen.getByLabelText("Stripe key");
    fireEvent.change(input, { target: { value: "rk_live_abc" } });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(input).toHaveValue("rk_live_abc");
    onSave.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(input).toHaveValue("rk_live_abc");
  });

  it("refuses a key that is not restricted without sending it", () => {
    const { onSave } = setup();
    fireEvent.change(screen.getByLabelText("Stripe key"), { target: { value: "sk_live_abc" } });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/not a restricted key/)).toBeInTheDocument();
  });

  it("does not save an empty key", () => {
    const { onSave } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    expect(onSave).not.toHaveBeenCalled();
  });

  it("calls onRemove", () => {
    const { onRemove } = setup({ status: { saved: true, mode: "test" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it("shows an error", () => {
    setup({ error: "Stripe rejected that key." });
    expect(screen.getByText("Stripe rejected that key.")).toBeInTheDocument();
  });

  it("links to the guide and a fixed ChatGPT prompt in a new tab", () => {
    setup();
    const guide = screen.getByRole("link", { name: "Stripe key guide" });
    expect(guide).toHaveAttribute("href", STRIPE_KEY_GUIDE_URL);
    expect(guide).toHaveAttribute("target", "_blank");
    expect(guide).toHaveAttribute("rel", "noopener noreferrer");
    const ask = screen.getByRole("link", { name: "Ask ChatGPT" });
    expect(ask).toHaveAttribute("href", `https://chatgpt.com/?prompt=${encodeURIComponent(FIXED_PROMPT)}`);
    expect(ASK_CHATGPT_URL).toBe(ask.getAttribute("href"));
    expect(ask).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("says the key stays on this Luna", () => {
    setup();
    expect(screen.getByText("Luna keeps the key on this Luna and never shows it again.")).toBeInTheDocument();
  });
});

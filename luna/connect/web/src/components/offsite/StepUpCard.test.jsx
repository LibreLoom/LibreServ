import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StepUpCard } from "./StepUpCard.jsx";
import { startStepUp } from "../../lib/stepUp.js";

vi.mock("../../lib/stepUp.js", async (importOriginal) => ({
  ...(await importOriginal()),
  startStepUp: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("StepUpCard", () => {
  it("asks for an emailed confirmation link without a password", async () => {
    startStepUp.mockResolvedValue({ sent: true, email: "o***@example.com" });
    const refresh = vi.fn();
    render(<StepUpCard stepUp={{ refresh }} />);
    expect(screen.queryByLabelText(/password/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send confirmation email" }));
    expect(await screen.findByText("o***@example.com")).toBeTruthy();
    expect(startStepUp).toHaveBeenCalledWith();
    expect(screen.getByText(/Open it in this browser/)).toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("refreshes when the browser was already confirmed", async () => {
    startStepUp.mockResolvedValue({ stepped_up: true, expires_at: 1 });
    const refresh = vi.fn().mockResolvedValue({});
    render(<StepUpCard stepUp={{ refresh }} />);
    fireEvent.click(screen.getByRole("button", { name: "Send confirmation email" }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it("shows a send failure inline", async () => {
    startStepUp.mockRejectedValue(new Error("Email is not set up on this Luna Connect site. Contact support."));
    render(<StepUpCard stepUp={{ refresh: vi.fn() }} />);
    fireEvent.click(screen.getByRole("button", { name: "Send confirmation email" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Email is not set up on this Luna Connect site. Contact support.",
    );
  });

  it("Start over returns to the send-link prompt", async () => {
    startStepUp.mockResolvedValue({ sent: true, email: "o***@example.com" });
    render(<StepUpCard stepUp={{ refresh: vi.fn() }} />);
    fireEvent.click(screen.getByRole("button", { name: "Send confirmation email" }));
    fireEvent.click(await screen.findByRole("button", { name: "Start over" }));
    expect(screen.getByRole("button", { name: "Send confirmation email" })).toBeTruthy();
    expect(screen.queryByLabelText(/password/i)).toBeNull();
  });
});

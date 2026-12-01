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
  it("asks for the password and sends the confirmation email", async () => {
    startStepUp.mockResolvedValue({ sent: true, email: "o***@example.com" });
    const refresh = vi.fn();
    render(<StepUpCard stepUp={{ refresh }} />);
    fireEvent.change(screen.getByLabelText("Luna Connect password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Send confirmation email" }));
    expect(await screen.findByText("o***@example.com")).toBeTruthy();
    expect(startStepUp).toHaveBeenCalledWith("secret");
    expect(screen.getByText(/Open it in this browser/)).toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("refreshes when the browser was already confirmed", async () => {
    startStepUp.mockResolvedValue({ stepped_up: true, expires_at: 1 });
    const refresh = vi.fn().mockResolvedValue({});
    render(<StepUpCard stepUp={{ refresh }} />);
    fireEvent.change(screen.getByLabelText("Luna Connect password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Send confirmation email" }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it("shows a wrong-password message inline", async () => {
    startStepUp.mockRejectedValue(new Error("That password is wrong. No confirmation email was sent."));
    render(<StepUpCard stepUp={{ refresh: vi.fn() }} />);
    fireEvent.change(screen.getByLabelText("Luna Connect password"), { target: { value: "nope" } });
    fireEvent.click(screen.getByRole("button", { name: "Send confirmation email" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That password is wrong. No confirmation email was sent.",
    );
  });

  it("Start over returns to the password form", async () => {
    startStepUp.mockResolvedValue({ sent: true, email: "o***@example.com" });
    render(<StepUpCard stepUp={{ refresh: vi.fn() }} />);
    fireEvent.change(screen.getByLabelText("Luna Connect password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Send confirmation email" }));
    fireEvent.click(await screen.findByRole("button", { name: "Start over" }));
    expect(screen.getByLabelText("Luna Connect password")).toBeTruthy();
  });
});

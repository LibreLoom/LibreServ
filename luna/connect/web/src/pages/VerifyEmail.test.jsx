import { beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import VerifyEmail from "./VerifyEmail.jsx";
import { api } from "../api.js";

const markEmailVerified = vi.fn();
const auth = vi.hoisted(() => ({ ready: true }));

vi.mock("../api.js", () => ({
  api: vi.fn(),
}));

vi.mock("../context/AuthContext.jsx", () => ({
  useAuth: () => ({
    markEmailVerified,
    refresh: vi.fn(),
    ready: auth.ready,
  }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  auth.ready = true;
  window.history.replaceState(null, "", "/verify-email");
});

function renderPage(path = "/verify-email") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <VerifyEmail />
    </MemoryRouter>,
  );
}

describe("VerifyEmail", () => {
  it("confirms a step-up link without marking the email verified", async () => {
    window.history.replaceState(null, "", "/verify-email#token=abc");
    api.mockResolvedValue({ purpose: "step_up", message: "You're confirmed." });
    renderPage();
    expect(await screen.findByText("You're confirmed!")).toBeTruthy();
    expect(api).toHaveBeenCalledWith("/api/v1/account/verify-email", expect.objectContaining({ method: "POST" }));
    expect(markEmailVerified).not.toHaveBeenCalled();
    // Clearing the fragment must not turn the success into a missing-link error.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText("You're confirmed!")).toBeTruthy();
    expect(screen.queryByText("Confirmation failed")).toBeNull();
  });

  it("posts a one-time step-up token only once under StrictMode", async () => {
    window.history.replaceState(null, "", "/verify-email#token=abc");
    api.mockResolvedValue({ purpose: "step_up", message: "You're confirmed." });
    render(
      <StrictMode>
        <MemoryRouter initialEntries={["/verify-email"]}>
          <VerifyEmail />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(await screen.findByText("You're confirmed!")).toBeTruthy();
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("verifies the email through the query token as before", async () => {
    api.mockResolvedValue({ purpose: "verify_email", message: "Your email is verified." });
    renderPage("/verify-email?token=abc");
    expect(await screen.findByText("Email verified!")).toBeTruthy();
    expect(markEmailVerified).toHaveBeenCalled();
  });

  it("states the email is confirmed once and sends the visitor to sign in", async () => {
    api.mockResolvedValue({ purpose: "verify_email" });
    render(
      <MemoryRouter initialEntries={["/verify-email?token=abc"]}>
        <Routes>
          <Route path="/verify-email" element={<VerifyEmail />} />
          <Route path="/login" element={<div>Sign-in page</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Email verified!")).toBeTruthy();
    expect(screen.queryByText(/email address is confirmed/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Sign in to continue" }));
    expect(await screen.findByText("Sign-in page")).toBeTruthy();
  });

  it("shows the server sentence when the link is dead", async () => {
    api.mockRejectedValue(new Error("This link is invalid or has expired. Request a new one."));
    renderPage("/verify-email?token=abc");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This link is invalid or has expired. Request a new one.",
    );
  });

  it("shows an error when the link has no token", async () => {
    renderPage();
    expect((await screen.findByText("Verification failed")).textContent).toBe("Verification failed");
    expect(api).not.toHaveBeenCalled();
  });

  it("waits for the auth request before posting the token", async () => {
    auth.ready = false;
    api.mockResolvedValue({ purpose: "verify_email" });
    const view = renderPage("/verify-email?token=abc");

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api).not.toHaveBeenCalled();

    auth.ready = true;
    view.rerender(
      <MemoryRouter initialEntries={["/verify-email?token=abc"]}>
        <VerifyEmail />
      </MemoryRouter>,
    );
    expect(await screen.findByText("Email verified!")).toBeTruthy();
    expect(api).toHaveBeenCalledTimes(1);
  });
});

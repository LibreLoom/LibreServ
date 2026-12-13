import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import ResetPasswordPage from "./ResetPasswordPage.jsx";
import { api } from "../api.js";

vi.mock("../api.js", () => ({
  api: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/reset-password");
});

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/reset-password"]}>
      <ResetPasswordPage />
    </MemoryRouter>,
  );
}

describe("ResetPasswordPage", () => {
  it("requests a reset link by email", async () => {
    api.mockResolvedValue({ ok: true });
    renderPage();

    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "owner@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Send reset link" }));

    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/account/password-reset/request", {
      method: "POST",
      body: JSON.stringify({ email: "owner@example.com" }),
    }));
    expect(await screen.findByText("If an account exists for that email, a reset link is on its way.")).toBeTruthy();
  });

  it("confirms a new password from the fragment token", async () => {
    window.history.replaceState(null, "", "/reset-password#token=abc123");
    api.mockResolvedValue({ ok: true });
    renderPage();

    fireEvent.change(screen.getByLabelText(/^New password$/), { target: { value: "newpassword123" } });
    fireEvent.change(screen.getByLabelText(/^New password again$/), { target: { value: "newpassword123" } });
    fireEvent.click(screen.getByRole("button", { name: "Set new password" }));

    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/account/password-reset/confirm", {
      method: "POST",
      body: JSON.stringify({ token: "abc123", password: "newpassword123" }),
    }));
    expect(await screen.findByText(/Your password is changed/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
    expect(window.location.hash).toBe("");
  });

  it("gives the sign-out consequence before the submit button", () => {
    window.history.replaceState(null, "", "/reset-password#token=abc123");
    renderPage();

    const note = screen.getByText("This signs this account out everywhere.");
    const submit = screen.getByRole("button", { name: "Set new password" });
    expect(note.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("refuses mismatched passwords without a request", async () => {
    window.history.replaceState(null, "", "/reset-password#token=abc123");
    renderPage();

    fireEvent.change(screen.getByLabelText(/^New password$/), { target: { value: "newpassword123" } });
    fireEvent.change(screen.getByLabelText(/^New password again$/), { target: { value: "otherpassword123" } });
    fireEvent.click(screen.getByRole("button", { name: "Set new password" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Those passwords do not match.");
    expect(api).not.toHaveBeenCalled();
  });

  it("shows the server sentence when the token is dead", async () => {
    window.history.replaceState(null, "", "/reset-password#token=abc123");
    api.mockRejectedValue(new Error("This reset link is invalid or has expired. Request a new one."));
    renderPage();

    fireEvent.change(screen.getByLabelText(/^New password$/), { target: { value: "newpassword123" } });
    fireEvent.change(screen.getByLabelText(/^New password again$/), { target: { value: "newpassword123" } });
    fireEvent.click(screen.getByRole("button", { name: "Set new password" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This reset link is invalid or has expired. Request a new one.",
    );
  });
});

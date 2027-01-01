import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Login from "./Login.jsx";

const login = vi.fn();
const refresh = vi.fn();

vi.mock("../context/AuthContext.jsx", () => ({
  useAuth: () => ({ login, refresh }),
}));

vi.mock("../context/ThemeContext.jsx", () => ({
  useTheme: () => ({ toggle: vi.fn() }),
}));

function mount() {
  return render(
    <MemoryRouter>
      <Login />
    </MemoryRouter>,
  );
}

describe("Login", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    login.mockResolvedValue({ ok: true });
    refresh.mockResolvedValue(null);
  });

  it("asks only for an email and sends a sign-in link without a password", async () => {
    mount();
    expect(screen.queryByLabelText(/password/i)).toBeNull();
    expect(screen.queryByRole("link", { name: /forgot your password/i })).toBeNull();

    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "owner@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /Email me a sign-in link/i }));

    expect(await screen.findByRole("heading", { name: "Check your inbox" })).toBeTruthy();
    expect(login).toHaveBeenCalledWith("owner@example.com");
    expect(screen.getByText("owner@example.com")).toBeTruthy();
    expect(screen.getByText(/If an account exists for/i)).toBeTruthy();
    expect(screen.getByText(/Open the link in this browser to sign in/i)).toBeTruthy();
    expect(screen.queryByLabelText(/password/i)).toBeNull();
    expect(screen.queryByRole("link", { name: "Back to sign in" })).toBeNull();
  });

  it("shows a send failure inline and lets the person try another email", async () => {
    login.mockRejectedValueOnce(new Error("Could not send the sign-in link. Check the email and try again."));
    mount();
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "owner@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /Email me a sign-in link/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not send the sign-in link. Check the email and try again.",
    );
    expect(screen.getByLabelText("Email")).toBeTruthy();

    login.mockResolvedValueOnce({ ok: true });
    fireEvent.click(screen.getByRole("button", { name: /Email me a sign-in link/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Use a different email" }));
    expect(screen.getByLabelText("Email")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Check your inbox" })).toBeNull();
  });

  it("finishes sign-in when another tab opens the emailed link", async () => {
    refresh.mockResolvedValueOnce({ email: "owner@example.com" });
    mount();
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "owner@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /Email me a sign-in link/i }));
    expect(await screen.findByRole("heading", { name: "Check your inbox" })).toBeTruthy();

    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
});

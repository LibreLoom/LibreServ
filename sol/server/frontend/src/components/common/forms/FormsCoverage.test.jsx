import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { addToastMock, requestMock } = vi.hoisted(() => ({
  addToastMock: vi.fn(),
  requestMock: vi.fn(),
}));

vi.mock("../../../hooks/useAuth.jsx", () => ({
  useAuth: () => ({ request: requestMock }),
}));
vi.mock("../../../lib/passwordCheck.js", () => ({
  checkPasswordBreach: vi.fn(async () => ({ status: "clean" })),
}));
vi.mock("@libreloom/ui/context/ToastContext.jsx", () => ({
  useToast: () => ({ addToast: addToastMock }),
}));
vi.mock("@libreloom/ui/components/common/Dropdown.jsx", () => ({
  default: ({ options, value, onChange }) => (
    <select
      aria-label="Role"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));
vi.mock("@libreloom/ui/components/ui/Button.jsx", () => ({
  default: ({
    children,
    disabled,
    loading,
    onClick,
    type = /** @type {"button"|"reset"|"submit"} */ ("button"),
  }) => (
    <button
      type={type}
      disabled={disabled || loading}
      onClick={onClick}
    >
      {children}
    </button>
  ),
}));

import AddUserForm from "./AddUserForm.jsx";
import ChangeEmailForm from "./ChangeEmailForm.jsx";
import InviteUserForm from "./InviteUserForm.jsx";
import ResetPasswordForm from "./ResetPasswordForm.jsx";
import RoleChangeForm from "./RoleChangeForm.jsx";
import SetPasswordForm from "./SetPasswordForm.jsx";

const response = (data = {}) => ({
  ok: true,
  json: vi.fn().mockResolvedValue(data),
});

beforeEach(() => {
  addToastMock.mockReset();
  requestMock.mockReset();
  requestMock.mockResolvedValue(response({ id: "user-1" }));
});

describe("account form coverage", () => {
  it("validates and creates a user", async () => {
    const user = userEvent.setup();
    const onSuccess = vi.fn();
    render(<AddUserForm onSuccess={onSuccess} />);

    await user.click(screen.getByRole("button", { name: /Create user/ }));
    expect(screen.getByText("Username is required")).toBeVisible();
    expect(screen.getByText("Enter a password.")).toBeVisible();

    await user.type(screen.getByLabelText(/Username/), "ada");
    await user.type(screen.getByLabelText(/Email/), "ada@example.test");
    const password = screen.getByLabelText(/^Password/);
    expect(password.getAttribute("placeholder")).toBe('Not "a1!", please.');
    await user.type(password, "LongPassword123!");
    expect(screen.getByText("✓ Acceptable")).toBeVisible();
    expect(screen.getByText("Strong")).toBeVisible();
    expect(screen.getByText("12+ chars")).toBeVisible();
    expect(screen.getByText("symbols")).toBeVisible();
    expect(
      document.querySelector("[data-slot='password-strength-checklist']"),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show password" }));
    expect(password).toHaveAttribute("type", "text");
    await user.selectOptions(screen.getByLabelText("Role"), "admin");
    await user.click(screen.getByRole("button", { name: /Create user/ }));

    // The breach check runs first, so the create call follows a moment later.
    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        "/users",
        expect.objectContaining({
          body: JSON.stringify({
            username: "ada",
            email: "ada@example.test",
            password: "LongPassword123!",
            role: "admin",
          }),
        }),
      ),
    );
    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith({ id: "user-1" }));
  });

  it("maps create-user conflicts to the matching field", async () => {
    const user = userEvent.setup();
    const conflict = /** @type {any} */ (new Error("email already exists"));
    conflict.cause = { status: 409 };
    requestMock.mockRejectedValue(conflict);
    render(<AddUserForm />);

    await user.type(screen.getByLabelText(/Username/), "ada");
    await user.type(screen.getByLabelText(/Email/), "ada@example.test");
    await user.type(screen.getByLabelText(/^Password/), "LongPassword123!");
    await user.click(screen.getByRole("button", { name: /Create user/ }));
    expect(await screen.findByText("Email is already in use")).toBeVisible();
  });

  it("sends invitations and reports API failures", async () => {
    const user = userEvent.setup();
    const onSuccess = vi.fn();
    const { rerender } = render(<InviteUserForm onSuccess={onSuccess} />);

    await user.type(screen.getByLabelText(/^Email/), "lin@example.test");
    await user.selectOptions(screen.getByLabelText("Role"), "admin");
    await user.click(screen.getByRole("button", { name: /Send invitation/ }));
    expect(requestMock).toHaveBeenCalledWith(
      "/users/invites",
      expect.objectContaining({
        body: JSON.stringify({
          email: "lin@example.test",
          role: "admin",
        }),
      }),
    );
    expect(addToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success" }),
    );
    expect(onSuccess).toHaveBeenCalled();

    const badRequest = /** @type {any} */ (new Error("Email provider is missing"));
    badRequest.cause = { status: 400 };
    requestMock.mockRejectedValue(badRequest);
    rerender(<InviteUserForm />);
    await user.type(screen.getByLabelText(/^Email/), "next@example.test");
    await user.click(screen.getByRole("button", { name: /Send invitation/ }));
    expect(
      (await screen.findAllByText("Email provider is missing")).length,
    ).toBeGreaterThan(0);
  });

  it("changes an email and role", async () => {
    const user = userEvent.setup();
    const emailSuccess = vi.fn();
    const roleSuccess = vi.fn();
    const view = render(
      <ChangeEmailForm
        user={{ id: "one", username: "Ada", email: "old@example.test" }}
        onSuccess={emailSuccess}
        onCancel={() => {}}
      />,
    );

    const email = screen.getByLabelText("New email");
    await user.clear(email);
    await user.type(email, "new@example.test");
    await user.click(screen.getByRole("button", { name: "Change email" }));
    expect(emailSuccess).toHaveBeenCalledWith("new@example.test");
    view.unmount();

    render(
      <RoleChangeForm
        user={{ id: "one", username: "Ada", role: "user" }}
        onSuccess={roleSuccess}
        onCancel={() => {}}
      />,
    );
    await user.selectOptions(screen.getByLabelText("Role"), "admin");
    await user.click(screen.getByRole("button", { name: "Change role" }));
    expect(requestMock).toHaveBeenLastCalledWith(
      "/users/one",
      expect.objectContaining({
        body: JSON.stringify({ role: "admin" }),
      }),
    );
    expect(roleSuccess).toHaveBeenCalledWith("admin");
  });

  it("changes the current user's password", async () => {
    const user = userEvent.setup();
    const onSuccess = vi.fn();
    render(
      <ResetPasswordForm
        user={{ username: "Ada" }}
        onSuccess={onSuccess}
        onCancel={() => {}}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Reset password" }));
    expect(screen.getByText("Current password is required")).toBeVisible();
    await user.type(
      screen.getByLabelText("Current password"),
      "CurrentPassword123",
    );
    await user.type(
      screen.getByLabelText("New password"),
      "NewLongPassword123",
    );
    await user.click(screen.getByRole("button", { name: "Reset password" }));
    await waitFor(() =>
      expect(requestMock).toHaveBeenLastCalledWith(
        "/auth/change-password",
        expect.objectContaining({
          body: JSON.stringify({
            old_password: "CurrentPassword123",
            new_password: "NewLongPassword123",
          }),
        }),
      ),
    );
    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
  });

  it("sets another user's password", async () => {
    const user = userEvent.setup();
    const onSuccess = vi.fn();
    render(
      <SetPasswordForm
        user={{ id: "two", username: "Lin" }}
        onSuccess={onSuccess}
        onCancel={() => {}}
      />,
    );

    await user.type(
      screen.getByLabelText("New password"),
      "AnotherPassword123",
    );
    await user.type(screen.getByLabelText("Confirm password"), "different");
    await user.click(screen.getByRole("button", { name: "Set password" }));
    expect(screen.getByText("Passwords don't match")).toBeVisible();
    await user.clear(screen.getByLabelText("Confirm password"));
    await user.type(
      screen.getByLabelText("Confirm password"),
      "AnotherPassword123",
    );
    await user.click(screen.getByRole("button", { name: "Set password" }));
    await waitFor(() =>
      expect(requestMock).toHaveBeenLastCalledWith(
        "/users/two/password",
        expect.objectContaining({
          body: JSON.stringify({ new_password: "AnotherPassword123" }),
        }),
      ),
    );
    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
  });

  it("stops a breached password when the field is left, before Create user", async () => {
    const { checkPasswordBreach } = await import("../../../lib/passwordCheck.js");
    vi.mocked(checkPasswordBreach).mockResolvedValueOnce({
      status: "breached",
      message: "That password has appeared in known data breaches.",
    });
    const user = userEvent.setup();
    render(<AddUserForm />);
    await user.type(screen.getByLabelText(/Username/), "ada");
    await user.type(screen.getByLabelText(/^Password/), "LongPassword123!");
    await user.tab();
    expect(
      await screen.findByText("That password has appeared in known data breaches."),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: /Create user/ }));
    expect(requestMock).not.toHaveBeenCalled();
  });
});

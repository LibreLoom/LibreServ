import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, act } from "@testing-library/react";

const {
  mockVerify,
  mockRecover,
  mockChallenge,
  mockAddToast,
  mockOnSuccess,
  fakeCredentialsGet,
} = vi.hoisted(() => ({
  mockVerify: vi.fn(),
  mockRecover: vi.fn(),
  mockChallenge: vi.fn(),
  mockAddToast: vi.fn(),
  mockOnSuccess: vi.fn(),
  fakeCredentialsGet: vi.fn(),
}));

vi.mock("../../hooks/useAuth", () => ({
  useAuth: () => ({
    mfaChallenge: mockChallenge,
    mfaVerify: mockVerify,
    mfaRecover: mockRecover,
  }),
}));
vi.mock("@libreloom/ui/context/ToastContext.jsx", () => ({
  useToast: () => ({ addToast: mockAddToast }),
}));

import MfaChallenge from "./MfaChallenge";

const TOKEN = "mfa-token-abc";
const METHODS = [
  { type: "totp", label: "Authenticator app" },
  { type: "email", label: "Email code" },
  { type: "passkey", label: "Passkey" },
];

function renderChallenge(methods = METHODS, email = "alice@example.com") {
  return render(<MfaChallenge mfaToken={TOKEN} methods={methods} email={email} onSuccess={mockOnSuccess} onBack={() => {}} />);
}

function fakeCredential() {
  return {
    id: "cred-id",
    rawId: new ArrayBuffer(8),
    type: "public-key",
    response: {
      authenticatorData: new ArrayBuffer(8),
      clientDataJSON: new ArrayBuffer(8),
      signature: new ArrayBuffer(8),
      userHandle: null,
    },
  };
}

describe("MfaChallenge", () => {
  beforeEach(() => {
    mockVerify.mockReset();
    mockRecover.mockReset();
    mockChallenge.mockReset();
    mockOnSuccess.mockReset();
    mockAddToast.mockReset();
    fakeCredentialsGet.mockReset();
    // jsdom has no navigator.credentials — install the WebAuthn entry point.
    Object.defineProperty(globalThis.navigator, "credentials", {
      value: { get: fakeCredentialsGet },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("lists the user's enabled methods to pick from", () => {
    renderChallenge();
    expect(screen.getByText("Authenticator app")).toBeInTheDocument();
    expect(screen.getByText("Email code")).toBeInTheDocument();
    expect(screen.getByText("Passkey")).toBeInTheDocument();
    expect(screen.getByText(/Use a recovery code instead/i)).toBeInTheDocument();
  });

  it("verifies a TOTP code and completes login", async () => {
    mockVerify.mockResolvedValueOnce(undefined);
    renderChallenge();
    fireEvent.click(screen.getByText("Authenticator app"));
    const input = await screen.findByLabelText(/Authenticator app/i);
    fireEvent.change(input, { target: { value: "123456" } });
    fireEvent.click(screen.getByText("Verify"));
    await waitFor(() =>
      expect(mockVerify).toHaveBeenCalledWith(TOKEN, "totp", { code: "123456" }),
    );
    await waitFor(() => expect(mockOnSuccess).toHaveBeenCalled());
    expect(mockAddToast).not.toHaveBeenCalled();
  });

  it("verifies an email code (the default method) with the email type", async () => {
    mockChallenge.mockResolvedValueOnce({ options: { sent: true } });
    mockVerify.mockResolvedValueOnce(undefined);
    renderChallenge();
    fireEvent.click(screen.getByText("Email code"));
    // Picking email sends a fresh OTP and shows where it went.
    await waitFor(() => expect(mockChallenge).toHaveBeenCalledWith(TOKEN, "email"));
    expect(screen.getByText(/Code sent to alice@example.com/i)).toBeInTheDocument();
    const input = await screen.findByLabelText(/Email code/i);
    fireEvent.change(input, { target: { value: "999111" } });
    fireEvent.click(screen.getByText("Verify"));
    await waitFor(() =>
      expect(mockVerify).toHaveBeenCalledWith(TOKEN, "email", { code: "999111" }),
    );
    await waitFor(() => expect(mockOnSuccess).toHaveBeenCalled());
    expect(mockAddToast).not.toHaveBeenCalled();
  });

  it("recovers with a recovery code (fallback when a device is lost)", async () => {
    mockRecover.mockResolvedValueOnce(undefined);
    renderChallenge();
    fireEvent.click(screen.getByText(/Use a recovery code instead/i));
    const input = await screen.findByLabelText(/Recovery code/i);
    fireEvent.change(input, { target: { value: "RECOVERY-1" } });
    fireEvent.click(screen.getByText("Verify"));
    await waitFor(() => expect(mockRecover).toHaveBeenCalledWith(TOKEN, "RECOVERY-1"));
    await waitFor(() => expect(mockOnSuccess).toHaveBeenCalled());
    expect(mockAddToast).not.toHaveBeenCalled();
  });

  it("toasts an error on bad code without completing login (no softlock — user retries)", async () => {
    const err = Object.assign(new Error("bad code"), { cause: { status: 401 } });
    mockVerify.mockRejectedValueOnce(err);
    renderChallenge();
    fireEvent.click(screen.getByText("Authenticator app"));
    const input = await screen.findByLabelText(/Authenticator app/i);
    fireEvent.change(input, { target: { value: "000000" } });
    fireEvent.click(screen.getByText("Verify"));
    await waitFor(() =>
      expect(mockAddToast).toHaveBeenCalledWith({
        type: "error",
        message: "That code didn't work. Try again.",
      }),
    );
    expect(mockOnSuccess).not.toHaveBeenCalled();
  });

  it("resends the email code after the cooldown elapses", async () => {
    vi.useFakeTimers();
    mockChallenge.mockResolvedValue({ options: { sent: true } });
    renderChallenge();
    fireEvent.click(screen.getByText("Email code"));
    expect(mockChallenge).toHaveBeenCalledTimes(1);
    // Let startEmail's promise resolve so loading clears before the cooldown.
    await act(async () => {
      await Promise.resolve();
    });

    // Resend is locked while the cooldown runs.
    const resend = screen.getByRole("button", { name: /resend/i });
    expect(resend).toBeDisabled();
    expect(resend).toHaveTextContent(/resend \(\d+s\)/i);

    // Past the 30s cooldown it becomes clickable and sends another code.
    act(() => {
      vi.advanceTimersByTime(31000);
    });
    expect(screen.getByRole("button", { name: /resend/i })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /resend/i }));
    expect(mockChallenge).toHaveBeenCalledTimes(2);
  });

  it("drives a passkey via WebAuthn (challenge -> navigator.credentials.get -> verify)", async () => {
    mockChallenge.mockResolvedValueOnce({ options: { publicKey: { challenge: "AAAAAAAAAAAAAAAA", allowCredentials: [] } } });
    fakeCredentialsGet.mockResolvedValueOnce(fakeCredential());
    mockVerify.mockResolvedValueOnce(undefined);
    renderChallenge();
    fireEvent.click(screen.getByText("Passkey"));
    await waitFor(() => expect(mockChallenge).toHaveBeenCalledWith(TOKEN, "passkey"));
    await waitFor(() => expect(fakeCredentialsGet).toHaveBeenCalled());
    await waitFor(() => expect(mockVerify).toHaveBeenCalledWith(TOKEN, "passkey", expect.any(Object)));
    await waitFor(() => expect(mockOnSuccess).toHaveBeenCalled());
    expect(mockAddToast).not.toHaveBeenCalled();
  });
});
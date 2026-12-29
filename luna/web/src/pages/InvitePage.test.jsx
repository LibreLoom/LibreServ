import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { ThemeProvider } from "@libreloom/ui/context/ThemeContext.jsx";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import Toaster from "@libreloom/ui/components/common/Toaster.jsx";
import { PASSWORD_FIELD_PLACEHOLDER } from "@libreloom/ui/lib/passwordPolicy.js";
import { AuthProvider, useAuth } from "../context/AuthContext";
import InvitePage from "./InvitePage";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function LocationDisplay() {
  const location = useLocation();
  const { user } = useAuth();
  return (
    <>
      <div data-testid="location">{location.pathname}</div>
      <div>Signed in as {user?.username || "nobody"}</div>
    </>
  );
}

function stubFetch({
  info = /** @type {any} */ ({ valid: true, role: "admin", luna_name: "Family Luna" }),
  infoStatus = 200,
  infoThrows = false,
  redeem = /** @type {any} */ (() => ({ ok: true, id: "u2", username: "jamie", display_name: "Jamie", role: "admin" })),
  redeemStatus = 200,
  redeemDelayMs = 0,
  redeemedUser = { id: "u2", username: "jamie", display_name: "Jamie", role: "admin" },
  calls = [],
} = {}) {
  let signedIn = false;
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    const u = String(url);
    const method = init?.method || "GET";
    calls.push({ url: u, method, body: init?.body ? JSON.parse(init.body) : undefined });
    if (u.endsWith("/api/v1/auth/me")) return jsonResponse(signedIn ? redeemedUser : null);
    if (u.endsWith("/api/v1/auth/status")) return jsonResponse({ has_admin: true });
    if (u.endsWith("/api/v1/setup")) return jsonResponse({ setup_completed: true });
    if (u.endsWith("/api/v1/auth/password-check")) return jsonResponse({ status: "clean" });
    if (u.match(/\/api\/v1\/invites\/[^/]+$/)) {
      if (infoThrows) throw new TypeError("Failed to fetch");
      const answer = typeof info === "function" ? info() : info;
      if (answer instanceof Response) return answer;
      return jsonResponse(answer, infoStatus);
    }
    if (u.endsWith("/redeem") && method === "POST") {
      if (redeemDelayMs) await new Promise((resolve) => setTimeout(resolve, redeemDelayMs));
      const result = redeem();
      if (result instanceof Response) return result;
      signedIn = true;
      return jsonResponse(result, redeemStatus);
    }
    return jsonResponse({}, 404);
  }));
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ToastProvider>
      <Toaster />
      <ThemeProvider>
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/invite/abc123"]}>
            <AuthProvider>
              <Routes>
                <Route path="/invite/:token" element={<InvitePage />} />
                <Route path="/" element={<LocationDisplay />} />
              </Routes>
            </AuthProvider>
          </MemoryRouter>
        </QueryClientProvider>
      </ThemeProvider>
    </ToastProvider>,
  );
}

describe("InvitePage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders the invitation card with the Luna name, role and password policy", async () => {
    stubFetch({ info: { valid: true, role: "admin", luna_name: "Family Luna" } });
    renderPage();

    expect(await screen.findByRole("heading", { name: "You’re invited to Family Luna" })).toBeTruthy();
    expect(screen.getByText(/Invited as/)).toHaveTextContent("Invited as Admin");
    expect(screen.getByLabelText(/^Name$/i)).toBeTruthy();
    expect(screen.getByLabelText(/Username/i)).toBeTruthy();
    expect(screen.getByLabelText(/^Password/i)).toHaveAttribute("placeholder", PASSWORD_FIELD_PLACEHOLDER);
  });

  it("toggles between showing and hiding the password", async () => {
    stubFetch();
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByRole("heading", { name: "You’re invited to Family Luna" })).toBeTruthy();
    const password = screen.getByLabelText(/^Password/i);
    expect(password).toHaveAttribute("type", "password");
    await user.click(screen.getByRole("button", { name: "Show password" }));
    expect(password).toHaveAttribute("type", "text");
    await user.click(screen.getByRole("button", { name: "Hide password" }));
    expect(password).toHaveAttribute("type", "password");
  });

  it("redeems the invitation, signs the person in and sends them to the dashboard", async () => {
    const calls = [];
    stubFetch({ calls });
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByRole("heading", { name: "You’re invited to Family Luna" })).toBeTruthy();
    await user.type(screen.getByLabelText(/^Name$/i), "Jamie");
    await user.type(screen.getByLabelText(/Username/i), "jamie");
    await user.type(screen.getByLabelText(/^Password/i), "hunter22hunter1");
    await user.click(screen.getByRole("button", { name: /Create account/i }));

    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        url: "/api/v1/invites/abc123/redeem",
        method: "POST",
        body: { display_name: "Jamie", username: "jamie", password: "hunter22hunter1" },
      }),
    );
    expect(await screen.findByTestId("location")).toHaveTextContent("/");
    expect(screen.getByText("Signed in as jamie")).toBeTruthy();
    // Redemption signs them in via cookies; auth is refreshed, not logged in again.
    const redeemAt = calls.findIndex((c) => c.url.endsWith("/redeem"));
    expect(calls.map((c) => c.url).lastIndexOf("/api/v1/auth/me")).toBeGreaterThan(redeemAt);
    expect(calls.some((c) => c.url.endsWith("/api/v1/auth/login"))).toBe(false);
  });

  it("defaults the display name to the username when Name is left blank", async () => {
    const calls = [];
    stubFetch({ calls });
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByRole("heading", { name: "You’re invited to Family Luna" })).toBeTruthy();
    await user.type(screen.getByLabelText(/Username/i), "jamie");
    await user.type(screen.getByLabelText(/^Password/i), "hunter22hunter1");
    await user.click(screen.getByRole("button", { name: /Create account/i }));

    await vi.waitFor(() => {
      const redeem = calls.find((c) => c.url.endsWith("/redeem"));
      expect(redeem?.body?.display_name).toBe("jamie");
    });
  });

  it("shows the Member role when invited as a Member", async () => {
    stubFetch({ info: { valid: true, role: "user", luna_name: "Max's Luna" } });
    renderPage();

    expect(await screen.findByText(/Invited as/)).toHaveTextContent("Invited as Member");
  });

  it("blocks weak passwords before calling redeem", async () => {
    const calls = [];
    stubFetch({ calls });
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByRole("heading", { name: "You’re invited to Family Luna" })).toBeTruthy();
    await user.type(screen.getByLabelText(/Username/i), "jamie");
    await user.type(screen.getByLabelText(/^Password/i), "short1");
    expect(screen.getByText("12+ chars")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /Create account/i }));

    expect(await screen.findByText("Passwords need at least 12 characters.")).toBeTruthy();
    await vi.waitFor(() =>
      expect(screen.getByRole("button", { name: /Create account/i })).not.toHaveAttribute("aria-busy", "true"),
    );
    expect(calls.some((c) => c.url.endsWith("/redeem"))).toBe(false);
  });

  it("shows an inline error when the username is taken", async () => {
    stubFetch({ redeem: () => jsonResponse({ error: "That username is already taken. Please choose another." }, 409) });
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByRole("heading", { name: "You’re invited to Family Luna" })).toBeTruthy();
    await user.type(screen.getByLabelText(/Username/i), "max");
    await user.type(screen.getByLabelText(/^Password/i), "hunter22hunter1");
    await user.click(screen.getByRole("button", { name: /Create account/i }));

    expect(await screen.findByText("That username is already taken. Please choose another.")).toBeTruthy();
    expect(screen.getByLabelText(/Username/i)).toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByTestId("location")).toBeNull();
  });

  it("shows the invalid invitation card when redeem reports an expired or used link", async () => {
    stubFetch({ redeem: () => jsonResponse({ error: "This invitation isn't valid. Ask the person who invited you to send a new link." }, 404) });
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByRole("heading", { name: "You’re invited to Family Luna" })).toBeTruthy();
    await user.type(screen.getByLabelText(/Username/i), "jamie");
    await user.type(screen.getByLabelText(/^Password/i), "hunter22hunter1");
    await user.click(screen.getByRole("button", { name: /Create account/i }));

    expect(await screen.findByRole("heading", { name: "This invitation isn’t valid" })).toBeTruthy();
    expect(screen.getByText(/The link may have expired or already been used/)).toBeTruthy();
  });

  it("shows the invalid invitation card for an unknown token", async () => {
    stubFetch({ info: { valid: false }, infoStatus: 200 });
    renderPage();

    expect(await screen.findByRole("heading", { name: "This invitation isn’t valid" })).toBeTruthy();
    expect(screen.getByText(/Ask the person who invited you to send a new link/)).toBeTruthy();
  });

  it("shows Luna's rate-limit message and offers a retry when checking the link", async () => {
    let attempts = 0;
    stubFetch({
      info: () => {
        attempts += 1;
        return attempts === 1
          ? jsonResponse({ error: "Too many tries. Wait a minute and try again." }, 429)
          : { valid: true, role: "admin", luna_name: "Family Luna" };
      },
    });
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByRole("heading", { name: "Couldn’t check this invitation" })).toBeTruthy();
    expect(screen.getByText("Too many tries. Wait a minute and try again.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /Try again/i }));

    expect(await screen.findByRole("heading", { name: "You’re invited to Family Luna" })).toBeTruthy();
    expect(screen.getByLabelText(/Username/i)).toBeTruthy();
  });

  it("shows the connection message when the invitation check cannot reach Luna", async () => {
    stubFetch({ infoThrows: true });
    renderPage();

    expect(await screen.findByText("Couldn't reach Luna. Check this device's connection and try again.")).toBeTruthy();
  });

  it("keeps the form open on a rate-limited redeem", async () => {
    stubFetch({
      redeem: () => jsonResponse({ error: "Too many tries. Wait a minute and try again." }, 429),
    });
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByRole("heading", { name: "You’re invited to Family Luna" })).toBeTruthy();
    await user.type(screen.getByLabelText(/Username/i), "jamie");
    await user.type(screen.getByLabelText(/^Password/i), "hunter22hunter1");
    await user.click(screen.getByRole("button", { name: /Create account/i }));

    expect(await screen.findByText("Too many tries. Wait a minute and try again.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "This invitation isn’t valid" })).toBeNull();
    expect(screen.queryByTestId("location")).toBeNull();
  });

  it("shows a breached-password refusal from the daemon beside the password field", async () => {
    stubFetch({
      redeem: () => jsonResponse({
        error: "That password is in known data breaches, so it is not safe. Choose a different password.",
      }, 400),
    });
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByRole("heading", { name: "You’re invited to Family Luna" })).toBeTruthy();
    await user.type(screen.getByLabelText(/Username/i), "jamie");
    await user.type(screen.getByLabelText(/^Password/i), "hunter22hunter1");
    await user.click(screen.getByRole("button", { name: /Create account/i }));

    expect(await screen.findByText(/That password is in known data breaches/)).toBeTruthy();
    expect(screen.getByLabelText(/^Password/i)).toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByTestId("location")).toBeNull();
  });

  it("does not submit the invitation twice on a double click", async () => {
    const calls = [];
    stubFetch({ calls, redeemDelayMs: 100 });
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByRole("heading", { name: "You’re invited to Family Luna" })).toBeTruthy();
    await user.type(screen.getByLabelText(/Username/i), "jamie");
    await user.type(screen.getByLabelText(/^Password/i), "hunter22hunter1");
    const submit = screen.getByRole("button", { name: /Create account/i });
    await user.click(submit);
    await user.click(submit);

    await vi.waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/"));
    expect(calls.filter((c) => c.url.endsWith("/redeem"))).toHaveLength(1);
  });
});

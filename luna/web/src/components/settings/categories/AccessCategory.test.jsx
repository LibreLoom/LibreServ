import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import AccessCategory from "./AccessCategory.jsx";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";

function stubFetch() {
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    const u = String(url);
    const method = init?.method || "GET";
    if (u.includes("/auth/revoke-sessions") && method === "POST") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/auth/revoke-devices") && method === "POST") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 404 });
  }));
}

/** @param {string | { pathname: string, hash?: string, state?: unknown }} [entry] */
function renderAccess(entry = "/settings#security") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <ToastProvider>
        <QueryClientProvider client={client}>
          <AccessCategory />
        </QueryClientProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
}

describe("AccessCategory", () => {
  beforeEach(() => {
    stubFetch();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows browser sign-out and no app token management", async () => {
    renderAccess();
    expect(await screen.findByRole("heading", { name: "Browsers" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Sign out of Luna in every browser/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign out all apps" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Apps and access tokens" })).toBeNull();
    expect(screen.queryByRole("button", { name: /New access token/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Revoke app access/i })).toBeNull();
    expect(screen.queryByText(/Luna cannot show a list of every browser/i)).toBeNull();
  });

  it("uses apps and devices wording on the sign-out rows", async () => {
    renderAccess();
    expect(await screen.findByText(/Apps and devices keep working\./)).toBeTruthy();
    expect(screen.getByText(/Each one then needs a new code/i)).toBeTruthy();
  });

  it("signs out every app through revoke-devices", async () => {
    const { userEvent } = await import("@testing-library/user-event");
    const user = userEvent.setup();
    renderAccess();
    await user.click(await screen.findByRole("button", { name: "Sign out all apps" }));
    await waitFor(() => {
      const calls = /** @type {any} */ (fetch).mock.calls;
      expect(calls.some(([u, init]) => String(u).includes("/auth/revoke-devices") && init?.method === "POST")).toBe(true);
    });
  });
});

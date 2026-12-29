import { describe, expect, it, vi } from "vitest";
import { act, render, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider, useAuth } from "../context/AuthContext";
import LoginPage from "./LoginPage";
import { ToastProvider, useToastList } from "@libreloom/ui/context/ToastContext.jsx";
import { findContrastProblems } from "@libreloom/ui/test/contrast.js";

function ToastList() {
  const toasts = useToastList();
  return (
    <div data-testid="toast-list">
      {toasts.map((t) => (
        <p key={t.id}>{t.message}</p>
      ))}
    </div>
  );
}

function stubFetch({ setupCompleted = true, loginOk = true } = {}) {
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const u = String(url);
    if (u.endsWith("/api/v1/auth/me")) {
      return new Response("null", { status: 401 });
    }
    if (u.endsWith("/api/v1/auth/status")) {
      return new Response(JSON.stringify({ has_admin: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/api/v1/setup")) {
      return new Response(JSON.stringify({ name: "Luna", setup_completed: setupCompleted }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/api/v1/auth/login") && options.method === "POST") {
      if (loginOk) {
        return new Response(JSON.stringify({ id: "1", username: "max", role: "admin" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "That username or password is wrong." }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 404 });
  }));
}

function newQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function renderLogin(queryClient = newQueryClient()) {
  return render(
    <QueryClientProvider client={queryClient}>
    <ToastProvider>
    <ToastList />
    <MemoryRouter initialEntries={["/login"]}>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/" element={<div>LUNA HOME</div>} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>
    </ToastProvider>
    </QueryClientProvider>
  );
}

describe("LoginPage", () => {
  it("shows the Sol-style greeting", () => {
    stubFetch();
    renderLogin();
    expect(screen.getByText("Luna")).toBeInTheDocument();
    expect(screen.getByText("Sign in to continue.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Create a USB recovery file" })).toHaveAttribute("href", "/recover");
  });

  it("keeps the recovery entry point visible and readable on its login panel", () => {
    stubFetch();
    renderLogin();
    const recoveryLink = screen.getByRole("link", { name: "Create a USB recovery file" });
    expect(recoveryLink).toBeVisible();
    expect(findContrastProblems(screen.getByRole("main"))).toEqual([]);
  });

  it("glides the sign-in card height when field errors change its size", async () => {
    stubFetch();
    let innerHeight = 520;
    /** @type {{ target: Element, cb: ResizeObserverCallback }[]} */
    const callbacks = [];
    vi.stubGlobal("ResizeObserver", class {
      /** @param {ResizeObserverCallback} cb */
      constructor(cb) {
        this.cb = cb;
      }
      observe(target) {
        if (target?.getAttribute?.("data-slot") === "card") {
          Object.defineProperty(target, "offsetHeight", {
            configurable: true,
            get: () => innerHeight,
          });
          callbacks.push({ target, cb: this.cb });
        }
        this.cb([], /** @type {any} */ ({}));
      }
      disconnect() {}
      unobserve() {}
    });
    /** @type {{ frames: Keyframe[] }[]} */
    const played = [];
    HTMLElement.prototype.animate = /** @type {any} */ (function animate(frames) {
      const anim = {
        frames,
        currentTime: 0,
        onfinish: null,
        oncancel: null,
        cancel: vi.fn(),
        pause: vi.fn(),
        play: vi.fn(),
      };
      played.push(anim);
      return anim;
    });

    try {
      renderLogin();
      const clip = document.querySelector('[data-slot="login-page"] [data-slot="card-clip"]');
      const card = document.querySelector('[data-slot="login-page"] [data-slot="card"][data-surface="secondary"]');
      expect(clip).toBeTruthy();
      expect(card).toBeTruthy();

      await act(async () => {
        await new Promise((r) => requestAnimationFrame(r));
      });
      const heightGlides = () => played.filter((anim) => "height" in (anim.frames[0] || {}));
      expect(heightGlides()).toHaveLength(0);
      expect(/** @type {HTMLElement} */ (clip).style.height).toBe("520px");

      innerHeight = 620;
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      expect(screen.getByText("Enter your username.")).toBeInTheDocument();
      act(() => {
        callbacks
          .filter(({ target }) => target === card)
          .forEach(({ cb }) => cb([], /** @type {any} */ ({})));
      });
      expect(heightGlides()).toHaveLength(1);
      expect(heightGlides()[0].frames[0]).toMatchObject({ height: "520px" });
      expect(heightGlides()[0].frames.at(-1)).toMatchObject({ height: "620px" });
    } finally {
      delete (/** @type {any} */ (HTMLElement.prototype)).animate;
    }
  });

  it("logs in and returns to the page the user wanted", async () => {
    stubFetch();
    renderLogin();
    fireEvent.change(screen.getByLabelText("Username", { selector: "input" }), { target: { value: "max" } });
    fireEvent.change(screen.getByLabelText("Password", { selector: "input" }), { target: { value: "hunter22hunter" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(/LUNA HOME/i)).toBeInTheDocument();
    expect(screen.getByTestId("toast-list")).toBeEmptyDOMElement();
  });

  it("asks for the Dashboard's drives and recents as soon as sign-in succeeds", async () => {
    stubFetch();
    const queryClient = newQueryClient();
    renderLogin(queryClient);
    fireEvent.change(screen.getByLabelText("Username", { selector: "input" }), { target: { value: "max" } });
    fireEvent.change(screen.getByLabelText("Password", { selector: "input" }), { target: { value: "hunter22hunter" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(/LUNA HOME/i)).toBeInTheDocument();
    const asked = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(asked.some((u) => u.endsWith("/api/v1/drives"))).toBe(true);
    expect(asked.some((u) => u.endsWith("/api/v1/me/recents"))).toBe(true);
    // Admins have no shares list to wait for.
    expect(asked.some((u) => u.endsWith("/api/v1/me/access"))).toBe(false);
    expect(queryClient.getQueryState(["drives"])).toBeDefined();
    expect(queryClient.getQueryState(["recents", "max"])).toBeDefined();
  });

  it("signs in on the page you were on when rendered in place", async () => {
    stubFetch();
    // Stands in for RequireAuth: no user means the sign-in form in place of
    // the page, the same URL throughout.
    function Guard() {
      const { user } = useAuth();
      return user ? <div>DRIVES PAGE</div> : <LoginPage />;
    }
    render(
      <QueryClientProvider client={newQueryClient()}>
      <ToastProvider>
        <MemoryRouter initialEntries={["/files/d1"]}>
          <AuthProvider>
            <Routes>
              <Route path="/files/:id" element={<Guard />} />
              <Route path="/" element={<div>LUNA HOME</div>} />
            </Routes>
          </AuthProvider>
        </MemoryRouter>
      </ToastProvider>
      </QueryClientProvider>
    );
    fireEvent.change(screen.getByLabelText("Username", { selector: "input" }), { target: { value: "max" } });
    fireEvent.change(screen.getByLabelText("Password", { selector: "input" }), { target: { value: "hunter22hunter" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    // Back on the page you were on — not bounced to home.
    expect(await screen.findByText("DRIVES PAGE")).toBeInTheDocument();
    expect(screen.queryByText("LUNA HOME")).not.toBeInTheDocument();
    // Not headed for the Dashboard, so none of its data is asked for.
    const asked = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(asked.some((u) => u.endsWith("/api/v1/me/recents"))).toBe(false);
  });

  it("names each empty field and clears its message when corrected", async () => {
    stubFetch();
    renderLogin();
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Enter your username.")).toBeInTheDocument();
    expect(screen.getByText("Enter your password.")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Username", { selector: "input" }), { target: { value: "max" } });
    expect(screen.queryByText("Enter your username.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByText("Enter your password.")).toBeInTheDocument();
  });

  it("explains a wrong password in plain language", async () => {
    stubFetch({ loginOk: false });
    renderLogin();
    fireEvent.change(screen.getByLabelText("Username", { selector: "input" }), { target: { value: "max" } });
    fireEvent.change(screen.getByLabelText("Password", { selector: "input" }), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(/username or password is wrong/i)).toBeInTheDocument();
  });

  it("asks the user to wait after too many tries, without a reset ritual", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      const u = String(url);
      if (u.endsWith("/api/v1/auth/me")) return new Response("null", { status: 401 });
      if (u.endsWith("/api/v1/auth/status")) {
      return new Response(JSON.stringify({ has_admin: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/api/v1/setup")) {
        return new Response(JSON.stringify({ name: "Luna", setup_completed: true }), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      }
      if (u.endsWith("/api/v1/auth/login") && options.method === "POST") {
        return new Response(JSON.stringify({ error: "Too many tries." }), {
          status: 429, headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }));
    renderLogin();
    fireEvent.change(screen.getByLabelText("Username", { selector: "input" }), { target: { value: "max" } });
    fireEvent.change(screen.getByLabelText("Password", { selector: "input" }), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(/Too many sign-in tries/i)).toBeInTheDocument();
    expect(screen.queryByText(/USB keyboard/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/contact support/i)).not.toBeInTheDocument();
  });
});

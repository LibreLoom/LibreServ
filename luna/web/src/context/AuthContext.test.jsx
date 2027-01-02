import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { QueryClient } from "@tanstack/react-query";
import { AuthProvider, useAuth } from "./AuthContext";
import { getJson } from "../lib/api";

function renderAt(path, { setupCompleted = false, hasAdmin = false } = {}) {
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const u = String(url);
    if (u.endsWith("/api/v1/auth/me")) {
      return new Response("null", { status: 401 });
    }
    if (u.endsWith("/api/v1/auth/status")) {
      return new Response(JSON.stringify({ has_admin: hasAdmin }), {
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
    return new Response("{}", { status: 404 });
  }));
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider>
        <Routes>
          <Route path="/" element={<div>LUNA HOME</div>} />
          <Route path="/setup" element={<div>SETUP WIZARD</div>} />
          <Route path="/login" element={<div>LOGIN SCREEN</div>} />
          <Route path="/recover" element={<div>RECOVERY WIZARD</div>} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>
  );
}

describe("AuthProvider setup gating", () => {
  it("sends a fresh Luna to the setup wizard", async () => {
    renderAt("/", { setupCompleted: false, hasAdmin: false });
    expect(await screen.findByText("SETUP WIZARD")).toBeInTheDocument();
  });

  it("sends a fresh Luna from login to the setup wizard", async () => {
    renderAt("/login", { setupCompleted: false, hasAdmin: false });
    expect(await screen.findByText("SETUP WIZARD")).toBeInTheDocument();
  });

  it("keeps password recovery reachable when Luna has no Admin yet", async () => {
    renderAt("/recover", { setupCompleted: false, hasAdmin: false });
    expect(await screen.findByText("RECOVERY WIZARD")).toBeInTheDocument();
  });

  it("keeps login when setup is incomplete but an account exists", async () => {
    renderAt("/login", { setupCompleted: false, hasAdmin: true });
    expect(await screen.findByText("LOGIN SCREEN")).toBeInTheDocument();
  });

  it("leaves a set-up Luna on its page", async () => {
    renderAt("/", { setupCompleted: true, hasAdmin: true });
    expect(await screen.findByText("LUNA HOME")).toBeInTheDocument();
  });

  it("sends to setup wizard when /setup endpoint fails and hasAdmin is false", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = String(url);
      if (u.endsWith("/api/v1/auth/me")) return new Response("null", { status: 401 });
      if (u.endsWith("/api/v1/auth/status")) {
        return new Response(JSON.stringify({ has_admin: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.endsWith("/api/v1/setup")) {
        return new Response("{}", { status: 500 });
      }
      return new Response("{}", { status: 404 });
    }));
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AuthProvider>
          <Routes>
            <Route path="/" element={<div>LUNA HOME</div>} />
            <Route path="/setup" element={<div>SETUP WIZARD</div>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );
    expect(await screen.findByText("SETUP WIZARD")).toBeInTheDocument();
  });
});

describe("AuthProvider session survival", () => {
  it("keeps the user signed in after login and in-app navigation", async () => {
    // /auth/me behaves like the pre-fix backend: it ALWAYS reports "not
    // signed in", even with a fresh session. The fix is that the startup
    // effect must not re-run on navigation (useNavigate's identity changes
    // per route), so the stale me read can never wipe a fresh login.
    const meCalls = { n: 0 };
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      const u = String(url);
      if (u.endsWith("/api/v1/auth/me")) {
        meCalls.n += 1;
        return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (u.endsWith("/api/v1/auth/status")) {
        return new Response(JSON.stringify({ has_admin: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.endsWith("/api/v1/setup")) {
        return new Response(JSON.stringify({ name: "Luna", setup_completed: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.endsWith("/api/v1/auth/login") && options.method === "POST") {
        return new Response(JSON.stringify({ id: "1", username: "max", role: "admin" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }));

    function LoginAndGo() {
      const { login } = useAuth();
      const navigate = useNavigate();
      return (
        <button
          onClick={() => {
            login("max", "hunter22hunter").then(() => navigate("/files"));
          }}
        >
          LOGIN AND GO
        </button>
      );
    }

    function Drives() {
      const { user } = useAuth();
      return <div>{user ? `SIGNED IN AS ${user.username}` : "NOT SIGNED IN"}</div>;
    }

    render(
      <MemoryRouter initialEntries={["/login"]}>
        <AuthProvider>
          <Routes>
            <Route path="/login" element={<LoginAndGo />} />
            <Route path="/files" element={<Drives />} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByRole("button", { name: "LOGIN AND GO" }));
    expect(await screen.findByText("SIGNED IN AS max")).toBeInTheDocument();
    // The startup me read happens once; in-app navigation must not re-run it.
    expect(meCalls.n).toBe(1);
  });
});

describe("AuthProvider session ending mid-use", () => {
  function renderSignedIn({ sessionStillValid }) {
    let signedIn = true;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = String(url);
      const json = (body, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
      if (u.endsWith("/api/v1/auth/me")) {
        return json(signedIn ? { id: "u1", username: "ada", role: "admin" } : null);
      }
      if (u.endsWith("/api/v1/auth/status")) return json({ has_admin: true });
      if (u.endsWith("/api/v1/setup")) return json({ name: "Luna", setup_completed: true });
      if (u.endsWith("/api/v1/users")) {
        if (!sessionStillValid) signedIn = false;
        return json({ error: "Sign in to Luna first." }, 401);
      }
      return json({}, 404);
    }));

    function Probe() {
      const { user, sessionEnded, loading } = useAuth();
      if (loading) return null;
      return (
        <div>
          <span>{user ? `USER ${user.username}` : "NO USER"}</span>
          {sessionEnded && <span>SESSION ENDED</span>}
          <button type="button" onClick={() => getJson("/api/v1/users").catch(() => {})}>LOAD</button>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/"]}>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </MemoryRouter>
    );
  }

  it("signs the user out when a 401 turns out to be a dead session", async () => {
    renderSignedIn({ sessionStillValid: false });
    fireEvent.click(await screen.findByText("LOAD"));
    expect(await screen.findByText("NO USER")).toBeInTheDocument();
    expect(screen.getByText("SESSION ENDED")).toBeInTheDocument();
  });

  it("keeps the user when the session is still valid after a 401", async () => {
    renderSignedIn({ sessionStillValid: true });
    fireEvent.click(await screen.findByText("LOAD"));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByText("USER ada")).toBeInTheDocument();
    expect(screen.queryByText("SESSION ENDED")).not.toBeInTheDocument();
  });
});

describe("AuthProvider endSession", () => {
  it("clears the user without moving off the current URL", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = String(url);
      const json = (body, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
      if (u.endsWith("/api/v1/auth/me")) return json({ id: "u1", username: "ada", role: "admin" });
      if (u.endsWith("/api/v1/auth/status")) return json({ has_admin: true });
      if (u.endsWith("/api/v1/setup")) return json({ name: "Luna", setup_completed: true });
      return json({}, 404);
    }));

    function Probe() {
      const { user, loading, endSession } = useAuth();
      const { pathname } = useLocation();
      if (loading) return null;
      return (
        <div>
          <span>{user ? `USER ${user.username}` : "NO USER"}</span>
          <span>AT {pathname}</span>
          <button type="button" onClick={endSession}>END</button>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/settings"]}>
        <AuthProvider>
          <Routes>
            <Route path="/settings" element={<Probe />} />
            <Route path="/login" element={<div>LOGIN ROUTE</div>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );

    expect(await screen.findByText("USER ada")).toBeInTheDocument();
    fireEvent.click(screen.getByText("END"));
    expect(await screen.findByText("NO USER")).toBeInTheDocument();
    // The tab stays put; RequireAuth is what shows the sign-in form in place.
    expect(screen.getByText("AT /settings")).toBeInTheDocument();
    expect(screen.queryByText("LOGIN ROUTE")).not.toBeInTheDocument();
  });
});

describe("AuthProvider when Luna is unreachable", () => {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  // What a Luna restarting after an update looks like: every request fails.
  function allRequestsFail() {
    return vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
  }

  function renderApp() {
    return render(
      <MemoryRouter initialEntries={["/"]}>
        <AuthProvider>
          <Routes>
            <Route path="/" element={<div>LUNA HOME</div>} />
            <Route path="/setup" element={<div>SETUP WIZARD</div>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );
  }

  it("starts on the page it was on, not the setup wizard, when every request fails", async () => {
    vi.stubGlobal("fetch", allRequestsFail());

    function Probe() {
      const { loading, setup, hasAdmin } = useAuth();
      const { pathname } = useLocation();
      return (
        <div>
          <span>{`AT ${pathname}`}</span>
          <span>{loading ? "LOADING" : "READY"}</span>
          <span>{`SETUP ${setup ? setup.setup_completed : "UNKNOWN"}`}</span>
          <span>{`ADMIN ${hasAdmin === null ? "UNKNOWN" : hasAdmin}`}</span>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/"]}>
        <AuthProvider>
          <Probe />
          <Routes>
            <Route path="/" element={null} />
            <Route path="/setup" element={<div>SETUP WIZARD</div>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );

    // Wait for the bootstrap to finish, then check it moved nobody anywhere
    // and invented no state: a restart is not a fresh Luna.
    expect(await screen.findByText("READY")).toBeInTheDocument();
    expect(screen.getByText("AT /")).toBeInTheDocument();
    expect(screen.queryByText("SETUP WIZARD")).not.toBeInTheDocument();
    expect(screen.getByText("SETUP UNKNOWN")).toBeInTheDocument();
    expect(screen.getByText("ADMIN UNKNOWN")).toBeInTheDocument();
  });

  it("keeps the setup state it already had when a later refresh finds Luna unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = String(url);
      if (u.endsWith("/api/v1/auth/me")) return json(null, 401);
      if (u.endsWith("/api/v1/auth/status")) return json({ has_admin: true });
      if (u.endsWith("/api/v1/setup")) return json({ name: "Luna", setup_completed: true });
      return json({}, 404);
    }));

    function Probe() {
      const { setup, hasAdmin, loading, refresh } = useAuth();
      const [last, setLast] = useState(null);
      if (loading) return null;
      return (
        <div>
          <span>{`SETUP ${setup ? setup.setup_completed : "UNKNOWN"}`}</span>
          <span>{`ADMIN ${hasAdmin === null ? "UNKNOWN" : hasAdmin}`}</span>
          <span>{`LAST ${last ? (last.unreachable ? "UNREACHABLE" : "ANSWERED") : "NONE"}`}</span>
          <button type="button" onClick={async () => setLast(await refresh())}>REFRESH</button>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/"]}>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </MemoryRouter>
    );

    expect(await screen.findByText("SETUP true")).toBeInTheDocument();
    expect(screen.getByText("ADMIN true")).toBeInTheDocument();

    // Luna restarts: every request now fails. The known state must survive.
    vi.stubGlobal("fetch", allRequestsFail());
    fireEvent.click(screen.getByText("REFRESH"));
    expect(await screen.findByText("LAST UNREACHABLE")).toBeInTheDocument();
    expect(screen.getByText("SETUP true")).toBeInTheDocument();
    expect(screen.getByText("ADMIN true")).toBeInTheDocument();
  });

  it("still sends a fresh Luna to setup when /auth/status says there is no Admin", async () => {
    // Only /auth/status answers — the other two fail. One real answer is
    // enough to know this is a fresh Luna, so the wizard is correct here.
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = String(url);
      if (u.endsWith("/api/v1/auth/status")) return json({ has_admin: false });
      throw new TypeError("Failed to fetch");
    }));
    renderApp();
    expect(await screen.findByText("SETUP WIZARD")).toBeInTheDocument();
    expect(screen.queryByText("LUNA HOME")).not.toBeInTheDocument();
  });

  it("infers an existing Admin when only /auth/status is unreachable", async () => {
    // The fallback from before this fix: a completed setup means an account
    // exists, so a failed /auth/status must not read as a fresh Luna.
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = String(url);
      if (u.endsWith("/api/v1/auth/me")) return json(null, 401);
      if (u.endsWith("/api/v1/setup")) return json({ name: "Luna", setup_completed: true });
      throw new TypeError("Failed to fetch");
    }));
    renderApp();
    expect(await screen.findByText("LUNA HOME")).toBeInTheDocument();
    expect(screen.queryByText("SETUP WIZARD")).not.toBeInTheDocument();
  });
});

describe("AuthProvider on public share links", () => {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const signedInFetch = () => vi.fn(async (url) => {
    const u = String(url);
    if (u.endsWith("/api/v1/auth/me")) return json({ id: "u1", username: "ada", role: "admin" });
    if (u.endsWith("/api/v1/auth/status")) return json({ has_admin: true });
    if (u.endsWith("/api/v1/setup")) return json({ name: "Luna", setup_completed: true });
    return json({}, 404);
  });

  function Probe() {
    const { user, loading } = useAuth();
    const navigate = useNavigate();
    return (
      <div>
        <span>{loading ? "LOADING" : "READY"}</span>
        <span>{user ? `USER ${user.username}` : "GUEST"}</span>
        <button type="button" onClick={() => navigate("/")}>GO HOME</button>
      </div>
    );
  }

  function renderShare() {
    return render(
      <MemoryRouter initialEntries={["/s/tok1"]}>
        <AuthProvider deferredBootstrapDelayMs={60_000}>
          <Routes>
            <Route path="/s/:token" element={<Probe />} />
            <Route path="/" element={<Probe />} />
            <Route path="/setup" element={<div>SETUP WIZARD</div>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("keeps auth reads off a guest share link's critical path (W15)", async () => {
    window.history.replaceState(null, "", "/s/tok1");
    const fetchMock = vi.fn(async () => json({}, 404));
    vi.stubGlobal("fetch", fetchMock);
    renderShare();
    expect(screen.getByText("LOADING")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    // A signed-in guest who leaves the link gets their session back before
    // RequireAuth can show the sign-in form.
    vi.stubGlobal("fetch", signedInFetch());
    fireEvent.click(screen.getByText("GO HOME"));
    expect(await screen.findByText("USER ada")).toBeInTheDocument();
    expect(screen.getByText("READY")).toBeInTheDocument();
    expect(screen.queryByText("SETUP WIZARD")).not.toBeInTheDocument();
  });

  it("restores a signed-in guest on idle without redirecting off the link", async () => {
    window.history.replaceState(null, "", "/s/tok1");
    vi.stubGlobal("fetch", signedInFetch());
    render(
      <MemoryRouter initialEntries={["/s/tok1"]}>
        <AuthProvider deferredBootstrapDelayMs={10}>
          <Routes>
            <Route path="/s/:token" element={<Probe />} />
            <Route path="/setup" element={<div>SETUP WIZARD</div>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );
    expect(await screen.findByText("USER ada")).toBeInTheDocument();
    expect(screen.getByText("READY")).toBeInTheDocument();
    expect(screen.queryByText("SETUP WIZARD")).not.toBeInTheDocument();
  });
});

describe("AuthProvider combined bootstrap and route-scoped prefetch", () => {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete /** @type {any} */ (window).__lunaEarlyBootstrap;
    window.history.replaceState(null, "", "/");
  });

  it("consumes early /api/v1/auth/bootstrap, seeds auth-status without touching connect-status, and skips Home prefetch on /files", async () => {
    window.history.replaceState(null, "", "/files");
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.endsWith("/api/v1/drives")) return json([]);
      return json({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    /** @type {any} */ (window).__lunaEarlyBootstrap = {
      auth: Promise.resolve(json({
        user: { id: "u1", username: "ada", role: "admin" },
        setup: { name: "Luna", setup_completed: true },
        auth_status: { has_admin: true, connect_active: true, connect_state: "bound" },
        connect_active: true,
      })),
      drives: null,
    };

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Probe() {
      const { user, loading } = useAuth();
      return <span>{loading ? "LOADING" : `USER ${user?.username}`}</span>;
    }

    render(
      <MemoryRouter initialEntries={["/files"]}>
        <AuthProvider queryClient={queryClient}>
          <Probe />
        </AuthProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("USER ada")).toBeInTheDocument();
    expect(queryClient.getQueryData(["auth-status"])).toEqual({
      has_admin: true,
      connect_active: true,
      connect_state: "bound",
    });
    expect(queryClient.getQueryData(["connect-status"])).toBeUndefined();
    const called = fetchMock.mock.calls.map(([url]) => String(url));
    expect(called.some((u) => u.includes("/api/v1/me/recents"))).toBe(false);
    expect(called.some((u) => u.includes("/api/v1/auth/me"))).toBe(false);
  });

  it("still prefetches Home recents when starting on /", async () => {
    window.history.replaceState(null, "", "/");
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.endsWith("/api/v1/auth/bootstrap")) {
        return json({
          user: { id: "u1", username: "ada", role: "admin" },
          setup: { name: "Luna", setup_completed: true },
          auth_status: { has_admin: true, connect_active: false },
          connect_active: false,
        });
      }
      if (u.endsWith("/api/v1/drives")) return json([]);
      if (u.endsWith("/api/v1/me/recents")) return json([]);
      return json({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Probe() {
      const { user, loading } = useAuth();
      return <span>{loading ? "LOADING" : `USER ${user?.username}`}</span>;
    }

    render(
      <MemoryRouter initialEntries={["/"]}>
        <AuthProvider queryClient={queryClient}>
          <Probe />
        </AuthProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("USER ada")).toBeInTheDocument();
    const called = fetchMock.mock.calls.map(([url]) => String(url));
    expect(called.some((u) => u.endsWith("/api/v1/me/recents"))).toBe(true);
    expect(queryClient.getQueryData(["auth-status"])).toEqual({ has_admin: true, connect_active: false });
  });

  it("reuses early bootstrap across StrictMode double-mount without firing a second request", async () => {
    window.history.replaceState(null, "", "/files");
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.endsWith("/api/v1/drives")) return json([]);
      return json({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    /** @type {any} */ (window).__lunaEarlyBootstrap = {
      auth: Promise.resolve(json({
        user: { id: "u1", username: "ada", role: "admin" },
        setup: { name: "Luna", setup_completed: true },
        auth_status: { has_admin: true, connect_active: true, connect_state: "bound" },
        connect_active: true,
      })),
      drives: null,
    };

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Probe() {
      const { user, loading } = useAuth();
      return <span>{loading ? "LOADING" : `USER ${user?.username}`}</span>;
    }

    render(
      <StrictMode>
        <MemoryRouter initialEntries={["/files"]}>
          <AuthProvider queryClient={queryClient}>
            <Probe />
          </AuthProvider>
        </MemoryRouter>
      </StrictMode>,
    );

    expect(await screen.findByText("USER ada")).toBeInTheDocument();
    const called = fetchMock.mock.calls.map(([url]) => String(url));
    expect(called.some((u) => u.includes("/api/v1/auth/bootstrap"))).toBe(false);
    expect(called.some((u) => u.includes("/api/v1/auth/me"))).toBe(false);
    expect(queryClient.getQueryData(["auth-status"])).toEqual({
      has_admin: true,
      connect_active: true,
      connect_state: "bound",
    });
  });

  it("preserves auth_status.connect_active when signed out instead of overwriting with false", async () => {
    window.history.replaceState(null, "", "/login");
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).endsWith("/api/v1/auth/bootstrap")) {
        return json({
          user: null,
          setup: null,
          auth_status: { has_admin: true, connect_active: true },
          connect_active: false,
        });
      }
      return json({}, 404);
    }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    function Probe() {
      const { loading, user } = useAuth();
      return <span>{loading ? "LOADING" : (user ? user.username : "SIGNED OUT")}</span>;
    }

    render(
      <MemoryRouter initialEntries={["/login"]}>
        <AuthProvider queryClient={queryClient}>
          <Probe />
        </AuthProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("SIGNED OUT")).toBeInTheDocument();
    expect(queryClient.getQueryData(["auth-status"])).toEqual({ has_admin: true, connect_active: true });
  });

  it("treats a bootstrap TimeoutError as unreachable without falling back to the 3 legacy routes", async () => {
    window.history.replaceState(null, "", "/login");
    const fetchMock = vi.fn(async (_url) => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    vi.stubGlobal("fetch", fetchMock);

    function Probe() {
      const { loading } = useAuth();
      return <span>{loading ? "LOADING" : "READY"}</span>;
    }

    render(
      <MemoryRouter initialEntries={["/login"]}>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("READY")).toBeInTheDocument();
    const called = fetchMock.mock.calls.map(([url]) => String(url));
    expect(called).toEqual(["/api/v1/auth/bootstrap"]);
  });
});

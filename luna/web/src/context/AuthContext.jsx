/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  ApiError,
  STARTUP_TIMEOUT_MS,
  UNAUTHORIZED_EVENT,
  apiFetch,
  clearEarlyBootstrapAuth,
  clearEarlyBootstrapDrives,
  getJson,
  postJson,
  readEarlyBootstrapAuth,
} from "../lib/api";
import { drivesQuery, prefetchHome } from "../lib/homeData";
import { resetPredictiveCache } from "../lib/predictiveFileCache.js";

const AuthContext = createContext(undefined);

// Pages you may visit before Luna is set up. Everything else bounces to the
// setup wizard so a fresh Luna always boots straight into setup instead of
// an app with no account. /recover also stays reachable before an account
// exists so a recovery file can create a new Admin account at boot.
const ALLOWED_DURING_SETUP = ["/setup", "/login", "/recover"];
/** Public invitation links stay reachable before setup completes. */
const isInvitePath = (path) => /^\/invite\/[^/]+$/.test(path);

/** Normalize trailing slashes before classifying a path. */
function cleanPath(path) {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/** Public/onboarding routes that never show Home's drive list. */
function isAppPath(path) {
  const clean = cleanPath(path);
  return clean !== "/login"
    && clean !== "/setup"
    && clean !== "/recover"
    && !clean.startsWith("/s/")
    && !clean.startsWith("/invite/");
}

/** Guest share links: their own requests own the network during first paint (W15). */
function isSharePath(path) {
  return cleanPath(path).startsWith("/s/");
}

/** Keep deferred auth reads behind the share link's meta and listing requests. */
const DEFERRED_BOOTSTRAP_DELAY_MS = 1200;

/**
 * Run a deferred bootstrap once the browser is quiet. The short delay plus
 * requestIdleCallback keeps auth reads off the guest share's critical path; the
 * idle timeout still runs them on a busy box so a signed-in guest gets their
 * session back.
 * @param {() => void} run
 * @param {number} delayMs
 * @returns {() => void} cancel
 */
function scheduleDeferredBootstrap(run, delayMs) {
  if (typeof window === "undefined" || delayMs <= 0) {
    run();
    return () => {};
  }
  let idleId = null;
  let idleScheduled = false;
  const timer = window.setTimeout(() => {
    if (typeof window.requestIdleCallback === "function") {
      idleScheduled = true;
      idleId = window.requestIdleCallback(() => run(), { timeout: 3000 });
    } else {
      run();
    }
  }, delayMs);
  return () => {
    window.clearTimeout(timer);
    if (idleScheduled && typeof window.cancelIdleCallback === "function") {
      window.cancelIdleCallback(idleId);
    }
  };
}

/**
 * Watches the router pathname in a leaf so AuthProvider never re-renders the
 * whole tree on ?file= / #hash changes, while a guest leaving /s/<token> still
 * starts the auth bootstrap immediately.
 */
function AuthRouteBootstrap({ ensureBootstrap }) {
  const { pathname } = useLocation();
  useEffect(() => {
    if (!isSharePath(pathname)) ensureBootstrap(pathname);
  }, [pathname, ensureBootstrap]);
  return null;
}

/**
 * Wait for a pre-started promise with a bounded startup timeout so a
 * half-open connection cannot hang the page indefinitely.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @returns {Promise<T>}
 */
function raceWithTimeout(promise, timeoutMs) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new DOMException("Timed out", "TimeoutError")), timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function isBootstrapPayload(data) {
  return Boolean(data && typeof data === "object" && !Array.isArray(data) && ("auth_status" in data || "user" in data));
}

function isTimeoutError(err) {
  const name = /** @type {any} */ (err)?.name;
  return name === "AbortError" || name === "TimeoutError" || (err instanceof ApiError && err.code === "timeout");
}

/**
 * Try the combined `/api/v1/auth/bootstrap` endpoint (reusing any early
 * fetch started by `index.html` when `useEarly` is true). Returns
 * `{ supported: false }` when the endpoint is absent or unmocked so callers
 * fall back to the 3 legacy routes.
 * @param {boolean} useEarly
 */
async function tryAuthBootstrap(useEarly) {
  const early = useEarly ? readEarlyBootstrapAuth() : null;
  if (early) {
    try {
      const result = await raceWithTimeout(early, STARTUP_TIMEOUT_MS);
      if (result.ok && isBootstrapPayload(result.data)) {
        return { supported: true, unreachable: false, data: result.data };
      }
      if (isTimeoutError(result.error)) {
        return { supported: true, unreachable: true, data: null };
      }
      return { supported: false, unreachable: false, data: null };
    } catch (err) {
      if (isTimeoutError(err)) {
        return { supported: true, unreachable: true, data: null };
      }
      return { supported: false, unreachable: false, data: null };
    }
  }
  let res;
  try {
    res = await apiFetch("/api/v1/auth/bootstrap", {
      timeoutMs: STARTUP_TIMEOUT_MS,
      headers: { Accept: "application/json" },
    });
  } catch (err) {
    if (isTimeoutError(err)) {
      return { supported: true, unreachable: true, data: null };
    }
    return { supported: false, unreachable: false, data: null };
  }
  if (!res.ok) return { supported: false, unreachable: false, data: null };
  try {
    const data = await res.json();
    if (isBootstrapPayload(data)) {
      return { supported: true, unreachable: false, data };
    }
  } catch {
    // Non-JSON or unexpected payload: fall back to the 3 legacy endpoints.
  }
  return { supported: false, unreachable: false, data: null };
}

export function AuthProvider({ children, queryClient = null, deferredBootstrapDelayMs = DEFERRED_BOOTSTRAP_DELAY_MS }) {
  const [user, setUser] = useState(null);
  const [setup, setSetup] = useState(null);
  const [hasAdmin, setHasAdmin] = useState(null);
  const [loading, setLoading] = useState(true);
  // True after a live session was found dead, so LoginPage can say why.
  const [sessionEnded, setSessionEnded] = useState(false);
  const navigate = useNavigate();

  // Keep the latest navigate in a ref so the startup effect below can stay
  // stable. In a BrowserRouter, useNavigate() returns a NEW function whenever
  // the route changes (it closes over the current pathname), so putting it in
  // the effect's deps made the effect — and its refresh() — re-run on every
  // navigation, clobbering the just-logged-in user with a stale /auth/me read.
  const navigateRef = useRef(navigate);
  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);

  // Re-fetch the signed-in user and the setup state. Called at startup and
  // after big state changes (creating the admin account, finishing setup) so
  // the routes guarded by RequireAuth see the fresh state instead of the
  // snapshot from page load.
  //
  // A /auth/me that FAILS (network blip, 5xx) is treated as "unknown" and the
  // current user is kept, so a transient error can't silently log someone out.
  // Only a clean 200 with a null body (not signed in) clears the user.
  //
  // Returns what it learned. `unreachable: true` means every request failed —
  // exactly what a Luna restarting after an update looks like. Nothing was
  // learned then: the previous state is kept and the other fields are null, so
  // callers must never read them as "no admin, no setup".
  const userRef = useRef(user);
  useEffect(() => {
    userRef.current = user;
  }, [user]);

  const clearSessionCache = useCallback(() => {
    resetPredictiveCache(queryClient);
    if (!queryClient) return;
    void queryClient.cancelQueries();
    queryClient.clear();
  }, [queryClient]);

  const runRefresh = useCallback(async (pathArg, { useEarly = false, isCurrent = null } = {}) => {
    const targetPath = typeof pathArg === "string"
      ? pathArg
      : (typeof window !== "undefined" ? window.location.pathname : "");
    if (!useEarly) clearEarlyBootstrapAuth();

    let me = null;
    let meFailed = false;
    let setupState = null;
    let setupFailed = false;
    let authStatus = null;
    let statusFailed = false;
    /** @type {boolean | null} */
    let connectActive = null;

    const boot = await tryAuthBootstrap(useEarly);
    if (isCurrent && !isCurrent()) {
      return { me: null, setup: null, hasAdmin: null, unreachable: false };
    }
    if (boot.supported) {
      if (useEarly) clearEarlyBootstrapAuth();
      if (boot.unreachable) {
        return { me: null, setup: null, hasAdmin: null, unreachable: true };
      }
      me = boot.data?.user ?? null;
      setupState = boot.data?.setup ?? null;
      authStatus = boot.data?.auth_status ?? null;
      if (typeof boot.data?.connect_active === "boolean") {
        connectActive = boot.data.connect_active;
      } else if (typeof authStatus?.connect_active === "boolean") {
        connectActive = authStatus.connect_active;
      }
    } else {
      if (useEarly) clearEarlyBootstrapAuth();
      // Fall back to the three individual startup reads when /auth/bootstrap
      // is unavailable (older daemons or unit tests mocking the three routes).
      const [meResult, setupResult, statusResult] = await Promise.all([
        getJson("/api/v1/auth/me", { timeoutMs: STARTUP_TIMEOUT_MS }).then(
          (value) => ({ ok: true, value }),
          () => ({ ok: false, value: null }),
        ),
        getJson("/api/v1/setup", { timeoutMs: STARTUP_TIMEOUT_MS }).then(
          (value) => ({ ok: true, value }),
          () => ({ ok: false, value: null }),
        ),
        getJson("/api/v1/auth/status", { timeoutMs: STARTUP_TIMEOUT_MS }).then(
          (value) => ({ ok: true, value }),
          () => ({ ok: false, value: null }),
        ),
      ]);
      if (isCurrent && !isCurrent()) {
        return { me: null, setup: null, hasAdmin: null, unreachable: false };
      }
      me = meResult.value;
      meFailed = !meResult.ok;
      setupState = setupResult.value;
      setupFailed = !setupResult.ok;
      authStatus = statusResult.value;
      statusFailed = !statusResult.ok;
      if (typeof authStatus?.connect_active === "boolean") {
        connectActive = authStatus.connect_active;
      }
    }

    // Luna unreachable: every request failed, which is what a restart after an
    // update looks like. That is NOT a fresh Luna, so reading it as one would
    // send the user to the setup wizard and make a restart look like lost
    // setup. Keep the state we already have and say nothing was learned.
    if (meFailed && setupFailed && statusFailed) {
      return { me: null, setup: null, hasAdmin: null, unreachable: true };
    }

    const previousUserId = userRef.current?.id ?? null;
    const nextUserId = !meFailed ? (me?.id ?? null) : previousUserId;
    if (!meFailed && previousUserId !== null && previousUserId !== nextUserId) {
      clearSessionCache();
    }

    // Discard any unconsumed early drives response when signed out so a
    // pre-login 401 is never replayed after an in-place sign-in.
    if (!meFailed && !me) clearEarlyBootstrapDrives();

    if (queryClient) {
      // Share the bootstrap answer with useConnectActive's query so Home and
      // Settings do not ask /auth/status a second time.
      if (authStatus != null) queryClient.setQueryData(["auth-status"], authStatus);
      // Store connect_active under its own key only while signed in, and clear
      // it when signed out so a stale signed-out false never leaks across login.
      if (!meFailed) {
        if (me?.username && connectActive !== null) {
          queryClient.setQueryData(["connect-active"], connectActive);
        } else {
          queryClient.removeQueries({ queryKey: ["connect-active"] });
        }
      }
      // Known signed-in user on Home: ask for Home's data while its page
      // renders instead of after it (W1). Non-Home routes skip Home-only data.
      if (!meFailed && me?.username && cleanPath(targetPath) === "/") {
        prefetchHome(queryClient, me);
      }
    }

    if (!meFailed) setUser(me || null);

    // If authStatus succeeded, use has_admin.
    // If authStatus was unreachable or unmocked, infer from me or setupState:
    // a signed-in user or a completed setup implies an account exists.
    const adminExists = authStatus != null
      ? Boolean(authStatus.has_admin)
      : Boolean(me || setupState?.setup_completed);

    setHasAdmin(adminExists);
    const effectiveSetup = setupState || (!adminExists ? { setup_completed: false } : null);
    if (effectiveSetup) setSetup(effectiveSetup);
    return { me: me || null, setup: effectiveSetup, hasAdmin: adminExists, unreachable: false };
  }, [queryClient, clearSessionCache]);

  const refresh = useCallback(
    () => runRefresh(typeof window !== "undefined" ? window.location.pathname : "", { useEarly: false }),
    [runRefresh],
  );

  // One startup bootstrap per mount, keyed by epoch so a StrictMode double
  // mount never applies a discarded run's redirects or state.
  const bootstrapEpochRef = useRef(0);
  const bootstrapStartedRef = useRef(false);
  const cancelDeferredRef = useRef(null);

  const bootstrap = useCallback(async (path) => {
    if (bootstrapStartedRef.current) return;
    bootstrapStartedRef.current = true;
    const epoch = bootstrapEpochRef.current;
    // The drive list needs no username: ask for it alongside the auth reads so
    // Home does not wait on it after sign-in state arrives (W1/W2).
    if (queryClient && isAppPath(path)) queryClient.prefetchQuery(drivesQuery);
    const { me, setup: setupState, hasAdmin: adminExists, unreachable } = await runRefresh(path, {
      useEarly: true,
      isCurrent: () => epoch === bootstrapEpochRef.current,
    });
    if (epoch !== bootstrapEpochRef.current) return;
    // On a guest share link, restore the signed-in state quietly. Never bounce
    // a guest to the setup wizard while they are opening someone else's link.
    if (!unreachable && !isSharePath(path)) {
      // Luna never answered (a restart after an update, or no connection). We
      // know nothing about this Luna, so do not move the user anywhere: the
      // page they are on shows its own "can't reach Luna" state and recovers
      // when Luna is back. Sending them to /setup would say a working Luna
      // had lost its setup.
      const needsSetup = !adminExists || Boolean(setupState && setupState.setup_completed === false);
      if (!adminExists && !me && path !== "/recover" && !isInvitePath(path)) {
        if (path !== "/setup") {
          navigateRef.current("/setup", { replace: true });
        }
      } else if (needsSetup && !ALLOWED_DURING_SETUP.includes(path) && !isInvitePath(path)) {
        navigateRef.current("/setup", { replace: true });
      }
    }
    setLoading(false);
  }, [runRefresh, queryClient]);

  const ensureBootstrap = useCallback((path) => {
    cancelDeferredRef.current?.();
    cancelDeferredRef.current = null;
    void bootstrap(path);
  }, [bootstrap]);

  // Startup-only: restore the session (or send a fresh Luna to the wizard)
  // exactly once. Deps are stable, so this runs a single time on mount — NOT on
  // every route change. On /s/<token> the three auth reads are deferred so they
  // do not compete with the share's meta and listing requests (W15).
  useEffect(() => {
    // Read the path once instead of subscribing to the router: a hook here
    // re-rendered the provider on every ?file= / #hash change, so opening a
    // file re-rendered the whole app tree.
    const path = typeof window !== "undefined" ? window.location.pathname : "";
    if (isSharePath(path)) {
      cancelDeferredRef.current = scheduleDeferredBootstrap(
        () => void bootstrap(path),
        deferredBootstrapDelayMs,
      );
    } else {
      void bootstrap(path);
    }
    return () => {
      bootstrapEpochRef.current += 1;
      bootstrapStartedRef.current = false;
      cancelDeferredRef.current?.();
      cancelDeferredRef.current = null;
    };
  }, [bootstrap, deferredBootstrapDelayMs]);

  // Any API call that comes back 401 lands here. Ask /auth/me whether the
  // session really ended (a 401 can also be a wrong password or device token);
  // if it did, drop the user so RequireAuth shows the sign-in form in place of
  // this page — the URL never moves, so every open tab keeps its place and
  // returns to it after signing in.
  const checkingRef = useRef(false);
  useEffect(() => {
    async function onUnauthorized() {
      if (!userRef.current || checkingRef.current) return;
      checkingRef.current = true;
      try {
        const me = await getJson("/api/v1/auth/me");
        if (!me && userRef.current) {
          clearSessionCache();
          setSessionEnded(true);
          setUser(null);
        }
      } catch {
        // Couldn't reach Luna — keep the user; a blip is not a sign-out.
      } finally {
        checkingRef.current = false;
      }
    }
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, [clearSessionCache]);

  const login = useCallback(async (username, password) => {
    // Cookie session only — login JSON has no JWT. fetch uses credentials: include.
    clearEarlyBootstrapAuth();
    clearEarlyBootstrapDrives();
    queryClient?.removeQueries({ queryKey: ["connect-active"] });
    const me = await postJson("/api/v1/auth/login", { username, password });
    clearSessionCache();
    setSessionEnded(false);
    setUser(me);
    return me;
  }, [clearSessionCache, queryClient]);

  const register = useCallback(async (username, displayName, password, deviceToken) => {
    const body = {
      username,
      display_name: displayName,
      password,
    };
    if (deviceToken) body.device_token = deviceToken;
    const created = await postJson("/api/v1/auth/register", body);
    return created;
  }, []);

  const logout = useCallback(async () => {
    clearEarlyBootstrapAuth();
    clearEarlyBootstrapDrives();
    queryClient?.removeQueries({ queryKey: ["connect-active"] });
    try { await postJson("/api/v1/auth/logout", {}); } catch { /* session already gone */ }
    clearSessionCache();
    setUser(null);
  }, [clearSessionCache, queryClient]);

  // Drop the session in this tab without touching the URL, so RequireAuth
  // shows the sign-in form in place of the page you were on. Flows that end
  // the session themselves (password change, sign out everywhere, an update
  // that restarts Luna) use this instead of bouncing to /login — every open
  // tab then keeps its place and comes back to it after signing in.
  const endSession = useCallback(() => {
    clearSessionCache();
    setSessionEnded(false);
    setUser(null);
  }, [clearSessionCache]);

  // Stable between renders so consumers only update when auth state changes.
  const value = useMemo(
    () => ({ user, setup, hasAdmin, loading, sessionEnded, login, register, logout, endSession, refresh }),
    [user, setup, hasAdmin, loading, sessionEnded, login, register, logout, endSession, refresh],
  );

  return (
    <AuthContext.Provider value={value}>
      <AuthRouteBootstrap ensureBootstrap={ensureBootstrap} />
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be inside AuthProvider");
  return ctx;
}

export function useOptionalAuth() {
  return useContext(AuthContext) ?? null;
}

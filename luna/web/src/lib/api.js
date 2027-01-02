// Minimal Luna API client. One function per endpoint keeps the bundle small
// and makes the server contract explicit.
//
// Cookie-authenticated mutations MUST go through these helpers so
// X-CSRF-Token is attached. Raw `fetch` skips CSRF and lunad answers 403
// ("This page expired.") — or, with the Vite proxy rewriting Host, the
// Origin guard returns "Luna blocked this request because it came from another website."



function readCookie(name) {
  if (typeof document === "undefined") return "";
  const prefix = `${name}=`;
  return document.cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length) || "";
}

const UNREACHABLE = "Couldn't reach Luna. Check this device's connection and try again.";

// A cancel is not a network failure, so "aborted" is not in this list.
function isNetworkFailureMessage(raw) {
  return /networkerror|failed to fetch|load failed|network request failed|fetch failed|econnrefused|econnreset/i.test(
    String(raw || ""),
  );
}

/**
 * The plain sentence for a failed request whose body gave no message
 * (a proxy page, an empty body). It names what the status code means.
 * @param {number} status
 */
export function statusMessage(status) {
  if (status === 0) return UNREACHABLE;
  if (status === 403) return "You don't have permission to do this.";
  if (status === 404) return "Luna could not find this. It may have been moved or deleted.";
  if (status === 408 || status === 504) return "Luna took too long to answer. Try again.";
  if (status === 413) return "This is too large for Luna to accept.";
  if (status === 429) return "Luna got too many requests. Wait a moment, then try again.";
  if (status === 502 || status === 503) return "Luna is not answering right now. Wait a moment, then try again.";
  if (status >= 500) return `Luna had a problem and could not finish this (error ${status}). Wait a moment, then try again.`;
  return `Luna could not finish this request (error ${status}). Try again.`;
}

/** Statuses whose `statusMessage` names a real cause, so it beats a caller's generic fallback. */
const STATUS_WITH_CAUSE = new Set([403, 404, 408, 413, 429, 502, 503, 504]);

/**
 * True when `statusMessage(status)` names a real cause (not found, too large, busy),
 * so it should beat a caller's generic fallback.
 * @param {number} status
 */
export function statusHasCause(status) {
  return STATUS_WITH_CAUSE.has(status);
}

/**
 * lunad's request guards (an expired page, a request from another website)
 * answer 403 too. Callers that read 403 as "wrong password" or "wrong phrase"
 * must check this first.
 * @param {unknown} err
 */
export function isRequestGuardError(err) {
  const code = /** @type {any} */ (err)?.code;
  return code === "page_expired" || code === "cross_site";
}

/** Attach credentials + CSRF for cookie-authenticated mutations. */
export function withCsrfHeaders(method, headers = {}) {
  const merged = { ...headers };
  const upper = (method || "GET").toUpperCase();
  if (upper !== "GET" && upper !== "HEAD") {
    const csrf = readCookie("luna_csrf");
    if (csrf) merged["X-CSRF-Token"] = csrf;
  }
  return merged;
}

/**
 * Window event fired when a request comes back 401. AuthProvider listens and
 * re-checks /auth/me: a 401 can also mean "wrong password" or "wrong device
 * token", so only a confirmed dead session signs the user out.
 */
export const UNAUTHORIZED_EVENT = "luna:unauthorized";

/** A page fires many requests at once; one dead session must raise one event, not one per request. */
const UNAUTHORIZED_COALESCE_MS = 2000;
let lastUnauthorizedAt = 0;

function notifyUnauthorized(path) {
  if (typeof window === "undefined") return;
  // /auth/* answers 401 for bad logins; /s/* answers 401 when a share link
  // needs its password. Neither means the signed-in session ended.
  const p = String(path);
  if (p.startsWith("/api/v1/auth/") || p.startsWith("/s/")) return;
  const now = Date.now();
  if (now - lastUnauthorizedAt < UNAUTHORIZED_COALESCE_MS) return;
  lastUnauthorizedAt = now;
  window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
}

/**
 * Compose the caller's signal with a deadline. Startup reads (auth, setup)
 * pass `timeoutMs` so a stalled request - Luna restarting behind a tunnel,
 * a half-open connection - fails in bounded time and the caller can show
 * its fallback instead of waiting on a blank page forever. A timeout reads
 * as "couldn't reach Luna"; a caller abort stays an AbortError.
 * @param {AbortSignal} [signal]
 * @param {number} [timeoutMs]
 * @returns {{ signal: AbortSignal | undefined, clear: () => void, isTimedOut: () => boolean }}
 */
function signalWithTimeout(signal, timeoutMs) {
  if (!timeoutMs) return { signal, clear: () => {}, isTimedOut: () => false };
  const AbortSignalCtor = /** @type {any} */ (globalThis).AbortSignal;
  if (AbortSignalCtor?.timeout && AbortSignalCtor?.any) {
    const deadline = AbortSignalCtor.timeout(timeoutMs);
    const combined = signal ? AbortSignalCtor.any([signal, deadline]) : deadline;
    return { signal: combined, clear: () => {}, isTimedOut: () => Boolean(deadline.aborted) };
  }
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    clear: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

/** Bounded wait for startup reads, so a restarting Luna cannot blank the page. */
export const STARTUP_TIMEOUT_MS = 10_000;

/**
 * Low-level fetch for callers that need a raw Response. Always includes
 * credentials and attaches X-CSRF-Token on mutating methods.
 */
export async function apiFetch(path, options = {}) {
  const { timeoutMs, ...fetchOptions } = options;
  const method = (options.method || "GET").toUpperCase();
  const headers = withCsrfHeaders(method, options.headers || {});
  const timed = signalWithTimeout(options.signal, timeoutMs);

  let res;
  try {
    // Spread options first, then force credentials + merged headers so a
    // caller's Content-Type object cannot wipe X-CSRF-Token.
    res = await fetch(path, {
      ...fetchOptions,
      ...(timed.signal ? { signal: timed.signal } : {}),
      credentials: "include",
      headers,
    });
  } catch (err) {
    const errName = /** @type {any} */ (err)?.name;
    // Check timeout before AbortError: the AbortController fallback aborts with AbortError.
    if (errName === "TimeoutError" || timed.isTimedOut()) {
      throw new ApiError(0, UNREACHABLE, "timeout");
    }
    // The caller cancelled: keep the AbortError so it is not shown as a lost connection.
    if (errName === "AbortError") throw err;
    throw new ApiError(0, UNREACHABLE);
  } finally {
    timed.clear();
  }
  if (res.status === 401) notifyUnauthorized(path);
  return res;
}

export async function getJson(path, options = {}) {
  return request(path, options);
}

/** Like getJson but returns parsed JSON even when status is 503 (health checks). */
export async function getJsonAllowErrorStatus(path, options = {}) {
  const headers = { Accept: "application/json", ...(options.headers || {}) };
  const res = await apiFetch(path, { ...options, headers });
  const text = await res.text();
  if (!text) {
    if (!res.ok) throw new ApiError(res.status);
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    // A failed status with a page that is not JSON (a proxy error page) says what the status means.
    if (!res.ok) throw new ApiError(res.status);
    throw new ApiError(res.status, "Luna answered, but this page could not show the result. Refresh and try again.");
  }
}

export async function postJson(path, body, options = {}) {
  return request(path, {
    ...options,
    method: "POST",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    body: JSON.stringify(body),
  });
}

/** POST multipart/form-data. Do not set Content-Type — the browser adds the boundary. */
export async function postForm(path, formData, options = {}) {
  return request(path, {
    ...options,
    method: "POST",
    body: formData,
  });
}

/** PUT a binary body (chunked uploads) with optional headers such as Content-Range. */
export async function putBinary(path, body, options = {}) {
  return request(path, {
    ...options,
    method: "PUT",
    body,
  });
}

/**
 * An ApiError from a failed XHR, carrying the parsed body as `code` and `data`
 * the same way `request` does.
 * @param {XMLHttpRequest} xhr
 */
function xhrApiError(xhr) {
  let message = "";
  let code = null;
  let data;
  try {
    data = JSON.parse(xhr.responseText || "{}");
    message = data?.error || "";
    if (typeof data?.code === "string" && data.code) code = data.code;
  } catch {
    data = undefined;
  }
  return new ApiError(xhr.status, message, code, data);
}

/**
 * PUT binary with upload-byte progress (XHR). Use for large chunked uploads so
 * the bar moves while a chunk is still in flight; fetch cannot report that.
 *
 * @param {string} path
 * @param {Blob|ArrayBuffer|Uint8Array} body
 * @param {{
 *   headers?: Record<string, string>,
 *   signal?: AbortSignal,
 *   onProgress?: (loaded: number, total: number) => void,
 * }} [options]
 */
export function putBinaryProgress(path, body, options = {}) {
  const method = "PUT";
  const headers = withCsrfHeaders(method, {
    Accept: "application/json",
    ...(options.headers || {}),
  });

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, path);
    xhr.withCredentials = true;
    for (const [key, value] of Object.entries(headers)) {
      if (value != null && value !== "") xhr.setRequestHeader(key, String(value));
    }

    const onAbort = () => xhr.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    xhr.upload.onprogress = (event) => {
      if (!options.onProgress) return;
      let known = 0;
      if (typeof Blob !== "undefined" && body instanceof Blob) known = body.size;
      else if (body instanceof ArrayBuffer) known = body.byteLength;
      else if (ArrayBuffer.isView(body)) known = body.byteLength;
      const total = event.lengthComputable ? event.total : known;
      options.onProgress(event.loaded, total || event.loaded);
    };

    xhr.onload = () => {
      options.signal?.removeEventListener("abort", onAbort);
      if (xhr.status === 401) notifyUnauthorized(path);
      if (xhr.status >= 200 && xhr.status < 300) {
        const text = xhr.responseText || "";
        if (!text) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new ApiError(xhr.status, "Luna answered, but this page could not show the result. Refresh and try again."));
        }
        return;
      }
      reject(xhrApiError(xhr));
    };

    xhr.onerror = () => {
      options.signal?.removeEventListener("abort", onAbort);
      reject(new ApiError(0, UNREACHABLE));
    };

    xhr.onabort = () => {
      options.signal?.removeEventListener("abort", onAbort);
      reject(new DOMException("Aborted", "AbortError"));
    };

    xhr.send(/** @type {XMLHttpRequestBodyInit} */ (body));
  });
}

/**
 * POST multipart/form-data with upload-byte progress and abort (XHR).
 *
 * @param {string} path
 * @param {FormData} formData
 * @param {{
 *   signal?: AbortSignal,
 *   onProgress?: (loaded: number, total: number) => void,
 * }} [options]
 */
export function postFormProgress(path, formData, options = {}) {
  const method = "POST";
  const headers = withCsrfHeaders(method, {
    Accept: "application/json",
  });

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, path);
    xhr.withCredentials = true;
    for (const [key, value] of Object.entries(headers)) {
      if (value != null && value !== "") xhr.setRequestHeader(key, String(value));
    }

    const onAbort = () => xhr.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    xhr.upload.onprogress = (event) => {
      if (!options.onProgress) return;
      const total = event.lengthComputable ? event.total : 0;
      options.onProgress(event.loaded, total || event.loaded);
    };

    xhr.onload = () => {
      options.signal?.removeEventListener("abort", onAbort);
      if (xhr.status === 401) notifyUnauthorized(path);
      if (xhr.status >= 200 && xhr.status < 300) {
        const text = xhr.responseText || "";
        if (!text) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new ApiError(xhr.status, "Luna answered, but this page could not show the result. Refresh and try again."));
        }
        return;
      }
      reject(xhrApiError(xhr));
    };

    xhr.onerror = () => {
      options.signal?.removeEventListener("abort", onAbort);
      reject(new ApiError(0, UNREACHABLE));
    };

    xhr.onabort = () => {
      options.signal?.removeEventListener("abort", onAbort);
      reject(new DOMException("Aborted", "AbortError"));
    };

    xhr.send(formData);
  });
}

export async function patchJson(path, body, options = {}) {
  return request(path, {
    ...options,
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    body: JSON.stringify(body),
  });
}

export async function putJson(path, body, options = {}) {
  return request(path, {
    ...options,
    method: "PUT",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    body: JSON.stringify(body),
  });
}

export async function deleteJson(path, options = {}) {
  return request(path, { ...options, method: "DELETE" });
}

/**
 * Plain-language message from a failed request (never "Error: ..." / raw NetworkError).
 * The status decides "Couldn't reach Luna": only a request with no answer (status 0) gets it.
 * When Luna answered without a message, the caller's `fallback` (which names the action) wins.
 * @param {any} err
 * @param {string} [fallback]
 * @returns {string}
 */
export function apiErrorMessage(err, fallback) {
  const plainFallback = fallback || "Something went wrong. Try again.";
  if (!err) return plainFallback;
  if (err?.name === "AbortError") return "Cancelled";
  if (err instanceof ApiError) {
    if (err.status === 0) return UNREACHABLE;
    // A status with a known cause (not found, too large, busy) says that cause.
    if (err.generic) return fallback && !STATUS_WITH_CAUSE.has(err.status) ? fallback : err.message;
    return err.message || plainFallback;
  }
  const raw = String(err.message || (typeof err === "string" ? err : "")).replace(/^Error:\s*/i, "");
  if (isNetworkFailureMessage(raw)) return UNREACHABLE;
  return raw || plainFallback;
}

async function parseJsonResponse(res) {
  if (!res.ok) {
    let message = "";
    let code = null;
    let data;
    try {
      data = await res.json();
      message = data.error || "";
      if (typeof data.code === "string" && data.code) code = data.code;
    } catch {
      // fall through to status text
    }
    throw new ApiError(res.status, message, code, data);
  }
  // Some DELETE handlers return an empty body; treat that as success.
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(res.status, "Luna answered, but this page could not show the result. Refresh and try again.");
  }
}

async function request(path, options = {}) {
  const headers = { Accept: "application/json", ...(options.headers || {}) };
  const res = await apiFetch(path, { ...options, headers });
  return parseJsonResponse(res);
}

/**
 * Read the early `/api/v1/auth/bootstrap` fetch started by `index.html`,
 * parsing its JSON body once into a shared promise so a React StrictMode
 * double-mount reuses the same result without firing a second request.
 * Call `clearEarlyBootstrapAuth()` once the active startup finishes or on
 * explicit refresh, login, or logout.
 * @returns {Promise<{ ok: boolean, data: any, error: unknown }> | null}
 */
export function readEarlyBootstrapAuth() {
  if (typeof window === "undefined") return null;
  const early = /** @type {{
    auth?: Promise<Response> | null,
    authParsed?: Promise<{ ok: boolean, data: any, error: unknown }> | null,
  }} */ (/** @type {any} */ (window).__lunaEarlyBootstrap);
  if (!early) return null;
  if (!early.authParsed && early.auth) {
    early.authParsed = early.auth.then(
      async (res) => {
        if (!res.ok) return { ok: false, data: null, error: null };
        try {
          return { ok: true, data: await res.json(), error: null };
        } catch {
          return { ok: false, data: null, error: null };
        }
      },
      (error) => ({ ok: false, data: null, error }),
    );
  }
  return early.authParsed ?? null;
}

/** Discard any cached early auth bootstrap promise once startup settles or on explicit refresh/login/logout. */
export function clearEarlyBootstrapAuth() {
  if (typeof window === "undefined") return;
  const early = /** @type {{ auth?: unknown, authParsed?: unknown }} */ (
    /** @type {any} */ (window).__lunaEarlyBootstrap
  );
  if (!early) return;
  early.auth = null;
  early.authParsed = null;
}

/**
 * Consume the early `/api/v1/drives` fetch (with or without `?include=summary,health`)
 * started by `index.html`, once.
 * @returns {Promise<Response> | null}
 */
export function takeEarlyBootstrapDrives() {
  if (typeof window === "undefined") return null;
  const early = /** @type {{ drives?: Promise<Response> | null }} */ (
    /** @type {any} */ (window).__lunaEarlyBootstrap
  );
  if (!early?.drives) return null;
  const promise = early.drives;
  early.drives = null;
  return promise;
}

/** Discard any unconsumed early drives promise (for example after sign-out or sign-in). */
export function clearEarlyBootstrapDrives() {
  if (typeof window === "undefined") return;
  const early = /** @type {{ drives?: Promise<Response> | null }} */ (
    /** @type {any} */ (window).__lunaEarlyBootstrap
  );
  if (early) early.drives = null;
}

/**
 * Await a pre-started fetch promise while respecting a caller's AbortSignal.
 * @param {Promise<Response>} promise
 * @param {AbortSignal} [signal]
 * @returns {Promise<Response>}
 */
function awaitEarlyResponse(promise, signal) {
  const handled = promise.catch((err) => {
    if (/** @type {any} */ (err)?.name === "AbortError") throw err;
    throw new ApiError(0, UNREACHABLE);
  });
  if (!signal) return handled;
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    handled.then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Seed per-drive summary and health queries whenever a `/api/v1/drives`
 * response includes inline `summary` or `health` fields.
 * @param {import("@tanstack/react-query").QueryClient | undefined} client
 * @param {unknown} drives
 */
export function seedDriveSubqueries(client, drives) {
  if (!client || !Array.isArray(drives)) return;
  for (const drive of drives) {
    if (!drive?.id) continue;
    if (drive.summary != null) {
      client.setQueryData(["drive-summary", drive.id], drive.summary);
    }
    if (drive.health != null) {
      client.setQueryData(["drive-health", drive.id], drive.health);
    }
  }
}

/**
 * @param {{
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   include?: string,
 *   client?: import("@tanstack/react-query").QueryClient,
 * } | import("@tanstack/react-query").QueryFunctionContext} [options]
 *   React Query passes its context directly to `queryFn`, so reading only
 *   `signal`, `timeoutMs`, `include`, and `client` keeps every `queryFn: getDrives`
 *   cancellable and seeds inline drive summaries and health into the cache.
 */
export async function getDrives(options = {}) {
  const { signal, timeoutMs, include, client } = /** @type {{
    signal?: AbortSignal,
    timeoutMs?: number,
    include?: string,
    client?: import("@tanstack/react-query").QueryClient,
  }} */ (options || {});
  const early = takeEarlyBootstrapDrives();
  if (early) {
    const res = await awaitEarlyResponse(early, signal);
    if (res.status === 401) notifyUnauthorized("/api/v1/drives");
    const data = await parseJsonResponse(res);
    seedDriveSubqueries(client, data);
    return data;
  }
  const url = include ? `/api/v1/drives?include=${encodeURIComponent(include)}` : "/api/v1/drives";
  const data = await getJson(url, {
    ...(signal ? { signal } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  seedDriveSubqueries(client, data);
  return data;
}

export function getRecents() {
  return getJson("/api/v1/me/recents");
}

/**
 * @param {{ kind?: string, driveId: string, path?: string }} item
 */
export function recordRecent({ kind, driveId, path }) {
  return postJson("/api/v1/me/recents", { kind, driveId, path });
}

export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} [message]
   * @param {string | null} [code] Stable machine-readable error code from the API body.
   * @param {object} [data] The parsed error body — extra fields like `holder`.
   */
  constructor(status, message, code = null, data = undefined) {
    super(message || statusMessage(status));
    this.name = "ApiError";
    /** True when Luna gave no message of its own, so the text only names the status. */
    this.generic = !message;
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

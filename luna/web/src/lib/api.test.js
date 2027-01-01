import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  apiErrorMessage,
  apiFetch,
  deleteJson,
  getDrives,
  postForm,
  postFormProgress,
  postJson,
  putBinary,
  putBinaryProgress,
  withCsrfHeaders,
} from "./api.js";

beforeEach(() => {
  vi.restoreAllMocks();
  document.cookie = "luna_csrf=; Max-Age=0; Path=/";
});

afterEach(() => {
  document.cookie = "luna_csrf=; Max-Age=0; Path=/";
});

describe("withCsrfHeaders", () => {
  it("adds X-CSRF-Token for mutating methods when the cookie is set", () => {
    document.cookie = "luna_csrf=tok123; Path=/";
    expect(withCsrfHeaders("POST", { Accept: "application/json" })).toEqual({
      Accept: "application/json",
      "X-CSRF-Token": "tok123",
    });
    expect(withCsrfHeaders("PUT")).toEqual({ "X-CSRF-Token": "tok123" });
    expect(withCsrfHeaders("DELETE")).toEqual({ "X-CSRF-Token": "tok123" });
  });

  it("skips CSRF on GET/HEAD", () => {
    document.cookie = "luna_csrf=tok123; Path=/";
    expect(withCsrfHeaders("GET")).toEqual({});
    expect(withCsrfHeaders("HEAD")).toEqual({});
  });
});

describe("apiFetch", () => {
  it("forces credentials and keeps CSRF when Content-Type is also set", async () => {
    document.cookie = "luna_csrf=upload-tok; Path=/";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      /** @type {any} */ (new Response("{}", { status: 200 })),
    );

    await apiFetch("/api/v1/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/v1/uploads",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": "upload-tok",
        },
      }),
    );
  });

  it("maps opaque NetworkError to a plain-language ApiError", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(
      new TypeError("NetworkError when attempting to fetch resource."),
    );

    await expect(apiFetch("/api/v1/uploads", { method: "POST" })).rejects.toMatchObject({
      name: "ApiError",
      status: 0,
      message: "Couldn't reach Luna. Check this device's connection and try again.",
    });
  });
});

describe("postJson / postForm / putBinary / deleteJson", () => {
  it("sends CSRF on JSON POST", async () => {
    document.cookie = "luna_csrf=json-tok; Path=/";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      /** @type {any} */ (
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      ),
    );

    await postJson("/api/v1/jobs", { kind: "copy" });

    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/v1/jobs",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "X-CSRF-Token": "json-tok",
        }),
      }),
    );
  });

  it("does not set Content-Type for multipart FormData posts", async () => {
    document.cookie = "luna_csrf=form-tok; Path=/";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      /** @type {any} */ (
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      ),
    );
    const form = new FormData();
    form.append("file", new Blob(["hi"]), "hi.txt");

    await postForm("/api/v1/drives/d1/files/upload", form);

    const opts = fetchSpy.mock.calls[0][1];
    expect(opts.credentials).toBe("include");
    expect(opts.headers["X-CSRF-Token"]).toBe("form-tok");
    expect(opts.headers["Content-Type"]).toBeUndefined();
    expect(opts.body).toBe(form);
  });

  it("sends CSRF and Content-Range on chunked PUT", async () => {
    document.cookie = "luna_csrf=put-tok; Path=/";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      /** @type {any} */ (
        new Response(JSON.stringify({ received: 10 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      ),
    );

    await putBinary("/api/v1/uploads/u1", new Blob(["abcdefghij"]), {
      headers: { "Content-Range": "bytes 0-9/10" },
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/v1/uploads/u1",
      expect.objectContaining({
        method: "PUT",
        credentials: "include",
        headers: expect.objectContaining({
          "Content-Range": "bytes 0-9/10",
          "X-CSRF-Token": "put-tok",
        }),
      }),
    );
  });

  it("sends CSRF on DELETE", async () => {
    document.cookie = "luna_csrf=del-tok; Path=/";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      /** @type {any} */ (
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      ),
    );

    await deleteJson("/api/v1/users/9");

    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/v1/users/9",
      expect.objectContaining({
        method: "DELETE",
        credentials: "include",
        headers: expect.objectContaining({ "X-CSRF-Token": "del-tok" }),
      }),
    );
  });

  it("surfaces server CSRF 403 text instead of a generic failure", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      /** @type {any} */ (
        new Response(
          JSON.stringify({ error: "This page expired. Refresh Luna and try again." }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        )
      ),
    );

    await expect(postJson("/api/v1/jobs", {})).rejects.toMatchObject({
      status: 403,
      message: "This page expired. Refresh Luna and try again.",
    });
  });

  it("propagates machine-readable error codes from JSON bodies", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      /** @type {any} */ (
        new Response(
          JSON.stringify({
            error: "Paste the device token.",
            code: "setup_token_required",
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        )
      ),
    );

    await expect(postJson("/api/v1/setup", {})).rejects.toMatchObject({
      status: 403,
      code: "setup_token_required",
      message: "Paste the device token.",
    });
  });
});

describe("apiErrorMessage", () => {
  it("keeps ApiError messages", () => {
    expect(apiErrorMessage(new ApiError(403, "Refresh Luna and try again."))).toBe(
      "Refresh Luna and try again.",
    );
  });

  it("rewrites opaque NetworkError strings", () => {
    expect(
      apiErrorMessage(new TypeError("NetworkError when attempting to fetch resource.")),
    ).toBe("Couldn't reach Luna. Check this device's connection and try again.");
    expect(apiErrorMessage(new TypeError("Failed to fetch"))).toBe(
      "Couldn't reach Luna. Check this device's connection and try again.",
    );
  });

  it("never calls an answered request a lost connection", () => {
    expect(apiErrorMessage(new ApiError(500, "The upload was aborted on the drive."))).toBe(
      "The upload was aborted on the drive.",
    );
  });

  it("uses the caller's fallback when Luna answered without a message", () => {
    expect(apiErrorMessage(new ApiError(500), "Couldn't restore that. Try again.")).toBe(
      "Couldn't restore that. Try again.",
    );
    expect(apiErrorMessage(new ApiError(404))).toBe(
      "Luna could not find this. It may have been moved or deleted.",
    );
    expect(apiErrorMessage(new ApiError(413), "Luna couldn't upload this file. Try again.")).toBe(
      "This is too large for Luna to accept.",
    );
  });

  it("gives a status code and a next step for a 500 with no message, but keeps the caller's action name", () => {
    expect(new ApiError(500).message).toBe(
      "Luna had a problem and could not finish this (error 500). Wait a moment, then try again.",
    );
    expect(apiErrorMessage(new ApiError(500), "Luna couldn't create your account. Try again.")).toBe(
      "Luna couldn't create your account. Try again.",
    );
  });
});

describe("apiFetch cancel", () => {
  it("keeps an AbortError instead of reporting a lost connection", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new DOMException("Aborted", "AbortError"));
    await expect(apiFetch("/api/v1/x")).rejects.toMatchObject({ name: "AbortError" });
  });

  it("aborts a stalled request at timeoutMs instead of waiting forever", async () => {
    vi.stubGlobal("fetch", vi.fn((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    })));
    await expect(apiFetch("/api/v1/setup", { timeoutMs: 20 })).rejects.toMatchObject({ name: "AbortError" });
    vi.unstubAllGlobals();
  });

  it("passes a deadline signal a fast request can answer within", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      /** @type {any} */ (new Response("{}", { status: 200 })),
    );
    const res = await apiFetch("/api/v1/setup", { timeoutMs: 10_000 });
    expect(res.status).toBe(200);
    expect(typeof fetchSpy.mock.calls[0][1].signal?.addEventListener).toBe("function");
  });

  it("marks a TimeoutError as a timeout ApiError with status 0", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));
    await expect(apiFetch("/api/v1/auth/bootstrap", { timeoutMs: 20 })).rejects.toMatchObject({
      name: "ApiError",
      status: 0,
      code: "timeout",
    });
  });
});

describe("getDrives", () => {
  it("passes a caller's signal so a superseded drive read cancels", async () => {
    const controller = new AbortController();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }),
    );
    const pending = getDrives({ signal: controller.signal });
    expect(fetchSpy.mock.calls[0][0]).toBe("/api/v1/drives");
    expect(fetchSpy.mock.calls[0][1].signal).toBe(controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("ignores unrelated React Query context fields", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      /** @type {any} */ (new Response("[]", { status: 200 })),
    );
    expect(await getDrives(/** @type {any} */ ({ queryKey: ["drives"], signal: undefined }))).toEqual([]);
    expect(fetchSpy.mock.calls[0][1]).toEqual(expect.objectContaining({
      credentials: "include",
      headers: { Accept: "application/json" },
    }));
    expect(/** @type {any} */ (fetchSpy.mock.calls[0][1]).queryKey).toBeUndefined();
  });

  it("consumes an early bootstrap drives promise once and seeds summary and health", async () => {
    const summary = { id: "d1", mounted: true, total_bytes: 100, free_bytes: 50, used_bytes: 50, shortcuts: [] };
    const health = { available: false, reason: "not_a_hard_drive", verdict: "unknown" };
    const payload = [{ id: "d1", label: "Photos", state: "as_is", summary, health }];
    const seeded = new Map();
    const fakeClient = /** @type {any} */ ({
      setQueryData: (key, value) => seeded.set(JSON.stringify(key), value),
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      /** @type {any} */ (new Response("[]", { status: 200 })),
    );
    /** @type {any} */ (window).__lunaEarlyBootstrap = {
      drives: Promise.resolve(new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })),
    };
    try {
      const first = await getDrives({ client: fakeClient });
      expect(first).toEqual(payload);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(seeded.get(JSON.stringify(["drive-summary", "d1"]))).toEqual(summary);
      expect(seeded.get(JSON.stringify(["drive-health", "d1"]))).toEqual(health);
      // Second call fetches normally because the early promise was consumed once.
      const second = await getDrives({ client: fakeClient });
      expect(second).toEqual([]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      delete /** @type {any} */ (window).__lunaEarlyBootstrap;
    }
  });
});

describe("401 handling", () => {
  it("raises one unauthorized event for a burst of 401s", async () => {
    vi.spyOn(Date, "now").mockReturnValue(9_000_000_000_000);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    const seen = vi.fn();
    window.addEventListener("luna:unauthorized", seen);
    await apiFetch("/api/v1/files");
    await apiFetch("/api/v1/drives");
    await apiFetch("/api/v1/backups");
    window.removeEventListener("luna:unauthorized", seen);
    vi.unstubAllGlobals();
    expect(seen).toHaveBeenCalledTimes(1);
  });
});

describe("XHR upload helpers", () => {
  /** @param {number} status @param {string} body */
  function stubXhr(status, body) {
    class FakeXhr {
      constructor() {
        /** @type {any} */
        this.onload = null;
        this.upload = {};
        this.status = status;
        this.responseText = body;
      }
      open() {}
      setRequestHeader() {}
      send() {
        queueMicrotask(() => this.onload());
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
  }

  afterEach(() => vi.unstubAllGlobals());

  it("postFormProgress attaches status, code and data to an error body", async () => {
    stubXhr(409, JSON.stringify({ error: "That name is taken.", code: "exists", existing_kind: "dir" }));
    const err = await postFormProgress("/x", new FormData()).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(409);
    expect(err.code).toBe("exists");
    expect(err.data).toEqual({ error: "That name is taken.", code: "exists", existing_kind: "dir" });
    expect(err.message).toBe("That name is taken.");
  });

  it("putBinaryProgress attaches status, code and data to an error body", async () => {
    stubXhr(409, JSON.stringify({ error: "Taken.", code: "exists" }));
    const err = await putBinaryProgress("/x", new Blob(["a"])).catch((e) => e);
    expect(err.status).toBe(409);
    expect(err.code).toBe("exists");
    expect(err.data.code).toBe("exists");
  });

  it("keeps a null code and no data when the body is not JSON", async () => {
    stubXhr(502, "<html>bad gateway</html>");
    const err = await postFormProgress("/x", new FormData()).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.code).toBeNull();
    expect(err.data).toBeUndefined();
    expect(err.message).toBe("Luna is not answering right now. Wait a moment, then try again.");
    expect(err.generic).toBe(true);
  });
});

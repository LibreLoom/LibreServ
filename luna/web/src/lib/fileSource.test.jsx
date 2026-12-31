import { describe, expect, it, vi } from "vitest";
import { driveSource, shareSource } from "./fileSource.jsx";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

describe("shareSource", () => {
  it("builds link-scoped content and download URLs", () => {
    const source = shareSource({ token: "abc", kind: "folder" });
    expect(source.contentHref("x", "a/b.txt")).toBe("/s/abc/file?path=a%2Fb.txt");
    expect(source.downloadHref("x", "a/b.txt")).toBe(
      "/s/abc/file?path=a%2Fb.txt&download=1",
    );
    expect(source.downloadHref("x", "a/dir", "dir")).toBe("/s/abc/zip?path=a%2Fdir");
  });

  it("drops the path for file links — the link is the file", () => {
    const source = shareSource({ token: "abc", kind: "file", fileName: "r.pdf" });
    expect(source.contentHref("x", "anything/at/all")).toBe("/s/abc/file");
    expect(source.downloadHref("x", "")).toBe("/s/abc/file?download=1");
  });

  it("sends the link password as a header, never in the URL", async () => {
    const calls = /** @type {any[]} */ ([]);
    vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
      calls.push([url, opts]);
      return json({ entries: [] });
    }));
    const source = shareSource({ token: "abc", password: "secret", kind: "folder", caps: "view" });
    await source.listDir("x", "sub");
    const [url, opts] = calls[0];
    expect(String(url)).toBe("/s/abc/list?path=sub");
    expect(opts.headers["X-Share-Password-Utf8"]).toBe(btoa("secret"));
    expect(String(url)).not.toContain("password");
    vi.unstubAllGlobals();
  });

  it("maps list responses to plain entry arrays", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      json({ entries: [{ name: "a.txt", kind: "file" }] })));
    const source = shareSource({ token: "abc", kind: "folder", caps: "view" });
    expect(await source.listDir("x", "")).toEqual([{ name: "a.txt", kind: "file" }]);
    vi.unstubAllGlobals();
  });

  it("view-blind links never fetch a listing — drop boxes return empty", async () => {
    const fetchMock = vi.fn(async () => json({ entries: [{ name: "x" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const source = shareSource({ token: "abc", kind: "dropbox", caps: "upload" });
    expect(await source.listDir("x", "")).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("lets guests into the same presence rooms as members", () => {
    const source = shareSource({ token: "abc", kind: "folder" });
    expect(source.guest).toBe(true);
    expect(source.collab).toBe(true);
  });

  it("reads form responses through the link-scoped route with the password header", async () => {
    const calls = /** @type {any[]} */ ([]);
    vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
      calls.push([url, opts]);
      return json({ responses: [{ id: "r1", answers: {} }] });
    }));
    const source = shareSource({ token: "abc", password: "pw", kind: "folder", caps: "view" });
    expect(await source.formResponses("ignored", "docs/rsvp.lunaform"))
      .toEqual([{ id: "r1", answers: {} }]);
    const [url, opts] = calls[0];
    expect(String(url)).toBe("/s/abc/responses?path=docs%2Frsvp.lunaform");
    expect(opts.headers["X-Share-Password-Utf8"]).toBe(btoa("pw"));
    vi.unstubAllGlobals();
  });

  it("pages and summarizes form answers for a guest", async () => {
    const calls = /** @type {any[]} */ ([]);
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      calls.push(String(url));
      if (String(url).startsWith("/s/abc/summary")) {
        return json({
          total: 4,
          questions: [{
            id: "q1",
            answered: 4,
            values: [],
            matrix: { rows: [{ label: "A", counts: [1, 3] }] },
            ranking: { rows: [{ label: "A", total: 6 }] },
          }],
        });
      }
      return json({ responses: [{ id: "r3" }], total: 4, next_offset: 3 });
    }));
    const source = shareSource({ token: "abc", kind: "folder", caps: "full" });
    const page = await source.formAnswers("ignored", "docs/rsvp.lunaform", { offset: 2, limit: 1 });
    expect(page.total).toBe(4);
    expect(page.next_offset).toBe(3);
    expect(calls[0]).toBe("/s/abc/responses?path=docs%2Frsvp.lunaform&offset=2&limit=1");
    const summary = await source.formSummary("ignored", "docs/rsvp.lunaform");
    expect(summary.questions[0].answered).toBe(4);
    expect(summary.questions[0].matrix).toEqual({ rows: [{ label: "A", counts: [1, 3] }] });
    expect(summary.questions[0].ranking).toEqual({ rows: [{ label: "A", total: 6 }] });
    expect(calls[1]).toBe("/s/abc/summary?path=docs%2Frsvp.lunaform");
    // The manager link exports from the server too, never in browser memory.
    expect(source.formExportUrl("ignored", "docs/rsvp.lunaform")).toBe(
      "/s/abc/export?path=docs%2Frsvp.lunaform&format=csv",
    );
    // A file link drops the path: the link is the form.
    const fileLink = shareSource({ token: "xyz", kind: "file", fileName: "rsvp.lunaform", caps: "full" });
    expect(fileLink.formExportUrl("ignored", "rsvp.lunaform")).toBe("/s/xyz/export?format=csv");
    vi.unstubAllGlobals();
  });

  it("drops the responses path for file links — the link is the form", async () => {
    const calls = /** @type {any[]} */ ([]);
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      calls.push(url);
      return json({ responses: [] });
    }));
    const source = shareSource({ token: "abc", kind: "file", fileName: "rsvp.lunaform", caps: "view" });
    expect(await source.formResponses("ignored", "rsvp.lunaform")).toEqual([]);
    expect(String(calls[0])).toBe("/s/abc/responses");
    vi.unstubAllGlobals();
  });

  it("sends search, filters and dates to the link list and keeps the password header", async () => {
    const calls = /** @type {any[]} */ ([]);
    vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
      calls.push([String(url), opts]);
      return json({ responses: [], total: 0, next_offset: null });
    }));
    const source = shareSource({ token: "abc", password: "pw", kind: "folder", caps: "full" });
    await source.formAnswers("ignored", "docs/rsvp.lunaform", {
      q: "pizza",
      filters: [
        { questionId: "q1", op: "eq", text: "Yes" },
        { questionId: "q2", op: "contains", text: "a:b" },
      ],
      from: "2026-01-01",
      to: "2026-02-01",
    });
    const [url, opts] = calls[0];
    expect(url).toBe(
      "/s/abc/responses?path=docs%2Frsvp.lunaform&q=pizza"
        + "&filter=q1%3Aeq%3AYes&filter=q2%3Acontains%3Aa%3Ab"
        + "&from=2026-01-01&to=2026-02-01",
    );
    expect(opts.headers["X-Share-Password-Utf8"]).toBe(btoa("pw"));
    vi.unstubAllGlobals();
  });

  it("builds a filtered xlsx export URL for a link, falling back to csv for unknown formats", () => {
    const source = shareSource({ token: "abc", kind: "folder", caps: "full" });
    expect(source.formExportUrl("ignored", "docs/rsvp.lunaform", {
      format: "xlsx",
      q: "pizza",
      filters: [{ questionId: "q1", op: "eq", text: "Yes" }],
    })).toBe(
      "/s/abc/export?path=docs%2Frsvp.lunaform&q=pizza&filter=q1%3Aeq%3AYes&format=xlsx",
    );
    expect(source.formExportUrl("ignored", "docs/rsvp.lunaform", { format: /** @type {any} */ ("pdf") })).toBe(
      "/s/abc/export?path=docs%2Frsvp.lunaform&format=csv",
    );
  });

  it("deletes many answers with one POST that carries the ids in the body", async () => {
    const calls = /** @type {any[]} */ ([]);
    vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
      calls.push([String(url), opts]);
      return json({ deleted: 2 });
    }));
    const source = shareSource({ token: "abc", password: "pw", kind: "folder", caps: "full" });
    await source.deleteFormResponses("ignored", "docs/rsvp.lunaform", ["r1", "r2"]);
    const [url, opts] = calls[0];
    expect(url).toBe("/s/abc/responses/delete");
    expect(opts.method).toBe("POST");
    expect(JSON.parse(opts.body)).toEqual({ path: "docs/rsvp.lunaform", ids: ["r1", "r2"] });
    expect(opts.headers["X-Share-Password-Utf8"]).toBe(btoa("pw"));
    vi.unstubAllGlobals();
  });
});

describe("driveSource", () => {
  it("sets the multipart filename explicitly for files from the folder picker", async () => {
    const file = new File(["image"], "01-screenshot.png", { type: "image/png" });
    Object.defineProperty(file, "webkitRelativePath", { value: "final/screens/01-screenshot.png" });
    const append = vi.spyOn(FormData.prototype, "append");
    const controller = new AbortController();
    controller.abort();
    try {
      await expect(driveSource.uploadFile("d1", file, "final/screens", file.name, { signal: controller.signal }))
        .rejects.toMatchObject({ name: "AbortError" });
      expect(append).toHaveBeenCalledWith("path", "final/screens");
      expect(append).toHaveBeenCalledWith("file", file, "01-screenshot.png");
    } finally {
      append.mockRestore();
    }
  });

  it("reads form responses through the member route", async () => {
    const calls = /** @type {any[]} */ ([]);
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      calls.push(url);
      return json({ responses: [{ id: "r1" }] });
    }));
    expect(await driveSource.formResponses("d1", "a/b.lunaform")).toEqual([{ id: "r1" }]);
    expect(String(calls[0])).toBe(
      "/api/v1/forms/responses?drive_id=d1&path=a%2Fb.lunaform",
    );
    vi.unstubAllGlobals();
  });

  it("asks for one page of answers and keeps the server's totals", async () => {
    const calls = /** @type {any[]} */ ([]);
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      calls.push(String(url));
      return json({
        responses: [{ id: "r101" }],
        total: 250,
        next_offset: 101,
        notice: "",
        revision: 9,
      });
    }));
    const page = await driveSource.formAnswers("d1", "a/b.lunaform", { offset: 100, limit: 1 });
    expect(page.responses).toEqual([{ id: "r101" }]);
    expect(page.total).toBe(250);
    expect(page.next_offset).toBe(101);
    expect(page.revision).toBe(9);
    expect(calls[0]).toBe(
      "/api/v1/forms/responses?drive_id=d1&path=a%2Fb.lunaform&offset=100&limit=1",
    );
    vi.unstubAllGlobals();
  });

  it("falls back to the page length when an older Luna sends no total", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ responses: [{ id: "r1" }, { id: "r2" }] })));
    const page = await driveSource.formAnswers("d1", "a/b.lunaform", { offset: 0, limit: 100 });
    expect(page.total).toBe(2);
    expect(page.next_offset).toBeNull();
    vi.unstubAllGlobals();
  });

  it("reads form summaries from the member route", async () => {
    const calls = /** @type {any[]} */ ([]);
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      calls.push(String(url));
      return json({
        total: 42,
        questions: [
          { id: "q1", answered: 40, values: [{ value: "Yes", count: 31 }, { value: "No", count: 9 }] },
          { id: "q2", answered: 42 },
        ],
      });
    }));
    const summary = await driveSource.formSummary("d1", "a/b.lunaform");
    expect(summary.total).toBe(42);
    expect(summary.questions[0].values).toEqual([
      { value: "Yes", count: 31 },
      { value: "No", count: 9 },
    ]);
    expect(summary.questions[1].values).toEqual([]);
    expect(calls[0]).toBe(
      "/api/v1/forms/summary?drive_id=d1&path=a%2Fb.lunaform",
    );
    vi.unstubAllGlobals();
  });

  it("points CSV export at the server route", () => {
    expect(driveSource.formExportUrl("d1", "a/b.lunaform")).toBe(
      "/api/v1/forms/export?drive_id=d1&path=a%2Fb.lunaform&format=csv",
    );
  });

  it("sends search, filters and dates to the member list", async () => {
    const calls = /** @type {any[]} */ ([]);
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      calls.push(String(url));
      return json({ responses: [], total: 0, next_offset: null });
    }));
    await driveSource.formAnswers("d1", "a/b.lunaform", {
      q: "pizza",
      filters: [
        { questionId: "q1", op: "eq", text: "Yes" },
        { questionId: "q2", op: "", text: "dropped: no operator" },
        { questionId: "", op: "eq", text: "dropped: no question" },
      ],
      from: "2026-01-01",
      to: "2026-02-01",
    });
    expect(calls[0]).toBe(
      "/api/v1/forms/responses?drive_id=d1&path=a%2Fb.lunaform&q=pizza"
        + "&filter=q1%3Aeq%3AYes&from=2026-01-01&to=2026-02-01",
    );
    vi.unstubAllGlobals();
  });

  it("omits a blank search and sends no filter params when none are set", async () => {
    const calls = /** @type {any[]} */ ([]);
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      calls.push(String(url));
      return json({ responses: [] });
    }));
    await driveSource.formAnswers("d1", "a/b.lunaform", { q: "   ", filters: [] });
    expect(calls[0]).toBe("/api/v1/forms/responses?drive_id=d1&path=a%2Fb.lunaform");
    vi.unstubAllGlobals();
  });

  it("builds a filtered xlsx export URL with format last", () => {
    expect(driveSource.formExportUrl("d1", "a/b.lunaform", {
      format: "xlsx",
      q: "pizza",
      filters: [{ questionId: "q1", op: "eq", text: "Yes" }],
      from: "2026-01-01",
      to: "2026-02-01",
    })).toBe(
      "/api/v1/forms/export?drive_id=d1&path=a%2Fb.lunaform&q=pizza"
        + "&filter=q1%3Aeq%3AYes&from=2026-01-01&to=2026-02-01&format=xlsx",
    );
  });

  it("encodes the question id in a filter and names the is operator equals", () => {
    const url = driveSource.formExportUrl("d1", "a/b.lunaform", {
      filters: [
        { questionId: "a:b", op: "is", text: "10:30" },
        { questionId: "q2", op: "contains", text: "x" },
      ],
    });
    const params = new URL(url, "http://luna.test").searchParams;
    // lunad splits on the first two colons, so the id's own colon is escaped
    // and the text keeps its colons.
    expect(params.getAll("filter")).toEqual(["a%3Ab:equals:10:30", "q2:contains:x"]);
  });

  it("deletes many answers with one POST to the member route", async () => {
    const calls = /** @type {any[]} */ ([]);
    vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
      calls.push([String(url), opts]);
      return json({ deleted: 3 });
    }));
    await driveSource.deleteFormResponses("d1", "a/b.lunaform", ["r1", "r2", "r3"]);
    const [url, opts] = calls[0];
    expect(url).toBe("/api/v1/forms/responses/delete");
    expect(opts.method).toBe("POST");
    expect(JSON.parse(opts.body)).toEqual({
      drive_id: "d1",
      path: "a/b.lunaform",
      ids: ["r1", "r2", "r3"],
    });
    vi.unstubAllGlobals();
  });

  it("fetches text content for a file", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("hello world")));
    expect(await driveSource.fetchText("d1", "notes/doc.txt")).toBe("hello world");
    vi.unstubAllGlobals();
  });

  it("throws 'This file doesn't exist anymore.' when fetching text for a 404 file", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "Luna can't find that file or folder.", code: "not_found" }, 404)));
    await expect(driveSource.fetchText("d1", "notes/missing.txt")).rejects.toThrow("This file doesn't exist anymore.");
    vi.unstubAllGlobals();
  });

  it("throws 'This file doesn't exist anymore.' when fetching bytes for a 404 file", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Not Found", { status: 404 })));
    await expect(driveSource.fetchBytes("d1", "notes/missing.txt")).rejects.toThrow("This file doesn't exist anymore.");
    vi.unstubAllGlobals();
  });
});

describe("chunked uploads", () => {
  const CHUNK = 8 * 1024 * 1024;
  const settle = async () => {
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  /** A File with a synthetic large size; the fake XHR never reads its bytes. */
  function bigFile(name, size) {
    const file = new File(["x"], name);
    Object.defineProperty(file, "size", { value: size });
    return file;
  }

  function fakeXhr() {
    /** @type {any[]} */
    const all = [];
    class FakeXhr {
      constructor() {
        this.upload = {};
        this.headers = {};
        this.status = 0;
        this.responseText = "";
        this.done = false;
        /** @type {((this: any) => void) | null} */
        this.onload = null;
        /** @type {((this: any) => void) | null} */
        this.onabort = null;
        /** @type {((this: any) => void) | null} */
        this.onerror = null;
        all.push(this);
      }
      open(method, url) {
        this.method = method;
        this.url = url;
      }
      setRequestHeader(key, value) {
        this.headers[key] = String(value);
      }
      send(body) {
        this.body = body;
      }
      progress(loaded) {
        if (!this.done) this.upload.onprogress?.({ loaded, total: this.body?.size || loaded });
      }
      finish(status = 200, response = "{}") {
        if (this.done) return;
        this.done = true;
        this.status = status;
        this.responseText = response;
        this.onload?.();
      }
      abort() {
        if (this.done) return;
        this.done = true;
        this.onabort?.();
      }
    }
    /** @type {Array<[string, string?]>} */
    const calls = [];
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
      calls.push([String(url), opts?.method || "GET"]);
      if (String(url).endsWith("/complete")) return json({ name: "big.bin" });
      return json({ upload_id: "u1" });
    }));
    return { calls, all, pending: () => all.filter((x) => !x.done) };
  }

  it("pipelines chunks and keeps progress moving forward", async () => {
    const api = fakeXhr();
    const size = CHUNK * 3 + 10;
    /** @type {number[]} */
    const progress = [];
    const upload = driveSource.uploadFile("d1", bigFile("big.bin", size), "", "big.bin", {
      onProgress: (loaded) => progress.push(loaded),
    });
    await settle();
    expect(api.pending()).toHaveLength(3);
    expect(api.pending().map((x) => x.headers["Content-Range"])).toEqual([
      `bytes 0-${CHUNK - 1}/${size}`,
      `bytes ${CHUNK}-${CHUNK * 2 - 1}/${size}`,
      `bytes ${CHUNK * 2}-${CHUNK * 3 - 1}/${size}`,
    ]);
    api.pending()[0].progress(1024);
    api.pending()[2].progress(2048);
    for (const xhr of [...api.pending()]) xhr.finish();
    await settle();
    expect(api.pending()).toHaveLength(1);
    expect(api.pending()[0].headers["Content-Range"]).toBe(
      `bytes ${CHUNK * 3}-${size - 1}/${size}`,
    );
    api.pending()[0].progress(10);
    api.pending()[0].finish();
    expect(await upload).toEqual({ name: "big.bin" });
    expect(progress[progress.length - 1]).toBe(size);
    for (let i = 1; i < progress.length; i += 1) {
      expect(progress[i]).toBeGreaterThanOrEqual(progress[i - 1]);
    }
    vi.unstubAllGlobals();
  });

  it("stops sibling chunks on failure and drops the session", async () => {
    const api = fakeXhr();
    const upload = driveSource.uploadFile("d1", bigFile("big.bin", CHUNK * 3), "", "big.bin");
    await settle();
    expect(api.pending()).toHaveLength(3);
    api.pending()[0].finish(500, JSON.stringify({ error: "Luna is full." }));
    await expect(upload).rejects.toMatchObject({ status: 500, name: "ApiError" });
    expect(api.pending()).toHaveLength(0);
    expect(api.calls).toContainEqual(["/api/v1/uploads/u1", "DELETE"]);
    vi.unstubAllGlobals();
  });

  it("aborts in-flight chunks when the caller cancels", async () => {
    const api = fakeXhr();
    const controller = new AbortController();
    const upload = driveSource.uploadFile("d1", bigFile("big.bin", CHUNK * 3), "", "big.bin", {
      signal: controller.signal,
    });
    await settle();
    expect(api.pending()).toHaveLength(3);
    controller.abort();
    await expect(upload).rejects.toMatchObject({ name: "AbortError" });
    expect(api.pending()).toHaveLength(0);
    vi.unstubAllGlobals();
  });
});

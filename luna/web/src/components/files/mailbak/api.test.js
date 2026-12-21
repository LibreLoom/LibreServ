import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachmentUrl,
  checkAddress,
  conversations,
  getSetupProgress,
  message,
  qs,
  rawUrl,
  saveSetupProgress,
  setupFinish,
  stageDeletes,
  status,
  thumbUrl,
} from "./api.js";

const file = { driveId: "d1", path: "Fastmail.lunamailbak" };

/** @param {unknown} body */
function jsonResponse(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** @param {unknown} [body] */
function stubFetch(body = { ok: true }) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse(body));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("qs", () => {
  it("puts the drive and path first, then the route's filters", () => {
    expect(qs(file)).toBe("drive_id=d1&path=Fastmail.lunamailbak");
    expect(qs(file, { folder: "Inbox", q: "kitchen quote", offset: 0 })).toBe(
      "drive_id=d1&path=Fastmail.lunamailbak&folder=Inbox&q=kitchen+quote&offset=0",
    );
  });

  it("leaves unset filters out", () => {
    expect(qs(file, { from: "", year: null, sort: undefined })).toBe(
      "drive_id=d1&path=Fastmail.lunamailbak",
    );
  });

  it("encodes a drive id and a path with spaces", () => {
    expect(qs({ driveId: "d 1", path: "My mail/Inbox.lunamailbak" })).toBe(
      "drive_id=d+1&path=My+mail%2FInbox.lunamailbak",
    );
  });
});

describe("routes", () => {
  it("reads the status", async () => {
    const fetchSpy = stubFetch({ state: "ready" });
    await expect(status(file)).resolves.toEqual({ state: "ready" });
    expect(String(fetchSpy.mock.calls[0][0])).toBe(
      "/api/v1/mailbak/status?drive_id=d1&path=Fastmail.lunamailbak",
    );
  });

  it("posts an address to check", async () => {
    const fetchSpy = stubFetch({ provider: "fastmail" });
    await checkAddress(file, "maria@chenfamily.example");
    const [url, options] = fetchSpy.mock.calls[0];
    expect(String(url)).toBe(
      "/api/v1/mailbak/setup/check-address?drive_id=d1&path=Fastmail.lunamailbak",
    );
    expect(options.method).toBe("POST");
    expect(options.body).toBe(JSON.stringify({ address: "maria@chenfamily.example" }));
  });

  it("puts the setup draft to finish", async () => {
    const fetchSpy = stubFetch({ ok: true });
    await setupFinish(file, { address: "maria@chenfamily.example", schedule: "1h" });
    const [url, options] = fetchSpy.mock.calls[0];
    expect(String(url)).toBe(
      "/api/v1/mailbak/setup/finish?drive_id=d1&path=Fastmail.lunamailbak",
    );
    expect(options.method).toBe("PUT");
    expect(options.body).toBe(
      JSON.stringify({ address: "maria@chenfamily.example", schedule: "1h" }),
    );
  });

  it("reads and writes the setup wizard progress", async () => {
    const fetchSpy = stubFetch({ current_step: "account", step_data: {} });
    await getSetupProgress(file);
    expect(String(fetchSpy.mock.calls[0][0])).toBe(
      "/api/v1/mailbak/setup/progress?drive_id=d1&path=Fastmail.lunamailbak",
    );

    fetchSpy.mockResolvedValue(jsonResponse({ current_step: "signin", step_data: {} }));
    await saveSetupProgress(file, {
      current_step: "signin",
      step_data: { address: "maria@chenfamily.example" },
      password: "app-pass",
    });
    const [url, options] = fetchSpy.mock.calls[1];
    expect(String(url)).toBe(
      "/api/v1/mailbak/setup/progress?drive_id=d1&path=Fastmail.lunamailbak",
    );
    expect(options.method).toBe("PUT");
    expect(options.body).toBe(
      JSON.stringify({
        current_step: "signin",
        step_data: { address: "maria@chenfamily.example" },
        password: "app-pass",
      }),
    );
  });

  it("passes list filters through the query string", async () => {
    const fetchSpy = stubFetch({ total: 0, items: [] });
    await conversations(file, { folder: "Inbox", q: "rent", flat: 0, offset: 50, limit: 50 });
    expect(String(fetchSpy.mock.calls[0][0])).toBe(
      "/api/v1/mailbak/conversations?drive_id=d1&path=Fastmail.lunamailbak&folder=Inbox&q=rent&flat=0&offset=50&limit=50",
    );
  });

  it("asks for one message by id", async () => {
    const fetchSpy = stubFetch({ id: 981 });
    await message(file, 981);
    expect(String(fetchSpy.mock.calls[0][0])).toBe(
      "/api/v1/mailbak/message?drive_id=d1&path=Fastmail.lunamailbak&id=981",
    );
  });

  it("stages messages for deletion", async () => {
    const fetchSpy = stubFetch({ added: 1, count: 1, bytes: 4096 });
    await stageDeletes(file, { message_ids: [981] });
    const [url, options] = fetchSpy.mock.calls[0];
    expect(String(url)).toBe(
      "/api/v1/mailbak/deletes?drive_id=d1&path=Fastmail.lunamailbak",
    );
    expect(options.method).toBe("POST");
    expect(options.body).toBe(JSON.stringify({ message_ids: [981] }));
  });
});

describe("urls", () => {
  it("builds the download and thumbnail links", () => {
    expect(rawUrl(file, 981)).toBe(
      "/api/v1/mailbak/message/raw?drive_id=d1&path=Fastmail.lunamailbak&id=981",
    );
    expect(attachmentUrl(file, 55)).toBe(
      "/api/v1/mailbak/attachment?drive_id=d1&path=Fastmail.lunamailbak&id=55",
    );
    expect(thumbUrl(file, 55)).toBe(
      "/api/v1/mailbak/attachment/thumb?drive_id=d1&path=Fastmail.lunamailbak&id=55",
    );
  });
});

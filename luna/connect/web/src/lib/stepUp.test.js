import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getStepUp, startStepUp } from "./stepUp.js";

function jsonReply(body, status = 200) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

beforeEach(() => {
  globalThis.fetch = vi.fn();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("step-up requests", () => {
  it("reads the status with no-store", async () => {
    fetch.mockResolvedValue(jsonReply({ stepped_up: true, expires_at: 10 }));
    expect(await getStepUp()).toEqual({ stepped_up: true, expires_at: 10 });
    const [path, opts] = fetch.mock.calls[0];
    expect(path).toBe("/api/v1/account/step-up");
    expect(opts.method ?? "GET").toBe("GET");
    expect(opts.cache).toBe("no-store");
  });

  it("asks for an emailed confirmation link without a password", async () => {
    fetch.mockResolvedValue(jsonReply({ sent: true, email: "o***@example.com" }));
    expect((await startStepUp()).sent).toBe(true);
    const [path, opts] = fetch.mock.calls[0];
    expect(path).toBe("/api/v1/account/step-up");
    expect(opts.method).toBe("POST");
    expect(JSON.parse(opts.body)).toEqual({});
  });
});

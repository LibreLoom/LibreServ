import { afterEach, describe, expect, it } from "vitest";
import "./index.js";
import { installFake } from "../engine.js";
import { createWorld } from "../world.js";

const originalFetch = window.fetch;
const originalXhr = window.XMLHttpRequest;
const originalWebSocket = window.WebSocket;
const fakeWindow = /** @type {Window & { __lunaFake?: unknown }} */ (window);
const originalFake = fakeWindow.__lunaFake;

const TOKEN = "7K4M2Q9XR8N36T5W1PZH";

/** @param {(world: any) => void} [seed] */
function startFake(seed) {
  const world = createWorld(seed);
  installFake({ world, scenario: {}, now: 0 });
  return world;
}

const putJson = (path, body = {}) => window.fetch(path, {
  method: "PUT",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const postJson = (path, body = {}) => window.fetch(path, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

afterEach(() => {
  window.fetch = originalFetch;
  window.XMLHttpRequest = originalXhr;
  window.WebSocket = originalWebSocket;
  if (originalFake === undefined) delete fakeWindow.__lunaFake;
  else fakeWindow.__lunaFake = originalFake;
});

describe("fake device token writes", () => {
  it("normalizes and saves the device token locally", async () => {
    const world = startFake();

    const response = await putJson("/api/v1/connect/device-token", { device_token: "7k4m-2q9x-r8n3-6t5w-1pzh" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      message: "Luna will use this device token to pair with Luna Connect. Keep this page open.",
    });
    expect(world.connect).toMatchObject({ state: "unbound", device_token: TOKEN, managed: true });
    const status = await (await window.fetch("/api/v1/connect/status")).json();
    expect(status.device_token_set).toBe(true);
    expect(status.managed).toBe(true);
  });

  it("refuses a token that is not 20 characters", async () => {
    const world = startFake();

    const response = await putJson("/api/v1/connect/device-token", { device_token: "7K4M-2Q9X" });

    expect(response.status).toBe(400);
    expect(world.connect.device_token).toBeNull();
  });

  it("ends the Connect link when the token changes", async () => {
    const world = startFake((w) => {
      w.connect = { state: "bound", paired: true, connect_active: true, account_id: "acct_1", hostname: "kitchen.luna.servers.libreloom.org", device_token: TOKEN };
      w.connectActive = true;
    });

    const response = await putJson("/api/v1/connect/device-token", { device_token: "8K4M2Q9XR8N36T5W1PZH" });

    expect(response.status).toBe(200);
    expect(world.connect).toMatchObject({
      state: "unbound",
      paired: false,
      account_id: null,
      hostname: null,
      device_token: "8K4M2Q9XR8N36T5W1PZH",
    });
    expect(world.connectActive).toBe(false);
    const status = await (await window.fetch("/api/v1/connect/status")).json();
    expect(status).toMatchObject({ state: "unbound", connect_active: false, paired: false, device_token_set: true });
  });

  it("keeps the link when the same token is saved again", async () => {
    const world = startFake((w) => {
      w.connect = { state: "bound", paired: true, connect_active: true, device_token: TOKEN };
      w.connectActive = true;
    });

    const response = await putJson("/api/v1/connect/device-token", { device_token: TOKEN });

    expect(response.status).toBe(200);
    expect(world.connect).toMatchObject({ state: "bound", paired: true, device_token: TOKEN });
    expect(world.connectActive).toBe(true);
  });

  it("ends a revoked Luna's link when the token changes", async () => {
    const world = startFake((w) => {
      w.connect = { state: "revoked", paired: false, connect_active: false, device_token: TOKEN };
      w.connectActive = false;
    });

    const response = await putJson("/api/v1/connect/device-token", { device_token: "8K4M2Q9XR8N36T5W1PZH" });

    expect(response.status).toBe(200);
    expect(world.connect).toMatchObject({ state: "unbound", paired: false, device_token: "8K4M2Q9XR8N36T5W1PZH" });
    expect(world.connect.revoked).toBe(false);
    expect(world.connectActive).toBe(false);
    const status = await (await window.fetch("/api/v1/connect/status")).json();
    expect(status).toMatchObject({ state: "unbound", connect_active: false, paired: false, device_token_set: true });
    expect(status).not.toHaveProperty("connect_error");
  });
});

describe("fake POST /api/v1/connect/device-token/reveal", () => {
  it("shows the saved token after the Admin's password", async () => {
    startFake((w) => {
      w.connect = { state: "unbound", device_token: TOKEN };
    });

    const response = await postJson("/api/v1/connect/device-token/reveal", { password: "hunter22hunter1" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ device_token: "7K4M-2Q9X-R8N3-6T5W-1PZH" });
  });

  it("refuses a wrong password", async () => {
    startFake((w) => {
      w.connect = { state: "unbound", device_token: TOKEN };
    });

    const response = await postJson("/api/v1/connect/device-token/reveal", { password: "wrong" });

    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(TOKEN);
  });
});

describe("fake DELETE /api/v1/connect/device-token", () => {
  it("removes the saved token while unpaired", async () => {
    const world = startFake((w) => {
      w.connect = { state: "unbound", device_token: TOKEN };
    });

    const response = await window.fetch("/api/v1/connect/device-token", { method: "DELETE" });

    expect(response.status).toBe(200);
    expect(world.connect.device_token).toBeNull();
    expect(world.connect.managed).toBe(true);
    const status = await (await window.fetch("/api/v1/connect/status")).json();
    expect(status.device_token_set).toBe(false);
    // lunad keeps the managed marker: this Luna still was provisioned for Connect.
    expect(status.managed).toBe(true);
  });

  it("removes the token and ends the link while paired", async () => {
    const world = startFake((w) => {
      w.connect = { state: "bound", paired: true, connect_active: true, account_id: "acct_1", device_token: TOKEN };
      w.connectActive = true;
    });

    const response = await window.fetch("/api/v1/connect/device-token", { method: "DELETE" });

    expect(response.status).toBe(200);
    expect(world.connect).toMatchObject({ state: "unbound", paired: false, account_id: null, device_token: null });
    expect(world.connectActive).toBe(false);
    const status = await (await window.fetch("/api/v1/connect/status")).json();
    expect(status).toMatchObject({ state: "unbound", connect_active: false, device_token_set: false });
  });

  it("removes the token and ends the link while revoked", async () => {
    const world = startFake((w) => {
      w.connect = { state: "revoked", paired: false, connect_active: false, device_token: TOKEN };
      w.connectActive = false;
    });

    const response = await window.fetch("/api/v1/connect/device-token", { method: "DELETE" });

    expect(response.status).toBe(200);
    expect(world.connect).toMatchObject({ state: "unbound", paired: false, device_token: null });
    expect(world.connect.revoked).toBe(false);
    const status = await (await window.fetch("/api/v1/connect/status")).json();
    expect(status).toMatchObject({ state: "unbound", connect_active: false, device_token_set: false });
    expect(status).not.toHaveProperty("connect_error");
  });
});

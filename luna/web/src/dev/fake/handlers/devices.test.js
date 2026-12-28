import { afterEach, describe, expect, it } from "vitest";
import "./index.js";
import { installFake } from "../engine.js";
import { createWorld } from "../world.js";

const originalFetch = window.fetch;
const originalXhr = window.XMLHttpRequest;
const originalWebSocket = window.WebSocket;
const fakeWindow = /** @type {Window & { __lunaFake?: unknown }} */ (window);
const originalFake = fakeWindow.__lunaFake;

/** @param {(world: any) => void} [seed] */
function startFake(seed) {
  const world = createWorld(seed);
  installFake({ world, scenario: {}, now: 0 });
  return world;
}

const jsonRequest = (method, path, body) => window.fetch(path, {
  method,
  headers: { "Content-Type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

afterEach(() => {
  window.fetch = originalFetch;
  window.XMLHttpRequest = originalXhr;
  window.WebSocket = originalWebSocket;
  if (originalFake === undefined) delete fakeWindow.__lunaFake;
  else fakeWindow.__lunaFake = originalFake;
});

describe("fake device tokens", () => {
  it("lists devices in the new shape, including broken rows", async () => {
    startFake((w) => {
      w.tokens = [
        {
          id: "t1",
          user_id: "u1",
          name: "Kitchen Mac",
          created_at: 10,
          last_used_at: 20,
          enrolled_at: 10,
          files: true,
          manage_other_apps: false,
          needs_reconnect: false,
          last_location: "Mumbai, India",
          revoked_at: null,
        },
        {
          id: "t2",
          user_id: "u1",
          name: "Old phone",
          created_at: 5,
          last_used_at: 6,
          enrolled_at: 5,
          files: true,
          manage_other_apps: true,
          needs_reconnect: true,
          last_location: "your home network",
          revoked_at: 30,
        },
      ];
    });

    const response = await jsonRequest("GET", "/api/v1/device-tokens");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        id: "t1",
        name: "Kitchen Mac",
        created_at: 10,
        last_used_at: 20,
        files: true,
        manage_other_apps: false,
        connecting: false,
        needs_reconnect: false,
        last_location: "Mumbai, India",
      },
      {
        id: "t2",
        name: "Old phone",
        created_at: 5,
        last_used_at: 6,
        files: true,
        manage_other_apps: true,
        connecting: false,
        needs_reconnect: true,
        last_location: "your home network",
      },
    ]);
  });

  it("creates an enrollment code and clears a broken row with the same name", async () => {
    const world = startFake((w) => {
      w.tokens = [{
        id: "t1",
        user_id: "u1",
        name: "Phone",
        created_at: 10,
        last_used_at: 20,
        enrolled_at: 10,
        needs_reconnect: true,
        revoked_at: 30,
      }];
    });

    const response = await jsonRequest("POST", "/api/v1/device-tokens", {
      name: "Phone",
      enroll: true,
      files: false,
      manage_other_apps: true,
    });

    expect(response.status).toBe(200);
    const created = await response.json();
    expect(created).toMatchObject({
      name: "Phone",
      files: false,
      manage_other_apps: true,
      connecting: true,
      needs_reconnect: false,
    });
    expect(created.token).toBeTruthy();
    expect(world.tokens[0].needs_reconnect).toBe(false);
    expect(world.tokens).toHaveLength(2);
  });

  it("refuses a blank or too-long name", async () => {
    startFake();

    const response = await jsonRequest("POST", "/api/v1/device-tokens", { name: "   " });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Give this device a name between 1 and 80 characters.",
    });
  });

  it("returns at most five sorted coarse usage entries without an empty category", async () => {
    startFake((w) => {
      w.tokens = [{ id: "t1", user_id: "u1", name: "Kitchen Mac", created_at: 1, last_used_at: 2 }];
      w.tokenUsage = {
        t1: [
          { category: "Backed up photos", location: "Mumbai, India", used_at: 1 },
          { category: "", location: "Mumbai, India", used_at: 2 },
          { category: "Backed up files", location: "your home network", used_at: 5 },
          { category: "Opened files", location: "Mumbai, India", used_at: 4 },
          { category: "Set up another app", location: "Mumbai, India", used_at: 3 },
          { category: "Backed up photos", location: "Mumbai, India", used_at: 2 },
          { category: "Backed up files", location: "Mumbai, India", used_at: 0 },
        ],
      };
    });

    const response = await jsonRequest("GET", "/api/v1/device-tokens/t1/usage");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      { category: "Backed up files", location: "your home network", used_at: 5 },
      { category: "Opened files", location: "Mumbai, India", used_at: 4 },
      { category: "Set up another app", location: "Mumbai, India", used_at: 3 },
      { category: "Backed up photos", location: "Mumbai, India", used_at: 2 },
      { category: "Backed up photos", location: "Mumbai, India", used_at: 1 },
    ]);
  });

  it("revokes the whole chain on disconnect with 204", async () => {
    const world = startFake((w) => {
      w.tokens = [
        { id: "t1", user_id: "u1", name: "Kitchen Mac", chain_id: "chain-1", created_at: 1, last_used_at: 2 },
        { id: "t2", user_id: "u1", name: "Kitchen Mac", chain_id: "chain-1", created_at: 2, last_used_at: 3 },
      ];
    });

    const response = await jsonRequest("DELETE", "/api/v1/device-tokens/t1");

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(world.tokens.every((t) => t.revoked_at != null)).toBe(true);
    const list = await (await jsonRequest("GET", "/api/v1/device-tokens")).json();
    expect(list).toEqual([]);
  });
});

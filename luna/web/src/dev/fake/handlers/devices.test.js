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
          enrolled_at: null,
          files: true,
          manage_other_apps: false,
          needs_reconnect: false,
          revoked_at: null,
        },
        {
          id: "t2",
          user_id: "u1",
          name: "Old phone",
          created_at: 5,
          last_used_at: 6,
          enrolled_at: null,
          files: true,
          manage_other_apps: true,
          needs_reconnect: true,
          revoked_at: 30,
          rotatable: false,
        },
      ];
      w.tokenUsage = {
        t1: [
          { category: "Opened files", location: "Mumbai, India", used_at: 15 },
          { category: "Backed up photos", location: "", used_at: 25 },
          { category: "Backed up files", location: "your home network", used_at: 18 },
        ],
        t2: [
          { category: "Opened files", location: "Mumbai, India", used_at: 6 },
        ],
      };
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
        rotatable: true,
        last_location: "your home network",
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
        rotatable: false,
        last_location: "Mumbai, India",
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
        enrolled_at: null,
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
      rotatable: true,
    });
    expect(created.token).toBeTruthy();
    expect(world.tokens[0].needs_reconnect).toBe(false);
    expect(world.tokens).toHaveLength(2);
  });

  it("creates a static advanced token that cannot rotate", async () => {
    const world = startFake();

    const response = await jsonRequest("POST", "/api/v1/device-tokens", {
      name: "Script",
      rotate: false,
      files: true,
      manage_other_apps: true,
    });

    expect(response.status).toBe(200);
    const created = await response.json();
    expect(created).toMatchObject({
      name: "Script",
      files: true,
      manage_other_apps: true,
      connecting: false,
      needs_reconnect: false,
      rotatable: false,
    });
    expect(created.token).toBeTruthy();
    expect(world.tokens[0].rotatable).toBe(false);
    expect(world.tokens[0].enrolled_at).toBeNull();

    const list = await (await jsonRequest("GET", "/api/v1/device-tokens")).json();
    expect(list).toEqual([
      expect.objectContaining({
        id: created.id,
        name: "Script",
        connecting: false,
        rotatable: false,
      }),
    ]);
  });

  it("hides and deletes an enrollment code older than 15 minutes", async () => {
    const now = Math.floor(Date.now() / 1000);
    const world = startFake((w) => {
      w.tokens = [
        {
          id: "t-old",
          user_id: "u1",
          name: "Old code",
          created_at: now - 1000,
          last_used_at: 0,
          enrolled_at: now - 901,
          revoked_at: null,
        },
        {
          id: "t-fresh",
          user_id: "u1",
          name: "Fresh code",
          created_at: now - 60,
          last_used_at: 0,
          enrolled_at: now - 60,
          revoked_at: null,
        },
      ];
      w.tokenUsage = {
        "t-old": [{ category: "Opened files", location: "Mumbai, India", used_at: now - 900 }],
        "t-fresh": [],
      };
    });

    const list = await (await jsonRequest("GET", "/api/v1/device-tokens")).json();

    expect(list.map((row) => row.id)).toEqual(["t-fresh"]);
    expect(list[0]).toMatchObject({ connecting: true, rotatable: true });
    expect(world.tokens.map((row) => row.id)).toEqual(["t-fresh"]);
    expect(world.tokenUsage["t-old"]).toBeUndefined();
  });

  it("refuses a blank or too-long name", async () => {
    startFake();

    const response = await jsonRequest("POST", "/api/v1/device-tokens", { name: "   " });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Give this device a name between 1 and 80 characters.",
    });
  });

  it("returns at most five sorted coarse usage entries grouped by day and category", async () => {
    const DAY = 86400;
    const base = 100 * DAY;
    startFake((w) => {
      w.tokens = [{ id: "t1", user_id: "u1", name: "Kitchen Mac", created_at: 1, last_used_at: 2 }];
      w.tokenUsage = {
        t1: [
          { category: "", location: "Mumbai, India", used_at: base + 500 },
          { category: "Set up another app", location: "Mumbai, India", used_at: base + 400 },
          { category: "Opened files", location: "Mumbai, India", used_at: base + 300 },
          { category: "Backed up files", location: "your home network", used_at: base + 200 },
          { category: "Backed up photos", location: "Mumbai, India", used_at: base + 100 },
          { category: "Backed up photos", location: "Mumbai, India", used_at: base + 50 },
          { category: "Backed up photos", location: "Mumbai, India", used_at: base - DAY + 900 },
          { category: "Backed up files", location: "Mumbai, India", used_at: base - 2 * DAY + 900 },
        ],
      };
    });

    const response = await jsonRequest("GET", "/api/v1/device-tokens/t1/usage");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      { category: "Set up another app", location: "Mumbai, India", used_at: base + 400 },
      { category: "Opened files", location: "Mumbai, India", used_at: base + 300 },
      { category: "Backed up files", location: "your home network", used_at: base + 200 },
      { category: "Backed up photos", location: "Mumbai, India", used_at: base + 100 },
      { category: "Backed up photos", location: "Mumbai, India", used_at: base - DAY + 900 },
    ]);
  });

  it("groups usage days with the browser's timezone offset", async () => {
    const DAY = 86400;
    const base = 100 * DAY;
    startFake((w) => {
      w.tokens = [{ id: "t1", user_id: "u1", name: "Kitchen Mac", created_at: 1, last_used_at: 2 }];
      w.tokenUsage = {
        t1: [
          { category: "Backed up photos", location: "Mumbai, India", used_at: base + DAY - 1800 },
          { category: "Backed up photos", location: "Mumbai, India", used_at: base + DAY + 1800 },
        ],
      };
    });

    const utc = await jsonRequest("GET", "/api/v1/device-tokens/t1/usage");
    expect(await utc.json()).toHaveLength(2);

    const shifted = await jsonRequest("GET", "/api/v1/device-tokens/t1/usage?tz_offset_minutes=-60");
    expect(await shifted.json()).toEqual([
      { category: "Backed up photos", location: "Mumbai, India", used_at: base + DAY + 1800 },
    ]);
  });

  it("collapses a chain to its latest row with the earliest created_at, newest chain first", async () => {
    startFake((w) => {
      w.tokens = [
        { id: "t1", user_id: "u1", name: "Kitchen Mac", chain_id: "chain-1", created_at: 1, last_used_at: 2 },
        { id: "t2", user_id: "u1", name: "Kitchen Mac", chain_id: "chain-1", created_at: 5, last_used_at: 6 },
        { id: "t3", user_id: "u1", name: "Sam's phone", chain_id: "chain-2", created_at: 3, last_used_at: 4 },
      ];
    });

    const response = await jsonRequest("GET", "/api/v1/device-tokens");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        id: "t3",
        name: "Sam's phone",
        created_at: 3,
        last_used_at: 4,
        files: true,
        manage_other_apps: false,
        connecting: false,
        needs_reconnect: false,
        rotatable: true,
        last_location: "",
      },
      {
        id: "t2",
        name: "Kitchen Mac",
        created_at: 1,
        last_used_at: 6,
        files: true,
        manage_other_apps: false,
        connecting: false,
        needs_reconnect: false,
        rotatable: true,
        last_location: "",
      },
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

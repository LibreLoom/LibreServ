import { afterEach, describe, expect, it } from "vitest";
import "./index.js";
import { installFake } from "../engine.js";
import { createWorld, user as makeUser } from "../world.js";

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

/** A POST the way lib/drives.js sends it. */
const postJson = (path, body = {}) =>
  window.fetch(path, {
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

describe("fake GET /api/v1/connect/status", () => {
  it("keeps connect_error and revoked state so Home can build its Needs you row", async () => {
    startFake((w) => {
      w.connect = {
        state: "revoked",
        connect_active: false,
        enabled: false,
        paired: false,
        unclaimed: false,
        tunnel_active: false,
        connect_error: "Luna Connect no longer accepts this Luna's connection.",
      };
    });

    const body = await (await window.fetch("/api/v1/connect/status")).json();

    expect(body.connect_error).toBe("Luna Connect no longer accepts this Luna's connection.");
    expect(body).toMatchObject({ state: "revoked", enabled: false, paired: false, tunnel_active: false });
  });

  it("leaves connect_error out for an unused identity", async () => {
    startFake();

    const body = await (await window.fetch("/api/v1/connect/status")).json();

    expect("connect_error" in body).toBe(false);
    expect(body).toMatchObject({ state: "unbound", enabled: false, paired: false, unclaimed: true, tunnel_active: false });
  });

  it("reports pairing without treating stale local activity as a binding", async () => {
    startFake((w) => {
      w.connectActive = true;
      w.connect = { state: "pairing", paired: false, device_token: "7K4M2Q9XR8N36T5W1PZH" };
    });

    const body = await (await window.fetch("/api/v1/connect/status")).json();

    expect(body).toMatchObject({ state: "pairing", connect_active: false, paired: false, unclaimed: true });
    expect(body).not.toHaveProperty("device_code");
    expect(body).not.toHaveProperty("device_token_error");
  });

  it("reports a bound Luna without exposing the rolling credential", async () => {
    startFake((w) => {
      w.connectActive = true;
      w.connect = {
        state: "bound",
        paired: true,
        enabled: true,
        hostname: "kitchen.luna.servers.libreloom.org",
        device_token: "7K4M2Q9XR8N36T5W1PZH",
      };
    });

    const body = await (await window.fetch("/api/v1/connect/status")).json();

    expect(body).toMatchObject({ state: "bound", connect_active: true, paired: true, unclaimed: false });
    expect(body).not.toHaveProperty("credential");
    expect(body).not.toHaveProperty("device_token_error");
  });

  it("never reports unbind_pending, even from a stale seed", async () => {
    startFake((w) => {
      w.connectActive = true;
      w.connect = { state: "bound", paired: true, device_token: "7K4M2Q9XR8N36T5W1PZH", unbind_pending: true };
    });

    const body = await (await window.fetch("/api/v1/connect/status")).json();

    expect(body).not.toHaveProperty("unbind_pending");
    expect(body).toMatchObject({ state: "bound", connect_active: true, paired: true });
  });

  it("does not report Connect active just because a device token exists", async () => {
    startFake((w) => {
      w.connectActive = true;
      w.connect = { paired: false, device_token: "7K4M2Q9XR8N36T5W1PZH" };
    });

    const status = await (await window.fetch("/api/v1/auth/status")).json();
    expect(status.connect_active).toBe(false);
  });
});

describe("fake POST /api/v1/auth/register off-LAN setup", () => {
  const body = { username: "max", display_name: "Max", password: "hunter22hunter1" };
  const TOKEN = "7K4M2Q9XR8N36T5W1PZH";
  const offLan = (world) => {
    world.users = [];
    world.sessionUserId = null;
    world.hasAdmin = false;
    world.setupOffLan = true;
    world.connect = { ...world.connect, device_token: TOKEN };
  };

  it("tells the setup page when the request is off the home network", async () => {
    startFake(offLan);
    const status = await (await window.fetch("/api/v1/auth/status")).json();
    expect(status.setup_off_lan).toBe(true);
    expect(status.device_token_set).toBe(true);
  });

  it("reports that no device token is saved", async () => {
    startFake((w) => { offLan(w); w.connect = { ...w.connect, device_token: null }; });
    const status = await (await window.fetch("/api/v1/auth/status")).json();
    expect(status.device_token_set).toBe(false);
  });

  it("refuses a missing or wrong token and creates no account", async () => {
    const world = startFake(offLan);

    const missing = await postJson("/api/v1/auth/register", body);
    expect(missing.status).toBe(403);
    const wrong = await postJson("/api/v1/auth/register", { ...body, device_token: "8K4M2Q9XR8N36T5W1PZH" });
    expect(wrong.status).toBe(403);
    expect((await wrong.json()).error).toMatch(/device token/i);
    expect(world.users).toHaveLength(0);
  });

  it("accepts the right token, ignoring grouping and case", async () => {
    const world = startFake(offLan);

    const ok = await postJson("/api/v1/auth/register", { ...body, device_token: "7k4m-2q9x-r8n3-6t5w-1pzh" });

    expect(ok.status).toBe(200);
    expect(world.users).toHaveLength(1);
  });

  it("needs no token on the home network", async () => {
    const world = startFake((w) => { offLan(w); w.setupOffLan = false; });

    const ok = await postJson("/api/v1/auth/register", body);

    expect(ok.status).toBe(200);
    expect(world.users).toHaveLength(1);
  });
});

describe("fake POST /api/v1/system/factory-reset", () => {
  const resetBody = { confirm: true, password: "hunter22hunter1" };
  const bound = (w) => {
    w.connect = {
      state: "bound",
      paired: true,
      connect_active: true,
      enabled: true,
      hostname: "kitchen.luna.servers.libreloom.org",
      device_token: "7K4M2Q9XR8N36T5W1PZH",
    };
    w.connectActive = true;
  };

  it("keeps the Connect link and its device token", async () => {
    const world = startFake(bound);

    const response = await postJson("/api/v1/system/factory-reset", resetBody);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      message: "Luna has been reset. Set it up again from the start.",
    });
    expect(world.users).toHaveLength(0);
    expect(world.connect).toMatchObject({ state: "bound", device_token: "7K4M2Q9XR8N36T5W1PZH" });
    expect(world.connectActive).toBe(true);
    const status = await (await window.fetch("/api/v1/auth/status")).json();
    expect(status).toMatchObject({
      connect_active: true,
      connect_state: "bound",
      connect_managed: true,
      device_token_set: true,
    });
  });

  it("takes no connect choice and starts a new offsite identity", async () => {
    const world = startFake((w) => {
      bound(w);
      w.phrase = { ...w.phrase, luna_id: "luna-1", signing_public: "OLDKEY" };
    });

    // Older builds sent `connect: "disconnect"`; the daemon no longer takes a choice.
    const response = await postJson("/api/v1/system/factory-reset", { ...resetBody, connect: "disconnect" });

    expect(response.status).toBe(200);
    expect(world.connect.state).toBe("bound");
    expect(world.connectActive).toBe(true);
    expect(world.phrase).toMatchObject({ set: false, luna_id: "", signing_public: "" });
  });
});

describe("fake POST /api/v1/drives/:name/release", () => {
  it("succeeds after adopt removed the drive from the detected list", async () => {
    const world = startFake((w) => {
      w.detected = [{ name: "sdb", fs_type: "fat32" }];
    });

    const adopted = await postJson("/api/v1/drives/sdb/adopt", { label: "USB stick" });
    expect(adopted.status).toBe(200);
    expect(world.detected).toHaveLength(0);

    // The InspectModal closes after adopting and still releases the drive it showed.
    const released = await postJson("/api/v1/drives/sdb/release");
    expect(released.status).toBe(200);
    expect(await released.json()).toEqual({ ok: true });
  });

  it("succeeds for a drive Luna never inspected, like release_foreign", async () => {
    startFake();

    const released = await postJson("/api/v1/drives/sdz/release");

    expect(released.status).toBe(200);
    expect(await released.json()).toEqual({ ok: true });
  });

  it("still refuses a Member", async () => {
    startFake((w) => {
      w.users.push(makeUser({ id: "u2", username: "sam", display_name: "Sam", role: "user" }));
      w.sessionUserId = "u2";
    });

    const released = await postJson("/api/v1/drives/sdz/release");

    expect(released.status).toBe(403);
    expect((await released.json()).error).toBe("Only an Admin can manage drives.");
  });
});

describe("fake device revocation on auth changes", () => {
  const requestJson = (method, path, body) => window.fetch(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  it("a password change signs out the caller's devices and browsers only", async () => {
    const world = startFake((w) => {
      w.tokens = [
        { id: "t1", user_id: "u1", name: "Kitchen Mac", chain_id: "c1", created_at: 1, revoked_at: null, rotated_at: 2, needs_reconnect: true },
        { id: "t2", user_id: "u2", name: "Sam's phone", chain_id: "c2", created_at: 1, revoked_at: null },
      ];
    });

    const response = await requestJson("PATCH", "/api/v1/auth/me", {
      current_password: "hunter22hunter1",
      new_password: "hunter22hunter2",
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      message: "Password changed. Every browser, app, and device is now signed out.",
      signed_out: true,
    });
    expect(world.tokens[0].revoked_at).toBeTruthy();
    expect(world.tokens[0].rotated_at).toBeNull();
    expect(world.tokens[0].needs_reconnect).toBe(false);
    expect(world.tokens[1].revoked_at).toBeNull();
    expect(world.sessionUserId).toBeNull();
  });

  it("revoke-devices clears only the caller's chains", async () => {
    const world = startFake((w) => {
      w.tokens = [
        { id: "t1", user_id: "u1", name: "Kitchen Mac", chain_id: "c1", created_at: 1, revoked_at: null },
        { id: "t2", user_id: "u2", name: "Sam's phone", chain_id: "c2", created_at: 1, revoked_at: null },
      ];
    });

    const response = await postJson("/api/v1/auth/revoke-devices");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      message: "Every app and device is now signed out.",
    });
    expect(world.tokens[0].revoked_at).toBeTruthy();
    expect(world.tokens[1].revoked_at).toBeNull();
    expect(world.tokens).toHaveLength(2);
  });

  it("an Admin password reset and user delete revoke or remove that person's devices", async () => {
    const world = startFake((w) => {
      w.users.push(makeUser({ id: "u2", username: "sam", display_name: "Sam", role: "user" }));
      w.tokens = [
        { id: "t1", user_id: "u1", name: "Kitchen Mac", chain_id: "c1", created_at: 1, revoked_at: null },
        { id: "t2", user_id: "u2", name: "Sam's phone", chain_id: "c2", created_at: 1, revoked_at: null },
      ];
      w.tokenUsage = {
        t1: [],
        t2: [{ category: "Opened files", location: "Mumbai, India", used_at: 1 }],
      };
    });

    const reset = await requestJson("PATCH", "/api/v1/users/u2", { password: "hunter22hunter3" });
    expect(reset.status).toBe(200);
    expect(world.tokens.find((t) => t.id === "t2").revoked_at).toBeTruthy();
    expect(world.tokens.find((t) => t.id === "t1").revoked_at).toBeNull();

    const removed = await requestJson("DELETE", "/api/v1/users/u2", {});
    expect(removed.status).toBe(200);
    expect(world.tokens.map((t) => t.id)).toEqual(["t1"]);
    expect(world.tokenUsage.t2).toBeUndefined();
  });
});

describe("fake GET /api/v1/auth/bootstrap and /api/v1/drives?include", () => {
  it("combines user, setup, auth_status, and connect_active without 401 when signed out", async () => {
    startFake((w) => {
      w.connectActive = true;
      w.connect = { state: "bound", paired: true, enabled: true, device_token: "7K4M2Q9XR8N36T5W1PZH" };
    });

    const authedRes = await window.fetch("/api/v1/auth/bootstrap");
    expect(authedRes.status).toBe(200);
    const authed = await authedRes.json();
    expect(authed.user?.username).toBe("max");
    expect(authed.setup?.setup_completed).toBe(true);
    expect(authed.auth_status?.has_admin).toBe(true);
    expect(authed.connect_active).toBe(true);

    startFake((w) => {
      w.sessionUserId = null;
      w.connectActive = true;
      w.connect = { state: "bound", paired: true, enabled: true, device_token: "7K4M2Q9XR8N36T5W1PZH" };
    });
    const guestRes = await window.fetch("/api/v1/auth/bootstrap");
    expect(guestRes.status).toBe(200);
    const guest = await guestRes.json();
    expect(guest.user).toBeNull();
    expect(guest.setup).toBeNull();
    expect(guest.auth_status?.has_admin).toBe(true);
    expect(guest.connect_active).toBe(false);
  });

  it("includes summary and admin-only health on /api/v1/drives only when requested", async () => {
    startFake();
    const plain = await (await window.fetch("/api/v1/drives")).json();
    expect(plain[0]).not.toHaveProperty("summary");
    expect(plain[0]).not.toHaveProperty("health");

    const included = await (await window.fetch("/api/v1/drives?include=summary,health")).json();
    expect(included[0].summary?.id).toBe(included[0].id);
    expect(included[0].summary?.mounted).toBe(true);
    expect(included[0].health).toBeDefined();

    startFake((w) => {
      w.users.push(makeUser({ id: "u2", username: "sam", display_name: "Sam", role: "user" }));
      w.sessionUserId = "u2";
      w.access.push({
        id: "m1",
        subject_kind: "path",
        drive_id: w.drives[0].id,
        path: "",
        album_id: "",
        user_id: "u2",
        caps: 1,
        created_by: "u1",
      });
    });
    const memberIncluded = await (await window.fetch("/api/v1/drives?include=summary,health")).json();
    expect(memberIncluded[0].summary?.mounted).toBe(true);
    expect(memberIncluded[0]).not.toHaveProperty("health");
  });
});

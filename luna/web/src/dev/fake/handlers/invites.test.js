import { afterEach, describe, expect, it } from "vitest";
import "./index.js";
import { installFake } from "../engine.js";
import { createWorld, HOUR } from "../world.js";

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

const req = (path, method = "GET", body) => window.fetch(path, {
  method,
  ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
});

afterEach(() => {
  window.fetch = originalFetch;
  window.XMLHttpRequest = originalXhr;
  window.WebSocket = originalWebSocket;
  if (originalFake === undefined) delete fakeWindow.__lunaFake;
  else fakeWindow.__lunaFake = originalFake;
});

describe("fake user invitations", () => {
  it("creates, lists and cancels single-use invitations", async () => {
    startFake();

    const created = await req("/api/v1/users/invites", "POST", { role: "admin" });
    expect(created.status).toBe(201);
    const invite = await created.json();
    expect(invite).toMatchObject({ role: "admin", path: `/invite/${invite.token}` });
    expect(invite.expires_at - invite.created_at).toBe(24 * HOUR);

    const second = await (await req("/api/v1/users/invites", "POST", { role: "user" })).json();
    const list = await (await req("/api/v1/users/invites")).json();
    expect(list.invites).toHaveLength(2);
    expect(list.invites[0].id).toBe(second.id);
    expect(list.invites[1]).toMatchObject({ id: invite.id, role: "admin", inviter_name: "Max" });

    const canceled = await req(`/api/v1/users/invites/${invite.id}`, "DELETE");
    expect(canceled.status).toBe(200);
    expect(await canceled.json()).toEqual({ ok: true });
    const after = await (await req("/api/v1/users/invites")).json();
    expect(after.invites.map((i) => i.id)).toEqual([second.id]);
    expect(await req(`/api/v1/users/invites/${invite.id}`, "DELETE")).toHaveProperty("status", 404);
  });

  it("publishes the role and Luna name and redeems once, signing the new user in", async () => {
    const world = startFake((w) => { w.name = "Family Luna"; });
    world.sessionUserId = null;
    const invite = await (await req("/api/v1/users/invites", "POST", { role: "admin" })).json();

    const info = await (await req(invite.path)).json();
    expect(info).toEqual({ valid: true, role: "admin", luna_name: "Family Luna" });

    const redeemed = await req(`${invite.path}/redeem`, "POST", {
      display_name: "Jamie",
      username: "jamie",
      password: "hunter22hunter1",
    });
    expect(redeemed.status).toBe(200);
    expect(await redeemed.json()).toMatchObject({
      ok: true, username: "jamie", display_name: "Jamie", role: "admin",
    });
    const created = world.users.find((u) => u.username === "jamie");
    expect(world.sessionUserId).toBe(created?.id);
    expect(await (await req(invite.path)).json()).toEqual({ valid: false });
    expect(await req(`${invite.path}/redeem`, "POST", {
      display_name: "Jamie",
      username: "jamie2",
      password: "hunter22hunter1",
    })).toHaveProperty("status", 404);
    expect((await (await req("/api/v1/users/invites")).json()).invites).toEqual([]);
  });

  it("refuses an expired invitation, a taken username and a weak password", async () => {
    const world = startFake();
    world.invites.push({
      id: "inv-expired", role: "user", token: "expired-token", inviter_id: "u1", inviter_name: "Max",
      created_at: Math.floor(Date.now() / 1000) - 25 * HOUR,
      expires_at: Math.floor(Date.now() / 1000) - HOUR,
      redeemed_at: null,
    });
    expect(await (await req("/api/v1/invites/expired-token")).json()).toEqual({ valid: false });
    expect(await req("/api/v1/invites/expired-token/redeem", "POST", {
      display_name: "Jamie", username: "jamie", password: "hunter22hunter1",
    })).toHaveProperty("status", 404);

    const invite = await (await req("/api/v1/users/invites", "POST", { role: "user" })).json();
    expect(await req(`${invite.path}/redeem`, "POST", {
      display_name: "Jamie", username: "max", password: "hunter22hunter1",
    })).toHaveProperty("status", 409);
    expect(await req(`${invite.path}/redeem`, "POST", {
      display_name: "Jamie", username: "jamie", password: "short1",
    })).toHaveProperty("status", 400);
    expect(await req("/api/v1/users/invites", "POST", { role: "owner" })).toHaveProperty("status", 400);
    // Refusals must not consume the token.
    expect(await (await req(invite.path)).json()).toMatchObject({ valid: true });
  });

  it("keeps invitation management Admin-only", async () => {
    startFake((w) => {
      w.users.push({ id: "u2", username: "sam", display_name: "Sam", role: "user", created_at: 1 });
      w.sessionUserId = "u2";
    });

    expect(await req("/api/v1/users/invites", "POST", { role: "user" })).toHaveProperty("status", 403);
    expect(await req("/api/v1/users/invites")).toHaveProperty("status", 403);
    expect(await req("/api/v1/users/invites/inv1", "DELETE")).toHaveProperty("status", 403);
  });

  it("defaults the role to Member and refuses missing or breached passwords at redeem", async () => {
    startFake();
    const invite = await (await req("/api/v1/users/invites", "POST", {})).json();
    expect(invite.role).toBe("user");
    expect(invite.token).toHaveLength(43);
    expect(invite.path).toBe(`/invite/${invite.token}`);

    expect(await req(`${invite.path}/redeem`, "POST", {
      display_name: "Jamie", username: "jamie",
    })).toHaveProperty("status", 400);
    expect(await req(`${invite.path}/redeem`, "POST", {
      display_name: "Jamie", username: "jamie", password: "password1234",
    })).toHaveProperty("status", 400);
    // A refusal must not consume the token.
    expect(await (await req(invite.path)).json()).toMatchObject({ valid: true });
  });

  it("clears invitations on factory reset and when their Admin is removed", async () => {
    const world = startFake();
    const invite = await (await req("/api/v1/users/invites", "POST", { role: "user" })).json();
    const reset = await req("/api/v1/system/factory-reset", "POST", { confirm: true, password: "max-password" });
    expect(reset.status).toBe(200);
    expect(await (await req(invite.path)).json()).toEqual({ valid: false });
    expect(await req(`${invite.path}/redeem`, "POST", {
      display_name: "Jamie", username: "jamie", password: "hunter22hunter1",
    })).toHaveProperty("status", 404);
    expect(world.users).toEqual([]);

    const other = startFake((w) => {
      w.users.push({ id: "u2", username: "sam", display_name: "Sam", role: "admin", created_at: 1 });
      w.sessionUserId = "u2";
    });
    const second = await (await req("/api/v1/users/invites", "POST", { role: "user" })).json();
    expect((await req("/api/v1/users/u1", "DELETE")).status).toBe(200);
    expect(await (await req(second.path)).json()).toEqual({ valid: false });
    expect(other.users.map((u) => u.id)).toEqual(["u2"]);
  });

  it("refuses malformed JSON on invite creation with lunad's message", async () => {
    startFake();
    const res = await window.fetch("/api/v1/users/invites", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Luna couldn't read that request. Refresh the page and try again." });
  });

  it("warns on redeem when the fake's breach check is unavailable", async () => {
    startFake((w) => { w.breachUnavailable = true; });
    const check = await (await req("/api/v1/auth/password-check", "POST", { password: "hunter22hunter1" })).json();
    expect(check.status).toBe("unavailable");
    const invite = await (await req("/api/v1/users/invites", "POST", { role: "user" })).json();
    const redeemed = await req(`${invite.path}/redeem`, "POST", {
      display_name: "Jamie", username: "jamie", password: "hunter22hunter1",
    });
    expect(redeemed.status).toBe(200);
    expect(await redeemed.json()).toMatchObject({
      warning: "Luna couldn't check this password against known data breaches, but saved it anyway. Choose a different password if you can.",
    });
  });

  it("resets the Luna name on factory reset", async () => {
    const world = startFake((w) => { w.name = "Family Luna"; });
    const invite = await (await req("/api/v1/users/invites", "POST", { role: "user" })).json();
    expect(await req("/api/v1/system/factory-reset", "POST", { confirm: true, password: "max-password" })).toHaveProperty("status", 200);
    expect(world.name).toBe("Luna");
    expect(await (await req(invite.path)).json()).toEqual({ valid: false });
  });
});

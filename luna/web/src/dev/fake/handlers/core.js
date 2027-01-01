// Sign-in, setup, users, drives, system and Home's data. Each handler copies
// its lunad counterpart in crates/lunad/src/api/ — who may call it, the status codes, the
// messages and the JSON shape. Who-may-do-what lives in ../policy.js.
import { del, fail, get, json, patch, post, put } from "../engine.js";
import {
  CAP_VIEW, capsOnPath, capsToStr, grantRows, hasCap, hasDriveAccess, hasWriteOnDrive, isAdmin, ownedPrivatePaths, privateUnder, requireAdmin,
} from "../policy.js";
import { nextId, smartHealth, summary, user as makeUser } from "../world.js";
import { interruptJobs } from "../jobs.js";
import { fsOf, fsOpts, nowS } from "../fsmodel.js";
import { formatFields } from "./format.js";
import { closeDrive, detectedLocked, ENCRYPTED_MESSAGE, protectBlocker } from "./crypt.js";

const unmounted = (id) => ({ id, mounted: false, total_bytes: null, free_bytes: null, used_bytes: null, folders: null, files: null, shortcuts: [] });
const healthy = () => smartHealth();
const lastAdmin = (world, id) => world.users.filter((u) => u.role === "admin").every((u) => u.id === id);
const CONNECT_STATES = new Set(["unbound", "pairing", "bound", "revoked"]);
const CONNECT_REVOKED_ERROR = "Luna Connect no longer accepts this Luna's connection. Open Luna Connect to reconnect this Luna.";
const DEVICE_TOKEN_ERROR = "That device token does not match this Luna. Check it and try again.";
const DEVICE_TOKEN_MISSING = "Enter this Luna's device token to set it up from outside your home network.";
const normalizeToken = (value) => String(value || "").trim().replace(/[-_\s]/g, "").toUpperCase().replace(/[IL]/g, "1").replace(/O/g, "0");

function fakeConnectState(world) {
  const connect = world.connect || {};
  if (CONNECT_STATES.has(connect.state)) return connect.state;
  return connect.paired ? "bound" : "unbound";
}

function fakeConnectActive(world) {
  return fakeConnectState(world) === "bound" && Boolean(world.connectActive);
}

// lunad keeps connect-managed in a file beside the credential, so it says this Luna was set up
// for Connect or has been linked before, and the marker survives a factory reset. The fake treats
// a saved device token or a bound/revoked link as managed; a never-paired world starts unbound.
// A scenario can pin the answer with world.connect.managed.
function fakeConnectManaged(world) {
  if (typeof world.connect?.managed === "boolean") return world.connect.managed;
  const state = fakeConnectState(world);
  return state === "bound" || state === "revoked" || Boolean(world.connect?.device_token);
}

/** crate::password::validate_password. */
const badPassword = (pw) => {
  if (pw === undefined) return null;
  const text = String(pw);
  if (text.length < 12) return fail(400, "Passwords need at least 12 characters.");
  if (!/[a-zA-Z]/.test(text) || !/[0-9]/.test(text)) return fail(400, "Passwords need at least one letter and one number.");
  return null;
};
const USERNAME_RULE = "Usernames are 3-32 letters, numbers, dots, dashes, or underscores.";
const badUsername = (name) => (/^[a-z0-9._-]{3,32}$/.test(String(name ?? "").trim().toLowerCase()) ? null : fail(400, USERNAME_RULE));
const userJson = (u) => ({ id: u.id, username: u.username, display_name: u.display_name, role: u.role });
/** Revoke every chain that person owns, and clear rotation markers so none revives as Reconnect. */
function revokeUserDeviceTokens(world, userId) {
  for (const token of world.tokens || []) {
    if ((token.user_id ?? "u1") !== userId) continue;
    if (token.revoked_at == null) token.revoked_at = nowS();
    token.rotated_at = null;
    token.needs_reconnect = false;
  }
}
/** Remove every device token and its usage for a person who no longer exists. */
function removeUserDeviceTokens(world, userId) {
  const removed = new Set();
  world.tokens = (world.tokens || []).filter((token) => {
    if ((token.user_id ?? "u1") !== userId) return true;
    removed.add(token.id);
    return false;
  });
  if (removed.size > 0 && world.tokenUsage) {
    for (const id of removed) delete world.tokenUsage[id];
  }
}

// ── Auth ────────────────────────────────────────────────────────────────────
function fakeAuthStatus(world) {
  return {
    has_admin: world.users.length > 0 && world.hasAdmin,
    connect_active: fakeConnectActive(world),
    connect_managed: fakeConnectManaged(world),
    // The same state /api/v1/connect/status reports, from the same helper.
    connect_state: fakeConnectState(world),
    device_token_set: Boolean(world.connect?.device_token),
    setup_off_lan: Boolean(world.setupOffLan) && !(world.users.length > 0 && world.hasAdmin),
  };
}

function fakeSetupBody(world, user) {
  const sd = world.setup?.step_data ?? {};
  const isAdminUser = Boolean(user) && isAdmin(user);
  const hasUsers = world.users.length > 0;
  const setupCompleted = Boolean(world.setup?.setup_completed);
  return {
    ...world.setup,
    current_step: hasUsers && !isAdminUser ? (setupCompleted ? "done" : "welcome") : (world.setup?.current_step ?? "welcome"),
    step_data: hasUsers && !isAdminUser
      ? {}
      : { network_connected: sd.network_connected ?? true, ...(sd.preflight_passed !== undefined ? { preflight_passed: sd.preflight_passed } : {}) },
  };
}

get("/api/v1/auth/me", ({ user, world }) => (user ? { ...userJson(user), phrase_set: Boolean(world.phrase?.set) } : null), { public: true });
get("/api/v1/auth/status", ({ world }) => fakeAuthStatus(world), { public: true });
get("/api/v1/auth/bootstrap", ({ user, world }) => {
  const hasUsers = world.users.length > 0;
  return {
    user: user ? { ...userJson(user), phrase_set: Boolean(world.phrase?.set) } : null,
    setup: hasUsers && !user ? null : fakeSetupBody(world, user),
    auth_status: fakeAuthStatus(world),
    connect_active: user ? fakeConnectActive(world) : false,
  };
}, { public: true });

post("/api/v1/auth/login", ({ world, body }) => {
  const u = world.users.find((x) => x.username === String(body.username ?? "").trim().toLowerCase());
  if (!u || body.password === "wrong" || !body.password) return fail(401, "That username or password is wrong.");
  world.sessionUserId = u.id;
  return { ok: true, ...userJson(u) };
}, { public: true });

// Real lunad asks the Have I Been Pwned list; the fake knows a few famous ones.
const BREACHED_FOR_DEMO = new Set(["password1234", "password12345", "123456789abc", "qwertyuiop12", "letmein12345"]);
const BREACHED_PASSWORD_MESSAGE =
  "That password is in known data breaches, so it is not safe. Choose a different password.";
const BREACH_CHECK_UNAVAILABLE_MESSAGE =
  "Luna couldn't check this password against known data breaches, but saved it anyway. Choose a different password if you can.";
post("/api/v1/auth/password-check", ({ world, body }) => {
  const weak = badPassword(body.password);
  if (weak) return weak;
  if (world.breachUnavailable) return { status: "unavailable", message: BREACH_CHECK_UNAVAILABLE_MESSAGE };
  if (BREACHED_FOR_DEMO.has(String(body.password).toLowerCase())) {
    return { status: "breached", message: BREACHED_PASSWORD_MESSAGE };
  }
  return { status: "clean" };
}, { public: true });

post("/api/v1/auth/logout", ({ world }) => { world.sessionUserId = null; return { ok: true }; }, { public: true });

post("/api/v1/auth/register", ({ world, user, body }) => {
  const hasUsers = world.users.length > 0;
  if (hasUsers) {
    if (!user) return fail(401, "Sign in to Luna first.");
    if (!isAdmin(user)) return fail(403, "Only an Admin can add users.");
  } else {
    // Off the home network, Luna compares the token with its own file.
    if (world.setupOffLan) {
      const submitted = normalizeToken(body.device_token);
      if (!submitted) return fail(403, DEVICE_TOKEN_MISSING);
      if (!world.connect.device_token || submitted !== normalizeToken(world.connect.device_token)) {
        return fail(403, DEVICE_TOKEN_ERROR);
      }
    }
  }
  const bad = badUsername(body.username) || badPassword(body.password);
  if (bad) return bad;
  const username = String(body.username).trim().toLowerCase();
  if (world.users.some((u) => u.username === username)) return fail(409, "That username is already taken.");
  const created = makeUser({ username, display_name: body.display_name || body.username, role: hasUsers ? "user" : "admin" });
  world.users.push(created);
  if (!hasUsers) {
    world.hasAdmin = true;
    world.sessionUserId = created.id;
    world.phrase = { ...world.phrase, set: false };
  }
  return userJson(created);
}, { public: true });

patch("/api/v1/auth/me", ({ world, user, body }) => {
  if (body.display_name !== undefined) {
    const name = String(body.display_name).trim();
    if (!name || name.length > 80) return fail(400, "Names are 1-80 characters.");
  }
  let changedPassword = false;
  if (body.new_password !== undefined) {
    if (body.current_password === "wrong" || !body.current_password) return fail(403, "That's not your current password.");
    const weak = badPassword(body.new_password);
    if (weak) return weak;
    changedPassword = true;
  }
  if (body.display_name !== undefined) user.display_name = String(body.display_name).trim();
  if (changedPassword) {
    // Like lunad: every session and device token from the old password stops working.
    revokeUserDeviceTokens(world, user.id);
    world.sessionUserId = null;
  }
  return { ok: true, ...userJson(user), signed_out: changedPassword, message: changedPassword ? "Password changed. Every browser, app, and device is now signed out." : "Saved." };
});
post("/api/v1/auth/revoke-sessions", ({ world, user }) => {
  if (!user) return fail(401, "Sign in to Luna first.");
  world.sessionUserId = null;
  return { ok: true, message: "Every browser is signed out. Sign in again on this one if you still need it." };
});
post("/api/v1/auth/revoke-devices", ({ world, user }) => {
  if (!user) return fail(401, "Sign in to Luna first.");
  revokeUserDeviceTokens(world, user.id);
  return { ok: true, message: "Every app and device is now signed out." };
});

// ── Setup ───────────────────────────────────────────────────────────────────
get("/api/v1/setup", ({ world, user }) => {
  if (world.users.length > 0 && !user) return fail(401, "Sign in to Luna first.");
  return fakeSetupBody(world, user);
}, { public: true });
post("/api/v1/setup", ({ world, user, body }) => {
  if (world.users.length > 0) {
    if (!user) return fail(401, "Sign in to Luna first.");
    if (!isAdmin(user)) return fail(403, "Only an Admin can change setup.");
  }
  // Setup closes only behind the first Admin's account. A recovery phrase is not part of
  // it: the phrase opens offsite backups, which stay off until someone turns them on.
  if (body.setup_completed === true && world.users.length === 0) {
    return fail(409, "Create your Luna account before you finish setup.");
  }
  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (!name || name.length > 40) return fail(400, "Give your Luna a name between 1 and 40 characters.");
    world.name = name;
    body = { ...body, name };
  }
  // step_data only carries what lunad tracks (api/setup.rs); older keys are dropped.
  const sd = { ...(body.step_data ?? {}) };
  const stepData = { network_connected: sd.network_connected ?? true, ...(sd.preflight_passed !== undefined ? { preflight_passed: sd.preflight_passed } : {}) };
  world.setup = { ...world.setup, ...body, step_data: stepData };
  if (body.setup_completed === true) world.setup = { ...world.setup, current_step: "done", step_data: stepData };
  return world.setup;
}, { public: true });
// world.preflight can be a list of answers: each run gets the next one, the last repeats.
// Calls within 1.5 s count as one run (React dev mode asks twice on mount).
get("/api/v1/setup/preflight", ({ world }) => {
  let result = world.preflight;
  if (Array.isArray(result)) {
    const now = Date.now();
    if (world.preflightRun === undefined) world.preflightRun = 0;
    else if (now - (world.preflightAt ?? 0) > 1500) world.preflightRun += 1;
    world.preflightAt = now;
    result = result[Math.min(world.preflightRun, result.length - 1)];
  }
  return json(result, result.healthy ? 200 : 503);
}, { public: true });
post("/api/v1/setup/fetch-mag", () => ({}), { public: true });

// ── Users ───────────────────────────────────────────────────────────────────
const USERS_ONLY = "Only an Admin can manage users.";
const gate = (user) => requireAdmin(user, USERS_ONLY);

get("/api/v1/users", ({ world, user }) => { gate(user); return world.users.map(userJson); });
get("/api/v1/users/directory", ({ world, user }) => world.users.map((u) => ({
  id: u.id, username: u.username, display_name: u.display_name, shareable: u.id !== user.id, admin: u.role === "admin",
})));
post("/api/v1/users", ({ world, user, body }) => {
  gate(user);
  const bad = badUsername(body.username) || badPassword(body.password);
  if (bad) return bad;
  const username = String(body.username).trim().toLowerCase();
  if (world.users.some((u) => u.username === username)) return fail(409, "That username is already taken.");
  const created = makeUser({ username, display_name: body.display_name || body.username, role: body.role || "user" });
  world.users.push(created);
  return userJson(created);
});
get("/api/v1/users/:id/private-count", ({ world, user, params }) => {
  gate(user);
  const owned = Object.keys(world.fs || {}).reduce((n, d) => n + privateUnder(world, d, "").filter((i) => i.owner === params.id).length, 0);
  return { count: world.privateCounts?.[params.id] ?? owned };
});
get("/api/v1/private/ownerless", ({ world, user }) => {
  gate(user);
  const items = ownerlessItems(world).map((it) => ({
    drive_id: it.driveId,
    drive_label: world.drives.find((d) => d.id === it.driveId)?.label || it.driveId,
    path: it.path,
    name: it.path.split("/").pop() || it.path,
  }));
  return { count: items.length, items };
});

function ownerlessItems(world) {
  const out = [];
  for (const driveId of Object.keys(world.fs || {})) {
    for (const item of privateUnder(world, driveId, "")) {
      if (!world.users.some((u) => u.id === item.owner) && !(world.deletedUsers || []).some((u) => u.id === item.owner)) out.push({ driveId, ...item });
    }
  }
  return out;
}
post("/api/v1/users/:id/adopt-private", ({ world, user, params, body }) => {
  gate(user);
  if (!world.users.some((u) => u.id === params.id)) return fail(404, "Luna doesn't know that person.");
  const items = ownerlessItems(world);
  const one = body?.drive_id && body?.path
    ? items.filter((it) => it.driveId === body.drive_id && it.path === body.path)
    : items;
  for (const it of one) world.fs[it.driveId].nodes[it.path].owner = params.id;
  return { count: one.length };
});

patch("/api/v1/users/:id", ({ world, user, params, body }) => {
  gate(user);
  if (body.password !== undefined) {
    const weak = badPassword(body.password);
    if (weak) return weak;
  }
  const target = world.users.find((u) => u.id === params.id);
  if (!target) return fail(404, "Luna doesn't know that person.");
  if (body.username !== undefined) {
    const bad = badUsername(body.username);
    if (bad) return bad;
    const name = String(body.username).trim().toLowerCase();
    if (name !== target.username && world.users.some((u) => u.username === name)) return fail(409, "That username is already taken.");
    target.username = name;
  }
  if (body.display_name !== undefined) {
    const name = String(body.display_name).trim();
    if (!name || name.length > 80) return fail(400, "Names are 1-80 characters.");
    target.display_name = name;
  }
  if (body.role !== undefined) {
    const role = String(body.role).trim().toLowerCase();
    if (role !== "admin" && role !== "user") return fail(400, "Choose Admin or Member.");
    if (role !== target.role) {
      if (user.id === target.id && role !== "admin") return fail(400, "You can't remove your own Admin role.");
      if (target.role === "admin" && lastAdmin(world, target.id)) return fail(400, "Luna needs at least one Admin. Make someone else an Admin first.");
      target.role = role;
      // Demoting an Admin kills the invitations they created.
      if (role !== "admin") {
        world.invites = (world.invites || []).filter((invite) => invite.inviter_id !== params.id);
      }
    }
  }
  if (body.password !== undefined) {
    // Like lunad: an Admin-set password revokes every device token that person holds.
    revokeUserDeviceTokens(world, target.id);
  }
  return userJson(target);
});
del("/api/v1/users/:id", ({ world, user, params }) => {
  gate(user);
  if (params.id === user.id) return fail(400, "You can't remove your own account.");
  const target = world.users.find((u) => u.id === params.id);
  if (target?.role === "admin" && lastAdmin(world, target.id)) {
    return fail(409, "Luna needs at least one Admin with a recovery phrase while offsite backups exist.");
  }
  if (target) {
    world.users = world.users.filter((u) => u.id !== params.id);
    // lunad deletes the invitations that person created along with their account.
    world.invites = (world.invites || []).filter((invite) => invite.inviter_id !== params.id);
    removeUserDeviceTokens(world, target.id);
    (world.deletedUsers ??= []).push({ id: target.id, username: target.username, display_name: target.display_name, deleted_at: nowS() });
  }
  return { ok: true };
});

// ── Single-use user invitations ──────────────────────────────────────────────
const INVITE_TTL_SECS = 24 * 3600;
const INVALID_INVITE_MESSAGE = "This invitation isn't valid. Ask the person who invited you to send a new link.";
const INVITE_TOKEN_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const invitationJson = (world, invite) => {
  const inviter = world.users.find((u) => u.id === invite.inviter_id);
  return {
    id: invite.id,
    role: invite.role,
    created_at: invite.created_at,
    expires_at: invite.expires_at,
    // lunad joins the current users row, so a renamed Admin's new name shows.
    inviter_name: inviter ? (inviter.display_name || inviter.username || "") : (invite.inviter_name || ""),
  };
};
const validInvitation = (world, token) => (world.invites || []).find((invite) =>
  invite.token === String(token).trim() && !invite.redeemed_at && Number(invite.expires_at) > nowS());
const newInviteToken = (world) => {
  let token;
  do {
    token = Array.from({ length: 43 }, () =>
      INVITE_TOKEN_ALPHABET[Math.floor(Math.random() * INVITE_TOKEN_ALPHABET.length)]).join("");
  } while ((world.invites || []).some((i) => i.token === token));
  return token;
};

post("/api/v1/users/invites", ({ world, user, body, bodyError }) => {
  gate(user);
  if (bodyError) return fail(400, "Luna couldn't read that request. Refresh the page and try again.");
  const role = body?.role ?? "user";
  if (role !== "user" && role !== "admin") return fail(400, "Choose Admin or Member.");
  const createdAt = nowS();
  const invite = {
    id: nextId("inv"),
    role,
    token: newInviteToken(world),
    inviter_id: user.id,
    inviter_name: user.display_name || user.username,
    created_at: createdAt,
    expires_at: createdAt + INVITE_TTL_SECS,
    redeemed_at: null,
  };
  (world.invites ??= []).push(invite);
  return json({
    id: invite.id,
    role: invite.role,
    token: invite.token,
    path: `/invite/${invite.token}`,
    created_at: invite.created_at,
    expires_at: invite.expires_at,
  }, 201);
});
get("/api/v1/users/invites", ({ world, user }) => {
  gate(user);
  const sorted = (world.invites || [])
    .filter((invite) => !invite.redeemed_at && Number(invite.expires_at) > nowS())
    .map((invite, index) => ({ invite, index }))
    .sort((a, b) => Number(b.invite.created_at) - Number(a.invite.created_at) || b.index - a.index);
  return { invites: sorted.map(({ invite }) => invitationJson(world, invite)) };
});
del("/api/v1/users/invites/:id", ({ world, user, params }) => {
  gate(user);
  const invites = world.invites || [];
  const index = invites.findIndex((invite) =>
    invite.id === params.id && !invite.redeemed_at && Number(invite.expires_at) > nowS());
  if (index < 0) return fail(404, "That invitation isn't there anymore.");
  invites.splice(index, 1);
  return { ok: true };
});
get("/api/v1/invites/:token", ({ world, params }) => {
  const invite = validInvitation(world, params.token);
  // No live invite can exist before the first Admin.
  if (!invite || world.users.length === 0) return { valid: false };
  return { valid: true, role: invite.role, luna_name: world.name || "Luna" };
}, { public: true });
post("/api/v1/invites/:token/redeem", ({ world, params, body }) => {
  const invite = validInvitation(world, params.token);
  // A stale row cannot mint the first account after a factory reset.
  if (!invite || world.users.length === 0) return fail(404, INVALID_INVITE_MESSAGE);
  const username = String(body?.username ?? "").trim().toLowerCase();
  const displayName = String(body?.display_name ?? "").trim() || username;
  const bad = badUsername(username) || badPassword(body?.password ?? "");
  if (bad) return bad;
  if (!displayName || displayName.length > 80) return fail(400, "Names are 1-80 characters.");
  if (BREACHED_FOR_DEMO.has(String(body.password).toLowerCase())) return fail(400, BREACHED_PASSWORD_MESSAGE);
  if (world.users.some((u) => u.username === username)) return fail(409, "That username is already taken. Please choose another.");
  const created = makeUser({ username, display_name: displayName, role: invite.role });
  world.users.push(created);
  invite.redeemed_at = nowS();
  world.sessionUserId = created.id;
  return {
    ok: true,
    ...userJson(created),
    ...(world.breachUnavailable ? { warning: BREACH_CHECK_UNAVAILABLE_MESSAGE } : {}),
  };
}, { public: true });

/** Private folders a removed person still owns, per drive (private::orphaned). */
get("/api/v1/private/orphans", ({ world, user }) => {
  gate(user);
  const gone = new Map((world.deletedUsers || []).map((u) => [u.id, u]));
  const owners = new Map();
  const offline = [];
  for (const d of world.drives) {
    const mounted = (d.state === "as_is" || d.state === "readonly") && world.summaries[d.id]?.mounted !== false;
    if (!mounted) { offline.push(d.label); continue; }
    const per = new Map();
    for (const item of privateUnder(world, d.id, "")) if (gone.has(item.owner)) per.set(item.owner, (per.get(item.owner) || 0) + 1);
    const trashCount = new Map();
    for (const t of fsOf(world, d.id).trash) {
      const owner = t.private_boundary?.owner;
      if (owner && gone.has(owner) && !t.nodes[""]?.private) {
        per.set(owner, (per.get(owner) || 0) + 1);
        trashCount.set(owner, (trashCount.get(owner) || 0) + 1);
      }
    }
    for (const [owner, count] of per) {
      const g = gone.get(owner);
      const row = owners.get(owner) || { user_id: owner, username: g.username, display_name: g.display_name, deleted_at: g.deleted_at, drives: [] };
      row.drives.push({ drive_id: d.id, drive_label: d.label, count, trash_count: trashCount.get(owner) || 0, readonly: d.state === "readonly" });
      owners.set(owner, row);
    }
  }
  const list = [...owners.values()].map((o) => ({ ...o, total: o.drives.reduce((n, d) => n + d.count, 0) }));
  list.sort((a, b) => (a.display_name || "").localeCompare(b.display_name || ""));
  return { owners: list, offline_drives: offline };
});

del("/api/v1/private/orphans/:owner", ({ world, user, params }) => {
  gate(user);
  if (!(world.deletedUsers || []).some((u) => u.id === params.owner)) {
    return fail(400, "Luna can only clear private folders after their owner is removed.");
  }
  const skipped = [];
  const offline = [];
  for (const d of world.drives) {
    const mounted = (d.state === "as_is" || d.state === "readonly") && world.summaries[d.id]?.mounted !== false;
    if (!mounted) { offline.push(d.label); continue; }
    const fs = fsOf(world, d.id);
    const mine = privateUnder(world, d.id, "").filter((i) => i.owner === params.owner);
    if (d.state === "readonly") { if (mine.length) skipped.push(d.label); continue; }
    for (const item of mine) for (const k of Object.keys(fs.nodes)) if (k === item.path || k.startsWith(`${item.path}/`)) delete fs.nodes[k];
    fs.trash = fs.trash.filter((t) => t.private_boundary?.owner !== params.owner);
  }
  return { ok: !skipped.length && !offline.length, skipped_readonly: skipped, failed_drives: [], offline_drives: offline };
});

post("/api/v1/private/orphans/:owner/give", ({ world, user, params, body }) => {
  gate(user);
  if (!world.users.some((u) => u.id === body?.user_id)) return fail(404, "Luna doesn't know that person.");
  if (!(world.deletedUsers || []).some((u) => u.id === params.owner)) {
    return fail(400, "Luna can only give away private folders after their owner is removed.");
  }
  let moved = 0;
  const skipped = [];
  const offline = [];
  for (const d of world.drives) {
    const mounted = (d.state === "as_is" || d.state === "readonly") && world.summaries[d.id]?.mounted !== false;
    if (!mounted) { offline.push(d.label); continue; }
    const mine = privateUnder(world, d.id, "").filter((i) => i.owner === params.owner);
    if (d.state === "readonly") { if (mine.length) skipped.push(d.label); continue; }
    for (const item of mine) {
      world.fs[d.id].nodes[item.path].owner = body.user_id;
      moved++;
    }
  }
  return { ok: !skipped.length && !offline.length, moved, skipped_readonly: skipped, failed_drives: [], offline_drives: offline };
});

// ── Drives ──────────────────────────────────────────────────────────────────
const DRIVES_ONLY = "Only an Admin can manage drives.";
const driveGate = (user) => requireAdmin(user, DRIVES_ONLY);
/** fsprobe::is_luks_type, plus the scenario's encrypted flag. */
const detectedEncrypted = (d) => Boolean(d.encrypted) || String(d.fs_type ?? "").toLowerCase() === "crypto_luks";

function fakeDriveHealth(world, id) {
  return Object.hasOwn(world.health, id) ? world.health[id] : healthy();
}

function fakeDriveSummary(world, user, id) {
  const s = world.summaries[id] || unmounted(id);
  const canList = hasCap(world, user, id, "", CAP_VIEW);
  const d = world.drives.find((x) => x.id === id);
  if (s.mounted === false || d?.mounted === false || d?.state === "missing" || d?.state === "ejected") {
    return { ...unmounted(id), id, shortcuts: canList ? [] : s.shortcuts ?? [] };
  }
  const seesSpace = isAdmin(user) || canList || grantRows(world, user).some((r) => r.drive_id === id && r.caps & CAP_VIEW) || ownedPrivatePaths(world, user, id).length > 0;
  return {
    ...s,
    total_bytes: seesSpace ? s.total_bytes : null,
    free_bytes: seesSpace ? s.free_bytes : null,
    used_bytes: seesSpace ? s.used_bytes : null,
    ...(canList ? {} : { folders: null, files: null, shortcuts: s.shortcuts ?? [] }),
  };
}

get("/api/v1/drives", ({ world, user, query }) => {
  const includes = new Set(
    String(query?.include || "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean),
  );
  const includeSummary = includes.has("summary");
  const includeHealth = includes.has("health");
  return world.drives
    .filter((d) => isAdmin(user) || hasDriveAccess(world, user, d.id))
    .map((d) => {
      const admin = isAdmin(user);
      const mounted = (d.state === "as_is" || d.state === "readonly") && d.mounted !== false && world.summaries[d.id]?.mounted !== false;
      const ready = (d.state === "as_is" || d.state === "readonly") && mounted;
      return {
        id: d.id, label: d.label, state: d.state, fs_type: d.fs_type,
        // Device node and OS mount path are server plumbing.
        device: admin ? d.device : "", mount_point: admin ? (mounted ? (d.mount_point || `/mnt/${d.id}`) : "") : "",
        mounted,
        writable: admin || hasWriteOnDrive(world, user, d.id),
        caps: capsToStr(capsOnPath(world, user, d.id, "")),
        encrypted: Boolean(d.encrypted),
        // Only while an erase is running, like lunad: a missing key means false.
        ...formatFields(world, user, d.device),
        ...(includeSummary && ready ? { summary: fakeDriveSummary(world, user, d.id) } : {}),
        ...(includeHealth && admin && ready ? { health: fakeDriveHealth(world, d.id) } : {}),
      };
    });
});

get("/api/v1/drives/detected", ({ world, user }) => {
  driveGate(user);
  return world.detected.map((d) => ({
    name: d.name, model: d.model ?? "", size_bytes: d.size_bytes ?? 0, removable: d.removable ?? true, usb: d.usb ?? true,
    mount_point: d.mount_point ?? null, fs_type: d.fs_type ?? null,
    encrypted: detectedEncrypted(d),
    locked: detectedLocked(d),
    read_only: Boolean(d.read_only),
    ...formatFields(world, user, d.name),
  }));
});

const findDetected = (world, name) => {
  const found = world.detected.find((d) => d.name === name);
  if (!found) throw fail(404, "Luna can't see a drive with that name.");
  return found;
};

post("/api/v1/drives/:name/inspect", ({ world, user, params }) => {
  driveGate(user);
  const d = findDetected(world, params.name);
  if (d.inspectFails) return fail(500, "Luna couldn't look at this drive safely. Make sure it's plugged in and try again.");
  // drives/mod.rs::inspect: a closed LUKS container can't be mounted or probed,
  // so it reports encrypted with nothing readable and no needs_setup.
  const encrypted = detectedEncrypted(d);
  const entries = encrypted ? [] : (d.entries ?? [{ kind: "folder", name: "Photos" }, { kind: "file", name: "readme.txt" }]);
  const cantProtectReason = encrypted ? null : protectBlocker(d);
  return {
    device: d.name, model: d.model ?? "", fs_type: d.fs_type ?? null,
    mount_point: encrypted ? "" : (d.mount_point ?? `/run/luna/inspect/${d.name}`),
    mounted_by_luna: !encrypted, has_marker: encrypted ? false : Boolean(d.has_marker),
    folders: entries.filter((e) => e.kind === "folder").length,
    files: entries.filter((e) => e.kind === "file").length,
    unreadable: encrypted ? 0 : (d.unreadable ?? 0), entries,
    needs_setup: encrypted ? false : Boolean(d.needs_setup), encrypted,
    readable: encrypted ? false : (d.readable ?? true),
    writable: encrypted ? false : (d.writable ?? !d.read_only),
    can_protect: cantProtectReason === null,
    ...(cantProtectReason ? { cant_protect_reason: cantProtectReason } : {}),
  };
});
get("/api/v1/drives/:name/peek", ({ world, user, params }) => {
  driveGate(user);
  const d = findDetected(world, params.name);
  const encrypted = detectedEncrypted(d);
  const entries = encrypted ? [] : (d.entries ?? [{ kind: "folder", name: "Photos" }, { kind: "file", name: "readme.txt" }]);
  const sample = [...entries].sort((a, b) => Number(a.kind !== "folder") - Number(b.kind !== "folder") || a.name.localeCompare(b.name));
  const folders = sample.filter((e) => e.kind === "folder").length;
  return {
    readable: encrypted ? false : (d.readable ?? true), fs_type: d.fs_type ?? null,
    has_marker: encrypted ? false : Boolean(d.has_marker),
    needs_setup: encrypted ? false : Boolean(d.needs_setup), encrypted,
    folders, files: sample.length - folders, sample: sample.slice(0, 5),
  };
});
// Idempotent like lunad's release_foreign: a drive that was never inspected, was
// already let go, or is no longer detected (adopt removed it) is still a success.
post("/api/v1/drives/:name/release", ({ user }) => {
  driveGate(user);
  return { ok: true };
});
post("/api/v1/drives/:name/adopt", ({ world, user, params, body }) => {
  driveGate(user);
  const label = String(body.label ?? "").trim();
  if (!label || label.length > 80) return fail(400, "Give this drive a name between 1 and 80 characters.");
  const found = findDetected(world, params.name);
  if (detectedEncrypted(found)) return fail(400, ENCRYPTED_MESSAGE);
  if (found.needs_setup) return fail(400, "Luna couldn't add this drive. Erase it first, which removes everything on it.");
  world.detected = world.detected.filter((d) => d.name !== params.name);
  const id = nextId("d");
  const row = {
    id, label, state: "as_is", device: params.name,
    fs_type: found.fs_type || "ext4",
    mount_point: `/mnt/${id}`,
  };
  world.drives.push(row);
  world.summaries[id] = summary(id, { shortcuts: [] });
  return { id, label, state: row.state, fs_type: row.fs_type, device: row.device, mount_point: row.mount_point, writable: true, caps: "full+share" };
});
post("/api/v1/drives/:id/eject", ({ world, user, params }) => {
  driveGate(user);
  const d = world.drives.find((x) => x.id === params.id);
  if (!d) return fail(404, "Luna doesn't know this drive.");
  // Ejecting an encrypted drive closes its container too: the row becomes
  // disconnected and its physical stick returns as a locked LUKS device.
  if (d.encrypted) closeDrive(world, d);
  else {
    d.state = "ejected";
    d.mounted = false;
    world.summaries[params.id] = unmounted(params.id);
  }
  return { ok: true };
});
post("/api/v1/drives/:id/remove", ({ world, user, params }) => {
  driveGate(user);
  if (!world.drives.some((x) => x.id === params.id)) return fail(404, "Luna doesn't know this drive.");
  world.drives = world.drives.filter((d) => d.id !== params.id);
  delete world.summaries[params.id];
  return { ok: true };
});
post("/api/v1/drives/:id/rescan", ({ world, user, params }) => {
  driveGate(user);
  const d = world.drives.find((x) => x.id === params.id);
  if (!d) return fail(404, "Luna doesn't know this drive.");
  if (d.state !== "as_is" || d.mounted === false) return fail(409, "This drive isn't ready to scan. Connect and unlock it first.");
  const g = world.photoScan || (world.photoScan = { busy: false, found_count: 0, drive_label: "", issues: [] });
  if (g.busy) return fail(409, "Luna is already looking through your photos.");
  g.busy = true;
  g.scanStarted = Date.now();
  g.issues = [];
  g.found_count = 0;
  g.drive_label = d.label;
  const searchOpts = fsOpts(world).search;
  if (Array.isArray(searchOpts.failedDrives)) {
    searchOpts.failedDrives = searchOpts.failedDrives.filter((f) => f.drive_id !== params.id);
  }
  return { ok: true, queued: 1, busy: true };
});
get("/api/v1/drives/:id/health", ({ world, user, params }) => {
  driveGate(user);
  if (!world.drives.some((d) => d.id === params.id)) return fail(404, "Luna doesn't know this drive.");
  return fakeDriveHealth(world, params.id);
});
get("/api/v1/drives/:id/summary", ({ world, user, params }) => {
  const id = params.id;
  if (!world.drives.some((d) => d.id === id)) return fail(404, "Luna doesn't know this drive.");
  if (!hasDriveAccess(world, user, id)) return fail(403, "You don't have permission to view this drive.");
  return fakeDriveSummary(world, user, id);
});

// ── System, network, connect ────────────────────────────────────────────────
const checkGate = (user) => requireAdmin(user, "Only an Admin can check Luna's system health.");
get("/api/v1/system/health/check", ({ world, user }) => { checkGate(user); return json(world.systemChecks, world.systemChecks.overall_pass ? 200 : 503); });
post("/api/v1/system/health/check/refresh", ({ world, user }) => { checkGate(user); return json(world.systemChecks, world.systemChecks.overall_pass ? 200 : 503); });

// What is using Luna's own disk. `world.storage` holds the rows; clearing the
// removable ones drops them and reports what that freed, the way lunad does.
const storageGate = (user) => requireAdmin(user, "Only an Admin can manage Luna's storage.");
get("/api/v1/system/storage", ({ world, user }) => {
  storageGate(user);
  return json(world.storage, 200);
});
post("/api/v1/system/storage/cleanup", ({ world, user }) => {
  storageGate(user);
  const removable = world.storage.items.filter((item) => item.removable && item.bytes > 0);
  const freed = removable.reduce((sum, item) => sum + item.bytes, 0);
  world.storage.items = world.storage.items.filter((item) => !removable.includes(item));
  world.storage.free_bytes += freed;
  world.storage.used_bytes = Math.max(0, world.storage.used_bytes - freed);
  return json({ freed_bytes: freed, cleared: removable.map((item) => item.id), skipped: [] }, 200);
});

const bootTime = Date.now();
const healthBody = ({ world }) => ({
  status: "ok", product: "Luna", version: world.updates.current_version,
  api: { version: 1, oldest_supported: 1 }, uptime_seconds: Math.floor((Date.now() - bootTime) / 1000),
});
get("/health", healthBody, { public: true });
get("/api/v1/health", healthBody, { public: true });

const updatesGate = (user) => requireAdmin(user, "Only an Admin can manage updates.");
const FAKE_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const FAKE_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n) => String(n).padStart(2, "0");
const fakeUpdateLabels = (sec) => {
  const d = new Date(sec * 1000);
  return {
    scheduled_label: `${FAKE_DAYS[d.getDay()]} ${d.getDate()} ${FAKE_MONTHS[d.getMonth()]} at ${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
    short_label: `${FAKE_DAYS[d.getDay()]} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
  };
};
const fakeDefaultSchedule = () => {
  const start = Math.floor(Date.now() / 1000) + 3600;
  const end = start + 3 * 3600;
  const startClock = `${pad2(new Date(start * 1000).getHours())}:00`;
  const endClock = `${pad2(new Date(end * 1000).getHours())}:00`;
  return {
    status: "scheduled", scheduled_for: start, window_start: start, window_end: end,
    ...fakeUpdateLabels(start), window_label: `${startClock} to ${endClock}`,
    window_end_label: endClock, missed_windows: 0, error: null,
  };
};
const updatePayload = (world) => {
  const { os_update_failed: failed, ...rest } = world.updates;
  const automatic = rest.automatic !== false;
  if (!automatic || !rest.update_available) {
    if (rest.schedule) world.updates = { ...world.updates, schedule: null };
  } else if (!rest.schedule) {
    world.updates = { ...world.updates, schedule: fakeDefaultSchedule() };
  }
  const schedule = world.updates.schedule || null;
  const quiet = rest.quiet_hours || {
    start_hour: 2, end_hour: 5, learned: false, label: "02:00 to 05:00", timezone: "Europe/Berlin",
  };
  return {
    binary_name: "lunad", checksum: "", reboot_required: false, release_notes: "",
    feed_is_newer: false, from_new_source: false, applying: false,
    latest_version: rest.current_version, ...world.updates,
    automatic,
    quiet_hours: quiet,
    schedule,
    os_update_failed: failed ? (typeof failed === "object" ? failed : { version: world.updates.latest_version ?? "" }) : null,
  };
};
get("/api/v1/system/updates", ({ world, user }) => {
  updatesGate(user);
  return updatePayload(world);
});
put("/api/v1/system/updates/automatic", ({ world, user, body }) => {
  updatesGate(user);
  const enabled = body.enabled !== false;
  world.updates = { ...world.updates, automatic: enabled };
  if (!enabled) world.updates = { ...world.updates, schedule: null };
  return updatePayload(world);
});
post("/api/v1/system/updates/delay", ({ world, user }) => {
  updatesGate(user);
  const old = world.updates.schedule;
  if (!old) return fail(400, "There is no update scheduled to delay.");
  if (old.status === "failed" || old.status === "skipped") {
    return fail(400, "This update won't install automatically. Install it now or wait for a newer version.");
  }
  const start = (old.window_start || 0) + 86400;
  const end = (old.window_end || 0) + 86400;
  const startClock = `${pad2(new Date(start * 1000).getHours())}:00`;
  const endClock = `${pad2(new Date(end * 1000).getHours())}:00`;
  world.updates = {
    ...world.updates,
    schedule: {
      ...old,
      scheduled_for: (old.scheduled_for || 0) + 86400,
      window_start: start,
      window_end: end,
      ...fakeUpdateLabels(start),
      window_label: `${startClock} to ${endClock}`,
      window_end_label: endClock,
      status: "scheduled",
      missed_windows: 0,
    },
  };
  return updatePayload(world);
});
post("/api/v1/system/updates/skip", ({ world, user }) => {
  updatesGate(user);
  if (!world.updates.schedule) return fail(400, "There is no automatic update to skip.");
  world.updates = {
    ...world.updates,
    schedule: { ...world.updates.schedule, status: "skipped", error: null },
  };
  return updatePayload(world);
});
post("/api/v1/system/updates/apply", ({ world, user, fake }) => {
  updatesGate(user);
  const latest = world.updates.latest_version ?? world.updates.current_version;
  // lunad answers once the new software is installed, then restarts a second later.
  // Its pages go quiet for a few seconds, then come back on the new version.
  world.updates = { current_version: latest, update_available: false, applying: false, automatic: world.updates.automatic };
  world.notices ??= [];
  world.notices.push({
    id: `luna-updated-${Date.now()}`, kind: "luna_updated", drive_id: "",
    data: { version: latest }, created_at: Math.floor(Date.now() / 1000),
    expires_at: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60,
  });
  interruptJobs(world);
  fake.restartServer(1000, 4000);
  return { ok: true, latest_version: latest, reboot_required: false, message: "The update is installed. Luna will restart in a moment." };
});
post("/api/v1/system/updates/os-failed/clear", ({ world, user }) => {
  updatesGate(user);
  world.updates = {
    ...world.updates,
    os_update_failed: null,
    schedule: world.updates.schedule
      ? { ...world.updates.schedule, status: "skipped", error: null }
      : null,
  };
  return { ok: true };
});
get("/api/v1/system/updates/source", ({ world, user }) => { updatesGate(user); return world.updateSource; });
put("/api/v1/system/updates/source", ({ world, user, body }) => {
  updatesGate(user);
  const current = world.updateSource || {};
  // lunad keeps fields the body leaves out, so the channel toggle sends only
  // `channel` and never re-resolves the feed it is already using.
  const feedUrl = body.feed_url !== undefined ? String(body.feed_url).trim() : undefined;
  const currentFeed = String(current.feed_url || "").trim().replace(/\/+$/, "");
  if (feedUrl !== undefined && feedUrl.replace(/\/+$/, "") !== currentFeed && /^https:\/\/(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|localhost|\[::1\])/i.test(feedUrl)) {
    return fail(400, "Luna opens an https:// feed address only on the public internet. For a server on your own network, use http://.");
  }
  const next = {
    ...current,
    ...(body.feed_url !== undefined ? { feed_url: body.feed_url } : {}),
    ...(body.channel !== undefined ? { channel: body.channel } : {}),
    ...(body.keys !== undefined ? { keys: body.keys } : {}),
    ok: true,
  };
  world.updateSource = next;
  return next;
});
post("/api/v1/system/factory-reset", ({ world, user, body }) => {
  requireAdmin(user, "Only an Admin can reset this Luna.");
  if (!body.confirm) return fail(400, "Confirm that you want to reset this Luna. Everyone is signed out and backups stop. Files on your drives are not deleted.");
  if (!String(body.password ?? "").trim()) return fail(400, "Type your current password to confirm this reset.");
  if (body.password === "wrong") return fail(401, "That password is wrong. Reset was not started.");
  // A reset keeps the Connect link and its credential: the Luna comes back already paired, and
  // unlinking it happens only on the Luna Connect website. The device token survives too.
  world.sessionUserId = null;
  world.users = [];
  world.invites = [];
  world.hasAdmin = false;
  world.phrase = { set: false, set_at: 0, luna_id: "", signing_public: "", check_due: false, last_checked_at: 0, phrase_words: 0 };
  world.name = "Luna";
  world.setup = { name: "Luna", setup_completed: false, current_step: "welcome", step_data: {} };
  return { ok: true, message: "Luna has been reset. Set it up again from the start." };
});

// Members get the reduced answer, not a refusal.
get("/api/v1/network/status", ({ world, user }) => {
  const base = { ethernet_connected: true, wifi_connected: false, has_default_route: true, ...world.network };
  if (isAdmin(user)) return base;
  return { ethernet_connected: base.ethernet_connected, wifi_connected: false, has_default_route: base.has_default_route };
}, { public: true });
// The same policy as crate::net::addresses: one answer for every address surface.
get("/api/v1/network/addresses", ({ world, user }) => {
  const connect = world.connect || {};
  const active = fakeConnectActive(world);
  const state = fakeConnectState(world);
  const connectError = connect.connect_error || (state === "revoked" ? CONNECT_REVOKED_ERROR : "");
  const remoteHost = active && !connectError
    ? String(connect.hostname || connect.domain || "").trim().replace(/^[a-z]+:\/\//i, "").replace(/\/+$/, "")
    : "";
  const lanBlocked = active && !connect.lan_override;
  const ipv4 = (world.network?.ipv4 || []).map((ip) => String(ip).trim()).filter(Boolean);
  const local = [];
  if (!lanBlocked && ipv4.length > 0) {
    local.push({ host: "luna.local", url: "http://luna.local" });
    if (isAdmin(user)) {
      for (const ip of ipv4) local.push({ host: ip, url: `http://${ip}` });
    }
  }
  return {
    remote: remoteHost ? { host: remoteHost, url: `https://${remoteHost}` } : null,
    local,
    lan_blocked: lanBlocked,
  };
}, { public: true });
get("/api/v1/connect/status", ({ world, user }) => {
  const admin = isAdmin(user) || world.users.length === 0;
  const connect = world.connect || {};
  const state = fakeConnectState(world);
  const active = fakeConnectActive(world);
  const hostname = active ? (connect.hostname || connect.domain || null) : null;
  const connectError = connect.connect_error
    || (state === "revoked" ? CONNECT_REVOKED_ERROR : "");
  const status = /** @type {Record<string, any>} */ ({
    enabled: active && Boolean(connect.enabled || hostname || connect.tunnel_active),
    base_url: "https://connect.luna.libreloom.org",
    tunnel_active: active && Boolean(connect.tunnel_active),
    backup_unlocked: active && Boolean(connect.backup_unlocked),
    offsite_backup: !active ? "not_linked" : connect.backup_unlocked ? "ready" : "no_payment",
    paired: active,
    unclaimed: state === "unbound" || state === "pairing",
    state,
    managed: fakeConnectManaged(world),
    device_token_set: Boolean(connect.device_token),
    domain: hostname,
    hostname,
    subdomain: active ? connect.subdomain ?? null : null,
    connect_active: active,
    lan_override: Boolean(connect.lan_override),
    backup_sources: admin && active ? connect.backup_sources || [] : [],
  });
  if (connectError) status.connect_error = connectError;
  if (connect.connect_unreachable) status.connect_unreachable = connect.connect_unreachable;
  if (connect.tunnel_error) status.tunnel_error = connect.tunnel_error;
  return status;
}, { public: true });

// ── Home data: recents, backups and private items live in files.js / backups.js ──
get("/api/v1/offsite/phrase", ({ world }) => ({
  set: Boolean(world.phrase?.set),
  set_at: world.phrase?.set_at ?? null,
  luna_id: world.phrase?.luna_id || null,
  signing_public: world.phrase?.signing_public || null,
  check_due: Boolean(world.phrase?.check_due),
  last_checked_at: world.phrase?.last_checked_at ?? 0,
  phrase_words: world.phrase?.phrase_words ?? 0,
  old_phrase_copies: world.phrase?.old_phrase_copies ?? { count: 0, removed_at: null },
  resealing: Boolean(world.phrase?.resealing),
}));

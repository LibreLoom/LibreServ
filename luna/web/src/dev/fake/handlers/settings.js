// Settings and setup extras: devices, Luna Connect pairing, offsite identity and
// recovery phrase.
import { del, empty, fail, get, post, put } from "../engine.js";
import { isAdmin } from "../policy.js";
import { nextId } from "../world.js";
import { SIG_PUBLIC_LEN } from "@libreloom/ui/lib/offsite/backupCrypto.js";

const nowSec = () => Math.floor(Date.now() / 1000);
const b64 = (n) => btoa(String.fromCharCode(...new Uint8Array(n).fill(7)));
const CONNECT_STATES = new Set(["unbound", "pairing", "bound", "revoked"]);
const normalizeDeviceToken = (value) => String(value || "")
  .trim()
  .replace(/[-_\s]/g, "")
  .toUpperCase()
  .replace(/[IL]/g, "1")
  .replace(/O/g, "0");
const groupDeviceToken = (value) => {
  const token = normalizeDeviceToken(value);
  return /^[0-9A-HJKMNP-TV-Z]{20}$/.test(token) ? token.match(/.{4}/g).join("-") : "";
};
const fakeConnectState = (world) => CONNECT_STATES.has(world.connect?.state)
  ? world.connect.state
  : world.connect?.paired ? "bound" : "unbound";

// Luna cannot unbind itself any more: unlinking happens only on the Luna Connect website. Changing
// or removing the device token still ends the link, because the rolling credential belongs to the
// token being replaced; Connect is never told, so the Luna simply goes quiet there. A revoked Luna
// also drops to unbound: it holds a token, so replacing or removing that token ends whatever it had.
function clearConnectLink(world) {
  const state = fakeConnectState(world);
  if (state !== "bound" && state !== "pairing" && state !== "revoked") return;
  world.connect = {
    ...world.connect,
    // lunad keeps the connect-managed marker: this Luna was provisioned for Connect.
    managed: true,
    state: "unbound",
    revoked: false,
    account_id: null,
    pairing_id: null,
    paired: false,
    hostname: null,
    domain: null,
    subdomain: null,
    tunnel_active: false,
    backup_unlocked: false,
    backup_sources: [],
    connect_error: null,
  };
  world.connectActive = false;
}

// ── Devices (api/device_tokens.rs): each person sees their own ───────────────
const ENROLLMENT_TTL_SECS = 15 * 60;
const tokenJson = (t, lastLocation = "") => ({
  id: t.id,
  name: t.name,
  created_at: t.created_at,
  last_used_at: t.last_used_at ?? 0,
  files: t.files !== false,
  manage_other_apps: Boolean(t.manage_other_apps),
  connecting: t.enrolled_at != null,
  needs_reconnect: Boolean(t.needs_reconnect),
  rotatable: t.rotatable !== false,
  last_location: lastLocation,
});
const mineOf = (world, user) => world.tokens.filter((t) => (t.user_id ?? "u1") === user.id);
const chainOf = (t) => t.chain_id ?? t.id;

/** Delete unredeemed enrollment codes older than 15 minutes, as daemon list does. */
function deleteExpiredEnrollments(world) {
  const cutoff = nowSec() - ENROLLMENT_TTL_SECS;
  const removed = new Set();
  world.tokens = (world.tokens || []).filter((t) => {
    const expired = t.enrolled_at != null
      && t.revoked_at == null
      && Number(t.enrolled_at) <= cutoff;
    if (expired) removed.add(t.id);
    return !expired;
  });
  if (removed.size > 0 && world.tokenUsage) {
    for (const id of removed) delete world.tokenUsage[id];
  }
}

/** Latest non-empty location from this chain's device_token_usage rows. */
function latestLocation(world, rows) {
  let best = null;
  let order = 0;
  for (const token of rows) {
    for (const usage of world.tokenUsage?.[token.id] ?? []) {
      order += 1;
      const location = typeof usage?.location === "string" ? usage.location : "";
      if (!location.trim()) continue;
      const usedAt = Number(usage.used_at || 0);
      if (!best || usedAt > best.usedAt || (usedAt === best.usedAt && order >= best.order)) {
        best = { location, usedAt, order };
      }
    }
  }
  return best ? best.location : "";
}

get("/api/v1/device-tokens", ({ world, user }) => {
  deleteExpiredEnrollments(world);
  const sorted = mineOf(world, user)
    .map((row, index) => ({ row, index }))
    .sort((a, b) =>
      Number(b.row.created_at || 0) - Number(a.row.created_at || 0)
      || b.index - a.index);
  const chains = new Map();
  for (const { row } of sorted) {
    const chain = chainOf(row);
    const existing = chains.get(chain);
    if (!existing) {
      chains.set(chain, {
        latest: row,
        created_at: Number(row.created_at || 0),
        rows: [row],
      });
    } else {
      existing.created_at = Math.min(existing.created_at, Number(row.created_at || 0));
      existing.rows.push(row);
    }
  }
  return [...chains.values()]
    .filter(({ latest }) => !(latest.revoked_at != null && !latest.needs_reconnect))
    .sort((a, b) => b.created_at - a.created_at)
    .map(({ latest, created_at, rows }) => tokenJson(
      { ...latest, created_at },
      latestLocation(world, rows),
    ));
});
post("/api/v1/device-tokens", ({ world, user, body }) => {
  const name = String(body.name || "").trim();
  if (!name || Array.from(name).length > 80) {
    return fail(400, "Give this device a name between 1 and 80 characters.");
  }
  // A fresh enrollment with the same name replaces a broken row.
  if (body.enroll) {
    for (const t of mineOf(world, user)) {
      if (t.name === name) t.needs_reconnect = false;
    }
  }
  const id = nextId("t");
  const created = {
    id,
    user_id: user.id,
    name,
    token_hash: `hash_${id}`,
    chain_id: `c_${id}`,
    created_at: nowSec(),
    last_used_at: 0,
    revoked_at: null,
    enrolled_at: body.enroll ? nowSec() : null,
    rotated_at: null,
    needs_reconnect: false,
    rotatable: body.enroll ? true : body.rotate !== false,
    files: body.files !== false,
    manage_other_apps: Boolean(body.manage_other_apps),
    last_location: "",
    token: `lt_${String(id).replace(/[^a-z0-9]/gi, "")}${"ab12".repeat(4)}`,
  };
  world.tokens.push(created);
  world.tokenUsage ??= {};
  world.tokenUsage[id] = [];
  return { ...tokenJson(created, ""), token: created.token };
});
get("/api/v1/device-tokens/:id/usage", ({ world, user, params, query }) => {
  const found = mineOf(world, user).find((t) => t.id === params.id);
  if (!found) return fail(404, "Luna can't find that device.");
  const chain = chainOf(found);
  const offsetRaw = Number.parseInt(String(query?.tz_offset_minutes ?? "0"), 10);
  const offsetMinutes = Number.isFinite(offsetRaw)
    ? Math.min(840, Math.max(-840, offsetRaw))
    : 0;
  const offsetSecs = offsetMinutes * 60;
  const rows = mineOf(world, user)
    .filter((t) => chainOf(t) === chain)
    .flatMap((t) => world.tokenUsage?.[t.id] ?? [])
    .filter((u) => u?.category && String(u.category).trim())
    .slice()
    .sort((a, b) => Number(b.used_at || 0) - Number(a.used_at || 0));
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const usedAt = Number(row.used_at || 0);
    const day = Math.floor((usedAt - offsetSecs) / 86400);
    const key = `${day}\u0000${row.category}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      category: row.category,
      location: row.location || "an unknown location",
      used_at: row.used_at,
    });
    if (out.length >= 5) break;
  }
  return out;
});
del("/api/v1/device-tokens/:id", ({ world, user, params }) => {
  const found = mineOf(world, user).find((t) => t.id === params.id);
  if (!found) return fail(404, "Luna can't find that device.");
  const chain = chainOf(found);
  for (const t of mineOf(world, user)) {
    if (chainOf(t) !== chain) continue;
    if (t.revoked_at == null) t.revoked_at = nowSec();
    t.rotated_at = null;
    t.needs_reconnect = false;
  }
  return empty();
});

// ── Luna Connect device token (local file only; never sent to Connect) ─────
put("/api/v1/connect/device-token", ({ world, user, body }) => {
  if (world.users.length > 0 && !isAdmin(user)) return fail(403, "Only an Admin can change the device token.");
  const token = normalizeDeviceToken(body.device_token);
  if (!/^[0-9A-HJKMNP-TV-Z]{20}$/.test(token)) return fail(400, "Enter the 20-character device token.");
  // Local-only: Connect is never asked. A different token ends the old token's link, so the Luna
  // drops its rolling credential and stops showing itself as connected.
  const changed = token !== normalizeDeviceToken(world.connect?.device_token);
  // A saved token is consent to use Connect, so lunad records the managed marker too.
  world.connect = { ...world.connect, device_token: token, managed: true };
  if (changed) clearConnectLink(world);
  return { ok: true };
});

post("/api/v1/connect/device-token/reveal", ({ world, user, body }) => {
  if (world.users.length > 0 && !isAdmin(user)) return fail(403, "Only an Admin can see the device token.");
  if (body?.password === "wrong" || !body?.password) return fail(401, "That password is wrong. The device token was not shown.");
  const token = groupDeviceToken(world.connect?.device_token);
  if (!token) return fail(404, "This Luna has no device token saved.");
  return { device_token: token };
});

del("/api/v1/connect/device-token", ({ world, user }) => {
  if (world.users.length > 0 && !isAdmin(user)) return fail(403, "Only an Admin can remove the device token.");
  // Opting out locally: Luna stops contacting Connect, so any link it held goes with the token.
  // The managed marker stays, because lunad records that this Luna was provisioned.
  const hadToken = Boolean(world.connect?.device_token);
  world.connect = { ...world.connect, device_token: null, ...(hadToken ? { managed: true } : {}) };
  clearConnectLink(world);
  return { ok: true };
});

// ── Offsite identity and recovery phrase ─────────────────────────────────────
post("/api/v1/offsite/identity", ({ world }) => {
  world.phrase.luna_id ||= "luna-1";
  world.phrase.signing_public ||= b64(SIG_PUBLIC_LEN);
  return { luna_id: world.phrase.luna_id, signing_public: world.phrase.signing_public };
});
post("/api/v1/offsite/phrase/challenge", () => ({ challenge: b64(32) }));
post("/api/v1/offsite/phrase/check", ({ world }) => {
  if (world.phraseWrong) return fail(403, "That doesn't match the recovery phrase set for your account.");
  world.phrase.check_due = false;
  world.phrase.last_checked_at = nowSec();
  return { ok: true };
});
// No private scopes in Photos, so nothing to re-seal and nothing that fails to re-seal.
get("/api/v1/offsite/phrase/scopes", () => ({ scopes: [] }));
put("/api/v1/offsite/phrase", ({ world, body }) => {
  if (world.passwordWrong && body?.proof === "password") {
    world.passwordWrong = false; // refused once, so the next try can go through
    return fail(403, "That is not your Luna password");
  }
  if (body?.words !== undefined && body.words !== null && body.words !== 24) return fail(400, "A recovery phrase has 24 words.");
  // A replacement leaves Luna moving offsite backups to the new phrase in the background;
  // the very first save has nothing to move.
  const replacing = Boolean(world.phrase?.set);
  world.phrase = { ...world.phrase, set: true, set_at: nowSec(), phrase_words: body?.words || 0, last_checked_at: 0, ...(replacing ? { resealing: true } : {}) };
  return { set: true, set_at: world.phrase.set_at, rescope_failed: 0 };
});

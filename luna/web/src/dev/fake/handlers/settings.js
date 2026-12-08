// Settings and setup extras: access tokens, Luna Connect pairing, cloud
// identity and recovery phrase.
import { del, fail, get, post, put } from "../engine.js";
import { isAdmin } from "../policy.js";
import { nextId } from "../world.js";
import { SIG_PUBLIC_LEN } from "@libreloom/ui/lib/cloud/backupCrypto.js";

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

// ── Access tokens (api/device_tokens.rs): each person sees their own ────────
const tokenJson = (t) => ({ id: t.id, name: t.name, created_at: t.created_at, last_used_at: t.last_used_at ?? 0, expires_at: t.expires_at ?? null, revoked: Boolean(t.revoked) });
const mineOf = (world, user) => world.tokens.filter((t) => (t.user_id ?? "u1") === user.id);
get("/api/v1/device-tokens", ({ world, user }) => mineOf(world, user).map(tokenJson));
post("/api/v1/device-tokens", ({ world, user, body }) => {
  const name = String(body.name || "").trim();
  if (!name || name.length > 80) return fail(400, "Give this access token a name between 1 and 80 characters.");
  const created = {
    id: nextId("t"),
    user_id: user.id,
    name,
    created_at: nowSec(),
    last_used_at: 0,
    expires_at: body.expires_in_days ? nowSec() + Number(body.expires_in_days) * 86400 : null,
  };
  world.tokens.push(created);
  world.tokenUsage ??= {};
  world.tokenUsage[created.id] = [];
  return { ...tokenJson(created), token: `lt_${"ab12".repeat(10)}` };
});
get("/api/v1/device-tokens/:id/usage", ({ world, user, params }) => {
  if (!mineOf(world, user).some((t) => t.id === params.id)) return fail(404, "Luna doesn't know this access token.");
  return (world.tokenUsage?.[params.id] ?? []).map((u) => ({ client: "", origin: "", ...u }));
});
del("/api/v1/device-tokens/:id", ({ world, user, params }) => {
  if (!mineOf(world, user).some((t) => t.id === params.id)) return fail(404, "Luna doesn't know this access token.");
  world.tokens = world.tokens.filter((t) => t.id !== params.id);
  return { ok: true };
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
  return { ok: true, message: "Luna will use this device token to pair with Luna Connect. Keep this page open." };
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

// ── Cloud identity and recovery phrase ─────────────────────────────────────
post("/api/v1/cloud/identity", ({ world }) => {
  world.phrase.luna_id ||= "luna-1";
  world.phrase.signing_public ||= b64(SIG_PUBLIC_LEN);
  return { luna_id: world.phrase.luna_id, signing_public: world.phrase.signing_public };
});
post("/api/v1/cloud/phrase/challenge", () => ({ challenge: b64(32) }));
post("/api/v1/cloud/phrase/check", ({ world }) => {
  if (world.phraseWrong) return fail(403, "That doesn't match the recovery phrase set for your account.");
  world.phrase.check_due = false;
  world.phrase.last_checked_at = nowSec();
  return { ok: true };
});
// No private scopes in Photos, so nothing to re-seal and nothing that fails to re-seal.
get("/api/v1/cloud/phrase/scopes", () => ({ scopes: [] }));
put("/api/v1/cloud/phrase", ({ world, body }) => {
  if (world.passwordWrong && body?.proof === "password") {
    world.passwordWrong = false; // refused once, so the next try can go through
    return fail(403, "That is not your Luna password");
  }
  if (body?.words !== undefined && body.words !== null && body.words !== 24) return fail(400, "A recovery phrase has 24 words.");
  // A replacement leaves Luna moving the cloud backups to the new phrase in the background;
  // the very first save has nothing to move.
  const replacing = Boolean(world.phrase?.set);
  world.phrase = { ...world.phrase, set: true, set_at: nowSec(), phrase_words: body?.words || 0, last_checked_at: 0, ...(replacing ? { resealing: true } : {}) };
  return { set: true, set_at: world.phrase.set_at, rescope_failed: 0 };
});

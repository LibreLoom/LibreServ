// Email backup: every route under /api/v1/mailbak/ (ORCHESTRATE.md section 3.2),
// answered from the world in ../mailbak.js. Like api/mailbak/*.rs, every route takes
// drive_id and path; GET needs view rights and every write needs edit rights, checked
// through fake/policy.js. A write changes the world, so staged deletes, settings and a
// running sync all behave as they do in lunad.
//
// Scenario knobs live on world.mailbak (state, problem, staged, ...); see the header
// of ../mailbak.js. Setups store only their saved progress (current step and
// non-secret draft); /setup/test only reads the account and /setup/finish clears it.
// The provider a test is refused by follows the address, and a password of "wrong"
// fails with sign_in_refused (a host of "bad.example" cannot be reached, and
// "badcert.example" has an untrusted certificate unless trust_fingerprint is sent).
import { fail, get, json, post, put, raw } from "../engine.js";
import { CAP_EDIT, CAP_UPLOAD, CAP_VIEW, hasCap } from "../policy.js";
import { addFile, clean, fsOf, join, nowS, uniqueName } from "../fsmodel.js";
import { FINGERPRINT, addressInfo, mailbakOf, providerName } from "../mailbak.js";

const MINUTE = 60;
const HOUR = 60 * MINUTE;

const NOT_SET_UP = "Finish setting up this backup first.";
const NEEDS_RECONNECT = "This backup needs to sign in again.";
const BUSY = "Luna is already working on this backup. Try again in a moment.";
const SIGN_IN_REFUSED = "The server said no. Check the password, and that it is an app password, not your usual one.";
const CERT_NOT_TRUSTED = "This server's certificate isn't from a company Luna trusts. If it is your own server, you can trust it.";

const SCHEDULE_SECONDS = { "15m": 15 * MINUTE, "1h": HOUR, "6h": 6 * HOUR, "1d": 24 * HOUR };

const TINY_PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z2XkAAAAASUVORK5CYII="),
  (ch) => ch.charCodeAt(0),
);

/** The world's mailbak. */
const mbOf = (world) => mailbakOf(world);

/** The shared access check: resolve drive_id and path, then ask policy.js. */
function fileGate(world, user, query, cap) {
  const driveId = String(query.drive_id || "d1");
  const path = String(query.path || "Fastmail.lunamailbak");
  if (!hasCap(world, user, driveId, path, cap)) {
    throw fail(403, cap === CAP_VIEW ? "You don't have permission to open this." : "You don't have permission to change this.");
  }
  return { driveId, path };
}

function requireReady(mb) {
  if (mb.state === "setup") throw fail(409, NOT_SET_UP, "not_set_up");
}

function requireCredential(mb) {
  if (mb.state === "reconnect") throw fail(409, NEEDS_RECONNECT, "needs_reconnect");
}

const intOf = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
};

function pageOf(list, query, fallback) {
  const offset = Math.max(0, intOf(query.offset, 0));
  const limit = Math.min(200, Math.max(1, intOf(query.limit, fallback)));
  return { total: list.length, items: list.slice(offset, offset + limit) };
}

const yearOf = (unix) => new Date(unix * 1000).getUTCFullYear();

/** A sync that has finished counts as the last sync; an untouched file starts four minutes ago. */
function settleSync(mb) {
  if (mb.state === "setup") return;
  const now = nowS();
  if (mb.sync_until && Date.now() >= mb.sync_until) {
    mb.sync_until = 0;
    mb.last_sync_at = now;
  }
  if (!mb.last_sync_at) mb.last_sync_at = now - 4 * MINUTE;
}

const running = (mb) => mb.state === "ready" && !mb.paused && mb.sync_until > Date.now();

function nextRun(mb) {
  if (mb.paused || mb.state !== "ready" || !mb.last_sync_at) return null;
  const seconds = SCHEDULE_SECONDS[mb.schedule] || 0;
  return seconds ? mb.last_sync_at + seconds : null;
}

// ── Staged deletes ─────────────────────────────────────────────────────────
function pendingIds(mb) {
  const ids = new Set(mb.staged);
  if (mb.staged_left) for (const m of mb.messages) if (m.left_folder_at) ids.add(m.id);
  for (const key of mb.staged_senders) {
    const sub = mb.subscriptions.find((s) => s.key === key);
    const addr = sub ? sub.addr : key;
    for (const m of mb.messages) {
      if (m.from_addr === addr || m.list_id === key) ids.add(m.id);
    }
  }
  return ids;
}

function senderTotal(mb, key) {
  const sub = mb.subscriptions.find((s) => s.key === key || s.addr === key);
  if (sub) return { count: sub.count, bytes: sub.bytes };
  const row = mb.sender_rows.find((r) => r.key === key);
  if (row) return { count: row.count, bytes: row.bytes };
  const held = mb.messages.filter((m) => m.from_addr === key);
  return { count: held.length, bytes: held.reduce((total, m) => total + m.size, 0) };
}

/** What Save would remove now: the ids held plus the senders' full totals. */
function stagedSummary(mb) {
  const ids = pendingIds(mb);
  let count = ids.size;
  let bytes = 0;
  for (const m of mb.messages) if (ids.has(m.id)) bytes += m.size;
  for (const key of mb.staged_senders) {
    const sub = mb.subscriptions.find((s) => s.key === key);
    const addr = sub ? sub.addr : key;
    const total = senderTotal(mb, key);
    const held = mb.messages.filter((m) => m.from_addr === addr || m.list_id === key);
    count += Math.max(0, total.count - held.length);
    bytes += Math.max(0, total.bytes - held.reduce((sum, m) => sum + m.size, 0));
  }
  return { ids, count, bytes };
}

// ── Shapes ─────────────────────────────────────────────────────────────────
function statusJson(world, user, driveId, path) {
  const mb = mbOf(world);
  settleSync(mb);
  const staged = stagedSummary(mb);
  const setup = mb.state === "setup";
  const state = mb.state === "ready" && mb.paused ? "paused" : mb.state;
  return {
    state,
    address: mb.address,
    provider: mb.provider,
    provider_name: mb.provider_name,
    signin: mb.signin,
    last_sync_at: setup ? null : mb.last_sync_at,
    running: setup ? false : running(mb),
    next_run_at: setup ? null : nextRun(mb),
    counts: {
      messages: setup ? 0 : Math.max(0, 48212 - mb.removed),
      attachments: setup ? 0 : Math.max(0, 9730 - mb.removed_attachments),
      folders: setup ? 0 : mb.folders.length,
      people: setup ? 0 : 412,
      left: setup ? 0 : mb.messages.filter((m) => m.left_folder_at).length,
      events: setup ? 0 : mb.events.length,
      skipped: setup ? 0 : mb.skipped ?? 0,
    },
    problem: mb.problem || null,
    pending_deletes: setup ? 0 : staged.count,
    can_edit: hasCap(world, user, driveId, path, CAP_EDIT),
    // Saved by the wizard, so Settings can show and edit the server. A file
    // still in setup has none yet, like lunad's status_json.
    ...(!setup && mb.host ? { host: mb.host } : {}),
    ...(!setup && mb.port ? { port: intOf(mb.port, 0) } : {}),
    ...(!setup && mb.username ? { username: mb.username } : {}),
    ...(!setup && mb.security ? { security: mb.security } : {}),
  };
}

/** Everyone in the thread except the account owner. */
function participants(mb, messages) {
  const seen = new Set();
  const out = [];
  for (const m of messages) {
    for (const p of [{ name: m.from_name, addr: m.from_addr }, ...m.to, ...m.cc]) {
      if (!p.addr || p.addr === mb.address || seen.has(p.addr)) continue;
      seen.add(p.addr);
      out.push({ name: p.name, addr: p.addr });
    }
  }
  return out;
}

function personJson(person) {
  return {
    key: person.key,
    name: person.name,
    addrs: person.addrs.slice(),
    count: person.count,
    attachments: person.attachments,
    first: person.first,
    last: person.last,
  };
}

function nameOf(mb, key) {
  const found = mb.people.find((p) => p.key === key || p.addrs.includes(key));
  if (found) return found.name;
  const message = mb.messages.find((m) => m.from_addr === key);
  return message ? message.from_name : key;
}

/** A sender or recipient the six do not list, built from the mail that mentions them. */
function derivedPerson(mb, key) {
  const held = mb.messages.filter((m) => m.from_addr === key || m.to.some((t) => t.addr === key));
  if (!held.length) return null;
  held.sort((a, b) => a.date - b.date);
  const from = held.find((m) => m.from_addr === key);
  const to = held[0].to.find((t) => t.addr === key);
  const attachmentIds = new Set(held.map((m) => m.id));
  const years = [2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026].map((year) => ({
    year, count: held.filter((m) => yearOf(m.date) === year).length,
  }));
  const others = new Map();
  for (const m of held) {
    for (const p of [{ name: m.from_name, addr: m.from_addr }, ...m.to, ...m.cc]) {
      if (!p.addr || p.addr === key || p.addr === mb.address) continue;
      if (!others.has(p.addr)) others.set(p.addr, p.name);
    }
  }
  return {
    key, name: from ? from.from_name : to ? to.name : key, addrs: [key],
    count: held.length,
    attachments: mb.attachments.filter((a) => attachmentIds.has(a.message_id)).length,
    first: held[0].date,
    last: held[held.length - 1].date,
    per_year: years,
    often_with: [...others.entries()].slice(0, 2).map(([addr, name]) => ({ key: addr, name })),
  };
}

function findPerson(mb, key) {
  const found = mb.people.find((p) => p.key === key || p.addrs.includes(key));
  return found || derivedPerson(mb, key);
}

function personDetail(mb, person) {
  return {
    ...personJson(person),
    per_year: person.per_year.map((count, index) => ({ year: 2019 + index, count })),
    often_with: person.often_with.map((key) => ({ key, name: nameOf(mb, key) })),
  };
}

function kindOf(mime) {
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("image/")) return "image";
  if (mime.includes("wordprocessing") || mime.includes("spreadsheet") || mime.includes("presentation") || mime.startsWith("text/")) return "document";
  return "other";
}

function safeName(text) {
  return String(text || "").replace(/[^A-Za-z0-9._ -]/g, "").trim().slice(0, 80) || "message";
}

function emlOf(m) {
  const to = m.to.map((p) => (p.name ? `${p.name} <${p.addr}>` : p.addr)).join(", ");
  const lines = [
    `From: ${m.from_name} <${m.from_addr}>`,
    `To: ${to}`,
  ];
  if (m.cc.length) lines.push(`Cc: ${m.cc.map((p) => p.addr).join(", ")}`);
  lines.push(
    `Subject: ${m.subject}`,
    `Date: ${new Date(m.date * 1000).toUTCString()}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "",
    m.text,
  );
  return { bytes: new TextEncoder().encode(lines.join("\r\n")), name: `${safeName(m.subject)}.eml` };
}

function attachmentBytes(a) {
  if (a.mime.startsWith("image/")) return TINY_PNG;
  return new TextEncoder().encode(`This is a placeholder for ${a.name}.\n`);
}

// ── Status, setup and settings ─────────────────────────────────────────────
const SETUP_STEPS = ["account", "signin", "test", "folders", "schedule", "start"];

get("/api/v1/mailbak/status", ({ world, user, query }) => {
  const { driveId, path } = fileGate(world, user, query, CAP_VIEW);
  return statusJson(world, user, driveId, path);
});

get("/api/v1/mailbak/setup/progress", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  const saved = mb.setup_progress || { current_step: "account", step_data: {} };
  const step = SETUP_STEPS.includes(saved.current_step) ? saved.current_step : "account";
  const { password: _password, ...stepData } = saved.step_data || {};
  return { current_step: step, step_data: stepData };
});

put("/api/v1/mailbak/setup/progress", ({ world, user, query, body }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  const step = String(body.current_step || "");
  if (!SETUP_STEPS.includes(step)) {
    return fail(400, "Setup couldn't go to that step. Refresh the page and try again.");
  }
  const stepData = { ...(body.step_data || {}) };
  delete stepData.password;
  if (body.password) mb.credential = true;
  mb.setup_progress = { current_step: step, step_data: stepData };
  return mb.setup_progress;
});

post("/api/v1/mailbak/setup/check-address", ({ world, user, query, body }) => {
  fileGate(world, user, query, CAP_EDIT);
  const info = addressInfo(body.address);
  if (!info.ok) return fail(info.status, info.message, info.code);
  return {
    domain: info.domain,
    provider: info.provider,
    provider_name: info.provider_name,
    mx_host: info.mx_host,
    signin: info.signin,
    server: info.server,
    help: info.help,
    warning: info.warning,
  };
});

post("/api/v1/mailbak/setup/test", ({ world, user, query, body }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  const info = addressInfo(body.address);
  if (!info.ok) return fail(info.status, info.message, info.code, { steps: [] });
  const host = String(body.host || info.server.host);
  const signin = String(body.signin || info.signin);
  if (host === "bad.example") {
    return fail(502, `Could not reach ${host}. Check the server address and port, and that this Luna is online.`, "cannot_reach_server", {
      steps: [{ label: `Could not reach ${host}`, ok: false }],
    });
  }
  if (host === "badcert.example" && !body.trust_fingerprint) {
    return fail(502, CERT_NOT_TRUSTED, "certificate_not_trusted", {
      steps: [{ label: "Certificate not trusted", ok: false }],
      fingerprint: FINGERPRINT,
    });
  }
  if (body.password === "wrong") {
    return fail(401, SIGN_IN_REFUSED, "sign_in_refused", {
      steps: [{ label: "Reached the server", ok: true }, { label: "Sign in failed", ok: false }],
    });
  }
  return {
    steps: [
      { label: "Reached the server", ok: true },
      { label: signin === "microsoft" ? "Signed in with Microsoft" : "Signed in", ok: true },
      { label: `Found ${mb.folders.length} folders`, ok: true },
    ],
    folders: mb.folders.map((folder) => ({ name: folder.name, role: folder.role, count: folder.count })),
  };
});

post("/api/v1/mailbak/setup/microsoft/start", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  mb.device = { started: Date.now(), polls: 0, code: "K7QP-M2XD", denied: false };
  return { user_code: "K7QP-M2XD", verify_url: "https://microsoft.com/devicelogin", expires_in: 900, interval: 5 };
});

post("/api/v1/mailbak/setup/microsoft/poll", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  if (!mb.device) return { status: "expired" };
  if (mb.device.denied) {
    mb.device = null;
    return { status: "denied" };
  }
  if (Date.now() - mb.device.started > 15 * 60 * 1000) {
    mb.device = null;
    return { status: "expired" };
  }
  mb.device.polls += 1;
  if (mb.device.polls < 2) return { status: "waiting" };
  mb.device = null;
  mb.credential = true;
  mb.problem = null;
  if (mb.state === "reconnect") mb.state = "ready";
  return { status: "done" };
});

put("/api/v1/mailbak/setup/finish", ({ world, user, query, body }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  if (body.password === "wrong") return fail(401, SIGN_IN_REFUSED, "sign_in_refused");
  const info = addressInfo(body.address);
  const domain = info.ok ? info.domain : (String(body.address || "").split("@")[1] || "").toLowerCase();
  const provider = String(body.provider || (info.ok ? info.provider : "fastmail"));
  if (body.address) mb.address = String(body.address);
  mb.provider = provider;
  mb.provider_name = providerName(provider, domain);
  mb.signin = String(body.signin || (info.ok ? info.signin : "app_password"));
  mb.host = String(body.host || (info.ok ? info.server.host : mb.host));
  mb.port = intOf(body.port, info.ok ? info.server.port : mb.port);
  mb.security = String(body.security || (info.ok ? info.server.security : mb.security));
  if (Array.isArray(body.folders)) {
    const selected = new Set(body.folders.map(String));
    for (const folder of mb.folders) folder.selected = selected.has(folder.name);
  }
  mb.schedule = String(body.schedule || "1h");
  if (typeof body.index_search === "boolean") mb.index_search = body.index_search;
  if (typeof body.index_ocr === "boolean") mb.index_ocr = body.index_ocr;
  if (typeof body.index_photos === "boolean") mb.index_photos = body.index_photos;
  mb.state = "ready";
  mb.paused = false;
  mb.credential = true;
  mb.problem = null;
  mb.setup_progress = null;
  mb.last_sync_at = nowS();
  mb.sync_until = Date.now() + 6000;
  return { ok: true };
});

put("/api/v1/mailbak/setup/credentials", ({ world, user, query, body }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  if (body.password === "wrong") return fail(401, SIGN_IN_REFUSED, "sign_in_refused");
  mb.credential = true;
  mb.problem = null;
  if (mb.state === "reconnect") mb.state = "ready";
  if (mb.state === "paused") mb.state = "ready";
  mb.paused = false;
  return { ok: true };
});

get("/api/v1/mailbak/settings", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  const mb = mbOf(world);
  return {
    folders: mb.folders.filter((folder) => folder.selected).map((folder) => folder.name),
    schedule: mb.schedule,
    paused: mb.paused || mb.state === "paused",
    index_search: mb.index_search,
    index_ocr: mb.index_ocr,
    index_photos: mb.index_photos,
  };
});

put("/api/v1/mailbak/settings", ({ world, user, query, body }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  if (Array.isArray(body.folders)) {
    const selected = new Set(body.folders.map(String));
    for (const folder of mb.folders) folder.selected = selected.has(folder.name);
  }
  if (body.schedule) mb.schedule = String(body.schedule);
  if (typeof body.paused === "boolean") {
    if (body.paused) {
      mb.paused = true;
      if (mb.state === "ready" || mb.state === "paused") mb.state = "paused";
    } else if (mb.credential) {
      mb.paused = false;
      if (mb.state === "paused") mb.state = "ready";
    } else {
      // Resuming needs the password again; Settings offers the sign-in action.
      mb.paused = true;
      mb.state = "reconnect";
    }
  }
  if (typeof body.index_search === "boolean") mb.index_search = body.index_search;
  if (typeof body.index_ocr === "boolean") mb.index_ocr = body.index_ocr;
  if (typeof body.index_photos === "boolean") mb.index_photos = body.index_photos;
  return { ok: true };
});

get("/api/v1/mailbak/folders", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  return mbOf(world).folders.map((folder) => ({
    name: folder.name, role: folder.role, selected: folder.selected, count: folder.count, unread: folder.unread,
  }));
});

post("/api/v1/mailbak/sync", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  requireReady(mb);
  requireCredential(mb);
  if (!mb.credential) return fail(409, NEEDS_RECONNECT, "needs_reconnect");
  if (running(mb)) return fail(409, BUSY, "busy");
  mb.paused = false;
  if (mb.state === "paused") mb.state = "ready";
  mb.sync_until = Date.now() + 4000;
  return json({}, 202);
});

post("/api/v1/mailbak/stop", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  requireReady(mb);
  mb.credential = false;
  mb.paused = true;
  mb.state = "paused";
  mb.sync_until = 0;
  return { ok: true };
});

// ── Mail ───────────────────────────────────────────────────────────────────
get("/api/v1/mailbak/conversations", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  const mb = mbOf(world);
  requireReady(mb);
  const pending = pendingIds(mb);
  const folder = String(query.folder || "");
  const from = String(query.from || "").toLowerCase();
  const words = String(query.q || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const year = intOf(query.year, 0);
  const flat = String(query.flat || "") === "1" || query.flat === true;

  let rows = mb.messages.filter((m) => !m.left_folder_at);
  if (folder) rows = rows.filter((m) => m.folder === folder);
  if (from) rows = rows.filter((m) => m.from_addr.toLowerCase().includes(from) || m.from_name.toLowerCase().includes(from));
  if (year) rows = rows.filter((m) => yearOf(m.date) === year);
  if (words.length) {
    rows = rows.filter((m) => {
      const hay = `${m.subject} ${m.snippet} ${m.text} ${m.from_name} ${m.from_addr}`.toLowerCase();
      return words.every((word) => hay.includes(word));
    });
  }

  const itemOf = (list) => {
    const newest = list[0];
    return {
      id: newest.id,
      thread: newest.thread,
      subject: newest.subject,
      snippet: newest.snippet,
      people: participants(mb, list),
      count: list.length,
      date: newest.date,
      unread: list.some((m) => !m.seen),
      has_attachments: list.some((m) => m.has_attachments),
      folder: newest.folder,
      pending_delete: list.some((m) => pending.has(m.id)),
    };
  };

  let items;
  if (flat) {
    items = rows.map((m) => itemOf([m])).sort((a, b) => b.date - a.date);
  } else {
    // A conversation is the thread, wherever its messages sit: the store
    // groups by thread_key alone, so a message moved to another folder stays
    // in the same conversation.
    const groups = new Map();
    for (const m of rows) {
      const held = groups.get(m.thread);
      if (held) held.push(m);
      else groups.set(m.thread, [m]);
    }
    items = [...groups.values()].map((held) => held.sort((a, b) => b.date - a.date)).map(itemOf);
    items.sort((a, b) => b.date - a.date);
  }
  const page = pageOf(items, query, 50);
  return { total: page.total, items: page.items };
});

get("/api/v1/mailbak/message", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  const mb = mbOf(world);
  requireReady(mb);
  const m = mb.messages.find((x) => x.id === intOf(query.id, -1));
  if (!m) return fail(404, "That message is not in this backup.");
  const pending = pendingIds(mb);
  const thread = mb.messages
    .filter((x) => x.thread === m.thread && !x.left_folder_at)
    .sort((a, b) => b.date - a.date);
  return {
    id: m.id,
    subject: m.subject,
    from: { name: m.from_name, addr: m.from_addr },
    to: m.to,
    cc: m.cc,
    date: m.date,
    folder: m.folder,
    text: m.text,
    html: m.html || null,
    attachments: mb.attachments.filter((a) => a.message_id === m.id)
      .map((a) => ({ id: a.id, name: a.name, mime: a.mime, size: a.size, inline: a.inline })),
    left_folder: m.left_folder_at ? { folder: m.folder, at: m.left_folder_at } : null,
    pending_delete: pending.has(m.id),
    thread_ids: thread.map((x) => x.id),
    thread: thread.map((x) => ({
      id: x.id,
      subject: x.subject,
      from: { name: x.from_name, addr: x.from_addr },
      date: x.date,
      folder: x.folder,
    })),
  };
});

get("/api/v1/mailbak/message/raw", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  const mb = mbOf(world);
  requireReady(mb);
  const m = mb.messages.find((x) => x.id === intOf(query.id, -1));
  if (!m) return fail(404, "That message is not in this backup.");
  const eml = emlOf(m);
  return raw(eml.bytes, "message/rfc822", 200, {
    "Content-Disposition": `attachment; filename="${eml.name}"`,
  });
});

get("/api/v1/mailbak/attachment", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  const mb = mbOf(world);
  requireReady(mb);
  const a = mb.attachments.find((x) => x.id === intOf(query.id, -1));
  if (!a) return fail(404, "That attachment is not in this backup.");
  return raw(attachmentBytes(a), a.mime, 200, {
    "Content-Disposition": `attachment; filename="${safeName(a.name)}"`,
  });
});

get("/api/v1/mailbak/attachment/thumb", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  const mb = mbOf(world);
  requireReady(mb);
  const a = mb.attachments.find((x) => x.id === intOf(query.id, -1));
  if (!a || !a.has_thumb) return fail(404, "There is no preview for this file.");
  return raw(TINY_PNG, "image/png");
});

post("/api/v1/mailbak/attachment/save", ({ world, user, query, body }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  requireReady(mb);
  const a = mb.attachments.find((x) => x.id === intOf(body.id, -1));
  if (!a) return fail(404, "That attachment is not in this backup.");
  const driveId = String(body.dest_drive_id || "d1");
  const dir = clean(String(body.dest_dir || ""));
  if (!hasCap(world, user, driveId, dir, CAP_UPLOAD)) return fail(403, "You don't have permission to save here.");
  const fs = fsOf(world, driveId);
  const name = uniqueName(fs, dir, a.name);
  const saved = join(dir, name);
  addFile(world, driveId, saved, {
    size: a.size,
    ...(a.mime.startsWith("image/") ? { sample: "png" } : a.mime === "application/pdf" ? { sample: "pdf" } : {}),
  });
  return { saved_path: saved };
});

// ── People ─────────────────────────────────────────────────────────────────
get("/api/v1/mailbak/people", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  const mb = mbOf(world);
  requireReady(mb);
  const q = String(query.q || "").trim().toLowerCase();
  let rows = mb.people.map(personJson);
  if (q) rows = rows.filter((p) => p.name.toLowerCase().includes(q) || p.addrs.some((addr) => addr.toLowerCase().includes(q)));
  const sort = String(query.sort || "count");
  rows.sort((a, b) => {
    if (sort === "name") return a.name.localeCompare(b.name);
    if (sort === "recent") return b.last - a.last;
    return b.count - a.count;
  });
  return rows;
});

get("/api/v1/mailbak/people/detail", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  const mb = mbOf(world);
  requireReady(mb);
  const person = findPerson(mb, String(query.key || ""));
  if (!person) return fail(404, "That person is not in this backup.");
  return personDetail(mb, person);
});

post("/api/v1/mailbak/people/merge", ({ world, user, query, body }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  const keys = Array.isArray(body.keys) ? body.keys.map(String) : [];
  if (keys.length < 2) return fail(400, "Pick at least two people to merge.");
  const first = findPerson(mb, keys[0]);
  if (!first) return fail(404, "That person is not in this backup.");
  if (!mb.people.includes(first)) mb.people.push(first);
  const target = first;
  for (const key of keys.slice(1)) {
    const other = findPerson(mb, key);
    if (!other || other.key === target.key) continue;
    target.addrs = [...new Set([...target.addrs, ...other.addrs])];
    target.count += other.count;
    target.attachments += other.attachments;
    target.first = Math.min(target.first, other.first);
    target.last = Math.max(target.last, other.last);
    target.per_year = target.per_year.map((n, index) => n + (other.per_year[index] || 0));
    target.often_with = [...new Set([...target.often_with, ...other.often_with])].filter((k) => k !== target.key);
    mb.people = mb.people.filter((p) => p.key !== other.key);
  }
  mb.merges.push(keys);
  return { ok: true };
});

// ── Views ──────────────────────────────────────────────────────────────────
get("/api/v1/mailbak/attachments", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  const mb = mbOf(world);
  requireReady(mb);
  const kind = String(query.kind || "all");
  const from = String(query.from || "").toLowerCase();
  const year = intOf(query.year, 0);
  const byId = new Map(mb.messages.map((m) => [m.id, m]));
  let rows = mb.attachments.filter((a) => !a.inline).map((a) => {
    const message = byId.get(a.message_id);
    return {
      id: a.id, name: a.name, mime: a.mime, size: a.size, message_id: a.message_id,
      from_name: message ? message.from_name : "",
      date: message ? message.date : 0,
      has_thumb: a.has_thumb,
    };
  });
  if (kind !== "all") rows = rows.filter((a) => kindOf(a.mime) === kind);
  if (from) {
    rows = rows.filter((a) => {
      const message = byId.get(a.message_id);
      return message && (message.from_addr.toLowerCase().includes(from) || message.from_name.toLowerCase().includes(from));
    });
  }
  if (year) rows = rows.filter((a) => yearOf(a.date) === year);
  const sort = String(query.sort || "newest");
  rows.sort((a, b) => (sort === "oldest" ? a.date - b.date : sort === "size" ? b.size - a.size : b.date - a.date));
  const page = pageOf(rows, query, 60);
  return { total: page.total, items: page.items };
});

get("/api/v1/mailbak/subscriptions", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  const mb = mbOf(world);
  requireReady(mb);
  const rows = mb.subscriptions.map((sub) => ({
    key: sub.key, name: sub.name, addr: sub.addr, count: sub.count, bytes: sub.bytes,
    last: sub.last || nowS() - (sub.ago || HOUR),
    unsubscribe_url: sub.unsubscribe_url,
    pending_delete:
      mb.staged_senders.includes(sub.key) || mb.staged_senders.includes(sub.addr),
  }));
  const sort = String(query.sort || "space");
  rows.sort((a, b) => {
    if (sort === "count") return b.count - a.count;
    if (sort === "recent") return b.last - a.last;
    return b.bytes - a.bytes;
  });
  return rows;
});

get("/api/v1/mailbak/events", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  const mb = mbOf(world);
  requireReady(mb);
  const from = intOf(query.from, 0);
  const to = intOf(query.to, 0);
  return mb.events
    .filter((event) => event.starts >= from && (!to || event.starts < to))
    .sort((a, b) => a.starts - b.starts);
});

get("/api/v1/mailbak/storage", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  const mb = mbOf(world);
  requireReady(mb);
  const staged = stagedSummary(mb);
  const by = String(query.by || "sender");
  let rows;
  if (by === "year") {
    rows = mb.year_rows.map((row) => ({ ...row, pending_delete: false }));
  } else if (by === "folder") {
    rows = mb.folder_rows.map((row) => ({ ...row, pending_delete: false }));
  } else if (by === "largest") {
    rows = mb.messages.slice().sort((a, b) => b.size - a.size).slice(0, 8).map((m) => ({
      key: String(m.id), label: m.subject, count: 1, bytes: m.size, pending_delete: staged.ids.has(m.id),
    }));
  } else {
    rows = mb.sender_rows.map((row) => ({ ...row, pending_delete: mb.staged_senders.includes(row.key) }));
  }
  return {
    file_bytes: mb.file_bytes,
    reclaimable_bytes: mb.reclaimable_bytes,
    messages: Math.max(0, 48212 - mb.removed),
    attachments: Math.max(0, 9730 - mb.removed_attachments),
    rows,
  };
});

get("/api/v1/mailbak/left", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  const mb = mbOf(world);
  requireReady(mb);
  const pending = pendingIds(mb);
  const folder = String(query.folder || "");
  const year = intOf(query.year, 0);
  let rows = mb.messages.filter((m) => m.left_folder_at).sort((a, b) => b.left_folder_at - a.left_folder_at);
  if (folder) rows = rows.filter((m) => m.folder === folder);
  if (year) rows = rows.filter((m) => yearOf(m.left_folder_at) === year);
  const page = pageOf(rows, query, 50);
  return {
    total: page.total,
    items: page.items.map((m) => ({
      id: m.id, from_name: m.from_name, from_addr: m.from_addr, subject: m.subject,
      folder: m.folder, left_at: m.left_folder_at, pending_delete: pending.has(m.id),
    })),
  };
});

// ── Staged deletes ─────────────────────────────────────────────────────────
get("/api/v1/mailbak/deletes", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_VIEW);
  const staged = stagedSummary(mbOf(world));
  return { message_ids: [...staged.ids], count: staged.count, bytes: staged.bytes };
});

post("/api/v1/mailbak/deletes", ({ world, user, query, body }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  requireReady(mb);
  const before = stagedSummary(mb).count;
  if (Array.isArray(body.message_ids)) {
    for (const rawId of body.message_ids) {
      const id = intOf(rawId, -1);
      if (mb.messages.some((m) => m.id === id) && !mb.staged.includes(id)) mb.staged.push(id);
    }
  } else if (body.sender) {
    const addr = String(body.sender);
    if (!mb.staged_senders.includes(addr)) mb.staged_senders.push(addr);
  } else if (body.left) {
    mb.staged_left = true;
  }
  const after = stagedSummary(mb);
  return { added: after.count - before, count: after.count, bytes: after.bytes };
});

post("/api/v1/mailbak/deletes/remove", ({ world, user, query, body }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  requireReady(mb);
  if (Array.isArray(body.message_ids)) {
    const ids = new Set(body.message_ids.map((value) => intOf(value, -1)));
    mb.staged = mb.staged.filter((id) => !ids.has(id));
  } else if (body.sender) {
    mb.staged_senders = mb.staged_senders.filter((addr) => addr !== String(body.sender));
  } else if (body.left) {
    mb.staged_left = false;
  }
  const after = stagedSummary(mb);
  return { count: after.count, bytes: after.bytes };
});

post("/api/v1/mailbak/deletes/commit", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  requireReady(mb);
  // A sync holds the file: Save answers busy rather than wait behind it.
  if (running(mb)) return fail(409, BUSY, "busy");
  const staged = stagedSummary(mb);
  const senders = new Set(mb.staged_senders);
  const removedAttachments = mb.attachments.filter((a) => staged.ids.has(a.message_id)).length;
  mb.messages = mb.messages.filter((m) => !staged.ids.has(m.id));
  mb.attachments = mb.attachments.filter((a) => !staged.ids.has(a.message_id));
  mb.events = mb.events.filter((event) => !staged.ids.has(event.message_id));
  mb.subscriptions = mb.subscriptions.filter((sub) => !senders.has(sub.addr));
  mb.staged = [];
  mb.staged_senders = [];
  mb.staged_left = false;
  mb.removed += staged.count;
  mb.removed_attachments += removedAttachments;
  mb.file_bytes = Math.max(0, mb.file_bytes - staged.bytes);
  mb.tombstones.push(...staged.ids);
  return { removed: staged.count, freed_bytes: staged.bytes };
});

post("/api/v1/mailbak/compact", ({ world, user, query }) => {
  fileGate(world, user, query, CAP_EDIT);
  const mb = mbOf(world);
  requireReady(mb);
  // A vacuum must never run beside a sync that is still writing.
  if (running(mb)) return fail(409, BUSY, "busy");
  const freed = mb.reclaimable_bytes;
  mb.reclaimable_bytes = 0;
  mb.file_bytes = Math.max(0, mb.file_bytes - freed);
  return { freed_bytes: freed };
});

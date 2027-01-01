// How the contract test calls each fake route. Keys are the fake's own patterns ("GET /api/v1/drives/:id/summary").
// `url(world)` builds the request from what a world holds (look things up by property, never by position,
// so seed changes don't break it) and returns null when this world has nothing suitable.
// `{ skip }` marks answers that are file bytes in lunad, so there is no JSON shape to compare.
import { fsOf } from "../fake/handlers/files.js";
import { PASSWORD } from "../fake/handlers/crypt.js";

/**
 * @typedef {{
 *   url: (world: any) => string | null,
 *   body?: (world: any) => object,
 *   prepare?: (world: any) => void,
 * } | { skip: string }} Case
 */

const q = encodeURIComponent;

/** A drive that is plugged in and readable (a closed encrypted row is disconnected and never matches). */
const driveId = (w) => (w.drives || []).find((d) => d?.id && d.mounted !== false && d.state !== "missing" && d.state !== "ejected" && w.summaries?.[d.id]?.mounted !== false)?.id ?? null;
const backupOnDrive = (w) => (w.backups || []).find((b) => b?.id && b.target_drive && (!b.private_owner || b.private_owner === (w.sessionUserId || "u1"))) ?? null;
const shareLinks = (w) => (w.sharing?.subjects || []).flatMap((s) => s.links || []);
/** A link anyone can open: not turned off, no password, not expired. */
const openLink = (w) => shareLinks(w).find((l) => l?.token && !l.disabled && !l.password && !l.expires_at) ?? null;
/** A detected (not yet added) drive, by device name. */
const detectedName = (w) => (w.detected || []).find((d) => d?.name)?.name ?? null;
/** An open encrypted drive (for lock and password), and a locked physical LUKS stick on world.detected. */
const encryptedDrive = (w) => (w.drives || []).find((d) => d?.encrypted && d.state !== "missing" && d.mounted !== false) ?? null;
const encryptedDetected = (w) => (w.detected || []).find((d) => d?.name && (d.locked || d.encrypted || String(d.fs_type ?? "").toLowerCase() === "crypto_luks")) ?? null;
const passwordOf = (d) => d?.password ?? PASSWORD;
/**
 * The contract harness itself starts an erase on the first detected device for the
 * drive-format cases; clear it so a later crypt case on that same stick sees an idle device.
 */
const idleDevice = (w, device) => {
  if (!device || !w.formatRuns) return;
  for (const [id, run] of Object.entries(w.formatRuns)) if (run.device === device) delete w.formatRuns[id];
};

/** @param {(w: any, id: string) => string} build */
const onDrive = (build) => ({ url: (w) => { const d = driveId(w); return d ? build(w, d) : null; } });
/** @param {string} path */
const plain = (path) => ({ url: () => path });

/** The email backup file the demo drive holds. */
const MAILBAK = "Fastmail.lunamailbak";
/** A mailbak route with its two required query parameters; `extra` starts with "&". */
const mailbak = (route, extra = "") => ({
  url: () => `/api/v1/mailbak/${route}?drive_id=d1&path=${q(MAILBAK)}${extra}`,
});

/** @type {Record<string, Case>} */
export const CASES = {
  // Sign-in and setup
  "GET /api/v1/auth/me": plain("/api/v1/auth/me"),
  "GET /api/v1/auth/status": plain("/api/v1/auth/status"),
  "GET /api/v1/auth/bootstrap": plain("/api/v1/auth/bootstrap"),
  "GET /api/v1/setup": plain("/api/v1/setup"),
  "GET /api/v1/setup/preflight": plain("/api/v1/setup/preflight"),
  "GET /api/v1/users": plain("/api/v1/users"),
  "GET /api/v1/users/directory": plain("/api/v1/users/directory"),
  "GET /api/v1/users/:id/private-count": { url: (w) => { const u = (w.users || []).find((x) => x?.id); return u ? `/api/v1/users/${q(u.id)}/private-count` : null; } },
  "GET /api/v1/users/invites": plain("/api/v1/users/invites"),
  "GET /api/v1/invites/:token": { url: (w) => { const t = (w.invites || []).find((x) => x?.token)?.token; return t ? `/api/v1/invites/${q(t)}` : null; } },

  // Drives
  "GET /api/v1/drives": plain("/api/v1/drives"),
  "GET /api/v1/drives/detected": plain("/api/v1/drives/detected"),
  "GET /api/v1/drives/:id/summary": onDrive((w, d) => `/api/v1/drives/${q(d)}/summary`),
  "GET /api/v1/drives/:id/encryption": onDrive((w, d) => `/api/v1/drives/${q(d)}/encryption`),
  "GET /api/v1/drives/:id/health": onDrive((w, d) => `/api/v1/drives/${q(d)}/health`),
  "GET /api/v1/drives/:name/peek": { url: (w) => { const dev = detectedName(w); return dev ? `/api/v1/drives/${q(dev)}/peek` : null; } },
  // The app sends POST (FilesPage.jsx); lunad only has POST. The GET case checks the method.
  "GET /api/v1/drives/:name/inspect": { url: (w) => { const dev = detectedName(w); return dev ? `/api/v1/drives/${q(dev)}/inspect` : null; } },
  "POST /api/v1/drives/:name/inspect": { url: (w) => { const dev = detectedName(w); return dev ? `/api/v1/drives/${q(dev)}/inspect` : null; }, body: () => ({}) },

  // Encrypted-drive actions (drive_crypt.rs). Unlocking is physical, by device name;
  // locking and password changes stay on the registered drive's id.
  "POST /api/v1/drives/:name/unlock": {
    prepare: (w) => { const d = encryptedDetected(w); if (d) idleDevice(w, d.name); },
    url: (w) => { const d = encryptedDetected(w); return d ? `/api/v1/drives/${q(d.name)}/unlock` : null; },
    body: (w) => ({ password: passwordOf(encryptedDetected(w)) }),
  },
  "POST /api/v1/drives/:id/lock": {
    prepare: (w) => { const d = encryptedDrive(w); if (d) idleDevice(w, d.device); },
    url: (w) => { const d = encryptedDrive(w); return d ? `/api/v1/drives/${q(d.id)}/lock` : null; },
    body: () => ({}),
  },
  "POST /api/v1/drives/:id/password": {
    prepare: (w) => { const d = encryptedDrive(w); if (d) idleDevice(w, d.device); },
    url: (w) => { const d = encryptedDrive(w); return d ? `/api/v1/drives/${q(d.id)}/password` : null; },
    body: (w) => ({ current_password: passwordOf(encryptedDrive(w)), new_password: "brand-new-pass-2" }),
  },
  "POST /api/v1/drives/:name/unlock-and-add": {
    prepare: (w) => { const d = encryptedDetected(w); if (d) idleDevice(w, d.name); },
    url: (w) => { const d = encryptedDetected(w); return d ? `/api/v1/drives/${q(d.name)}/unlock-and-add` : null; },
    body: (w) => ({ password: passwordOf(encryptedDetected(w)) }),
  },

  // Erasing a drive. A run exists only in worlds a scenario seeded with one.
  "GET /api/v1/drive-format/:id": { url: (w) => { const id = Object.keys(w.formatRuns || {})[0]; return id ? `/api/v1/drive-format/${q(id)}` : null; } },
  "POST /api/v1/drive-format/preview": { url: (w) => { const dev = detectedName(w) ?? (w.drives || []).find((d) => d?.device)?.device; return dev ? "/api/v1/drive-format/preview" : null; }, body: (w) => ({ device: detectedName(w) ?? (w.drives || []).find((d) => d?.device)?.device }) },
  "POST /api/v1/drive-format/start": {
    prepare: (w) => {
      const dev = detectedName(w) ?? (w.drives || []).find((d) => d?.device)?.device;
      if (!dev) return;
      (w.formatPreviews ??= {});
      if (!Object.values(w.formatPreviews).some((p) => p.device === dev)) {
        const id = "fp-contract";
        const now = Math.floor(Date.now() / 1000);
        w.formatPreviews[id] = { id, device: dev, issuedAt: now, readyAt: now, expiresAt: now + 900, empty: true, registeredDrive: (w.drives || []).find((d) => d.device === dev)?.id ?? null };
      }
    },
    url: (w) => (Object.keys(w.formatPreviews || {}).length ? "/api/v1/drive-format/start" : null),
    body: (w) => ({ preview_id: Object.keys(w.formatPreviews || {})[0], label: "Contract drive" }),
  },

  // System
  "GET /health": plain("/health"),
  "GET /api/v1/health": plain("/api/v1/health"),
  "GET /api/v1/system/health/check": plain("/api/v1/system/health/check"),
  "GET /api/v1/system/storage": plain("/api/v1/system/storage"),
  "POST /api/v1/system/storage/cleanup": {
    url: () => "/api/v1/system/storage/cleanup",
    body: () => ({}),
  },
  "GET /api/v1/system/updates": plain("/api/v1/system/updates"),
  "PUT /api/v1/system/updates/automatic": {
    url: () => "/api/v1/system/updates/automatic",
    body: () => ({ enabled: true }),
  },
  "POST /api/v1/system/updates/delay": {
    url: () => "/api/v1/system/updates/delay",
    body: () => ({}),
    prepare: (w) => {
      w.updates = {
        ...w.updates, update_available: true, latest_version: "1.5.0", reboot_required: true, automatic: true,
        schedule: {
          status: "scheduled", scheduled_for: 1_800_000_000, window_start: 1_800_000_000,
          window_end: 1_800_010_800, scheduled_label: "Wed 30 Dec at 02:00", short_label: "Wed 02:00",
          window_label: "02:00 to 05:00", window_end_label: "05:00", missed_windows: 0, error: null,
        },
      };
    },
  },
  "POST /api/v1/system/updates/skip": {
    url: () => "/api/v1/system/updates/skip",
    body: () => ({}),
    prepare: (w) => {
      w.updates = {
        ...w.updates, update_available: true, latest_version: "1.5.0", reboot_required: true, automatic: true,
        schedule: {
          status: "failed", scheduled_for: 1_800_000_000, window_start: 1_800_000_000,
          window_end: 1_800_010_800, scheduled_label: "Wed 30 Dec at 02:00", short_label: "Wed 02:00",
          window_label: "02:00 to 05:00", window_end_label: "05:00", missed_windows: 0,
          error: "Luna couldn't download from the update server.",
        },
      };
    },
  },
  "GET /api/v1/system/updates/source": plain("/api/v1/system/updates/source"),
  "GET /api/v1/network/status": plain("/api/v1/network/status"),
  "GET /api/v1/network/addresses": plain("/api/v1/network/addresses"),
  "GET /api/v1/connect/status": plain("/api/v1/connect/status"),
  "GET /api/v1/me/recents": plain("/api/v1/me/recents"),
  "GET /api/v1/me/notices": plain("/api/v1/me/notices"),
  "POST /api/v1/me/notices/:id/dismiss": {
    // Needs a notice in the world; seed one on the drive the world has.
    prepare: (w) => {
      const d = driveId(w);
      if (!d) return;
      w.notices ??= [];
      if (!w.notices.some((n) => n.id === "notice-contract")) {
        w.notices.push({
          id: "notice-contract",
          kind: "drive-health",
          drive_id: d,
          data: {},
          created_at: 1,
        });
      }
    },
    url: (w) => {
      const id = (w.notices || [])[0]?.id;
      return id ? `/api/v1/me/notices/${q(id)}/dismiss` : null;
    },
    body: () => ({}),
  },

  // Files
  "GET /api/v1/drives/:id/files": onDrive((w, d) => `/api/v1/drives/${q(d)}/files?path=`),
  "GET /api/v1/drives/:id/files/stat": onDrive((w, d) => `/api/v1/drives/${q(d)}/files/stat?path=`),
  // Only folders can be asked; the base world's drive has Photos.
  "GET /api/v1/drives/:id/files/photos-excluded": onDrive((w, d) => (fsOf(w, d).nodes.Photos?.kind === "dir" ? `/api/v1/drives/${q(d)}/files/photos-excluded?path=Photos` : null)),
  "GET /api/v1/drives/:id/files/resolve": {
    // Needs a remembered move; the fake only has one after something was renamed.
    prepare: (w) => { const d = driveId(w); if (d) { (w.moves ??= []).push({ drive_id: d, old_path: "old-name.txt", new_drive: d, new_path: "Documents" }); } },
    url: (w) => { const d = driveId(w); return d ? `/api/v1/drives/${q(d)}/files/resolve?path=${q("old-name.txt")}` : null; },
  },
  "GET /api/v1/drives/:id/files/content": { skip: "file bytes, not JSON" },
  "GET /api/v1/search": plain("/api/v1/search?q=notes"),
  "GET /api/v1/search/folder": { skip: "New scoped folder search; the contract fixture is rewritten by a full luna run." },

  // Jobs
  "GET /api/v1/jobs": plain("/api/v1/jobs"),
  "GET /api/v1/jobs/:id": {
    // Needs a job in the world; real jobs only exist after something was copied.
    prepare: (w) => {
      w.jobs ??= [];
      if (!w.jobs.some((x) => x?.id)) {
        w.jobs.push({ id: "j1", kind: "copy", state: "done", user_id: w.sessionUserId || "u1", from_drive: "d1", from_path: "Documents", to_drive: "d1", to_path: "Archive", progress: 1, total: 1, error: "" });
      }
    },
    url: (w) => { const j = (w.jobs || []).find((x) => x?.id); return j ? `/api/v1/jobs/${q(j.id)}` : null; },
  },

  // Backups
  "GET /api/v1/backups": plain("/api/v1/backups"),
  "GET /api/v1/backups/covered": onDrive((w, d) => `/api/v1/backups/covered?drive=${q(d)}&path=${q("Documents")}`),
  "GET /api/v1/drives/:id/backups": { url: (w) => { const b = backupOnDrive(w); return b ? `/api/v1/drives/${q(b.target_drive)}/backups` : null; } },
  "GET /api/v1/drives/:id/backups/:bid/list": {
    // The backup's target drive must be connected and the source folder must exist.
    prepare: (w) => {
      const b = backupOnDrive(w);
      if (!b) return;
      let d = (w.drives || []).find((x) => x?.id === b.target_drive);
      if (!d) { d = { id: b.target_drive, label: "Backup drive", state: "as_is", device: `sd-${b.target_drive}`, fs_type: "ext4", mounted: true }; w.drives.push(d); }
      d.state = "as_is";
      d.mounted = true;
      w.summaries[b.target_drive] = { id: b.target_drive, total_bytes: null, free_bytes: null, used_bytes: null, shortcuts: [], ...(w.summaries[b.target_drive] || {}), mounted: true };
      if (b.source_path) fsOf(w, b.source_drive).nodes[b.source_path] ??= { kind: "dir" };
    },
    url: (w) => { const b = backupOnDrive(w); return b ? `/api/v1/drives/${q(b.target_drive)}/backups/${q(b.id)}/list?path=` : null; },
  },
  "GET /api/v1/drives/:id/backups/:bid/versions": { url: (w) => { const b = backupOnDrive(w); return b ? `/api/v1/drives/${q(b.target_drive)}/backups/${q(b.id)}/versions?path=${q("notes.txt")}` : null; } },
  "GET /api/v1/drives/:id/backups/:bid/download": { skip: "file bytes, not JSON" },
  "GET /api/v1/offsite/backups": plain("/api/v1/offsite/backups"),
  "GET /api/v1/offsite/phrase": plain("/api/v1/offsite/phrase"),
  "GET /api/v1/offsite/phrase/scopes": plain("/api/v1/offsite/phrase/scopes"),

  // Private folders
  "GET /api/v1/private-backups/summary": plain("/api/v1/private-backups/summary"),
  "GET /api/v1/private-backups/mine": plain("/api/v1/private-backups/mine"),
  "GET /api/v1/private-backups/item": onDrive((w, d) => `/api/v1/private-backups/item?drive=${q(d)}&path=${q("Documents")}`),
  "GET /api/v1/private/orphans": plain("/api/v1/private/orphans"),
  "GET /api/v1/private/ownerless": plain("/api/v1/private/ownerless"),

  // Devices
  "GET /api/v1/device-tokens": plain("/api/v1/device-tokens"),
  "GET /api/v1/device-tokens/:id/usage": { url: (w) => { const t = (w.tokens || []).find((x) => x?.id); return t ? `/api/v1/device-tokens/${q(t.id)}/usage` : null; } },

  // Sharing and forms
  "GET /api/v1/access/subject": onDrive((w, d) => `/api/v1/access/subject?kind=path&drive_id=${q(d)}&path=${q("Documents")}`),
  "GET /api/v1/access/mine": plain("/api/v1/access/mine"),
  "GET /api/v1/access/search": { skip: "New scoped shared search; the contract fixture is rewritten by a full luna run." },
  "GET /api/v1/me/access": plain("/api/v1/me/access"),
  "GET /api/v1/forms/responses": onDrive((w, d) => `/api/v1/forms/responses?drive_id=${q(d)}&path=${q("Documents/form.lform")}`),
  "GET /api/v1/forms/summary": { skip: "New route; the contract fixture is rewritten by a full luna run." },
  "GET /api/v1/forms/export": { skip: "CSV or XLSX file bytes, not JSON" },
  "POST /api/v1/forms/responses/delete": {
    url: (w) => { const d = driveId(w); return d ? "/api/v1/forms/responses/delete" : null; },
    body: (w) => ({ drive_id: driveId(w), path: "Documents/form.lform", ids: [] }),
  },
  "GET /api/v1/forms/usage": { skip: "New route; the contract fixture is rewritten by a full luna run." },
  "GET /api/v1/forms/payment-key": { skip: "New route; the contract fixture is rewritten by a full luna run." },
  "GET /api/v1/forms/file": { skip: "file bytes in lunad, not JSON" },
  "GET /s/:token": { url: (w) => { const l = openLink(w); return l ? `/s/${q(l.token)}` : null; } },
  "GET /s/:token/items": { url: (w) => { const l = openLink(w); return l ? `/s/${q(l.token)}/items` : null; } },
  "GET /s/:token/list": { url: (w) => { const l = openLink(w); return l ? `/s/${q(l.token)}/list` : null; } },
  "GET /s/:token/stat": { url: (w) => { const l = openLink(w); return l ? `/s/${q(l.token)}/stat` : null; } },
  "GET /s/:token/respond": {
    // Needs a link with answers on file; real answers only exist after someone responded.
    prepare: (w) => {
      const l = shareLinks(w).find((x) => x?.token && !x.password);
      if (l) (l.responses ??= []).push({ id: "r1", at: 0, answers: { q_1: "Yes" }, edit_token: "edit-1" });
    },
    url: (w) => {
      const l = shareLinks(w).find((x) => x?.token && !x.password && x.responses?.some((r) => r.edit_token));
      return l ? `/s/${q(l.token)}/respond?edit_token=${q(l.responses.find((r) => r.edit_token).edit_token)}` : null;
    },
  },
  "GET /s/:token/form-image": { skip: "image bytes, not JSON" },
  "GET /s/:token/file": { skip: "file bytes, not JSON" },

  // Email backup. The three byte routes are skipped; everything else is a new route
  // recorded in known-gaps.js until a full luna run writes the fixture.
  "GET /api/v1/mailbak/status": mailbak("status"),
  "GET /api/v1/mailbak/setup/progress": mailbak("setup/progress"),
  "PUT /api/v1/mailbak/setup/progress": {
    ...mailbak("setup/progress"),
    body: () => ({
      current_step: "signin",
      step_data: { address: "maria@chenfamily.example", provider: "fastmail", signin: "app_password" },
    }),
  },
  "POST /api/v1/mailbak/setup/check-address": {
    ...mailbak("setup/check-address"),
    body: () => ({ address: "maria@chenfamily.example" }),
  },
  "POST /api/v1/mailbak/setup/test": {
    ...mailbak("setup/test"),
    body: () => ({ address: "maria@chenfamily.example", signin: "app_password", password: "secret" }),
  },
  "POST /api/v1/mailbak/setup/microsoft/start": { ...mailbak("setup/microsoft/start"), body: () => ({}) },
  "POST /api/v1/mailbak/setup/microsoft/poll": { ...mailbak("setup/microsoft/poll"), body: () => ({}) },
  "PUT /api/v1/mailbak/setup/finish": {
    ...mailbak("setup/finish"),
    body: () => ({
      address: "maria@chenfamily.example", provider: "fastmail", signin: "app_password", password: "secret",
      folders: ["Inbox", "Sent"], schedule: "1h", index_search: true, index_ocr: true, index_photos: true,
    }),
  },
  "PUT /api/v1/mailbak/setup/credentials": { ...mailbak("setup/credentials"), body: () => ({ password: "secret" }) },
  "GET /api/v1/mailbak/settings": mailbak("settings"),
  "PUT /api/v1/mailbak/settings": {
    ...mailbak("settings"),
    body: () => ({ folders: ["Inbox", "Sent"], schedule: "1h", paused: false, index_search: true, index_ocr: true, index_photos: true }),
  },
  "GET /api/v1/mailbak/folders": mailbak("folders"),
  "POST /api/v1/mailbak/sync": { ...mailbak("sync"), body: () => ({}) },
  "POST /api/v1/mailbak/stop": { ...mailbak("stop"), body: () => ({}) },
  "GET /api/v1/mailbak/conversations": mailbak("conversations", `&folder=${q("Inbox")}&offset=0&limit=50`),
  "GET /api/v1/mailbak/message": mailbak("message", "&id=1"),
  "GET /api/v1/mailbak/message/raw": { skip: "file bytes, not JSON" },
  "GET /api/v1/mailbak/attachment": { skip: "file bytes, not JSON" },
  "GET /api/v1/mailbak/attachment/thumb": { skip: "image bytes, not JSON" },
  "POST /api/v1/mailbak/attachment/save": {
    ...mailbak("attachment/save"),
    body: () => ({ id: 1, dest_drive_id: "d1", dest_dir: "Documents" }),
  },
  "GET /api/v1/mailbak/people": mailbak("people", "&sort=count"),
  "GET /api/v1/mailbak/people/detail": mailbak("people/detail", `&key=${q("maria@chenbuilds.example")}`),
  "POST /api/v1/mailbak/people/merge": {
    ...mailbak("people/merge"),
    body: () => ({ keys: ["maria@chenbuilds.example", "maria.chen@example.com"] }),
  },
  "GET /api/v1/mailbak/attachments": mailbak("attachments", "&kind=all&offset=0&limit=60"),
  "GET /api/v1/mailbak/subscriptions": mailbak("subscriptions", "&sort=space"),
  "GET /api/v1/mailbak/events": mailbak("events", "&from=0&to=2000000000"),
  "GET /api/v1/mailbak/storage": mailbak("storage", "&by=sender"),
  "GET /api/v1/mailbak/left": mailbak("left", "&offset=0&limit=50"),
  "GET /api/v1/mailbak/deletes": mailbak("deletes"),
  "POST /api/v1/mailbak/deletes": { ...mailbak("deletes"), body: () => ({ message_ids: [1] }) },
  "POST /api/v1/mailbak/deletes/remove": { ...mailbak("deletes/remove"), body: () => ({ message_ids: [1] }) },
  "POST /api/v1/mailbak/deletes/commit": { ...mailbak("deletes/commit"), body: () => ({}) },
  "POST /api/v1/mailbak/compact": { ...mailbak("compact"), body: () => ({}) },

  // Photos
  "GET /api/v1/photos": plain("/api/v1/photos"),
  "GET /api/v1/photos/albums": plain("/api/v1/photos/albums"),
  "GET /api/v1/photos/places": plain("/api/v1/photos/places"),
  "GET /api/v1/photos/status": plain("/api/v1/photos/status"),
  "GET /api/v1/photos/cameras": plain("/api/v1/photos/cameras"),
  "GET /api/v1/photos/filter-facets": plain("/api/v1/photos/filter-facets"),
  "GET /api/v1/photos/duplicates": plain("/api/v1/photos/duplicates"),
  "GET /api/v1/photos/people": plain("/api/v1/photos/people"),
  "GET /api/v1/photos/people/settings": plain("/api/v1/photos/people/settings"),
  "GET /api/v1/photos/faces": plain("/api/v1/photos/faces"),
  "GET /api/v1/photos/preview": { skip: "image bytes, not JSON" },
};


// How the contract test calls each fake route. Keys are the fake's own patterns ("GET /api/v1/drives/:id/summary").
// `url(world)` builds the request from what a world holds (look things up by property, never by position,
// so seed changes don't break it) and returns null when this world has nothing suitable.
// `{ skip }` marks answers that are file bytes in lunad, so there is no JSON shape to compare.
import { fsOf } from "../fake/handlers/files.js";

/**
 * @typedef {{
 *   url: (world: any) => string | null,
 *   body?: (world: any) => object,
 *   prepare?: (world: any) => void,
 * } | { skip: string }} Case
 */

const q = encodeURIComponent;

/** A drive that is plugged in and readable. */
const driveId = (w) => (w.drives || []).find((d) => d?.id && w.summaries?.[d.id]?.mounted !== false)?.id ?? null;
const backupOnDrive = (w) => (w.backups || []).find((b) => b?.id && b.target_drive && (!b.private_owner || b.private_owner === (w.sessionUserId || "u1"))) ?? null;
const shareLinks = (w) => (w.sharing?.subjects || []).flatMap((s) => s.links || []);
/** A link anyone can open: not turned off, no password, not expired. */
const openLink = (w) => shareLinks(w).find((l) => l?.token && !l.disabled && !l.password && !l.expires_at) ?? null;
/** A detected (not yet added) drive, by device name. */
const detectedName = (w) => (w.detected || []).find((d) => d?.name)?.name ?? null;

/** @param {(w: any, id: string) => string} build */
const onDrive = (build) => ({ url: (w) => { const d = driveId(w); return d ? build(w, d) : null; } });
/** @param {string} path */
const plain = (path) => ({ url: () => path });

// A receipt only answers 200 once its move is complete. Seed one in the world
// so the contract test compares a real success shape, not the 404 a missing op
// gets. The fake stores receipts by op id, just like db.rs delete_receipts.
// lunad records that shape in api/files/http_tests.rs (a_completed_delete_receipt_answers_a_get);
// a full `./ci run -p luna` writes it into lunad-responses.json, so this route
// needs no known gap.
const contractReceiptOp = "contract-completed-receipt";

/** @type {Record<string, Case>} */
export const CASES = {
  // Sign-in and setup
  "GET /api/v1/auth/me": plain("/api/v1/auth/me"),
  "GET /api/v1/auth/status": plain("/api/v1/auth/status"),
  "GET /api/v1/setup": plain("/api/v1/setup"),
  "GET /api/v1/setup/preflight": plain("/api/v1/setup/preflight"),
  "GET /api/v1/users": plain("/api/v1/users"),
  "GET /api/v1/users/directory": plain("/api/v1/users/directory"),
  "GET /api/v1/users/:id/private-count": { url: (w) => { const u = (w.users || []).find((x) => x?.id); return u ? `/api/v1/users/${q(u.id)}/private-count` : null; } },

  // Drives
  "GET /api/v1/drives": plain("/api/v1/drives"),
  "GET /api/v1/drives/detected": plain("/api/v1/drives/detected"),
  "GET /api/v1/drives/:id/summary": onDrive((w, d) => `/api/v1/drives/${q(d)}/summary`),
  "GET /api/v1/drives/:id/encryption": onDrive((w, d) => `/api/v1/drives/${q(d)}/encryption`),
  "GET /api/v1/drives/:id/health": onDrive((w, d) => `/api/v1/drives/${q(d)}/health`),
  "GET /api/v1/drives/:name/peek": { url: (w) => { const dev = detectedName(w); return dev ? `/api/v1/drives/${q(dev)}/peek` : null; } },
  // The app sends POST (FilesPage.jsx); lunad only has POST. The GET case checks the method.
  "GET /api/v1/drives/:name/inspect": { url: (w) => { const dev = (w.drives || []).find((d) => d?.device)?.device; return dev ? `/api/v1/drives/${q(dev)}/inspect` : null; } },
  "POST /api/v1/drives/:name/inspect": { url: (w) => { const dev = (w.drives || []).find((d) => d?.device)?.device; return dev ? `/api/v1/drives/${q(dev)}/inspect` : null; }, body: () => ({}) },

  // Erasing a drive. A run exists only in worlds a scenario seeded with one.
  "GET /api/v1/drive-format/:id": { url: (w) => { const id = Object.keys(w.formatRuns || {})[0]; return id ? `/api/v1/drive-format/${q(id)}` : null; } },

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
  "GET /api/v1/system/updates/source": plain("/api/v1/system/updates/source"),
  "GET /api/v1/network/status": plain("/api/v1/network/status"),
  "GET /api/v1/connect/status": plain("/api/v1/connect/status"),
  "GET /api/v1/me/recents": plain("/api/v1/me/recents"),

  // Files
  "GET /api/v1/drives/:id/files": onDrive((w, d) => `/api/v1/drives/${q(d)}/files?path=`),
  "GET /api/v1/drives/:id/files/stat": onDrive((w, d) => `/api/v1/drives/${q(d)}/files/stat?path=`),
  "GET /api/v1/drives/:id/files/delete-receipt": {
    prepare: (w) => {
      const d = driveId(w);
      if (!d) return;
      (w.deleteReceipts ??= {})[contractReceiptOp] = {
        op_id: contractReceiptOp,
        user_id: w.sessionUserId || "u1",
        drive_id: d,
        path: "Documents/notes.txt",
        size: 1200,
        trash_path: ".luna-trash/1710000000-notes.txt",
        completed: true,
      };
    },
    url: (w) => {
      const d = driveId(w);
      return d ? `/api/v1/drives/${q(d)}/files/delete-receipt?op=${q(contractReceiptOp)}` : null;
    },
  },
  "GET /api/v1/drives/:id/files/photo-identity": { skip: "captures a live filesystem proof that the recorded fixture cannot reproduce" },
  "GET /api/v1/drives/:id/files/resolve": {
    // Needs a remembered move; the fake only has one after something was renamed.
    prepare: (w) => { const d = driveId(w); if (d) { (w.moves ??= []).push({ drive_id: d, old_path: "old-name.txt", new_drive: d, new_path: "Documents" }); } },
    url: (w) => { const d = driveId(w); return d ? `/api/v1/drives/${q(d)}/files/resolve?path=${q("old-name.txt")}` : null; },
  },
  "GET /api/v1/drives/:id/files/content": { skip: "file bytes, not JSON" },
  "GET /api/v1/search": plain("/api/v1/search?q=notes"),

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
  "GET /api/v1/cloud/backups": plain("/api/v1/cloud/backups"),
  "GET /api/v1/cloud/phrase": plain("/api/v1/cloud/phrase"),
  "GET /api/v1/cloud/phrase/scopes": plain("/api/v1/cloud/phrase/scopes"),

  // Private folders
  "GET /api/v1/private-backups/summary": plain("/api/v1/private-backups/summary"),
  "GET /api/v1/private-backups/mine": plain("/api/v1/private-backups/mine"),
  "GET /api/v1/private-backups/item": onDrive((w, d) => `/api/v1/private-backups/item?drive=${q(d)}&path=${q("Documents")}`),
  "GET /api/v1/private/orphans": plain("/api/v1/private/orphans"),
  "GET /api/v1/private/ownerless": plain("/api/v1/private/ownerless"),

  // Access tokens
  "GET /api/v1/device-tokens": plain("/api/v1/device-tokens"),
  "GET /api/v1/device-tokens/:id/usage": { url: (w) => { const t = (w.tokens || []).find((x) => x?.id); return t ? `/api/v1/device-tokens/${q(t.id)}/usage` : null; } },

  // Sharing and forms
  "GET /api/v1/access/subject": onDrive((w, d) => `/api/v1/access/subject?kind=path&drive_id=${q(d)}&path=${q("Documents")}`),
  "GET /api/v1/access/mine": plain("/api/v1/access/mine"),
  "GET /api/v1/me/access": plain("/api/v1/me/access"),
  "GET /api/v1/forms/responses": onDrive((w, d) => `/api/v1/forms/responses?drive_id=${q(d)}&path=${q("Documents/form.lform")}`),
  "GET /api/v1/forms/summary": { skip: "New route; the contract fixture is rewritten by a full luna run." },
  "GET /api/v1/forms/usage": { skip: "New route; the contract fixture is rewritten by a full luna run." },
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
  "GET /s/:token/zip": { skip: "zip bytes, not JSON" },

  // Photos
  "GET /api/v1/photos": plain("/api/v1/photos"),
  "GET /api/v1/photos/albums": plain("/api/v1/photos/albums"),
  // Needs an album that holds a photo: the editor asks which of a selection an
  // album already has. Look one up by property so seed changes don't break it.
  "GET /api/v1/photos/albums/:drive/:id/items": {
    url: (w) => {
      const a = (w.albums || []).find(
        (x) => x?.id && x?.home_drive_id && (w.albumItems?.[x.id] || []).length,
      );
      return a ? `/api/v1/photos/albums/${q(a.home_drive_id)}/${q(a.id)}/items` : null;
    },
  },
  "GET /api/v1/photos/places": plain("/api/v1/photos/places"),
  "GET /api/v1/photos/status": plain("/api/v1/photos/status"),
  "GET /api/v1/photos/cameras": plain("/api/v1/photos/cameras"),
  "GET /api/v1/photos/filter-facets": plain("/api/v1/photos/filter-facets"),
  "GET /api/v1/photos/duplicates": plain("/api/v1/photos/duplicates"),
  "GET /api/v1/photos/preview": { skip: "image bytes, not JSON" },
};


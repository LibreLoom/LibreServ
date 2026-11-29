// Files: browsing, trash, uploads, recents, search. Every handler copies the matching
// handler in crates/lunad/src/api/files.rs (and uploads.rs, search.rs) — its checks,
// status codes, messages and JSON shape — and asks policy.js who may do what.
// Copy/move jobs are in ../jobs.js; backups in backups.js.
import { del, fail, get, post, put, raw } from "../engine.js";
import {
  CAP_EDIT, CAP_UPLOAD, CAP_VIEW, TRASH, canInspectPath, capsOnPath, capsToStr, checkAccess, checkInspect, hasCap, hasDriveAccess,
  hasWriteOnDrive, holdsPrivateFailure, holdsUnreachablePrivate, isAdmin, isTrashPath, privateBoundary, privateHeld,
} from "../policy.js";
import {
  addFile, base, clean, descendants, driveReady, driveUsable, driveRow, ensureDirs, fsOf, fsOpts, join, moveToTrash, nowS, parentOf,
  pathExists, recordMove, resolveMove, trashEntry, uniqueName, under,
} from "../fsmodel.js";
import { activeRun } from "./format.js";
import { broadensAccess, cancelJob, enqueueJob, findJob, jobJson, tickJobs, visibleJobs } from "../jobs.js";
import { photoKey } from "../photos.js";
import { nextId } from "../world.js";

// Scenario seeds build trees with these.
export { addDir, addFile, addMany, demoTree, fsOf, fsOpts, fsRaw, viewerSamples, TRASH, BACKUPS } from "../fsmodel.js";

// ── Messages (api/files.rs map_files_err and friends) ───────────────────────
const UNKNOWN_DRIVE = "Luna can't find this drive. Make sure it is plugged in, or unplug it and plug it in again.";
export const MISSING_DRIVE_DB = "Luna can't write its database to this drive, but your files are still on it. Free up space or check the drive's write-lock switch, then try again.";
const DRIVE_LOCKED = "This drive is locked. Enter its password to open its files.";
const DRIVE_ERASING = "Luna is erasing this drive right now. Try again when it finishes.";
const notFound = () => fail(404, "Luna can't find that file or folder.", "not_found");
const gone = () => fail(404, "This file doesn't exist anymore.", "not_found");
const badPath = () => fail(400, "Luna can't open that path.");
const readOnlyDrive = () => fail(409, "This drive is read-only right now, so Luna can't change it.");

/** files::drive_root. */
export function needDrive(world, id) {
  // A locked drive is there and healthy: 423, so the client asks for the password.
  if (driveRow(world, id)?.locked) throw fail(423, DRIVE_LOCKED, "drive_locked");
  // Being erased comes before "can't find": the drive is plugged in, and unplugging it now would harm it.
  const device = driveRow(world, id)?.device;
  if (device && activeRun(world, device)) throw fail(409, DRIVE_ERASING, "drive_erasing");
  if (!driveUsable(world, id)) throw fail(404, UNKNOWN_DRIVE, "unknown_drive");
  if (world.driveDbMissing?.includes(id)) throw fail(500, MISSING_DRIVE_DB, "missing_drive_db");
  return driveRow(world, id);
}
/** Anything that changes the drive fails the way the OS fails on a read-only drive. */
function needWritable(world, id) {
  if (driveRow(world, id)?.state === "readonly") throw readOnlyDrive();
}

/** Delete receipts mirror db.rs delete_receipts: keyed by the client's op id. */
function receiptOp(query) {
  return typeof query.op === "string" && query.op && query.op.length <= 128 ? query.op : null;
}
function receiptFor(world, op) {
  return op ? world.deleteReceipts?.[op] ?? null : null;
}
function recordReceipt(world, op, user, driveId, path, size, trashPath) {
  world.deleteReceipts ??= {};
  world.deleteReceipts[op] = {
    op_id: op, user_id: user?.id ?? "", drive_id: driveId, path,
    size: typeof size === "number" ? size : null, trash_path: trashPath, completed: true,
  };
}

// Photo identity mirrors files::photo_index_identity / photo_identities: the
// token comes from the listed row, and the generation names the exact file that
// row described. A capture made while the row was fresh wins at that path.
const PHOTO_TOKEN_FIELDS = [
  "name", "size", "taken_at", "kind", "width", "height",
  "camera_make", "camera_model", "lens", "iso", "flash", "duration_secs",
];
function photoToken(photo) {
  return PHOTO_TOKEN_FIELDS.map((field) => {
    const value = photo?.[field];
    return value === undefined || value === null ? "" : String(value);
  }).join("\0");
}
function photoIdentityKey(driveId, path) {
  return `${driveId}\0${path}`;
}
// Generation names the current fake file instance, not the listed token: a
// replacement with the same name, size and taken_at is a different file.
function photoInstanceGeneration(node, photo) {
  if (node) {
    node.fakeIdentity ??= nextId("fi");
    return `${node.fakeIdentity}:${node.size || 0}:${node.modified}:${photo?.taken_at ?? ""}`;
  }
  return `${photo?.name}:${photo?.size}:${photo?.taken_at}`;
}
// Library photos are rows until a listing or a capture gives them a node.
// Pin the indexed generation to the listing row so every later read names
// the same file instance, as lunad records it when it indexes the row.
export function ensurePhotoGeneration(world, photo) {
  if (!photo) return null;
  let node = fsOf(world, photo.drive_id).nodes[photo.path];
  if (!node) {
    addFile(world, photo.drive_id, photo.path, { size: photo.size ?? 1200 });
    node = fsOf(world, photo.drive_id).nodes[photo.path];
  }
  photo.generation = photoInstanceGeneration(node, photo);
  return photo.generation;
}
function capturePhotoIdentity(world, driveId, path, photo, node) {
  world.photoIdentities ??= {};
  const key = photoIdentityKey(driveId, path);
  const generation = ensurePhotoGeneration(world, photo) || photoInstanceGeneration(node, null);
  world.photoIdentities[key] = { token: photoToken(photo), generation };
  return generation;
}
const changedPhoto = () => fail(409, "This photo has changed since you opened it. Refresh Photos and try again.");

const ILLEGAL = /^\.luna-[0-9a-f]{8}/;
/** files::safe_name. */
function safeName(name) {
  const n = String(name ?? "");
  const t = n.trim();
  if (/[/\\\0]/.test(n) || !t || t === "." || t === ".." || t.length > 255 || ILLEGAL.test(t) || t === TRASH) throw badPath();
  return t;
}

/** files::canonical_rel: `..` and backslashes are refused. */
function requestPath(raw) {
  const text = String(raw ?? "");
  if (text.includes("\\") || text.split("/").includes("..")) throw badPath();
  return clean(text);
}

const spread = (world, user, driveId, path) => capsToStr(capsOnPath(world, user, driveId, path));

function privateFlags(world, driveId, path, node) {
  if (node.private) return { private: true };
  return privateBoundary(world, driveId, path) ? { in_private: true } : {};
}

function entryOf(world, user, driveId, path, node, extra = {}) {
  return {
    name: base(path),
    kind: node.kind,
    size: node.kind === "file" ? node.size || 0 : 0,
    modified: node.modified,
    hidden: Boolean(node.hidden) || base(path).startsWith("."),
    ...(node.saving ? { saving: true } : {}),
    caps: spread(world, user, driveId, path),
    ...privateFlags(world, driveId, path, node),
    ...extra,
  };
}

// ── Trash gates (check_trash_list / check_trash_item) ───────────────────────
function checkTrashList(world, user, driveId) {
  if (!hasWriteOnDrive(world, user, driveId)) throw fail(403, "You don't have permission to open the trash on this drive.");
}
function checkTrashItem(world, user, driveId, path) {
  if (!path.startsWith(`${TRASH}/`)) throw fail(400, "Luna only works with files that are already in the trash.");
  const { entry, sub } = trashEntry(fsOf(world, driveId), path);
  const hidden = () => fail(404, "Luna can't find that file or folder.");
  if (entry?.private_boundary) {
    if (!hasCap(world, user, driveId, path, CAP_EDIT)) throw hidden();
    return;
  }
  if (isAdmin(user)) return;
  if (!entry) throw hidden();
  const original = sub ? join(entry.original_path, sub) : entry.original_path;
  if (!original || !hasCap(world, user, driveId, original, CAP_EDIT)) throw hidden();
}
/** Refuse to delete a folder that holds private items: worded for who asks, or by who may change them. */
function checkNoForeignPrivate(world, user, driveId, path) {
  const held = privateHeld(world, driveId, path);
  if (held.length) throw holdsPrivateFailure(world, user, held);
  if (holdsUnreachablePrivate(world, user, driveId, path)) throw fail(403, "This folder holds private items that only their owners can delete.");
}

function trashRows(world, user, driveId, rel) {
  const fs = fsOf(world, driveId);
  const top = rel === TRASH;
  let rows;
  if (top) {
    rows = fs.trash.map((t) => ({ t, rel: "", node: t.nodes[""], name: t.key, trashPath: `${TRASH}/${t.key}`, original: t.original_path }));
  } else {
    const { entry, sub } = trashEntry(fs, rel);
    if (!entry) throw notFound();
    rows = Object.entries(entry.nodes)
      .filter(([r]) => r && parentOf(r) === sub)
      .map(([r, node]) => ({ t: entry, rel: r, node, name: base(r), trashPath: `${rel}/${base(r)}`, original: join(entry.original_path, r) }));
  }
  return rows
    .filter((r) => {
      const protectedItem = r.node.private || r.t.private_boundary;
      if (protectedItem) return hasCap(world, user, driveId, r.trashPath, CAP_EDIT);
      return r.original ? hasCap(world, user, driveId, r.original, CAP_EDIT) : isAdmin(user);
    })
    .map((r) => ({
      name: r.name,
      kind: r.node.kind,
      size: r.node.kind === "file" ? r.node.size || 0 : 0,
      modified: r.node.modified,
      hidden: base(r.name).startsWith("."),
      ...(r.node.private || r.t.private_boundary ? { private: Boolean(r.node.private) } : {}),
      caps: spread(world, user, driveId, r.trashPath),
      original_path: r.original,
      ...(top ? { original_name: base(r.original) } : {}),
    }));
}

// ── Browsing ────────────────────────────────────────────────────────────────
get("/api/v1/drives/:id/files", ({ world, user, params, query }) => {
  const driveId = params.id;
  const rel = requestPath(query.path);
  if (isTrashPath(rel)) {
    if (rel === TRASH) checkTrashList(world, user, driveId); else checkTrashItem(world, user, driveId, rel);
    needDrive(world, driveId);
    return trashRows(world, user, driveId, rel);
  }
  checkInspect(world, user, driveId, rel);
  needDrive(world, driveId);
  const fs = fsOf(world, driveId);
  const node = rel ? fs.nodes[rel] : { kind: "dir" };
  if (!node) throw notFound();
  if (node.kind === "file") {
    checkAccess(world, user, driveId, rel, CAP_VIEW);
    return [entryOf(world, user, driveId, rel, node)];
  }
  const out = [];
  for (const [p, n] of Object.entries(fs.nodes)) {
    if (parentOf(p) !== rel) continue;
    // Admins see everything except other people's private items.
    if (!isAdmin(user) || n.private) {
      if (!canInspectPath(world, user, driveId, p)) continue;
    }
    out.push(entryOf(world, user, driveId, p, n));
  }
  return out;
});

function totalsOf(fs, path, allow) {
  const all = descendants(fs, path).filter((p) => p !== path && allow(p));
  const files = all.filter((p) => fs.nodes[p].kind === "file");
  const bytes = files.reduce((t, p) => t + (fs.nodes[p].size || 0), 0);
  return { bytes, dirs: all.length - files.length, files: files.length, other: 0, complete: true };
}

get("/api/v1/drives/:id/files/stat", ({ world, user, params, query }) => {
  const driveId = params.id;
  const rel = requestPath(query.path);
  const inTrash = isTrashPath(rel);
  if (inTrash) {
    if (rel === TRASH) checkTrashList(world, user, driveId); else checkTrashItem(world, user, driveId, rel);
  } else {
    checkInspect(world, user, driveId, rel);
  }
  needDrive(world, driveId);
  const fs = fsOf(world, driveId);
  const caps = spread(world, user, driveId, rel);
  if (inTrash) {
    if (rel === TRASH) {
      return { name: "Trash", kind: "dir", size: 0, modified: nowS(), hidden: false, writable: hasWriteOnDrive(world, user, driveId), caps };
    }
    const { entry, sub } = trashEntry(fs, rel);
    if (!entry) throw notFound();
    const n = entry.nodes[sub];
    if (!n) throw notFound();
    const from = sub ? join(entry.original_path, sub) : entry.original_path;
    /** @type {any} */
    const out = {
      name: sub ? base(sub) : base(entry.original_path), kind: n.kind, size: n.kind === "file" ? n.size || 0 : 0, modified: entry.trashed_at,
      hidden: false, writable: hasCap(world, user, driveId, from, CAP_EDIT), trashed_from: from, caps,
      ...(sub ? {} : { original_name: base(entry.original_path) }),
    };
    if (n.kind === "dir") {
      const kids = Object.entries(entry.nodes).filter(([r]) => r && under(r, sub));
      const files = kids.filter(([, x]) => x.kind === "file");
      out.totals = { bytes: files.reduce((t, [, x]) => t + (x.size || 0), 0), dirs: kids.length - files.length, files: files.length, other: 0, complete: true };
    }
    return out;
  }
  if (!rel) {
    const kids = Object.entries(fs.nodes).filter(([p]) => !p.includes("/") && canInspectPath(world, user, driveId, p));
    return {
      name: driveRow(world, driveId).label, kind: "dir", size: 0, modified: nowS(), hidden: false,
      children: { dirs: kids.filter(([, n]) => n.kind === "dir").length, files: kids.filter(([, n]) => n.kind === "file").length, other: 0 },
      writable: hasCap(world, user, driveId, "", CAP_EDIT),
      totals: totalsOf(fs, "", (p) => hasCap(world, user, driveId, p, CAP_VIEW)),
      caps,
    };
  }
  const node = fs.nodes[rel];
  // Generated photos are library rows (fake/photos.js) with no node on the
  // drive. DELETE already treats those rows as files so they can be trashed;
  // stat must recognize the same rows. Otherwise a reconciliation probe after
  // a lost Trash response sees 404 for a photo still in the library and drops
  // it from the retry list. Once trashed, the row leaves world.photos and the
  // original path honestly 404s again.
  const photo = !node && (world.photos || []).find((p) => p.drive_id === driveId && p.path === rel);
  // Lunad stats the real photo file, so answer with the same FileStat a file
  // node gets: a file kind, the library size and a plausible mtime.
  const target = node ?? (photo ? { kind: "file", size: photo.size ?? 1200, modified: photo.taken_at ?? nowS() - 3600 } : null);
  if (!target) throw notFound();
  /** @type {any} */
  const out = {
    name: base(rel), kind: target.kind, size: target.kind === "file" ? target.size || 0 : 0, modified: target.modified,
    hidden: base(rel).startsWith("."), ...(target.saving ? { saving: true } : {}),
    writable: hasCap(world, user, driveId, rel, CAP_EDIT), caps, ...privateFlags(world, driveId, rel, target),
  };
  if (target.kind === "dir") {
    const kids = Object.entries(fs.nodes).filter(([p]) => parentOf(p) === rel && canInspectPath(world, user, driveId, p));
    out.children = { dirs: kids.filter(([, n]) => n.kind === "dir").length, files: kids.filter(([, n]) => n.kind === "file").length, other: 0 };
    out.totals = totalsOf(fs, rel, (p) => hasCap(world, user, driveId, p, CAP_VIEW));
  }
  return out;
});

/** Where a moved or renamed file went. Only for paths that no longer exist; every miss is the same 404. */
get("/api/v1/drives/:id/files/resolve", ({ world, user, params, query }) => {
  const miss = () => fail(404, "Luna can't find where this file went. It may have been deleted.");
  const rel = requestPath(query.path);
  const exists = (d, p) => driveUsable(world, d) && pathExists(world, d, p);
  if (exists(params.id, rel)) throw miss();
  const hit = resolveMove(world, params.id, rel, exists);
  if (!hit || !canInspectPath(world, user, hit.drive_id, hit.path)) throw miss();
  return { drive_id: hit.drive_id, path: hit.path, kind: fsOf(world, hit.drive_id).nodes[hit.path].kind };
});

// ── Recents ─────────────────────────────────────────────────────────────────
const RECENTS_LIMIT = 50;

get("/api/v1/me/recents", ({ world, user }) => {
  const mine = world.recents.filter((r) => r.user_id === user.id).sort((a, b) => b.at - a.at);
  const items = [];
  const drop = [];
  const retarget = [];
  for (const r of mine) {
    if (!driveRow(world, r.driveId)) { drop.push(r); continue; }
    // A drive that is only temporarily not ready keeps its rows.
    if (!driveReady(world, r.driveId)) continue;
    if (!r.path) {
      if (hasDriveAccess(world, user, r.driveId) && items.length < 10) items.push({ kind: "drive", driveId: r.driveId, path: "", at: r.at });
      continue;
    }
    if (pathExists(world, r.driveId, r.path)) {
      if (items.length < 10 && canInspectPath(world, user, r.driveId, r.path)) items.push({ kind: r.kind, driveId: r.driveId, path: r.path, at: r.at });
      continue;
    }
    const hit = resolveMove(world, r.driveId, r.path, (d, p) => driveUsable(world, d) && pathExists(world, d, p));
    if (hit && driveReady(world, hit.drive_id) && canInspectPath(world, user, hit.drive_id, hit.path)) {
      retarget.push([r, hit]);
      if (items.length < 10) items.push({ kind: r.kind, driveId: hit.drive_id, path: hit.path, at: r.at });
    } else {
      drop.push(r);
    }
  }
  for (const [r, hit] of retarget) { r.driveId = hit.drive_id; r.path = hit.path; }
  if (drop.length) world.recents = world.recents.filter((r) => !drop.includes(r));
  const seen = new Set();
  return items.filter((i) => { const k = `${i.kind}\0${i.driveId}\0${i.path}`; return !seen.has(k) && seen.add(k); }).slice(0, 10);
});

post("/api/v1/me/recents", ({ world, user, body }) => {
  const driveId = body.driveId ?? body.drive_id;
  const path = requestPath(body.path);
  if (!path) {
    if (!driveRow(world, driveId)) throw fail(404, "Luna can't find that drive.");
    if (!hasDriveAccess(world, user, driveId)) throw fail(403, "You don't have permission to open this.");
  } else if (!canInspectPath(world, user, driveId, path)) {
    throw fail(403, "You don't have permission to open this.");
  }
  if (isTrashPath(path) || !driveId) return { ok: true };
  const kind = ["file", "folder", "drive"].includes(body.kind) ? body.kind : path ? "file" : "drive";
  // Upsert on (user, drive, path).
  const row = world.recents.find((r) => r.user_id === user.id && r.driveId === driveId && r.path === path);
  if (row) Object.assign(row, { kind, at: Date.now() });
  else world.recents.push({ user_id: user.id, kind, driveId, path, at: Date.now() });
  const mine = world.recents.filter((r) => r.user_id === user.id).sort((a, b) => b.at - a.at);
  for (const old of mine.slice(RECENTS_LIMIT)) world.recents = world.recents.filter((r) => r !== old);
  return { ok: true };
});

del("/api/v1/me/recents", ({ world, user, query }) => {
  const driveId = query.driveId ?? query.drive_id;
  if (driveId && query.path != null) {
    const path = requestPath(query.path);
    world.recents = world.recents.filter((r) => !(r.user_id === user.id && r.driveId === driveId && r.path === path));
  } else {
    world.recents = world.recents.filter((r) => r.user_id !== user.id);
  }
  return { ok: true };
});

// ── File contents ───────────────────────────────────────────────────────────
// A visibly sized 64×64 PNG (four colour bands and a lighter centre), a one-page PDF,
// and filler for everything the browser can't really play. The image is big enough
// to judge in the viewer; `sample: "bin"` (view-garbled) stays byte filler.
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAb0lEQVR42u3PMRHAMAwAsQAzksApps4FERBlkCVTMHiwJ909gNdYEaXFs0obAAAAAAAAAAAAAABtgL1PaQAAAAAAAAAAAAAAfYD5zlTVgP+LVAAAAAAAAAAAAAAAfYBs2SEAAAAAAAAAAAAAgDbABV9397Tnk1KxAAAAAElFTkSuQmCC"), (c) => c.charCodeAt(0));
const PDF = "%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length 44>>stream\nBT /F1 18 Tf 40 100 Td (Luna sample PDF) Tj ET\nendstream\nendobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF";

export function bytesFor(node) {
  if (node.text != null) return [node.text, "text/plain; charset=utf-8"];
  if (node.sample === "png") return [PNG, "image/png"];
  if (node.sample === "pdf") return [PDF, "application/pdf"];
  return [new Uint8Array(Math.min(node.size || 64, 4096)), "application/octet-stream"];
}

get("/api/v1/drives/:id/files/content", ({ world, user, params, query }) => {
  const driveId = params.id;
  const rel = requestPath(query.path);
  if (rel === TRASH) checkTrashList(world, user, driveId);
  else if (isTrashPath(rel)) checkTrashItem(world, user, driveId, rel);
  else checkAccess(world, user, driveId, rel, CAP_VIEW);
  needDrive(world, driveId);
  const fs = fsOf(world, driveId);
  let node;
  if (isTrashPath(rel)) {
    const { entry, sub } = trashEntry(fs, rel);
    node = entry?.nodes[sub];
  } else {
    node = rel ? fs.nodes[rel] : { kind: "dir" };
  }
  if (!node) throw gone();
  if (node.kind === "dir") {
    if (query.download !== "1") throw fail(400, "That's a folder. Use Download to save it as a zip file.");
    return raw(new Uint8Array(22), "application/zip", 200, { "Content-Disposition": `attachment; filename="${base(rel) || "drive"}.zip"` });
  }
  const [data, type] = bytesFor(node);
  return raw(data, type, 200, query.download === "1" ? { "Content-Disposition": `attachment; filename="${base(rel)}"` } : {});
});

// ── Names the drive's format can't hold (files/fsrules.rs) ──────────────────
/** exFAT and FAT drives refuse these characters; ext4 takes every one. */
const FAT_LIKE = /^(exfat|vfat|fat|fat32|msdos|fuseblk)$/i;
const RESERVED = /[:*?"<>|\\]/;
const restricted = (world, driveId) => FAT_LIKE.test(driveRow(world, driveId)?.fs_type || "");
/** NameProblem::code and message, as lunad's map_files_err sends them. */
function nameProblem(world, driveId, name) {
  if (!restricted(world, driveId)) return null;
  const bad = RESERVED.exec(name);
  if (bad) return fail(400, `Names on this drive can't contain "${bad[0]}". Remove it from "${name}" and try again.`, "bad_name");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return fail(400, `Names on this drive can't contain hidden control characters. Rename "${name}" and try again.`, "bad_name");
  if (/[. ]$/.test(name)) return fail(400, `Names on this drive can't end with a dot or a space. Remove it from "${name}" and try again.`, "bad_name");
  return null;
}
/** A node that differs from `path` only in capitals, on a drive that ignores them. */
function caseTwin(world, driveId, fs, path) {
  if (!restricted(world, driveId)) return null;
  const low = path.toLowerCase();
  return Object.keys(fs.nodes).find((k) => k !== path && k.toLowerCase() === low) || null;
}

// ── Changes: create, mkdir, rename, delete ──────────────────────────────────
function newItem(kind) {
  return ({ world, user, params, body }) => {
    const driveId = params.id;
    const path = requestPath(body.path);
    if (!path) throw fail(400, kind === "dir" ? "Choose a name for the new folder." : "Choose a name for the new file.");
    if (kind === "file" && body.private) throw fail(400, "Only folders can be private. Put this file in a private folder instead.");
    const folder = parentOf(path);
    checkAccess(world, user, driveId, folder, CAP_UPLOAD);
    needDrive(world, driveId);
    needWritable(world, driveId);
    const name = base(path);
    const refused = nameProblem(world, driveId, name);
    if (refused) throw refused;
    if (ILLEGAL.test(name) || name === TRASH) throw badPath();
    const fs = fsOf(world, driveId);
    if (folder && fs.nodes[folder]?.kind !== "dir") throw fail(404, "Luna can't find the parent folder. Open it and try again.");
    if (fs.nodes[path] || caseTwin(world, driveId, fs, path)) throw fail(409, "A file or folder with this name is already here. Choose another name.");
    fs.nodes[path] = { kind, ...(kind === "file" ? { size: 0, text: "" } : {}), modified: nowS(), ...(kind === "dir" && body.private ? { private: true, owner: user.id } : {}) };
    if (fs.nodes[folder]) fs.nodes[folder].modified = nowS();
    return { ok: true, path };
  };
}
post("/api/v1/drives/:id/files/create", newItem("file"));
post("/api/v1/drives/:id/files/mkdir", newItem("dir"));

post("/api/v1/drives/:id/files/rename", ({ world, user, params, body }) => {
  const driveId = params.id;
  const path = requestPath(body.path);
  checkAccess(world, user, driveId, path, CAP_EDIT);
  needDrive(world, driveId);
  const refused = nameProblem(world, driveId, String(body.new_name ?? "").trim());
  if (refused) throw refused;
  const newName = safeName(body.new_name);
  if (ILLEGAL.test(newName)) throw badPath();
  needWritable(world, driveId);
  const fs = fsOf(world, driveId);
  if (!path || isTrashPath(path) && path === TRASH) throw badPath();
  if (!fs.nodes[path]) throw notFound();
  const to = join(parentOf(path), newName);
  if (to === path) return { ok: true };
  // A capitals-only rename is the same entry, so it is allowed; any other case twin is taken.
  const twin = caseTwin(world, driveId, fs, to);
  if (fs.nodes[to] || (twin && twin !== path)) throw fail(409, "A file or folder with this name is already here. Choose another name.");
  for (const k of descendants(fs, path)) {
    fs.nodes[k === path ? to : to + k.slice(path.length)] = fs.nodes[k];
    delete fs.nodes[k];
  }
  recordMove(world, driveId, path, driveId, to);
  return { ok: true };
});

// The browser calls this as a Photo listing arrives, not when a photo is
// selected. The returned generation is cached with the row and checked by the
// delete, so a same-size replacement cannot inherit the listing's proof.
get("/api/v1/drives/:id/files/photo-identity", ({ world, user, params, query }) => {
  const driveId = params.id;
  const path = requestPath(query.path);
  const token = typeof query.ident === "string" && query.ident ? query.ident : null;
  if (!token) throw fail(400, "Luna couldn't check that photo.");
  checkAccess(world, user, driveId, path, CAP_VIEW);
  needDrive(world, driveId);
  const photo = (world.photos || []).find((p) => p.drive_id === driveId && p.path === path);
  const node = fsOf(world, driveId).nodes[path];
  if (!photo && !node) throw fail(404, "Luna can't find that photo anymore.");
  if (photo && photoToken(photo) !== token) throw changedPhoto();
  if (!photo && photoToken({
    name: base(path),
    size: node.size,
    taken_at: node.modified,
  }) !== token) throw changedPhoto();
  return { ok: true, generation: capturePhotoIdentity(world, driveId, path, photo, node) };
});

// A lost delete answer is reconciled here, never by touching the original
// path again: a Member's grant is revoked by the move and the Trash listing
// may no longer show the entry. The op id is unguessable and scoped to the
// caller, so no grant on the path is required.
get("/api/v1/drives/:id/files/delete-receipt", ({ world, user, params, query }) => {
  const op = receiptOp(query);
  if (!op) throw fail(400, "Luna couldn't check that move.");
  const r = receiptFor(world, op);
  if (!r || r.user_id !== (user?.id ?? "") || r.drive_id !== params.id) {
    throw fail(404, "Luna can't find that move.");
  }
  return { completed: r.completed, path: r.path, trash_path: r.trash_path };
});

del("/api/v1/drives/:id/files", ({ world, user, params, query }) => {
  const driveId = params.id;
  const path = requestPath(query.path);
  const op = receiptOp(query);
  const recorded = receiptFor(world, op);
  // A replay never deletes again: another client may have reused this path.
  // This answer also needs no grant on the path — the first delete revoked it.
  if (recorded?.completed) {
    if (recorded.user_id !== (user?.id ?? "") || recorded.drive_id !== driveId || recorded.path !== path) {
      throw fail(409, "That move belongs to a different file. Refresh Photos and try again.");
    }
    return { ok: true, trash_path: recorded.trash_path, receipt: "completed" };
  }
  if (recorded && (recorded.user_id !== (user?.id ?? "") || recorded.drive_id !== driveId || recorded.path !== path)) {
    throw fail(409, "That move belongs to a different file. Refresh Photos and try again.");
  }
  checkAccess(world, user, driveId, path, CAP_EDIT);
  checkNoForeignPrivate(world, user, driveId, path);
  needDrive(world, driveId);
  needWritable(world, driveId);
  if (!path) throw badPath();
  const fs = fsOf(world, driveId);
  // Photos are seeded as library rows (fake/photos.js), not as files on the
  // drive, so a path trashed from Photos may have no fs node yet. Treat it as
  // a file when it is in world.photos: real lunad's Trash works on the photo
  // file too. Keep the real-fs 404 for paths that are neither a file nor a
  // photo. Drop the library row as well, so the photo leaves the timeline and
  // the duplicates view on the next fetch.
  const photo = (world.photos || []).find((p) => p.drive_id === driveId && p.path === path);
  if (!fs.nodes[path] && photo) addFile(world, driveId, path, { size: photo.size ?? 1200 });
  if (!fs.nodes[path]) throw notFound();
  // Identity precondition: a path another client reused holds a different
  // file now, so a stale delete must refuse instead of trashing it.
  const expected = query.size == null ? null : Number(query.size);
  if (expected != null && Number.isFinite(expected) && fs.nodes[path].size !== expected) {
    throw changedPhoto();
  }
  // A listed photo also carries a token from its row and the generation that
  // capture returned. Both must still name this file, or this is a stale
  // confirmation that would trash a replacement at a reused path.
  const ident = typeof query.ident === "string" && query.ident ? query.ident : null;
  if (ident) {
    const token = photo
      ? photoToken(photo)
      : photoToken({ name: base(path), size: fs.nodes[path].size, taken_at: fs.nodes[path].modified });
    const captured = world.photoIdentities?.[photoIdentityKey(driveId, path)];
    const generation = typeof query.generation === "string" && query.generation ? query.generation : null;
    // Compare against the instance at the path right now: a same-token
    // replacement has a different fakeIdentity even if nobody re-captured it.
    // A delete without a generation cannot name the listed file at all.
    const currentGeneration = photoInstanceGeneration(fs.nodes[path], photo);
    if (ident !== token || !captured || !generation ||
        captured.generation !== generation || currentGeneration !== generation) {
      throw changedPhoto();
    }
  }
  const trashPath = moveToTrash(world, driveId, path);
  // Recorded only once the move landed: a lost answer can be reconciled by
  // op id without a second DELETE at a possibly reused path.
  if (op) recordReceipt(world, op, user, driveId, path, expected, trashPath);
  if (photo) {
    // The library row is the only record a generated photo has, so keep it on
    // the trash entry: Restore must put it back or it stays out of Photos and Duplicates.
    const { entry } = trashEntry(fs, trashPath);
    if (entry) entry.photo = { ...photo };
    world.photos = world.photos.filter((p) => p !== photo);
    // Trashing a photo drops its favorites and album refs (photos_indexer.rs:505
    // and remove_indexed_path). Clear them here too: a restore to the original
    // path must not resurrect a favorite or an album membership.
    if (entry) entry.photo.favorited = false;
    const key = photoKey(photo);
    for (const [id, keys] of Object.entries(world.albumItems || {})) {
      world.albumItems[id] = keys.filter((k) => k !== key);
      // An explicit cover that pointed at the trashed photo must move to a
      // surviving member (or be cleared when none is left), or a later Restore
      // to the same path makes the photo the cover again. Lunad does the same
      // repair in remove_indexed_path -> remove_album_items_for_path.
      const album = (world.albums || []).find((a) => a.id === id);
      if (album?.cover_key === key) album.cover_key = world.albumItems[id][0] || "";
    }
  }
  return { ok: true, trash_path: trashPath };
});

post("/api/v1/drives/:id/files/restore", ({ world, user, params, body }) => {
  const driveId = params.id;
  const path = requestPath(body.path);
  const dest = requestPath(body.dest);
  checkTrashItem(world, user, driveId, path);
  checkAccess(world, user, driveId, dest, CAP_UPLOAD);
  needDrive(world, driveId);
  const fs = fsOf(world, driveId);
  const { entry, sub } = trashEntry(fs, path);
  if (!entry) throw notFound();
  // Only whole top-level entries restore.
  if (sub) throw fail(400, "Luna can restore only a whole item from the trash, to a folder outside the trash.");
  if (isTrashPath(dest) || !dest) throw fail(400, "Luna can restore only a whole item from the trash, to a folder outside the trash.");
  if (!body.confirm_broaden && broadensAccess(world, driveId, path, driveId, parentOf(dest))) {
    throw fail(409, "Restoring here lets everyone with access to this folder open it.", "broadens_access");
  }
  needWritable(world, driveId);
  // Generated photos are library rows without fs nodes. Checking only the
  // filesystem would let a restore put a second photo at a path another row
  // already holds; lunad refuses when the destination exists.
  const photoAtDest = (world.photos || []).some((p) => p.drive_id === driveId && p.path === dest);
  if (fs.nodes[dest] || photoAtDest) throw fail(409, "A file or folder with this name is already there. Choose another name.");
  // The folders the item came from may be gone by now: make them again.
  ensureDirs(fs, parentOf(dest));
  for (const [rel, n] of Object.entries(entry.nodes)) fs.nodes[rel ? join(dest, rel) : dest] = n;
  // A trashed generated photo left its library row with the trash entry. Put it
  // back at the restored path, with the restored name, so Photos and Duplicates
  // show it again. Real files and other trash entries have no photo to restore.
  if (entry.photo) {
    world.photos ??= [];
    world.photos.push({ ...entry.photo, drive_id: driveId, path: dest, name: base(dest) });
  }
  fs.trash = fs.trash.filter((t) => t !== entry);
  return { ok: true };
});

post("/api/v1/drives/:id/files/purge", ({ world, user, params, body }) => {
  const driveId = params.id;
  const path = requestPath(body.path);
  const fs = () => fsOf(world, driveId);
  if (path === TRASH) {
    // Everyone empties only the entries they can see; someone else's private item stays.
    needDrive(world, driveId);
    checkTrashList(world, user, driveId);
    let keptBack = null;
    for (const row of trashRows(world, user, driveId, TRASH)) {
      const rel = `${TRASH}/${row.name}`;
      const held = privateHeld(world, driveId, rel);
      if (held.length) { keptBack ??= held; continue; }
      if (holdsUnreachablePrivate(world, user, driveId, rel)) continue;
      fs().trash = fs().trash.filter((t) => t.key !== row.name);
    }
    if (keptBack) throw holdsPrivateFailure(world, user, keptBack);
    return { ok: true };
  }
  checkTrashItem(world, user, driveId, path);
  checkNoForeignPrivate(world, user, driveId, path);
  needDrive(world, driveId);
  const { entry, sub } = trashEntry(fs(), path);
  if (!entry) throw notFound();
  if (sub) throw fail(400, "Luna only permanently removes files that are already in the trash.");
  fs().trash = fs().trash.filter((t) => t !== entry);
  return { ok: true };
});

// ── Uploads in one request (multipart) ──────────────────────────────────────
/** api/uploads.rs name_clash: a taken name needs a decision. */
function nameClash(kind) {
  const message = kind === "dir" ? "A folder with this name is already here. Choose another name." : kind ? "A file with this name is already here. Rename it or choose another." : "A file or folder with this name is already here. Choose another name.";
  return fail(409, message, "exists", kind ? { existing_kind: kind } : {});
}
const kindOf = (node) => (node.kind === "dir" ? "dir" : "file");
/** files::uploads::find_free_name: "name (1).ext", "name (2).ext", … */
const freeName = (fs, folder, name) => uniqueName(fs, folder, name);

const SAVE_FAIL = "That file name can't be used. Try renaming it.";
const TEXT_FILE = /\.(txt|md|markdown|json|csv|log|ya?ml|html?|css|js|xml)$/i;

/** Drive-level failures a write meets once the drive is chosen (plain_upload_error). */
function saveBlockers(world, driveId, bytes) {
  if (driveRow(world, driveId)?.state === "readonly") {
    throw fail(500, "Luna couldn't save this file. This drive is read-only.");
  }
  const free = world.summaries[driveId]?.free_bytes;
  if (free != null && bytes > free) throw fail(500, "Luna couldn't save this file. This drive is full, so free up space or choose another drive.");
}

post("/api/v1/drives/:id/files/upload", async ({ world, user, params, query, body, checkAbort }) => {
  const driveId = params.id;
  const folder = requestPath(query.path ?? body.path);
  checkAccess(world, user, driveId, folder, CAP_UPLOAD);
  const file = body.file;
  if (!file || typeof file === "string") throw fail(400, "Choose a file to upload first.");
  const refused = nameProblem(world, driveId, String(file.name || "file").trim());
  if (refused) throw refused;
  const name = (() => { try { return safeName(file.name || "file"); } catch { throw fail(400, SAVE_FAIL); } })();
  if (ILLEGAL.test(name)) throw fail(400, SAVE_FAIL);
  needDrive(world, driveId);
  const fs = fsOf(world, driveId);
  let path = join(folder, name);
  let finalName = name;
  const overwrite = query.overwrite === "1";
  const keepBoth = query.keep_both === "1" && !overwrite;
  if (fs.nodes[path]) {
    if (keepBoth) finalName = freeName(fs, folder, name);
    // A folder is never replaced by an upload: the client offers Keep both or Skip only.
    else if (!overwrite || fs.nodes[path].kind === "dir") throw nameClash(kindOf(fs.nodes[path]));
    else if (!hasCap(world, user, driveId, path, CAP_EDIT)) throw fail(403, "You don't have permission to change this file.");
  }
  path = join(folder, finalName);
  const size = file.size ?? 0;
  saveBlockers(world, driveId, size);
  const text = typeof file.text === "function" && size < 2_000_000 && TEXT_FILE.test(name) ? await file.text() : null;
  // An upload cancelled while it was being read changes nothing.
  checkAbort();
  ensureDirs(fs, folder);
  const old = fs.nodes[path];
  fs.nodes[path] = { kind: "file", size, modified: nowS(), ...(text != null ? { text } : { sample: "bin" }), ...(old?.private ? { private: true, owner: old.owner } : {}) };
  return { name: finalName, kind: "file", size, modified: fs.nodes[path].modified, hidden: false, caps: spread(world, user, driveId, path) };
});

// ── Uploads in pieces (api/uploads.rs) ──────────────────────────────────────
const MAX_FILE_BYTES = 1024 * 1024 * 1024 * 1024;
const NO_SAVE = "You don't have permission to save here.";

function uploadOf(world, user, id) {
  const u = world.uploads?.[id];
  if (!u) throw fail(404, "Luna can't find this upload. Upload the file again.");
  if (!isAdmin(user) && u.principal !== `user:${user.id}`) throw fail(403, "That upload belongs to someone else.");
  if (!hasCap(world, user, u.drive_id, u.path, CAP_UPLOAD)) throw fail(403, NO_SAVE);
  return u;
}

post("/api/v1/uploads", ({ world, user, body }) => {
  const driveId = body.drive_id;
  const folder = requestPath(body.path);
  if (!hasCap(world, user, driveId, folder, CAP_UPLOAD)) throw fail(403, NO_SAVE);
  if (Number(body.size) > MAX_FILE_BYTES) throw fail(400, "Luna can't accept files larger than 1 TB.");
  needDrive(world, driveId);
  const refused = nameProblem(world, driveId, String(body.name ?? "").trim());
  if (refused) throw refused;
  let name;
  try { name = safeName(body.name); } catch { throw fail(500, "Luna couldn't finish this upload. Check the drive and try again."); }
  // Look before taking the bytes: a taken name needs a decision, and a drive with too little room says so now.
  const taken = fsOf(world, driveId).nodes[join(folder, name)];
  if (taken && !body.on_conflict) throw nameClash(kindOf(taken));
  const free = world.summaries[driveId]?.free_bytes;
  if (free != null && free < (Number(body.size) || 0)) throw fail(507, "This file is larger than the free space on this drive. Free up some space and try again.");
  const id = nextId("up");
  world.uploads ??= {};
  world.uploads[id] = { id, drive_id: driveId, path: folder, name, size: Number(body.size) || 0, received: 0, principal: `user:${user.id}`, on_conflict: body.on_conflict || "" };
  return { upload_id: id, received: 0, size: world.uploads[id].size, name };
});

put("/api/v1/uploads/:id", ({ world, user, params, raw: chunk, headers }) => {
  const u = uploadOf(world, user, params.id);
  const m = /^bytes (\d+)-(\d+)(?:\/(\d+|\*))?$/.exec(headers["content-range"] || "");
  if (!m) throw fail(400, "Each chunk needs a Content-Range header (bytes start-end/total).");
  const start = Number(m[1]);
  const end = Number(m[2]);
  const length = chunk?.size ?? chunk?.byteLength ?? end - start + 1;
  if (length !== end - start + 1) throw fail(400, "The chunk size doesn't match its range.");
  if (end + 1 > u.size) throw fail(400, "That chunk doesn't fit this upload.");
  if (start <= u.received) u.received = Math.max(u.received, end + 1);
  return { upload_id: u.id, received: u.received };
});

post("/api/v1/uploads/:id/complete", ({ world, user, params, query }) => {
  const u = uploadOf(world, user, params.id);
  const overwrite = query.overwrite === "1";
  const keepBoth = query.keep_both === "1" && !overwrite;
  const fs = fsOf(world, u.drive_id);
  if (u.received !== u.size) throw fail(400, "That chunk doesn't fit this upload.");
  needDrive(world, u.drive_id);
  let name = u.name;
  let path = join(u.path, name);
  // A name that appeared since the upload began is decided here, and the session stays usable.
  if (fs.nodes[path]) {
    if (keepBoth) { name = freeName(fs, u.path, name); path = join(u.path, name); }
    else if (!overwrite || fs.nodes[path].kind === "dir") throw nameClash(kindOf(fs.nodes[path]));
    else if (!hasCap(world, user, u.drive_id, path, CAP_EDIT)) throw fail(403, "You don't have permission to change this file.");
  }
  saveBlockers(world, u.drive_id, 0);
  ensureDirs(fs, u.path);
  fs.nodes[path] = { kind: "file", size: u.size, modified: nowS(), sample: "bin" };
  delete world.uploads[u.id];
  return { name, kind: "file", size: u.size, modified: nowS(), hidden: false, caps: spread(world, user, u.drive_id, path) };
});

del("/api/v1/uploads/:id", ({ world, user, params }) => {
  const u = uploadOf(world, user, params.id);
  delete world.uploads[u.id];
  return { ok: true };
});

// ── Copy / move jobs (api/jobs.rs) ──────────────────────────────────────────
post("/api/v1/jobs", ({ world, user, body }) => enqueueJob(world, user, body));
get("/api/v1/jobs", ({ world, user, query }) => {
  tickJobs(world);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
  return visibleJobs(world, user).slice(-limit).reverse().map((j) => jobJson(world, j, user));
});
get("/api/v1/jobs/:id", ({ world, user, params }) => {
  tickJobs(world);
  return jobJson(world, findJob(world, user, params.id), user);
});
del("/api/v1/jobs/:id", ({ world, user, params }) => {
  tickJobs(world);
  cancelJob(world, findJob(world, user, params.id));
  return { ok: true };
});

// ── Search (api/search.rs) ──────────────────────────────────────────────────
/** About a dozen words around the first match, as lunad's snippet runs. */
function fakeSnippet(text, words) {
  const flat = text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  const at = Math.max(0, lower.indexOf(words[0]));
  const start = Math.max(0, flat.lastIndexOf(" ", Math.max(0, at - 40)));
  const end = Math.min(flat.length, at + 80);
  const piece = (start > 0 ? "…" : "") + flat.slice(start, end).trim() + (end < flat.length ? "…" : "");
  const parts = [];
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  for (const bit of piece.split(re)) {
    if (!bit) continue;
    parts.push({ text: bit, hit: words.includes(bit.toLowerCase()) });
  }
  return parts;
}

get("/api/v1/search", async ({ world, user, query }) => {
  const o = fsOpts(world).search;
  if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
  if (o.error) throw fail(500, o.error);
  const q = String(query.q || "").toLowerCase();
  if (q.trim().length < 2) throw fail(400, "Type at least 2 letters to search.");
  const words = q.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2);
  const hits = [];
  const contentHits = [];
  for (const driveId of Object.keys(world.fs || {})) {
    if (!driveReady(world, driveId)) continue;
    for (const [p, n] of Object.entries(world.fs[driveId].nodes)) {
      if (query.kind === "dir" && n.kind !== "dir") continue;
      if (query.kind === "file" && n.kind === "dir") continue;
      if (!hasCap(world, user, driveId, p, CAP_VIEW)) continue;
      const name = base(p).toLowerCase();
      const priv = privateBoundary(world, driveId, p);
      const row = { drive_id: driveId, path: p, parent: parentOf(p), name: base(p), kind: n.kind, size: n.size || 0, modified: n.modified, snippet: null, ...(priv ? { private: true } : {}) };
      if (words.every((w) => name.includes(w))) {
        hits.push({ ...row, match: "name" });
        continue;
      }
      // Words inside the file (lunad: content_fts). Snippets come only after the access check above.
      const text = n.kind === "dir" ? "" : String(n.text || "");
      if (text && words.every((w) => text.toLowerCase().includes(w))) {
        contentHits.push({ ...row, match: "content", snippet: fakeSnippet(text, words) });
      }
    }
  }
  hits.push(...contentHits);
  const limit = o.limit ?? 100;
  const contents = o.contentsLeft ? { contents_reading: true, contents_left: o.contentsLeft } : { contents_reading: false, contents_left: 0 };
  // The scan covers every configured drive. The loop above skips drives that
  // aren't plugged in and mounted, so report them as failed — that is what
  // makes the app show its "couldn't read N drive" hint.
  const drives = world.drives || [];
  const ids = drives.length ? drives.map((d) => d.id) : Object.keys(world.fs || {});
  const configured = ids.length;
  const ready = ids.filter((id) => driveReady(world, id)).length;
  const scan = {
    scanning: Boolean(o.scanning),
    drives_total: configured,
    drives_done: ready,
    drives_failed: Math.max(0, configured - ready),
    dirs_indexed: o.scanning ? 1200 : 100,
    ...contents,
  };
  return { hits: hits.slice(0, limit), close_only: false, truncated: hits.length > limit, incomplete: false, scan };
});

// ── Office editors: the fake has no document server ─────────────────────────
post("/api/v1/office/session", () =>
  fail(503, "This Luna can't open office files. Its editor isn't installed.", "office_unavailable"),
);


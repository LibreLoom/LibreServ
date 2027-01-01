// Photos: the library, albums, places, duplicates, favorites.
// World fields (all optional, created on first use so other areas never need them):
//   world.photos        array from fake/photos.js (default: a small library)
//   world.photoScan       { busy, scanForever, scanMs, found_count, drive_label, issues,
//                         failAfter, cameras, facets, dupes }
//   world.photoSearch     { [photoKey]: { ocr, meaning, shows } } searchable content
//   world.albums        album rows; world.albumItems[id] = photo keys in it
import { del, fail, get, patch, post, put, raw } from "../engine.js";
import { CAP, hasCap } from "../../../lib/access.js";
import { nextId } from "../world.js";
import { makePhotos, photoKey } from "../photos.js";

const state = (w) => {
  if (!w.photos) w.photos = makePhotos(60, { videoEvery: 12, favEvery: 9, undatedEvery: 25 });
  if (!w.albumItems) w.albumItems = {};
  if (!w.photoScan) w.photoScan = { busy: false, found_count: 0, drive_label: "", issues: [] };
  if (!w.photoPeople) {
    w.photoPeople = {
      enabled: true,
      memory_ok: true,
      scanning: false,
      left: 0,
      has_data: false,
      pending_drives: [],
      paused: null,
      people: [],
      hidden_people: [],
      faces: {},
      suggestions: {},
      person_faces: {},
    };
  }
  return w.photoScan;
};

const peopleState = (w) => {
  state(w);
  return w.photoPeople;
};

const faceKeyOf = (driveId, path) => `${driveId}\0${path}`;

/** Lets a scenario make an action fail after N successful calls ("fails partway"). */
function mayFail(g) {
  if (typeof g.failAfter !== "number") return null;
  if (g.failAfter <= 0) return fail(500, "Luna couldn't finish that. Some photos were changed before it stopped.");
  g.failAfter -= 1;
  return null;
}

const albumOf = (w, home, id) => w.albums.find((a) => a.id === id && a.home_drive_id === home);
const canManage = (a, u) => a.owner_user_id === u.id || u.role === "admin";
function canSee(w, a, u) {
  if (canManage(a, u)) return true;
  const subject = w.sharing?.subjects.find((s) =>
    s.kind === "album" && s.drive_id === a.home_drive_id && s.album_id === a.id);
  const grant = subject?.members.find((m) => m.user_id === u.id);
  return grant ? hasCap(grant.caps, CAP.VIEW) : (a.shared_with || []).includes(u.id);
}

function albumRow(w, a, user) {
  const keys = w.albumItems[a.id] || [];
  const cover = a.cover_key ? w.photos.find((p) => photoKey(p) === a.cover_key) : w.photos.find((p) => photoKey(p) === keys[0]);
  return {
    id: a.id,
    home_drive_id: a.home_drive_id,
    name: a.name,
    ...(canManage(a, user) ? { owner_user_id: a.owner_user_id } : {}),
    item_count: a.fakeCount ?? keys.length,
    cover_thumb: cover?.thumb || a.cover_thumb || "",
    created_at: a.created_at ?? Math.floor(Date.now() / 1000),
  };
}

get("/api/v1/photos/albums", ({ world, user }) => {
  state(world);
  return world.albums.filter((a) => canSee(world, a, user)).map((a) => {
    const row = albumRow(world, a, user);
    // The list never carries the owner; only the single-album answer does.
    delete row.owner_user_id;
    return row;
  });
});

post("/api/v1/photos/albums", ({ world, user, body }) => {
  const g = state(world);
  const name = String(body.name || "").trim();
  if (!name) return fail(400, "Give the album a name.");
  if (world.albums.some((a) => a.owner_user_id === user.id && a.name.toLowerCase() === name.toLowerCase())) {
    return fail(409, "You already have an album with that name.");
  }
  void g;
  const a = { id: nextId("al"), home_drive_id: "d1", name, owner_user_id: user.id, locked: false, created_at: Math.floor(Date.now() / 1000) };
  world.albums.push(a);
  world.albumItems[a.id] = [];
  return albumRow(world, a, user);
});

patch("/api/v1/photos/albums/:drive/:id", ({ world, user, params, body }) => {
  state(world);
  const a = albumOf(world, params.drive, params.id);
  if (!a) return fail(404, "That album no longer exists.");
  if (a.owner_user_id !== user.id && user.role !== "admin") return fail(403, "Only the person who made this album can change it.");
  if (body.name !== undefined) a.name = String(body.name).trim() || a.name;
  if (body.cover_path) a.cover_key = `${body.cover_drive_id}\0${body.cover_path}`;
  return albumRow(world, a, user);
});

del("/api/v1/photos/albums/:drive/:id", ({ world, user, params }) => {
  state(world);
  const a = albumOf(world, params.drive, params.id);
  if (!a) return fail(404, "That album no longer exists.");
  if (a.owner_user_id !== user.id && user.role !== "admin") return fail(403, "Only the person who made this album can delete it.");
  world.albums = world.albums.filter((x) => x !== a);
  delete world.albumItems[a.id];
  return {};
});

post("/api/v1/photos/albums/:drive/:id/items", ({ world, params, body }) => {
  const g = state(world);
  const a = albumOf(world, params.drive, params.id);
  if (!a) return fail(404, "That album no longer exists.");
  const denied = mayFail(g);
  if (denied) return denied;
  const set = new Set(world.albumItems[a.id] || []);
  for (const it of body.items || []) set.add(`${it.drive_id}\0${it.path}`);
  world.albumItems[a.id] = [...set];
  delete a.fakeCount;
  return { added: (body.items || []).length };
});

del("/api/v1/photos/albums/:drive/:id/items", ({ world, params, body }) => {
  const g = state(world);
  const a = albumOf(world, params.drive, params.id);
  if (!a) return fail(404, "That album no longer exists.");
  const denied = mayFail(g);
  if (denied) return denied;
  const gone = `${body.drive_id}\0${body.path}`;
  world.albumItems[a.id] = (world.albumItems[a.id] || []).filter((k) => k !== gone);
  delete a.fakeCount;
  return {};
});

// ── Library ─────────────────────────────────────────────────────────────────
const num = (v) => (v === undefined || v === "" ? null : Number(v));

const MATCH_ORDER = { name: 0, content: 1, meaning: 2, photo: 3, filter: 4 };

const searchWords = (raw) =>
  String(raw || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

function searchMeta(world, p) {
  const meta = world.photoSearch?.[photoKey(p)] || {};
  return {
    ocr: String(meta.ocr ?? ""),
    meaning: String(meta.meaning ?? ""),
    shows: String(meta.shows ?? ""),
  };
}

function snippetAround(text, words) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  let at = -1;
  for (const word of words) {
    const pos = lower.indexOf(word);
    if (pos >= 0 && (at < 0 || pos < at)) at = pos;
  }
  const center = at < 0 ? 0 : at;
  const start = Math.max(0, center - 48);
  const end = Math.min(clean.length, center + 96);
  const textPart = `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
  const parts = [];
  let cursor = 0;
  const lowerPart = textPart.toLowerCase();
  for (const word of words) {
    if (!word) continue;
    let from = cursor;
    for (;;) {
      const pos = lowerPart.indexOf(word, from);
      if (pos < 0) break;
      if (pos > cursor) parts.push({ text: textPart.slice(cursor, pos), hit: false });
      parts.push({ text: textPart.slice(pos, pos + word.length), hit: true });
      cursor = pos + word.length;
      from = cursor;
    }
  }
  if (cursor < textPart.length) parts.push({ text: textPart.slice(cursor), hit: false });
  return parts.length ? parts : [{ text: textPart, hit: false }];
}

function matchPhoto(world, p, rawQuery, quick) {
  const raw = String(rawQuery || "").trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const words = searchWords(raw);
  const hay = `${p.name} ${p.camera_make || ""} ${p.camera_model || ""} ${p.lens || ""} ${p.place_label || ""}`.toLowerCase();
  if (hay.includes(lower) || (words.length > 0 && words.every((w) => hay.includes(w)))) {
    return { match: "name" };
  }
  if (quick) return null;
  const meta = searchMeta(world, p);
  for (const [field, kind] of [["ocr", "content"], ["meaning", "meaning"], ["shows", "photo"]]) {
    const value = meta[field];
    if (!value) continue;
    const text = value.toLowerCase();
    if (!text.includes(lower) && !(words.length > 0 && words.every((w) => text.includes(w)))) continue;
    if (kind === "photo") return { match: "photo" };
    return { match: kind, snippet: snippetAround(value, words) };
  }
  return null;
}

function matches(w, p, q) {
  if (q.favorites === "true" && !p.favorited) return false;
  if (q.kind && p.kind !== q.kind) return false;
  if (q.undated === "true") return p.taken_at == null;
  if (q.from !== undefined && (p.taken_at == null || p.taken_at < Number(q.from))) return false;
  if (q.to !== undefined && (p.taken_at == null || p.taken_at > Number(q.to))) return false;
  if (q.camera_make && p.camera_make !== q.camera_make) return false;
  if (q.camera_model && p.camera_model !== q.camera_model) return false;
  if (q.lens && p.lens !== q.lens) return false;
  if (q.orientation) {
    const o = p.width > p.height ? "landscape" : p.width < p.height ? "portrait" : "square";
    if (o !== q.orientation) return false;
  }
  if (q.has_gps === "true" && p.lat == null) return false;
  if (q.has_gps === "false" && p.lat != null) return false;
  if (q.format && !p.name.toLowerCase().endsWith(`.${String(q.format).toLowerCase()}`)) return false;
  if (q.flash === "1" && !p.flash) return false;
  if (q.flash === "0" && p.flash) return false;
  const isoMin = num(q.iso_min), isoMax = num(q.iso_max);
  if ((isoMin != null && p.iso < isoMin) || (isoMax != null && p.iso > isoMax)) return false;
  const fMin = num(q.focal_min), fMax = num(q.focal_max);
  if ((fMin != null && p.focal_mm < fMin) || (fMax != null && p.focal_mm > fMax)) return false;
  const mp = num(q.min_megapixels);
  if (mp != null && (p.width * p.height) / 1e6 < mp) return false;
  const dMin = num(q.min_duration), dMax = num(q.max_duration);
  if (dMin != null && !(p.duration_secs >= dMin)) return false;
  if (dMax != null && !(p.duration_secs <= dMax)) return false;
  if (q.hour_from !== undefined || q.hour_to !== undefined) {
    if (p.taken_at == null) return false;
    const h = new Date(p.taken_at * 1000).getUTCHours();
    if (h < Number(q.hour_from ?? 0) || h > Number(q.hour_to ?? 23)) return false;
  }
  if (q.month_day) {
    if (p.taken_at == null) return false;
    if (new Date(p.taken_at * 1000).toISOString().slice(5, 10) !== q.month_day) return false;
  }
  if (q.album_membership) {
    const inAny = Object.values(w.albumItems).some((keys) => keys.includes(photoKey(p)));
    if (q.album_membership === "any" && !inAny) return false;
    if (q.album_membership === "none" && inAny) return false;
  }
  if (q.place_bbox) {
    const [x0, y0, x1, y1] = String(q.place_bbox).split(",").map(Number);
    if (p.lat == null || p.lon < x0 || p.lon > x1 || p.lat < y0 || p.lat > y1) return false;
  } else if (q.place) {
    if (placeKey(p) !== q.place) return false;
  }
  return true;
}

const placeKey = (p) => (p.lat == null ? "" : `${p.lat.toFixed(1)},${p.lon.toFixed(1)}`);

function listPhotoRows(world, user, query) {
  state(world);
  let pool = world.photos;
  if (query.album_id) {
    const a = albumOf(world, query.album_home, query.album_id);
    if (!a || !canSee(world, a, user)) throw Object.assign(new Error("gone"), { gone: true });
    const keys = new Set(world.albumItems[a.id] || []);
    pool = pool.filter((p) => keys.has(photoKey(p)));
  }
  const quick = query.quick === "1" || query.quick === "true";
  const rawQuery = query.q ? String(query.q) : "";
  const ranked = Boolean(rawQuery.trim());
  const rows = [];
  for (const p of pool) {
    if (!matches(world, p, query)) continue;
    if (ranked) {
      const hit = matchPhoto(world, p, rawQuery, quick);
      if (!hit) continue;
      rows.push({ photo: p, hit });
    } else {
      rows.push({ photo: p, hit: null });
    }
  }
  rows.sort((a, b) => {
    if (ranked) {
      const byMatch =
        (MATCH_ORDER[a.hit?.match] ?? 9) - (MATCH_ORDER[b.hit?.match] ?? 9);
      if (byMatch !== 0) return byMatch;
    }
    return (b.photo.taken_at ?? -1) - (a.photo.taken_at ?? -1);
  });
  return { rows, quick, ranked };
}

function listPhotos(world, user, query) {
  return listPhotoRows(world, user, query).rows.map(({ photo }) => photo);
}

get("/api/v1/photos", ({ world, user, query }) => {
  const g = state(world);
  if (g.vanishAlbum && g.vanishAlbum === query.album_id) {
    world.albums = world.albums.filter((a) => a.id !== g.vanishAlbum);
    g.vanishAlbum = null;
  }
  let listing;
  try { listing = listPhotoRows(world, user, query); } catch (e) {
    if (e.gone) return fail(404, "That album no longer exists.");
    throw e;
  }
  const limit = Math.min(Number(query.limit) || 80, 500);
  const offset = Number(query.offset) || 0;
  const pageRows = listing.rows.slice(offset, offset + limit);
  const items = pageRows.map(({ photo, hit }) => ({
    ...photo,
    ...(hit?.match ? { match: hit.match } : {}),
    ...(hit?.snippet ? { snippet: hit.snippet } : {}),
  }));
  const end = offset + items.length;
  return {
    items,
    has_more: end < listing.rows.length,
    next_offset: end,
    total: listing.rows.length,
    search: { quick: listing.quick, ranked: listing.ranked },
  };
});

get("/api/v1/photos/places", ({ world, user, query }) => {
  const found = listPhotos(world, user, { ...query, place: undefined, place_bbox: undefined }).filter((p) => p.lat != null);
  const groups = new Map();
  for (const p of found) {
    const k = placeKey(p);
    const g = groups.get(k) || { key: k, label: `Near ${p.lat.toFixed(1)}, ${p.lon.toFixed(1)}`, count: 0, lat: p.lat, lon: p.lon, cover_thumb: p.thumb };
    g.count += 1;
    groups.set(k, g);
  }
  return [...groups.values()];
});

get("/api/v1/photos/status", ({ world }) => {
  const g = state(world);
  if (g.busy && !g.scanForever) {
    const elapsed = Date.now() - (g.scanStarted || Date.now());
    const total = g.scanTotal ?? world.photos.length;
    g.found_count = Math.min(total, Math.floor((elapsed / (g.scanMs || 4000)) * total));
    if (elapsed >= (g.scanMs || 4000)) {
      g.busy = false;
      if (g.scanFailsAtEnd) g.issues = [{ kind: "drive_read", drive_id: "d1" }];
    }
  }
  const peopleReading = Boolean(g.peopleReading);
  return { busy: Boolean(g.busy), scanning: Boolean(g.busy), phase: g.phase ?? (g.busy ? "scanning" : "idle"), pending: g.pending ?? 0, search_reading: Boolean(g.searchReading), photos_unread: g.searchReading ? (g.photosUnread ?? 120) : 0, files_unread: g.searchReading ? (g.filesUnread ?? 140) : 0, people_reading: peopleReading, people_left: peopleReading ? (g.peopleLeft ?? 0) : null, drive_id: null, drive_label: g.drive_label || null, found_count: g.found_count || 0, issues: g.issues || [] };
});

get("/api/v1/photos/people", ({ world, query }) => {
  const p = peopleState(world);
  const all = query?.all === "1" || query?.all === "true";
  const hidden = query?.hidden === "1" || query?.hidden === "true";
  return {
    enabled: p.enabled,
    memory_ok: p.memory_ok,
    scanning: p.scanning,
    left: p.left ?? 0,
    people: (p.people ?? []).filter((entry) => all || entry?.kind !== "face"),
    hidden_people: hidden ? p.hidden_people ?? [] : [],
  };
});

get("/api/v1/photos/people/settings", ({ world }) => {
  const p = peopleState(world);
  return {
    enabled: p.enabled,
    memory_ok: p.memory_ok,
    has_data: p.has_data,
    pending_drives: p.pending_drives ?? [],
    scan: { left: p.left ?? 0, paused: p.paused ?? null },
  };
});

put("/api/v1/photos/people/settings", ({ world, body }) => {
  const p = peopleState(world);
  p.enabled = Boolean(body?.enabled);
  p.paused = p.enabled ? null : "People are off";
  return { ok: true, enabled: p.enabled };
});

del("/api/v1/photos/people", ({ world }) => {
  const p = peopleState(world);
  p.people = [];
  p.hidden_people = [];
  p.has_data = false;
  p.enabled = false;
  p.paused = "People are off";
  p.faces = {};
  p.person_faces = {};
  p.suggestions = {};
  const pending = p.pending_drives || [];
  p.pending_drives = [];
  return { pending_drives: pending };
});

get("/api/v1/photos/people/:id/suggestions", ({ world, params }) => ({
  suggestions: peopleState(world).suggestions?.[params.id] || [],
}));

get("/api/v1/photos/people/:id/faces", ({ world, params }) => ({
  faces: peopleState(world).person_faces?.[params.id] || [],
}));

put("/api/v1/photos/people/:id/name", ({ world, params, body }) => {
  const p = peopleState(world);
  const entry = [...(p.people || []), ...(p.hidden_people || [])].find((e) => e.id === params.id);
  if (!entry) return fail(404, "Luna can't find that person.");
  entry.name = String(body?.name || "").trim();
  entry.kind = "person";
  p.has_data = true;
  return { ok: true };
});

put("/api/v1/photos/people/:id/hidden", ({ world, params, body }) => {
  const p = peopleState(world);
  const hidden = Boolean(body?.hidden);
  const from = hidden ? p.people : p.hidden_people;
  const to = hidden ? p.hidden_people : p.people;
  const at = (from || []).findIndex((e) => e.id === params.id);
  if (at < 0) return fail(404, "Luna can't find that person.");
  const [entry] = from.splice(at, 1);
  entry.hidden = hidden ? true : undefined;
  if (!entry.name) delete entry.name;
  to.push(entry);
  return { ok: true };
});

post("/api/v1/photos/people/merge", ({ world, body }) => {
  const p = peopleState(world);
  const sourceId = body?.source_id;
  const targetId = body?.target_id;
  if (sourceId === targetId) return { ok: true };
  const findEntry = (id) => [...(p.people || []), ...(p.hidden_people || [])].find((e) => e.id === id);
  const source = findEntry(sourceId);
  if (!source) return fail(404, "Luna can't find the person to merge.");
  const target = findEntry(targetId);
  if (!target) {
    // Merging an unnamed group into a person token the fake has no row for
    // yet: keep one row under the target id so the next refresh is usable.
    source.id = targetId;
    source.kind = targetId.startsWith("p:") ? "person" : "group";
    if (!source.name) source.name = null;
    p.has_data = true;
    return { ok: true };
  }
  target.count = (target.count || 0) + (source.count || 0);
  p.people = (p.people || []).filter((e) => e.id !== sourceId);
  p.hidden_people = (p.hidden_people || []).filter((e) => e.id !== sourceId);
  p.has_data = true;
  return { ok: true };
});

post("/api/v1/photos/people/:id/split", ({ world, params, body }) => {
  const p = peopleState(world);
  const entry = [...(p.people || []), ...(p.hidden_people || [])].find((e) => e.id === params.id);
  if (!entry) return fail(404, "Luna can't find that person.");
  const picked = new Set(Array.isArray(body?.faces) ? body.faces : []);
  const faces = p.person_faces?.[params.id];
  if (Array.isArray(faces)) {
    p.person_faces[params.id] = faces.filter((face) => !picked.has(face.id));
  }
  const moved = Math.max(0, Math.min(entry.count || 0, picked.size));
  if (moved > 0) {
    entry.count = Math.max(0, (entry.count || 0) - moved);
    const newId = `g:d1:${nextId("split")}`;
    const group = {
      id: newId,
      kind: moved >= 2 ? "group" : "face",
      name: null,
      count: moved,
      can_edit: true,
      cover: null,
    };
    p.people = p.people || [];
    p.people.push(group);
    const movedFaces = Array.isArray(faces) ? faces.filter((face) => picked.has(face.id)) : [];
    if (movedFaces.length) {
      p.person_faces = p.person_faces || {};
      p.person_faces[newId] = movedFaces;
    }
  }
  return { ok: true };
});

get("/api/v1/photos/faces", ({ world, query }) => {
  const p = peopleState(world);
  const faces = query?.drive_id && query?.path
    ? p.faces?.[faceKeyOf(query.drive_id, query.path)] || []
    : [];
  return { faces, can_edit: true };
});

post("/api/v1/photos/faces/:face/not-person", ({ world, params, body }) => {
  const p = peopleState(world);
  for (const faces of Object.values(p.faces || {})) {
    const list = Array.isArray(faces) ? faces : [];
    const at = list.findIndex((f) => f.id === params.face);
    if (at >= 0) {
      list.splice(at, 1);
      break;
    }
  }
  if (body?.person_id) {
    p.person_faces = p.person_faces || {};
    for (const faces of Object.values(p.person_faces)) {
      if (!Array.isArray(faces)) continue;
      const at = faces.findIndex((f) => f.id === params.face);
      if (at >= 0) faces.splice(at, 1);
    }
  }
  return { ok: true };
});

get("/api/v1/photos/cameras", ({ world }) => {
  const g = state(world);
  if (g.cameras) return { cameras: g.cameras };
  const seen = new Map();
  for (const p of world.photos) {
    if (!p.camera_make && !p.camera_model) continue;
    const k = `${p.camera_make}|${p.camera_model}`;
    seen.set(k, { make: p.camera_make, model: p.camera_model, count: (seen.get(k)?.count || 0) + 1 });
  }
  return { cameras: [...seen.values()] };
});

get("/api/v1/photos/filter-facets", ({ world }) => {
  const g = state(world);
  if (g.facets !== undefined) return g.facets;
  const lenses = [...new Set(world.photos.map((p) => p.lens).filter(Boolean))];
  return { lenses, formats: [...new Set(world.photos.map((p) => p.name.split(".").pop().toLowerCase()))], iso: true, focal: true, flash: true, people: [] };
});

get("/api/v1/photos/duplicates", ({ world }) => {
  const g = state(world);
  const groups = new Map();
  for (const p of world.photos) {
    if (!p.dup) continue;
    (groups.get(p.dup) || groups.set(p.dup, []).get(p.dup)).push(p);
  }
  void g;
  return { groups: [...groups.entries()].map(([key, items]) => ({ key, name: items[0].name, items })) };
});

put("/api/v1/photos/favorites", ({ world, body }) => {
  const g = state(world);
  const denied = mayFail(g);
  if (denied) return denied;
  const p = world.photos.find((x) => x.drive_id === body.drive_id && x.path === body.path);
  if (!p) return fail(404, "That photo is no longer on Luna.");
  p.favorited = true;
  return {};
});
del("/api/v1/photos/favorites", ({ world, body }) => {
  state(world);
  const p = world.photos.find((x) => x.drive_id === body.drive_id && x.path === body.path);
  if (p) p.favorited = false;
  return {};
});

post("/api/v1/photos/download", ({ world, body }) => {
  const g = state(world);
  const denied = mayFail(g);
  if (denied) return denied;
  if (!Array.isArray(body?.items) || body.items.length === 0) {
    return fail(400, "Choose at least one photo to download.");
  }
  if (body.items.length > 200) {
    return fail(400, "You can download up to 200 photos at once. Select fewer and try again.");
  }
  const available = new Set(world.photos.map((photo) => `${photo.drive_id}\0${photo.path}`));
  const selected = body.items.filter(
    (item) => available.has(`${item.drive_id}\0${item.path}`),
  );
  if (selected.length === 0) {
    return fail(400, "None of those photos could be downloaded.");
  }
  return raw(
    Uint8Array.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    "application/zip",
    200,
    {
      "Content-Disposition": 'attachment; filename="photos.zip"',
    },
  );
});

get("/api/v1/photos/preview", ({ query }) => ({ ok: true, path: query.path }));

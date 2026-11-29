/* eslint-disable react-refresh/only-export-components -- page exports helpers used by tests */
import { lazy, startTransition, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { useReducedMotion } from "motion/react";
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Image as ImageIcon,
  Pencil,
  Plus,
  PlugZap,
  Share2,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { Link } from "react-router-dom";
import PathTrail from "@libreloom/ui/components/common/PathTrail.jsx";
import Page from "@libreloom/ui/components/ui/Page.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ShakeTarget from "@libreloom/ui/components/ui/ShakeTarget.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import ModalErrorNotice from "@libreloom/ui/components/common/ModalErrorNotice.jsx";
import useStrandedErrorToast from "../hooks/useStrandedErrorToast";
import usePageTitle from "../hooks/usePageTitle.js";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { useFileOps } from "../context/FileOpsContext.jsx";
import { driveSource } from "../lib/fileSource.jsx";
import { showPageLevelError } from "../lib/modalScopedError";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import PhotosToolbar from "../components/photos/PhotosToolbar.jsx";
import PhotosFilterSheet, {
  EMPTY_FILTERS,
  clearFilterChip,
  countActiveFilters,
  filterChipList,
  monthDayLabel,
  readSavedFilters,
} from "../components/photos/PhotosFilterSheet.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import ShareSheet from "../components/share/ShareSheet.jsx";
import PhotoTimeline, { dayKey } from "../components/photos/PhotoTimeline.jsx";
import PhotoLightbox, {
  ABOVE_LIGHTBOX_OVERLAY_CLASS,
} from "../components/photos/PhotoLightbox.jsx";
import AddToAlbumModal from "../components/photos/AddToAlbumModal.jsx";

import SelectionActionBar from "../components/photos/SelectionActionBar.jsx";
import DayJumpModal, {
  dayBoundsLocal,
  nearestDayKey,
} from "../components/photos/DayJumpModal.jsx";
import PhotoThumb from "../components/photos/PhotoThumb.jsx";
import { fetchListingAhead, takeListingPage } from "../components/photos/listingAhead.js";
import { TRASH_PATH } from "../lib/paths";
import SlidePages from "../components/common/SlidePages.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import useMultiSelect, { photoSelectionKey } from "../hooks/useMultiSelect.js";
import { useAuth } from "../context/AuthContext";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { perfCancel, perfDetailed, perfStart, perfWhenImagesShown } from "../lib/perf.js";
import { INDEXING_REFRESH_MAX_MS, INDEXING_REFRESH_MS, indexingRefreshDelay } from "../lib/photosIndexing.js";
import { useShortcut, useShortcutsSheet } from "@libreloom/ui/context/ShortcutsContext.jsx";
import { DRIVE_POLL_MS } from "../hooks/detectedDrives.js";
import {
  apiErrorMessage,
  apiFetch,
  deleteJson,
  getDrives,
  getJson,
  patchJson,
  postJson,
  putJson,
} from "../lib/api";

/** @typedef {import("../components/photos/PhotoThumb.jsx").PhotosPhoto} PhotosPhoto */

/** Blocks made in Possible duplicates release from that query, not the timeline. */
const DUPLICATES_QUERY_KEY = "photos-duplicates";

/**
 * A timeline refresh held until pagination settles. An unchanged poll tick
 * (`completion: false`) may be collapsed by the idle throttle; a real index
 * change may not, or its new photos would wait for a later poll.
 * @typedef {{ revision: string, completion: boolean }} PendingPhotosRefresh
 */

/**
 * An album as `/api/v1/photos/albums` returns it (`Album` in
 * `crates/lunad/src/photos/mod.rs`; the public projection drops the
 * cover/contrib fields).
 *
 * @typedef {{
 *   id: string,
 *   home_drive_id: string,
 *   owner_user_id?: string,
 *   name?: string,
 *   created_at?: number,
 *   cover_path?: string,
 *   cover_drive_id?: string,
 *   cover_thumb?: string,
 *   contrib_path?: string,
 *   item_count?: number,
 * }} PhotosAlbum
 */

const PHOTOS_DOWNLOAD_MAX = 200;
const PHOTOS_DOWNLOAD_FILENAME = "photos.zip";
/** A duplicate/On-this-day scan reads every accessible drive; cap it while idle. */
const IDLE_SCAN_DEDUPE_MS = INDEXING_REFRESH_MAX_MS;

/**
 * Save a download without buffering the whole response when the browser
 * supports the File System Access API. Older browsers use a Blob fallback.
 *
 * @param {Response} response
 * @param {string} filename
 * @param {FileSystemWritableFileStream|null} [writable]
 */
export async function saveDownloadResponse(response, filename, writable = null) {
  if (writable && response.body?.getReader) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        await writable.write(value);
      }
      await writable.close();
      return;
    } catch (error) {
      await reader.cancel().catch(() => {});
      await writable.abort().catch(() => {});
      throw error;
    }
  }
  if (writable) {
    try {
      await writable.abort();
    } catch {
      // The browser will clean up an unopened stream.
    }
  }

  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export async function openDownloadFile(filename) {
  const picker = globalThis.showSaveFilePicker;
  if (typeof picker !== "function") return null;
  const handle = await picker({
    suggestedName: filename,
    types: [{ description: "ZIP archive", accept: { "application/zip": [".zip"] } }],
  });
  return handle.createWritable();
}

async function abortDownloadFile(writable) {
  try {
    await writable?.abort?.();
  } catch {
    // The download error is the useful message for the person.
  }
}

export class PhotosDownloadError extends Error {}

export function downloadFailureDescription(error) {
  if (error instanceof PhotosDownloadError) return error.message;
  // apiFetch turns a failed request into an ApiError (status 0 when Luna can't be reached).
  if (typeof error?.status === "number") {
    return apiErrorMessage(error, "Luna couldn't prepare that download. Try again.");
  }
  if (error?.name === "NotAllowedError" || error?.name === "SecurityError") {
    return "This browser couldn't open a save location. Try the download again.";
  }
  if (error?.name === "QuotaExceededError") {
    return "This device couldn't save the file. Make sure the chosen save location has enough space.";
  }
  if (error?.name === "TypeError") {
    return "The download stopped. Check this device's connection to Luna and try again.";
  }
  return "Luna couldn't save the selected photos. Try again.";
}

export async function cancelDownloadResponse(response) {
  try {
    await response.body?.cancel?.();
  } catch {
    // The failed download message is the useful result for the person.
  }
}

export async function downloadErrorMessage(response) {
  try {
    const data = await response.json();
    if (typeof data?.error === "string" && data.error) return data.error;
  } catch {
    // Use the status below when the server did not return JSON.
  }
  return "Luna couldn't prepare that download. Try again.";
}

const placesUrlFor = (listUrl) =>
  listUrl.replace("/api/v1/photos?", "/api/v1/photos/places?");
/** Shared empty list so an unloaded places query keeps a stable prop identity. */
const NO_PLACES = [];

/**
 * Record the Trash entry identities for a batch's drives before any delete
 * runs. Trash entry names are wall-clock stamps that cannot be tied to this
 * attempt (browser and Luna clocks may disagree), so only a snapshot taken
 * this early can tell a later entry apart from one that was already there.
 * @param {PhotosPhoto[]} items
 * @returns {Promise<Record<string, Set<string>|null>>} names per drive; null when the listing failed
 */
async function snapshotTrashEntries(items) {
  /** @type {Record<string, Set<string>|null>} */
  const snapshot = {};
  const driveIds = [...new Set(items.map((p) => p.drive_id))];
  await Promise.all(driveIds.map(async (driveId) => {
    try {
      const res = await apiFetch(
        `/api/v1/drives/${encodeURIComponent(driveId)}/files?path=${encodeURIComponent(TRASH_PATH)}`,
      );
      if (!res.ok) {
        snapshot[driveId] = null;
        return;
      }
      const rows = await res.json();
      snapshot[driveId] = new Set(
        (Array.isArray(rows) ? rows : []).map((row) => String(row?.name)),
      );
    } catch {
      // No snapshot means no later listing can prove a new entry.
      snapshot[driveId] = null;
    }
  }));
  return snapshot;
}

/**
 * The pre-delete Trash baseline for one photo. A photo whose earlier delete
 * landed but whose probe failed keeps its own baseline across dialogs; using a
 * sibling's would already contain this photo's entry and turn its lost delete
 * response into a retry that can never be reconciled.
 * @param {PhotosPhoto} photo
 * @param {Record<string, Set<string>|null>|undefined} snapshot the batch's drive-keyed snapshot
 * @param {Map<string, Set<string>|null>|undefined} [retained] per-photo baselines
 */
function trashBaselineFor(photo, snapshot, retained) {
  return retained?.get(photoSelectionKey(photo)) || snapshot?.[photo.drive_id];
}

/**
 * Carry a batch's original snapshot into its retries. Re-listing Trash before
 * a retry would record an entry left by a landed-but-unconfirmed delete as
 * preexisting, so that photo's own 404 could never be reconciled and it would
 * strand every later photo on every retry. Only photos with neither a carried
 * drive snapshot nor their own retained baseline need a fresh listing.
 * @param {PhotosPhoto[]} items
 * @param {Record<string, Set<string>|null>|undefined} carried
 * @param {Map<string, Set<string>|null>} [retained]
 * @returns {Promise<Record<string, Set<string>|null>>}
 */
async function snapshotForTrashBatch(items, carried, retained) {
  /** @type {Record<string, Set<string>|null>} */
  const snapshot = { ...(carried || {}) };
  // A drive whose first listing failed has no evidence to carry: recapture it
  // on retry, or a delete that lands later can never be reconciled.
  for (const key of Object.keys(snapshot)) if (snapshot[key] === null) delete snapshot[key];
  // Kept out of the drive-keyed snapshot on purpose: two photos on one drive
  // can hold different baselines, and the last write would hide the first
  // photo's own entry from its probe. Each photo reads its own via
  // trashBaselineFor instead.
  const fresh = items.filter((p) =>
    !Object.prototype.hasOwnProperty.call(snapshot, p.drive_id)
    && !retained?.get(photoSelectionKey(p)),
  );
  if (fresh.length) Object.assign(snapshot, await snapshotTrashEntries(fresh));
  return snapshot;
}

/**
 * A missing original path alone is not proof a delete landed: a concurrent
 * rename also makes stat answer 404 `not_found` without creating a Trash
 * entry. Require a NEW entry whose original_path matches the photo, compared
 * by identity against the batch's start snapshot — never by wall-clock names.
 * An unreadable listing fails safe and keeps the photo in the retry list.
 * @param {PhotosPhoto} photo
 * @param {Record<string, Set<string>|null>} snapshot
 * @param {Map<string, Set<string>|null>} [retained]
 */
async function trashHasNewEntry(photo, snapshot, retained) {
  const before = trashBaselineFor(photo, snapshot, retained);
  if (!before) return false;
  try {
    const res = await apiFetch(
      `/api/v1/drives/${encodeURIComponent(photo.drive_id)}/files?path=${encodeURIComponent(TRASH_PATH)}`,
    );
    if (!res.ok) return false;
    const rows = await res.json();
    if (!Array.isArray(rows)) return false;
    return rows.some((row) =>
      row?.original_path === photo.path && !before.has(String(row?.name))
    );
  } catch {
    return false;
  }
}

// lunad keeps a delete receipt for one day. An id older than that can no
// longer prove a landed move, so reusing it would turn a retry into a fresh
// delete of whatever now sits at the path. The timestamp travels in the id so
// every tab agrees on when that window closed.
const DELETE_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;

// Past lunad's receipt window the id cannot prove whether a move landed. The
// path may now hold someone else's file, so the photo is reported as blocked
// instead of being deleted again with a stale or freshly minted id.
const EXPIRED_MOVE_MESSAGE = "Luna can't check that move anymore. Refresh Photos and try again.";
const UNINDEXED_PHOTO_MESSAGE = "Luna can't check that photo yet. Refresh Photos and select it again.";

/** @returns {string} a fresh id for one move, stable across its retries */
function newOperationId() {
  const suffix =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return `${Date.now()}-${suffix}`;
}

/** @param {string|undefined} opId @returns {boolean} */
function operationIdExpired(opId) {
  if (!opId) return true;
  const at = Number(opId.slice(0, opId.indexOf("-")));
  return !Number.isFinite(at) || Date.now() - at >= DELETE_RECEIPT_TTL_MS;
}

/**
 * The identity a refresh must change before a blocked path may be tried
 * again. A confirmation can still hold the row from a stale grid after a
 * failed refresh; size, name, taken-at and the indexed generation are the
 * row's own facts. A reindex keeps the display facts but publishes a new
 * generation, which is what proves the stale row is gone.
 * @param {PhotosPhoto} photo
 * @returns {string}
 */
function photoFingerprint(photo) {
  return [photo.name, photo.size, photo.taken_at, listedGeneration(photo)].join("\0");
}

/**
 * Identity token from the row lunad listed this photo as. A file of the same
 * size at the same path carries different metadata, so the token lets the
 * DELETE name the exact row the selection came from: a replacement cannot
 * inherit a stale selection. Kept in step with `photo_index_identity` in
 * `files/mod.rs`, which rebuilds it from the current index row.
 * @param {PhotosPhoto} photo
 * @returns {string}
 */
function photoIdentityToken(photo) {
  return [
    photo.name,
    photo.size,
    photo.taken_at,
    photo.kind,
    photo.width,
    photo.height,
    photo.camera_make,
    photo.camera_model,
    photo.lens,
    photo.iso,
    photo.flash,
    photo.duration_secs,
  ]
    .map((value) => (value === undefined || value === null ? "" : String(value)))
    .join("\0");
}

/**
 * Generation lunad stored when it indexed this listing row. The shared photo
 * type describes server rows, so this extra field is read here.
 * @param {PhotosPhoto} photo
 * @returns {string|undefined}
 */
function listedGeneration(photo) {
  return /** @type {{ generation?: string }} */ (photo).generation;
}

/**
 * lunad answers an expired op at DELETE time too: the check at the start of a
 * batch cannot see a receipt that ages out while a probe or delete is in
 * flight. The reply carries a stable code; older daemons only send the
 * matching plain-language message.
 * @param {any} err
 * @returns {boolean}
 */
function isExpiredReceiptError(err) {
  return (
    err?.status === 409 &&
    (err?.code === "expired_receipt" || err?.message === EXPIRED_MOVE_MESSAGE)
  );
}

/**
 * Ask lunad whether this operation already landed. The receipt is keyed by the
 * id the client made when the batch started, needs no grant on the original
 * path, and survives a Member's grant being revoked by the delete. A missing
 * receipt (an older daemon, or a lost request) is a miss: the caller falls back
 * to the stat + Trash probe. An id past lunad's receipt window is a miss too.
 * @param {PhotosPhoto} photo
 * @param {string|undefined} opId
 * @returns {Promise<boolean>}
 */
async function deleteReceiptCompleted(photo, opId) {
  if (operationIdExpired(opId)) return false;
  try {
    const res = await apiFetch(
      `/api/v1/drives/${encodeURIComponent(photo.drive_id)}/files/delete-receipt?op=${encodeURIComponent(opId)}`,
    );
    if (!res.ok) return false;
    const body = await res.json();
    return body?.completed === true;
  } catch {
    return false;
  }
}

/**
 * Reconcile a delete whose answer was lost. A completed receipt is proof on
 * its own — the original path may now hold someone else's replacement, and a
 * Member cannot stat or list the original path after its grant was revoked.
 * Without one, the path must be gone and Trash must hold a NEW entry for this
 * photo. A Member who had a direct grant gets 403, not 404, once lunad revokes
 * that grant on deletion, so a 403 also counts the path as gone — but only a
 * new Trash entry, compared with the photo's own retained baseline, proves it
 * was this move and not an unrelated refusal. Every other answer fails safe.
 * `receiptSettled` says whether lunad confirmed the receipt, which is the only
 * proof that the bookkeeping around the move finished. A fallback success with
 * an unsettled receipt keeps the operation id so a later probe can repair it.
 * @param {PhotosPhoto} photo
 * @param {Record<string, Set<string>|null>|undefined} snapshot
 * @param {Map<string, Set<string>|null>} retained
 * @param {string|undefined} [opId]
 * @returns {Promise<{ moved: boolean, receiptSettled: boolean }>}
 */
async function probeTrashMove(photo, snapshot, retained, opId) {
  if (await deleteReceiptCompleted(photo, opId)) {
    return { moved: true, receiptSettled: true };
  }
  let pathGone = false;
  try {
    const probe = await apiFetch(
      `/api/v1/drives/${encodeURIComponent(photo.drive_id)}/files/stat?path=${encodeURIComponent(photo.path)}`,
    );
    if (probe.status === 404) {
      // apiFetch returns the raw Response: the code lives in the JSON body.
      // A code-less or unreadable 404 is ambiguous, not evidence.
      const body = await probe.json().catch(() => null);
      pathGone = body?.code === "not_found";
    } else if (probe.status === 403) {
      // The file grant was revoked by the delete. Only the Trash listing can
      // tell a landed move from a permission refusal unrelated to this batch.
      pathGone = true;
    }
  } catch {
    return { moved: false, receiptSettled: false };
  }
  if (!pathGone) return { moved: false, receiptSettled: false };
  const moved = await trashHasNewEntry(
    photo,
    /** @type {Record<string, Set<string>|null>} */ (snapshot),
    retained,
  );
  return { moved, receiptSettled: false };
}

const loadPlacesMap = () => import("../components/photos/PlacesMap.jsx");
const PlacesMap = lazy(loadPlacesMap);

/** @param {{ owner_user_id?: string }|null|undefined} album @param {{ id?: string, role?: string }|null|undefined} user */
function canManageAlbum(album, user) {
  if (!album || !user) return false;
  return user.role === "admin" || album.owner_user_id === user.id;
}

const SEGMENTS = [
  { value: "library", label: "Library" },
  { value: "albums", label: "Albums" },
  { value: "places", label: "Places" },
  { value: "favorites", label: "Favorites" },
];

const SEGMENT_IDS = SEGMENTS.map((s) => s.value);
const DEFAULT_SEGMENT = "library";
const GRID_COLS_KEY = "luna.photos.gridCols";
const ON_THIS_DAY_DISMISS_KEY = "luna.photos.onThisDay.dismissed";

/**
 * Today's `MM-DD` plus a `to` bound (last second of yesterday) that keeps
 * today's own photos out — "On this day" is for previous years.
 * @param {Date} [now]
 */
export function onThisDayFilter(now = new Date()) {
  const ymd = dayKey(Math.floor(now.getTime() / 1000));
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return { mmdd: ymd.slice(5), to: Math.floor(startOfToday.getTime() / 1000) - 1 };
}

/**
 * Resolve a `monthDay` filter value to the `MM-DD` lunad expects: "today"
 * tracks the current date (a saved "On this day" filter always means today),
 * an explicit "MM-DD" passes through.
 * @param {string} [value]
 * @param {Date} [now]
 */
export function resolveMonthDay(value, now = new Date()) {
  if (!value) return "";
  if (value === "today") return onThisDayFilter(now).mmdd;
  return /^\d{2}-\d{2}$/.test(value) ? value : "";
}

function readOnThisDayDismissed() {
  try {
    return (
      localStorage.getItem(ON_THIS_DAY_DISMISS_KEY) ===
      dayKey(Math.floor(Date.now() / 1000))
    );
  } catch {
    return false;
  }
}

/**
 * Build the photos list URL. Bool query flags must be `true`/`false` —
 * lunad's serde query parser rejects `1`/`0` (Favorites used to 400).
 *
 * @param {{
 *   q?: string,
 *   favorites?: boolean,
 *   albumId?: string,
 *   albumHome?: string,
 *   place?: string,
 *   placeBbox?: string,
 *   from?: number,
 *   to?: number,
 *   kind?: string,
 *   cameraMake?: string,
 *   cameraModel?: string,
 *   orientation?: string,
 *   hasGps?: string,
 *   format?: string,
 *   hourFrom?: string|number,
 *   hourTo?: string|number,
 *   isoMin?: string|number,
 *   isoMax?: string|number,
 *   focalMin?: string|number,
 *   focalMax?: string|number,
 *   flash?: string,
 *   minMegapixels?: string|number,
 *   minDuration?: string|number,
 *   maxDuration?: string|number,
 *   lens?: string,
 *   undated?: boolean,
 *   albumMembership?: string,
 *   monthDay?: string,
 *   limit?: number,
 *   offset?: number,
 * }} opts
 */
export function photosUrl({
  q,
  favorites,
  albumId,
  albumHome,
  place,
  placeBbox,
  from,
  to,
  kind,
  cameraMake,
  cameraModel,
  orientation,
  hasGps,
  format,
  hourFrom,
  hourTo,
  isoMin,
  isoMax,
  focalMin,
  focalMax,
  flash,
  minMegapixels,
  minDuration,
  maxDuration,
  lens,
  undated,
  albumMembership,
  monthDay,
  limit,
  offset,
} = {}) {
  const params = new URLSearchParams();
  params.set("limit", String(limit || 80));
  params.set("offset", String(offset || 0));
  if (q) params.set("q", q);
  if (favorites) params.set("favorites", "true");
  if (albumId) params.set("album_id", albumId);
  if (albumHome) params.set("album_home", albumHome);
  if (placeBbox) params.set("place_bbox", placeBbox);
  else if (place) params.set("place", place);
  if (typeof from === "number") params.set("from", String(from));
  if (typeof to === "number") params.set("to", String(to));
  if (kind) params.set("kind", kind);
  if (cameraMake) params.set("camera_make", cameraMake);
  if (cameraModel) params.set("camera_model", cameraModel);
  if (orientation) params.set("orientation", orientation);
  if (hasGps === "yes") params.set("has_gps", "true");
  if (hasGps === "no") params.set("has_gps", "false");
  if (format) params.set("format", format);
  if (hourFrom !== "" && hourFrom != null) params.set("hour_from", String(hourFrom));
  if (hourTo !== "" && hourTo != null) params.set("hour_to", String(hourTo));
  if (isoMin !== "" && isoMin != null) params.set("iso_min", String(isoMin));
  if (isoMax !== "" && isoMax != null) params.set("iso_max", String(isoMax));
  if (focalMin !== "" && focalMin != null) params.set("focal_min", String(focalMin));
  if (focalMax !== "" && focalMax != null) params.set("focal_max", String(focalMax));
  if (flash === "on") params.set("flash", "1");
  if (flash === "off") params.set("flash", "0");
  if (flash === "1" || flash === "0") params.set("flash", flash);
  if (minMegapixels !== "" && minMegapixels != null) {
    params.set("min_megapixels", String(minMegapixels));
  }
  if (minDuration !== "" && minDuration != null) params.set("min_duration", String(minDuration));
  if (maxDuration !== "" && maxDuration != null) params.set("max_duration", String(maxDuration));
  if (lens) params.set("lens", lens);
  if (undated) params.set("undated", "true");
  if (albumMembership === "any" || albumMembership === "none") {
    params.set("album_membership", albumMembership);
  }
  if (monthDay) params.set("month_day", monthDay);
  return `/api/v1/photos?${params}`;
}

/**
 * Encode a photoSelectionKey ("drive\0path") for the `p` hash param. `|` never
 * survives encodeURIComponent, so it is a safe separator.
 * @param {string} key
 */
export function photoHashParam(key) {
  const i = (key || "").indexOf("\0");
  const drive = i >= 0 ? key.slice(0, i) : key;
  const path = i >= 0 ? key.slice(i + 1) : "";
  return `${encodeURIComponent(drive)}|${encodeURIComponent(path)}`;
}

/**
 * Parse Photos deep-link hash without breaking segment ids. Any head may carry
 * `?y=<scrollY>` and `p=<drive>|<path>` so reloads restore scroll + open photo.
 * @param {string} hash
 * @returns {{ segment: string, day?: string, albumHome?: string, albumId?: string, onThisDay?: boolean, y?: number, photo?: string }}
 */
export function parsePhotosHash(hash) {
  const raw = (hash || "").replace(/^#/, "");
  if (!raw) return { segment: DEFAULT_SEGMENT };
  const qIdx = raw.indexOf("?");
  const head = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const query = qIdx >= 0 ? raw.slice(qIdx + 1) : "";
  const extra = /** @type {{ y?: number, photo?: string }} */ ({});
  for (const part of query.split("&")) {
    if (part.startsWith("y=")) {
      const n = Number(part.slice(2));
      if (Number.isFinite(n) && n > 0) extra.y = Math.round(n);
    } else if (part.startsWith("p=")) {
      const v = part.slice(2);
      const sep = v.indexOf("|");
      try {
        extra.photo =
          sep >= 0
            ? `${decodeURIComponent(v.slice(0, sep))}\0${decodeURIComponent(v.slice(sep + 1))}`
            : decodeURIComponent(v);
      } catch {
        /* ignore */
      }
    }
  }
  if (head.startsWith("day/")) {
    const day = head.slice(4);
    return { segment: "library", day, ...extra };
  }
  if (head === "onthisday") return { segment: "library", onThisDay: true, ...extra };
  if (head.startsWith("albums/")) {
    const rest = head.slice("albums/".length);
    const [home, id] = rest.split("/");
    if (home && id) return { segment: "albums", albumHome: home, albumId: id, ...extra };
    return { segment: "albums", ...extra };
  }
  if (SEGMENT_IDS.includes(head)) return { segment: head, ...extra };
  return { segment: DEFAULT_SEGMENT };
}

/** Timeline thumbnails, for the W7/W8 timing in luna/perf. */
const TIMELINE_THUMBS = '[data-slot="photo-timeline"] img';

function readGridCols() {
  try {
    const n = Number(localStorage.getItem(GRID_COLS_KEY));
    if ([3, 4, 5, 6].includes(n)) return n;
  } catch {
    /* ignore */
  }
  return 6;
}

export default function PhotosPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const queryClient = useQueryClient();
  const initialHash =
    typeof window !== "undefined" ? parsePhotosHash(window.location.hash) : { segment: DEFAULT_SEGMENT };

  const [segment, setSegment] = useState(initialHash.segment || DEFAULT_SEGMENT);
  const activeSegment = SEGMENT_IDS.includes(segment) ? segment : DEFAULT_SEGMENT;
  const segmentOrder = SEGMENT_IDS.indexOf(activeSegment);
  const [error, setError] = useState(null);
  // Why a dead album view was left — shown on the Albums list after the eject.
  const [albumExitNotice, setAlbumExitNotice] = useState(/** @type {string|null} */ (null));
  const { addToast } = useToast();
  const fileOps = useFileOps();
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filterFocus, setFilterFocus] = useState("");
  const shortcutsSheet = useShortcutsSheet();
  const [duplicatesView, setDuplicatesView] = useState(false);
  const [filters, setFilters] = useState(() => {
    const init =
      /** @type {import("../components/photos/PhotosFilterSheet.jsx").PhotosFilters} */ ({
        ...EMPTY_FILTERS,
        monthDay: initialHash.onThisDay ? "today" : "",
      });
    // `#day/YYYY-MM-DD` is just a single-day date range.
    if (initialHash.day && dayBoundsLocal(initialHash.day)) {
      init.dateFrom = initialHash.day;
      init.dateTo = initialHash.day;
    }
    return init;
  });
  const [placesDrawMode, setPlacesDrawMode] = useState(false);
  const [albumView, setAlbumView] = useState(/** @type {PhotosAlbum|null} */ (null));
  // Cosmetic only — a smart album IS its filters; this just keeps its name
  // in the detail chrome and album-name prefill.
  const [viewLabel, setViewLabel] = useState(/** @type {string|null} */ (null));
  const [onThisDayDismissed, setOnThisDayDismissed] = useState(readOnThisDayDismissed);
  const [lightbox, setLightbox] = useState(/** @type {{ key: string }|null} */ (null));
  const [slideshow, setSlideshow] = useState(false);
  const [sharePhoto, setSharePhoto] = useState(null);
  // The lightbox dialog holds only the photo. Its operation id is made when
  // the person confirms, so cancelling and waiting a day never leaves a stale
  // id behind: a fresh confirmation gets a fresh id.
  const [trashPhoto, setTrashPhoto] = useState(
    /** @type {{ photo: PhotosPhoto }|null} */ (null),
  );
  // `before` is the batch's original Trash snapshot, carried through retries
  // so an entry created by a lost delete still counts as new on the retry.
  // `ops` holds one id per photo, made when the batch is confirmed and sent
  // with every DELETE so a lost answer can be reconciled by receipt, without
  // touching a path another client may have reused. An unresolved move keeps
  // its id in `trashOpRef`, so reopening the dialog reuses that receipt instead
  // of making a fresh id that would let a replacement at the path be trashed.
  // `skipped` travels with it so the warning is still reported when the batch
  // only settles on a later attempt; so does `blocked`, for photos whose id
  // outlived its receipt and which must not be retried from a stale grid.
  const [trashBulk, setTrashBulk] = useState(
    /** @type {{ items: PhotosPhoto[], before?: Record<string, Set<string>|null>, skipped?: PhotosPhoto[], ops?: Map<string, string>, blocked?: PhotosPhoto[] }|null} */ (null),
  );
  // The bulk-trash dialog can be dismissed (Cancel, X, Escape) while its
  // deletes are still running, then opened again for a different selection.
  // The token comes from a counter that never resets; a separate flag says
  // whether a dialog is open. A late result from the old batch then cannot
  // close or overwrite the newer dialog even if the counter had that value on
  // an earlier open.
  const trashBulkTokenRef = useRef(0);
  const trashBulkOpenRef = useRef(false);
  // A landed delete whose reconciliation probe failed stays in the retry list.
  // Keep its pre-delete Trash snapshot keyed by photo identity: two photos on
  // one drive can land in separate batches, and a shared drive baseline would
  // already hold the first photo's entry when its own probe runs.
  const trashBaselineRef = useRef(/** @type {Map<string, Set<string>|null>} */ (new Map()));
  // Paired with `trashBaselineRef`: an op id lives here from the moment its
  // DELETE is attempted until the move is confirmed, so a dialog dismissed
  // with a lost answer and then reopened asks lunad for the original receipt.
  // Cancelling before the attempt stores nothing; a later confirmation gets a
  // new id instead of one that may have aged past the receipt window.
  const trashOpRef = useRef(/** @type {Map<string, string>} */ (new Map()));
  // A path whose receipt can no longer prove a move stays blocked until a
  // successful fetch STARTED after the block supplies a row with a NEW
  // identity. Cancelling a dialog, waiting out a timer, or switching to a view
  // that merely has a cached row must not release it: the stale row can still
  // be selected, and a fresh id would then trash a same-size replacement.
  // `startedAt` is the request's start (not `dataUpdatedAt`, which records the
  // commit), and `queryKey` binds the release to the view that supplied the row.
  const blockedTrashPathsRef = useRef(
    /** @type {Map<string, { fingerprint: string, startedAt: number, queryKey: string }>} */ (
      new Map()
    ),
  );
  // The exact row a post-block refresh used to release a path. Confirmations
  // bind to this row, never to a cached copy from Duplicates or another view.
  const refreshedTrashRowsRef = useRef(/** @type {Map<string, PhotosPhoto>} */ (new Map()));
  const [trashAlbum, setTrashAlbum] = useState(null);
  const [shareAlbum, setShareAlbum] = useState(null);
  const [albumPick, setAlbumPick] = useState(/** @type {object[]|null} */ (null));
  // Set when someone chooses "Add photos" from an empty album: the next
  // selection goes straight into that album instead of opening the picker.
  const [addToAlbumTarget, setAddToAlbumTarget] = useState(/** @type {PhotosAlbum|null} */ (null));
  const [newAlbumOpen, setNewAlbumOpen] = useState(false);
  const [newAlbumName, setNewAlbumName] = useState("");
  const [newAlbumSeed, setNewAlbumSeed] = useState(/** @type {object[]|null} */ (null));
  const [shareAfterCreate, setShareAfterCreate] = useState(false);
  const [renameAlbum, setRenameAlbum] = useState(null);
  const [renameValue, setRenameValue] = useState("");
  const [jumpOpen, setJumpOpen] = useState(false);
  const [jumpTarget, setJumpTarget] = useState(
    /** @type {{ ymd: string, label: string }|null} */ (null),
  );
  // The list a pending jump belongs to. A failed page leaves the jump armed;
  // without this, switching segments would page and scroll a different list
  // for that old date. Bound during render so no effect ever runs for a stale
  // list, while a jump on its own list still resumes after Try again.
  const jumpListRef = useRef(/** @type {string|null} */ (null));
  const jumpPagesRef = useRef(0);
  // The day-header scroll is queued on an animation frame after the jump
  // finishes. Keep its id so a list change can stop it before the page slide
  // swaps in another timeline with the same day ids.
  const jumpScrollRef = useRef(0);
  const activePageKeyRef = useRef("");
  const [columns, setColumns] = useState(readGridCols);
  const dropZoneRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const scrollPosRef = useRef(0);
  const restoreRef = useRef({
    y: initialHash.y || 0,
    photo: initialHash.photo || null,
    // A `p=` or `y=` under `#albums/…` belongs to that album's own list, not
    // the whole library. Hold it until the album (and its own list) is here.
    album:
      (initialHash.photo || initialHash.y) && initialHash.albumId
        ? { home: initialHash.albumHome, id: initialHash.albumId }
        : null,
    pages: 0,
    done: !(initialHash.y > 0 || initialHash.photo),
  });
  // Bumped when a hashchange re-arms the restore above, so the restore
  // effect re-runs even when no query data moved.
  const [restoreTick, setRestoreTick] = useState(0);
  // `restoreRef.done` is a ref flip, so the queued-refresh effect needs a state
  // change to re-check its hold when a deep link finishes paging.
  const [restoreDoneTick, setRestoreDoneTick] = useState(0);
  // A scan that finishes mid-restore can queue its refresh while the old
  // listing is still paging. The refresh may be the only thing that reveals a
  // photo indexing just added to a cached page, so hold `p=` through that one
  // refresh rather than declaring the photo missing. The flag bounds the hold
  // to a single refresh per restore; a genuinely missing photo must not stick.
  const restoreRefreshHandoffRef = useRef(false);
  // `#albums/<home>/<id>` names an album, not an object — the hash can only
  // open the album once the albums query has delivered it.
  const pendingAlbumRef = useRef(
    initialHash.albumId
      ? { home: initialHash.albumHome, id: initialHash.albumId }
      : null,
  );
  // The album we last revalidated the cached list for. A link to an album
  // shared since the last fetch misses the cache; revalidate once so a stale
  // answer cannot declare the link dead, without refetching on every render.
  const albumRevalidatedRef = useRef(/** @type {string|null} */ (null));
  // A hashchange can name a missing album after the Albums query has already
  // settled. Bump this so the resolver effect retries the new pending lookup
  // even when no query data moved (the same pattern as restoreTick).
  const [pendingAlbumTick, setPendingAlbumTick] = useState(0);
  const hashStateRef = useRef(
    /** @type {{ activeSegment: string, albumView: PhotosAlbum|null, viewLabel: string|null, filters: import("../components/photos/PhotosFilterSheet.jsx").PhotosFilters, duplicatesView: boolean, lightbox: { key: string }|null }|null} */ (null),
  );
  hashStateRef.current = {
    activeSegment,
    albumView,
    viewLabel,
    filters,
    duplicatesView,
    lightbox,
  };

  // Compose + write the deep-link hash. `?y=`/`p=` ride on list views only and
  // stay replaceState — scrolling must not flood history.
  const writeHash = useCallback(() => {
    const s = hashStateRef.current;
    if (!s) return;
    // A `#albums/<home>/<id>` link names the album before it can be opened.
    // Writing the plain Albums hash while the lookup is still pending would
    // destroy the target on an outage, with no link left to retry. The resolver
    // clears this and opens the album (or rewrites the hash itself when the
    // album is gone), after which hash sync resumes.
    if (pendingAlbumRef.current) return;
    let base = `#${s.activeSegment}`;
    // A single-day range on a timeline segment deep-links as `#day/`.
    const singleDay =
      s.filters?.dateFrom &&
      s.filters.dateFrom === s.filters.dateTo &&
      ["library", "favorites"].includes(s.activeSegment) &&
      dayBoundsLocal(s.filters.dateFrom)
        ? s.filters.dateFrom
        : null;
    if (singleDay) base = `#day/${singleDay}`;
    else if (s.filters?.monthDay && s.activeSegment === "library") base = "#onthisday";
    else if (s.albumView?.home_drive_id && s.albumView?.id) {
      base = `#albums/${s.albumView.home_drive_id}/${s.albumView.id}`;
    }
    const listView =
      !s.duplicatesView
      && (s.activeSegment === "library"
        || s.activeSegment === "favorites"
        || (s.activeSegment === "albums"
          && (s.albumView || s.viewLabel || countActiveFilters(s.filters) > 0)));
    const params = [];
    if (listView) {
      const y = Math.round(scrollPosRef.current);
      if (y > 0) params.push(`y=${y}`);
      if (s.lightbox) params.push(`p=${photoHashParam(s.lightbox.key)}`);
    }
    const next = params.length ? `${base}?${params.join("&")}` : base;
    if (window.location.hash === next) return;
    // Stepping INTO a scoped view — an album, a day, on-this-day, an open
    // photo — is real navigation: push so browser Back steps back out. Param
    // churn (?y=, swiping between photos) and stepping back out stay
    // replaceState so history isn't flooded. The push marker lives only on
    // entries that still ARE a detail view — a detail entry rewritten to a
    // root head drops it, or a later detail view's Back pops to the wrong
    // place.
    const curHead = window.location.hash.split("?")[0];
    const detail = (h) => h.length > 1 && !SEGMENT_IDS.includes(h.slice(1));
    const openingPhoto =
      s.lightbox && !parsePhotosHash(window.location.hash).photo;
    if ((detail(base) && !detail(curHead)) || openingPhoto) {
      window.history.pushState({ lunaPhotosDetail: true }, "", next);
    } else {
      const isDetailEntry = detail(base) || s.lightbox;
      window.history.replaceState(isDetailEntry ? window.history.state : null, "", next);
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(GRID_COLS_KEY, String(columns));
    } catch {
      /* ignore */
    }
  }, [columns]);

  // Hash sync — segments, day filters, album deep links, scroll, open photo.
  useEffect(() => {
    if (!restoreRef.current.done) return;
    writeHash();
  }, [activeSegment, albumView, viewLabel, filters, duplicatesView, lightbox, writeHash]);

  const tryOpenAlbum = useCallback(
    /** @param {PhotosAlbum} album */
    (album) => setAlbumView(album),
    [],
  );

  useEffect(() => {
    const onHashChange = () => {
      const parsed = parsePhotosHash(window.location.hash);
      if (SEGMENT_IDS.includes(parsed.segment)) setSegment(parsed.segment);
      // Browser Back out of a photo keeps the same album in the hash. That is
      // not a new album link: this album's filters and search stay. A link to
      // a *different* album still drops them, so a smart album's filters can't
      // leak into the album that replaces it.
      const heldAlbum = hashStateRef.current.albumView || pendingAlbumRef.current;
      const heldHome = heldAlbum
        ? ("home_drive_id" in heldAlbum ? heldAlbum.home_drive_id : heldAlbum.home)
        : undefined;
      const sameAlbum =
        !!parsed.albumId
        && !!heldAlbum
        && parsed.albumId === heldAlbum.id
        && parsed.albumHome === heldHome;
      // Browser Back *out* of the album lands on a hash with no album id. Its
      // filters and search must go with it: at `#albums` a `kind=video` keeps
      // the timeline open and hides the grid. Back that only closed a photo
      // still names the album (`sameAlbum` above), so both stay there.
      const leavingAlbum = !parsed.albumId && !!heldAlbum;
      setFilters((prev) => {
        if (sameAlbum) return prev;
        // A named album owns its own unfiltered list. Drop the filters of the
        // view being replaced (e.g. the Videos smart album's `kind=video`) so
        // its request is not narrowed and, if the lookup fails, the Albums grid
        // and its retry stay visible instead of a filtered timeline. Smart
        // albums keep their filters: they open through onSmart, not a hash link.
        if (parsed.albumId) return { ...EMPTY_FILTERS };
        // Leaving the album rebases on a clean filter set instead of carrying
        // its `kind=video` or search scope into whatever the hash names now.
        // A new `#day/` or `#onthisday` scope below still applies.
        const next = {
          ...(leavingAlbum ? EMPTY_FILTERS : prev),
          monthDay: parsed.onThisDay ? "today" : "",
        };
        if (parsed.day) {
          if (dayBoundsLocal(parsed.day)) {
            next.dateFrom = parsed.day;
            next.dateTo = parsed.day;
            next.undated = false;
          }
        } else if (prev.dateFrom && prev.dateFrom === prev.dateTo) {
          // Leaving a `#day/` view clears the single-day range.
          next.dateFrom = "";
          next.dateTo = "";
        }
        // A named-place view only lives on the Places segment; a drawn
        // `placeBbox` is an ordinary filter and rides along anywhere.
        if (parsed.segment !== "places") next.place = null;
        // Our own hash writes echo back here; keep the same object when
        // nothing changed so the page doesn't re-render and re-query. The
        // album exit is an intentional reset: return its fresh object even
        // when the day/place fields alone compare equal.
        if (leavingAlbum) return next;
        const same =
          next.monthDay === prev.monthDay &&
          next.dateFrom === prev.dateFrom &&
          next.dateTo === prev.dateTo &&
          next.undated === prev.undated &&
          next.place === prev.place;
        return same ? prev : next;
      });
      if (!parsed.photo) {
        setLightbox(null);
        setSlideshow(false);
      }
      if (parsed.photo || parsed.y) {
        // Back/forward onto a `?y=`/`?p=` entry restores scroll and reopens
        // the photo through the same page-until-found restore a load runs.
        // A new target gets its own single queued-refresh hold.
        restoreRefreshHandoffRef.current = false;
        restoreRef.current = {
          y: parsed.y || 0,
          photo: parsed.photo || null,
          album:
            (parsed.photo || parsed.y) && parsed.albumId
              ? { home: parsed.albumHome, id: parsed.albumId }
              : null,
          pages: 0,
          done: false,
        };
        setRestoreTick((t) => t + 1);
      } else {
        // Back/forward to a hash with neither `?p=` nor `?y=` abandons the
        // pending restore. Otherwise a page fetch still in flight from the
        // old target could finish afterwards, reopen the photo we just left
        // and write `p=` back into the hash. Deep-link entry is unaffected:
        // it seeds restoreRef from the initial hash, not from hashchange.
        restoreRef.current = { y: 0, photo: null, album: null, pages: 0, done: true };
      }
      if (parsed.albumId && !sameAlbum) {
        // A new album link takes over the screen. Drop the view it replaces:
        // Duplicates and a smart album would otherwise keep rendering over the
        // album, and a stale album would hide the retry if this lookup fails.
        setDuplicatesView(false);
        setViewLabel(null);
        setAlbumView(null);
        // The previous view's search would otherwise ride into the album's own
        // list; clear it with the filters above.
        setQ("");
        setSearch("");
        // A new link gets its own cache-miss revalidation (see the resolver).
        albumRevalidatedRef.current = null;
        // Back/forward (or a pasted link) names the album — reopen it. If the
        // albums query hasn't landed yet, the resolver effect picks it up.
        const list = queryClient.getQueryData(["photos-albums"]);
        const found = Array.isArray(list)
          ? list.find(
              (a) => a.id === parsed.albumId && a.home_drive_id === parsed.albumHome,
            )
          : null;
        if (found) {
          // The hash now names this album, so any lookup still pending for an
          // older one is superseded. Leaving it armed lets a refresh that
          // confirms the old album missing eject the one just opened here.
          pendingAlbumRef.current = null;
          tryOpenAlbum(found);
        } else pendingAlbumRef.current = { home: parsed.albumHome, id: parsed.albumId };
        setPendingAlbumTick((t) => t + 1);
      } else if (!parsed.albumId) {
        pendingAlbumRef.current = null;
        albumRevalidatedRef.current = null;
        setPendingAlbumTick((t) => t + 1);
        setAlbumView(null);
        setViewLabel(null);
        if (leavingAlbum) {
          // The album's search ends with its filters. Closing a photo inside
          // the album never reaches this branch (the hash still names it).
          setQ("");
          setSearch("");
        }
      }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [queryClient, tryOpenAlbum]);

  const handleSegmentChange = useCallback(
    (next) => {
      if (!SEGMENT_IDS.includes(next) || next === activeSegment) return;
      setPlacesDrawMode(false);
      // Switching tabs clears the album before hashchange can see the exit, so
      // onHashChange's `leavingAlbum` branch never clears the album's search.
      // Mirror that cleanup here, using the same held-album check, or the
      // search rides into Library/Favorites. Browser Back out of a photo
      // keeps the album in the hash and never calls this handler.
      const heldAlbum = hashStateRef.current?.albumView || pendingAlbumRef.current;
      if (heldAlbum) {
        setQ("");
        setSearch("");
      }
      setAlbumView(null);
      setViewLabel(null);
      setDuplicatesView(false);
      setFilters({ ...EMPTY_FILTERS });
      window.location.hash = next;
      setSegment(next);
    },
    [activeSegment, setPlacesDrawMode, setAlbumView, setViewLabel, setDuplicatesView, setFilters, setSegment, setQ, setSearch],
  );

  const drives = useQuery({
    queryKey: ["drives"],
    queryFn: getDrives,
    // Photos stays open while a drive is plugged back in. Poll so a sweep for
    // cleanup left by that home runs without a reload or a page switch.
    refetchInterval: DRIVE_POLL_MS,
  });
  const photosStatus = useQuery({
    queryKey: ["photos-status"],
    queryFn: () => getJson("/api/v1/photos/status"),
    refetchInterval: (query) => (query.state.data?.busy ? 1500 : 8000),
  });
  const drivesEmpty =
    drives.isSuccess && Array.isArray(drives.data) && drives.data.length === 0;
  // Members may have shared albums with no folder grants — probe albums before
  // treating an empty drives list as “nothing to open.”
  const albums = useQuery({
    queryKey: ["photos-albums"],
    queryFn: () => getJson("/api/v1/photos/albums"),
    enabled:
      activeSegment === "albums" ||
      !!albumPick ||
      newAlbumOpen ||
      (!isAdmin && drivesEmpty),
  });

  // Warm the map code and Albums while the Library is idle, so switching tabs
  // doesn't wait on them. Not the Places points: that list is every geotagged
  // photo (~11 MB for 35,000), and reading it froze the page for ~0.4 s
  // in the middle of the first screen or a scroll (W7/W8). Places fetches it
  // when opened.
  useEffect(() => {
    const warm = () => {
      loadPlacesMap();
      queryClient.prefetchQuery({
        queryKey: ["photos-albums"],
        queryFn: () => getJson("/api/v1/photos/albums"),
      });
    };
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(warm, { timeout: 3000 });
      return () => window.cancelIdleCallback?.(id);
    }
    const id = window.setTimeout(warm, 1500);
    return () => window.clearTimeout(id);
  }, [queryClient]);

  // Toolbar / filter sheet dates → unix range. A day click sets a single-day
  // range (`dateFrom === dateTo`), which deep-links back out as `#day/`.
  const rangeFromFilters = useMemo(() => {
    if (filters.undated) return null;
    if (!filters.dateFrom && !filters.dateTo) return null;
    const fromB = filters.dateFrom ? dayBoundsLocal(filters.dateFrom) : null;
    const toB = filters.dateTo ? dayBoundsLocal(filters.dateTo) : null;
    if (!fromB && !toB) return null;
    return {
      from: fromB?.from,
      to: toB?.to ?? fromB?.to,
      label:
        filters.dateFrom && filters.dateTo && filters.dateFrom !== filters.dateTo
          ? `${filters.dateFrom} → ${filters.dateTo}`
          : fromB?.label || toB?.label,
    };
  }, [filters.dateFrom, filters.dateTo, filters.undated]);

  // Today's MM-DD + end-of-yesterday bound for the `monthDay` filter and the
  // "On this day" probe — one snapshot per mount.
  const todaySpec = useMemo(() => onThisDayFilter(), []);
  const monthDayParam = resolveMonthDay(filters.monthDay);

  const effectiveFrom = filters.undated ? undefined : rangeFromFilters?.from;
  const rangeTo = filters.undated ? undefined : rangeFromFilters?.to;
  const effectiveTo = monthDayParam
    ? Math.min(rangeTo ?? Infinity, todaySpec.to)
    : rangeTo;
  const filterPlaceBbox = filters.placeBbox?.length === 4 ? filters.placeBbox.join(",") : "";
  const placeBboxParam = filterPlaceBbox || filters.place?.place_bbox?.join(",") || "";
  const filterActiveCount = countActiveFilters(filters);
  // The Places map stays up while filters narrow it; only picking a place
  // (or an area) switches to the photo list.
  const placesMapOverview =
    activeSegment === "places" &&
    !filters.place &&
    !placeBboxParam &&
    !duplicatesView;
  // Boolean() because the album/label terms are truthiness tests, not booleans.
  // Defined before the error states so only a view that actually shows the
  // timeline can be owned by a failed timeline request. The query itself may
  // still be running in the background on the Albums grid or the Places map.
  const showTimeline = Boolean(
    !duplicatesView &&
      (activeSegment === "library" ||
        activeSegment === "favorites" ||
        (activeSegment === "places" && !placesMapOverview) ||
        (activeSegment === "albums" &&
          (albumView || viewLabel || filterActiveCount > 0))),
  );
  const filterChips = filterChipList(filters);

  const listKey = useMemo(
    () => [
      "photos",
      activeSegment,
      search,
      filters.place?.key || "",
      placeBboxParam,
      albumView ? `${albumView.home_drive_id}:${albumView.id}` : "",
      effectiveFrom ?? "",
      effectiveTo ?? "",
      filters.undated ? "1" : "",
      filters.kind || "",
      filters.cameraMake || "",
      filters.cameraModel || "",
      filters.orientation || "",
      filters.hasGps || "",
      filters.albumMembership || "",
      (filters.formats || []).join(","),
      filters.hourFrom || "",
      filters.hourTo || "",
      filters.isoMin || "",
      filters.isoMax || "",
      filters.focalMin || "",
      filters.focalMax || "",
      filters.flash || "",
      filters.minMegapixels || "",
      filters.minDuration || "",
      filters.maxDuration || "",
      filters.lens || "",
      monthDayParam,
    ],
    [
      activeSegment,
      search,
      placeBboxParam,
      albumView,
      effectiveFrom,
      effectiveTo,
      filters,
      monthDayParam,
    ],
  );

  // Bind a pending jump to the list it was started on and drop it when that
  // list changes underneath it. React does this during render so the jump
  // effect cannot page or scroll for a target from a previous list.
  const jumpListKey = JSON.stringify(listKey);
  const listKeyRef = useRef(jumpListKey);
  if (listKeyRef.current !== jumpListKey) {
    // A jump's target is already cleared by the time its queued scroll may
    // still be waiting for a day header. Cancel it here: that header belongs
    // to the outgoing page, or a same-named day in the new timeline.
    if (jumpScrollRef.current) cancelAnimationFrame(jumpScrollRef.current);
    jumpScrollRef.current = 0;
    listKeyRef.current = jumpListKey;
  }
  if (jumpTarget) {
    if (jumpListRef.current == null) jumpListRef.current = jumpListKey;
    else if (jumpListRef.current !== jumpListKey) {
      jumpListRef.current = null;
      setJumpTarget(null);
    }
  } else {
    jumpListRef.current = null;
  }

  // Everything the photo list filters on; the Places map sends the same set.
  const listOpts = {
    q: search || undefined,
    favorites: activeSegment === "favorites",
    albumId: albumView?.id,
    albumHome: albumView?.home_drive_id,
    place: placeBboxParam ? undefined : filters.place?.key,
    placeBbox: placeBboxParam || undefined,
    from: effectiveFrom,
    to: effectiveTo,
    kind: filters.kind || undefined,
    cameraMake: filters.cameraMake || undefined,
    cameraModel: filters.cameraModel || undefined,
    orientation: filters.orientation || undefined,
    hasGps: filters.hasGps || undefined,
    format: filters.formats?.length ? filters.formats.join(",") : undefined,
    hourFrom: filters.hourFrom || undefined,
    hourTo: filters.hourTo || undefined,
    isoMin: filters.isoMin || undefined,
    isoMax: filters.isoMax || undefined,
    focalMin: filters.focalMin || undefined,
    focalMax: filters.focalMax || undefined,
    flash: filters.flash || undefined,
    minMegapixels: filters.minMegapixels || undefined,
    minDuration: filters.minDuration || undefined,
    maxDuration: filters.maxDuration || undefined,
    lens: filters.lens || undefined,
    undated: filters.undated || undefined,
    albumMembership: filters.albumMembership || undefined,
    monthDay: monthDayParam || undefined,
  };

  // The map plots the photos the filters keep, so it takes the list's filters
  // (minus the picked place, which sends you to the list instead).
  const placesUrl = placesUrlFor(
    photosUrl({ ...listOpts, place: undefined, placeBbox: undefined }),
  );
  const places = useQuery({
    queryKey: ["photos-places", placesUrl],
    queryFn: () => getJson(placesUrl),
    placeholderData: keepPreviousData,
    enabled: activeSegment === "places" || filtersOpen,
  });
  const placesError = places.isError
    ? apiErrorMessage(places.error, "Luna couldn't load places. Try again.")
    : null;

  const photoQuery = useInfiniteQuery({
    queryKey: listKey,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => {
      const url = photosUrl({ ...listOpts, offset: pageParam });
      const first = !pageParam;
      // Stamp the response with the start of the request that answered it.
      // A look-ahead stamps its own answer, and a fallback after a failed
      // look-ahead stamps its own start instead of the failed request's time.
      const fetchPage = (fetchUrl) => {
        const requestedAt = Date.now();
        // lunad stores the generation when it indexes the row and sends it with
        // every listing, including look-ahead pages. No per-row content read
        // happens while this page arrives.
        return getJson(fetchUrl).then((data) => ({ ...data, requestedAt }));
      };
      return takeListingPage(url, fetchPage, { first });
    },
    getNextPageParam: (last) => (last?.has_more ? last.next_offset : undefined),
    enabled: !placesMapOverview && !duplicatesView,
  });

  // Fetch the page after the last one shown as soon as that one lands, so a
  // jump to the end of the timeline finds it already here (listingAhead.js).
  const lastListPage = photoQuery.data?.pages?.at(-1);
  const nextListUrl =
    !placesMapOverview && !duplicatesView && lastListPage?.has_more
      ? photosUrl({ ...listOpts, offset: lastListPage.next_offset })
      : "";
  useEffect(() => {
    if (nextListUrl) {
      fetchListingAhead(nextListUrl, (url) => {
        const requestedAt = Date.now();
        return getJson(url, { priority: "low" }).then((data) => ({ ...data, requestedAt }));
      });
    }
  }, [nextListUrl]);

  const duplicates = useQuery({
    queryKey: [DUPLICATES_QUERY_KEY],
    queryFn: () => {
      const requestedAt = Date.now();
      return getJson("/api/v1/photos/duplicates?limit=50").then((data) => ({
        ...data,
        requestedAt,
      }));
    },
    enabled: duplicatesView,
  });

  const duplicatePhotos = useMemo(
    () => (duplicates.data?.groups || []).flatMap((g) => g.items || []),
    [duplicates.data],
  );

  const photos = useMemo(
    () =>
      duplicatesView
        ? duplicatePhotos
        : (photoQuery.data?.pages || []).flatMap((p) => p.items || []),
    [duplicatesView, duplicatePhotos, photoQuery.data],
  );

  // Only a successful fetch of the SAME view, started AFTER the block cutoff,
  // may release it. The block records the moment it was made, and every fetch
  // is stamped at its own start -- including look-ahead and fallback requests
  // -- so a response already in flight at block time cannot pass. A cached row
  // from another view can show new facts without any refresh landing, and a
  // failed, paused or still running fetch leaves exactly the stale row we
  // blocked. Keep the row that released the block so confirmations use its
  // facts, not a cached object.
  useEffect(() => {
    const blocked = blockedTrashPathsRef.current;
    if (!blocked.size) return;
    /** @type {{ queryKey: string, startedAt: number, rows: PhotosPhoto[] }[]} */
    const sources = [];
    if (
      !duplicatesView &&
      photoQuery.isSuccess &&
      !photoQuery.isPaused &&
      !photoQuery.isFetching
    ) {
      for (const page of photoQuery.data?.pages || []) {
        if (!page?.requestedAt) continue;
        sources.push({
          queryKey: jumpListKey,
          startedAt: page.requestedAt,
          rows: page.items || [],
        });
      }
    }
    if (duplicatesView && duplicates.isSuccess && !duplicates.isFetching) {
      const startedAt = duplicates.data?.requestedAt;
      if (startedAt) {
        sources.push({
          queryKey: DUPLICATES_QUERY_KEY,
          startedAt,
          rows: duplicatePhotos,
        });
      }
    }
    if (!sources.length) return;
    for (const [key, entry] of blocked) {
      for (const source of sources) {
        if (source.queryKey !== entry.queryKey || source.startedAt <= entry.startedAt) continue;
        const fresh = source.rows.find((p) => photoSelectionKey(p) === key);
        if (!fresh || photoFingerprint(fresh) === entry.fingerprint) continue;
        blocked.delete(key);
        refreshedTrashRowsRef.current.set(key, fresh);
        break;
      }
    }
  }, [
    duplicatesView,
    duplicatePhotos,
    duplicates.data,
    duplicates.isSuccess,
    duplicates.isFetching,
    jumpListKey,
    photoQuery.data,
    photoQuery.isSuccess,
    photoQuery.isPaused,
    photoQuery.isFetching,
  ]);

  // Newest/oldest loaded day keys (YYYY-MM-DD). Pages load contiguously from
  // the top (taken_at DESC, undated last), so once `oldest` reaches the jump
  // target every closer day is already on the page.
  // Compared as timestamps, then turned into day keys once: a later moment is
  // never an earlier day.
  const loadedDaySpan = useMemo(() => {
    let newest = null;
    let oldest = null;
    let undated = false;
    for (const p of photos) {
      const ts = p.taken_at;
      if (ts == null) {
        undated = true;
        continue;
      }
      if (newest == null || ts > newest) newest = ts;
      if (oldest == null || ts < oldest) oldest = ts;
    }
    return {
      newest: newest == null ? null : dayKey(newest),
      oldest: oldest == null ? null : dayKey(oldest),
      undated,
    };
  }, [photos]);

  // Keep multi-select items in sync with visible photos.
  const selection = useMultiSelect({ items: photos });
  // Async mutation callbacks close over the render that created them. Read the
  // live selection through a ref so a late reconciliation cannot clear a
  // selection the person changed while its probes were in flight.
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  // `exit` keeps one identity for the hook's lifetime; capture it so effects
  // above can end selection without depending on the whole selection object.
  const endSelection = selection.exit;

  const pendingSelectRef = useRef(false);
  useEffect(() => {
    if (pendingSelectRef.current) {
      pendingSelectRef.current = false;
      selection.enter();
      return;
    }
    setAddToAlbumTarget(null);
    selection.exit();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only reset when the segment changes
  }, [activeSegment]);

  useShortcut("Escape", () => {
    if (selection.selectMode) {
      selection.exit();
      setAddToAlbumTarget(null);
    }
  }, { label: "Close", group: "Photos", allowInModal: true });

  // Beats the all-files search on `/`: here it means "search these photos".
  useShortcut("/", () => {
    setSearchOpen(true);
    const input = /** @type {HTMLInputElement | null} */ (
      document.getElementById("photo-search") || document.getElementById("photo-search-mobile"));
    if (!input) return false;
    input.focus();
    input.select();
    return true;
  }, {
    label: "Search your photos",
    group: "Search",
    priority: 1,
  });

  const indexing = !!photosStatus.data?.busy;
  const foundCount = Number(photosStatus.data?.found_count) || 0;
  const indexingDriveLabel =
    typeof photosStatus.data?.drive_label === "string" && photosStatus.data.drive_label.trim()
      ? photosStatus.data.drive_label.trim()
      : null;
  const statusLastError =
    typeof photosStatus.data?.last_error === "string" && photosStatus.data.last_error.trim()
      ? photosStatus.data.last_error.trim()
      : null;

  // While indexing, new photos appear without a refresh. Every refetch reloads
  // every loaded page and re-lays-out the whole timeline, so only do it when
  // the found count has actually moved, and wait longer the more pages are
  // loaded (see indexingRefreshDelay).
  const foundCountRef = useRef(foundCount);
  foundCountRef.current = foundCount;
  const loadedPagesRef = useRef(0);
  loadedPagesRef.current = photoQuery.data?.pages?.length ?? 0;
  // Read the jump target without re-running the status effect on every jump
  // state change: that would look like an idle poll and refetch loaded pages.
  const jumpTargetRef = useRef(jumpTarget);
  jumpTargetRef.current = jumpTarget;
  const timelineFetchingRef = useRef(false);
  // A next-page request is a listing fetch too, and an offline-paused one still
  // holds its slot: a scan completion must queue its reload instead of
  // cancelling a date jump or being swallowed by the paused request.
  timelineFetchingRef.current =
    photoQuery.isFetching || photoQuery.isFetchingNextPage || photoQuery.isPaused;
  const timelineErrorRef = useRef(false);
  timelineErrorRef.current = photoQuery.isError || !!photoQuery.error;
  // Marking a paged timeline stale without refetching must not leave a restored
  // photo missing forever. Remember why the refresh was queued and run it once
  // pagination and any date jump settle; `lastIdleRefreshAtRef` keeps a run of
  // identical ticks from becoming a full reload on every poll. A genuine index
  // change is a distinct completion and must never be dropped by that throttle.
  const pendingIdleRefreshRef = useRef(/** @type {PendingPhotosRefresh|null} */ (null));
  const lastIdleRefreshAtRef = useRef(0);
  const lastScanRefreshAtRef = useRef(0);
  /** @param {string} revision @param {boolean} completion */
  const queueIdleRefresh = useCallback((revision, completion) => {
    const pending = pendingIdleRefreshRef.current;
    // A later identical tick must not replace a completion still waiting for
    // pagination: the tick would be throttled away and take the results with it.
    if (!pending || (completion && !pending.completion)) {
      pendingIdleRefreshRef.current = { revision, completion };
    }
  }, []);
  useEffect(() => {
    if (!indexing) return undefined;
    let refreshedAt = foundCountRef.current;
    // Counted in ticks, not wall time, so a tick that lands a hair early
    // still counts as a full interval.
    let ticksSinceRefresh = 0;
    const id = setInterval(() => {
      ticksSinceRefresh += 1;
      if (foundCountRef.current === refreshedAt) return;
      if (ticksSinceRefresh * INDEXING_REFRESH_MS < indexingRefreshDelay(loadedPagesRef.current)) return;
      refreshedAt = foundCountRef.current;
      ticksSinceRefresh = 0;
      // A date jump can be paging while the scan finds new photos. Restarting
      // page one here would cancel that request and drop loaded pages; a failed
      // page likewise owns its Try again until the person retries. Queue the
      // reload for when the timeline is quiet instead.
      if (timelineErrorRef.current) {
        // A failed page owns the screen until the person retries. Queueing a
        // completion here would reload loaded pages right after Try again.
        pendingIdleRefreshRef.current = null;
      } else if (timelineFetchingRef.current || !restoreRef.current.done) {
        // A deep-link restore can be waiting for the timeline to draw with no
        // listing request active. A full reload here would reload every cached
        // page and delay the restore's next one, so hold it for the same
        // restore-done tick the idle status handler uses to drain its queue.
        queueIdleRefresh(`indexing:${foundCountRef.current}`, true);
      } else {
        queryClient.invalidateQueries(
          { queryKey: ["photos"] },
          { cancelRefetch: false },
        );
      }
      queryClient.invalidateQueries({ queryKey: ["photos-places"] });
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
    }, INDEXING_REFRESH_MS);
    return () => clearInterval(id);
  }, [indexing, queueIdleRefresh, queryClient]);

  // A status poll advances `dataUpdatedAt` even when every Member-visible
  // field is byte-identical, so `completionRevision` still marks a possible
  // completion: a short job can finish between two idle polls without moving
  // any field. Use that tick for the cached timelines — otherwise a restored
  // photo stays missing from Library and Places until something else changes.
  // A busy → idle key change still covers a rescan that found nothing new.
  const statusRevision = !photosStatus.data
    ? null
    : photosStatus.data.busy
      ? `busy:${photosStatus.data.phase ?? ""}:${photosStatus.data.pending ?? 0}:${photosStatus.data.found_count ?? ""}`
      : `idle:${photosStatus.data.phase ?? ""}:${photosStatus.data.pending ?? 0}:${photosStatus.data.last_error ?? ""}:${photosStatus.data.found_count ?? ""}`;
  const completionRevision = statusRevision === null
    ? null
    : `${statusRevision}:${photosStatus.dataUpdatedAt}`;
  const lastCompletionRef = useRef(/** @type {string | null} */ (null));
  const lastStatusRevisionRef = useRef(/** @type {string | null} */ (null));
  useEffect(() => {
    if (!completionRevision) return;
    const previousCompletion = lastCompletionRef.current;
    const previousStatus = lastStatusRevisionRef.current;
    lastCompletionRef.current = completionRevision;
    lastStatusRevisionRef.current = statusRevision;
    // The first snapshot is a baseline, never a completion; a busy poll is
    // progress, not a finished index.
    if (previousCompletion === null) {
      lastScanRefreshAtRef.current = Date.now();
      return;
    }
    if (statusRevision?.startsWith("busy:")) {
      // Still indexing: an identical idle tick must not turn into a reload in
      // the middle of a scan, so drop those. A genuine completion queued by
      // the indexing timer stays put: a busy poll arriving after it must not
      // discard the reload, or a restore can lose the photo when the cached
      // pages run out before the scan finishes. The drain effect runs it once
      // pagination and any deep link settle.
      if (pendingIdleRefreshRef.current && !pendingIdleRefreshRef.current.completion) {
        pendingIdleRefreshRef.current = null;
      }
      return;
    }
    // A failed page owns its Try again until the person retries. Check only
    // the query on screen: a failed search that was later cleared leaves a
    // cached error behind, but that inactive error must not stop refreshes for
    // the healthy Library, Places, Albums, Duplicates and On this day views.
    const activeQuery = queryClient.getQueryCache().find({
      queryKey: JSON.parse(listKeyRef.current),
      exact: true,
    });
    const timelineFailed =
      !!activeQuery && (activeQuery.state.status === "error" || !!activeQuery.state.error);

    const statusChanged = previousStatus !== statusRevision;
    if (statusChanged) {
      // A real busy → idle completion earns a full reload: every cached page
      // must be revisited because new photos landed. If a date jump is paging,
      // a deep-link restore is still pending, or a failed page owns the screen,
      // queue it rather than cancelling an in-flight request or throwing away
      // the pages a restore still needs.
      if (timelineFailed) {
        // The failed page owns the screen: a queued refresh would clear Try
        // again as soon as the person retries it.
        pendingIdleRefreshRef.current = null;
      } else if (
        timelineFetchingRef.current || jumpTargetRef.current || !restoreRef.current.done
      ) {
        queueIdleRefresh(completionRevision, true);
      } else {
        pendingIdleRefreshRef.current = null;
        // Mark this as the completion's reload so a following identical tick
        // cannot queue a second one for the same index change.
        lastIdleRefreshAtRef.current = Date.now();
        queryClient.invalidateQueries(
          { queryKey: ["photos"] },
          { cancelRefetch: false },
        );
      }
      queryClient.invalidateQueries({ queryKey: ["photos-places"] });
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
      // Invalidating a live status query triggers another poll; do that only
      // on a real change or the new `dataUpdatedAt` would feed this effect.
      queryClient.invalidateQueries({ queryKey: ["photos-status"] });
    } else {
      // Only the poll tick moved (`dataUpdatedAt`), not the index fields.
      // `cancelRefetch: false` protects a request already in flight, but once
      // the timeline is idle the invalidation still starts a sequential
      // reload of every cached page — every eight seconds on a big library,
      // starving date jumps and deep-link restore. Mark such timelines stale
      // without a refetch instead, and queue one refresh for when pagination
      // settles so a restored photo still turns up. A single cached page is
      // cheap, so keep the restore visibility the tick used to provide when
      // there is nothing to page through and no listing request running.
      const cachedPages = loadedPagesRef.current;
      // An unfinished deep-link restore needs the cached pages as they are:
      // refetching one here makes its next page request wait on the reload.
      const skipRefetch = !restoreRef.current.done
        || cachedPages > 1
        || (cachedPages > 0 && timelineFetchingRef.current);
      if (timelineFailed) pendingIdleRefreshRef.current = null;
      else if (skipRefetch) queueIdleRefresh(completionRevision, false);
      const keepFetching = { cancelRefetch: false };
      if (!timelineFailed) {
        queryClient.invalidateQueries(
          { queryKey: ["photos"], refetchType: skipRefetch ? "none" : undefined },
          keepFetching,
        );
      }
      queryClient.invalidateQueries(
        { queryKey: ["photos-places"], refetchType: skipRefetch ? "none" : undefined },
        keepFetching,
      );
      queryClient.invalidateQueries(
        { queryKey: ["photos-albums"], refetchType: skipRefetch ? "none" : undefined },
        keepFetching,
      );
    }

    // Duplicates and On this day scan photo rows across every accessible drive.
    // An identical idle tick is not evidence of a finished job, so rate-limit
    // them while keeping a real completion (and a job that finished after a
    // longer stale stretch) able to refresh immediately.
    const now = Date.now();
    if (statusChanged || now - lastScanRefreshAtRef.current >= IDLE_SCAN_DEDUPE_MS) {
      lastScanRefreshAtRef.current = now;
      queryClient.invalidateQueries({ queryKey: ["photos-duplicates"] });
      queryClient.invalidateQueries({ queryKey: ["photos-memories"] });
    }
  }, [completionRevision, statusRevision, queueIdleRefresh, queryClient]);

  // A queued refresh runs only once pagination is quiet. Restarting page one
  // mid-page would throw away the pages already on screen, and doing it in a
  // settled gap of a multi-page jump would be cancelled by its next request —
  // so hold it until the jump and any deep-link restore are gone too. A later
  // identical tick cannot replace a queued completion, and the throttle
  // collapses only those ticks into at most one reload per IDLE_SCAN_DEDUPE_MS:
  // a distinct scan completion earns its own reload however recently one ran.
  // A failed page keeps the refresh queued: a refetch would clear that error,
  // drop Try again and let a pending jump or deep link retry the page that just
  // failed without the person asking.
  useEffect(() => {
    const pending = pendingIdleRefreshRef.current;
    if (!pending) return;
    // A failed page owns the screen: a queued refresh would clear Try again
    // and reload loaded pages after the person retries it.
    if (photoQuery.isError || photoQuery.isFetchNextPageError) {
      pendingIdleRefreshRef.current = null;
      return;
    }
    // A deep link is still paging to a saved photo or scroll depth. Its next
    // `fetchNextPage` would cancel a refetch started in the settled gap before
    // the restore effect runs, so keep the completion queued until restore is
    // done (restoreDoneTick re-checks this when the ref flips).
    if (!restoreRef.current.done) return;
    // An offline-paused page fetch clears isFetching but keeps the request
    // alive. `cancelRefetch: false` would reuse it on reconnect, so consuming
    // the queued refresh here would drop it for every earlier page. Hold it
    // until the fetch settles; the deps re-check when isPaused flips.
    if (photoQuery.isPaused) return;
    if (jumpTarget || photoQuery.isFetching || photoQuery.isFetchingNextPage) return;
    pendingIdleRefreshRef.current = null;
    const now = Date.now();
    // Only identical poll ticks are throttled. A distinct scan completion has
    // new photos that must not wait for another poll to become visible.
    if (!pending.completion && now - lastIdleRefreshAtRef.current < IDLE_SCAN_DEDUPE_MS) return;
    lastIdleRefreshAtRef.current = now;
    queryClient.invalidateQueries(
      { queryKey: ["photos"] },
      { cancelRefetch: false },
    );
    queryClient.invalidateQueries({ queryKey: ["photos-places"] });
    queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
  }, [
    completionRevision,
    jumpTarget,
    restoreDoneTick,
    restoreTick,
    photoQuery.isFetching,
    photoQuery.isFetchingNextPage,
    photoQuery.isFetchNextPageError,
    photoQuery.isError,
    photoQuery.isPaused,
    queryClient,
  ]);

  const rescan = useMutation({
    mutationFn: () => postJson("/api/v1/photos/rescan", {}),
    onSuccess: () => {
      setError(null);
      addToast({ type: "info", message: "Luna is rescanning your photos." });
      queryClient.invalidateQueries({ queryKey: ["photos-status"] });
      queryClient.invalidateQueries({ queryKey: ["photos"] });
      queryClient.invalidateQueries({ queryKey: ["photos-places"] });
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
    },
    onError: (err) => setError(apiErrorMessage(err, "Luna couldn't rescan your drives. Try again.")),
  });
  const rescanRef = useRef(() => {});
  rescanRef.current = () => rescan.mutate();

  const driveList = drives.data || [];
  const albumList = Array.isArray(albums.data) ? albums.data : [];

  // A home that was away when a delete expired can still own a membership
  // cleanup. Its operation id may already be gone from this page, so a probe
  // can no longer reach it. Tell lunad to replay that work when a drive
  // becomes available again, instead of leaving it stranded until remount.
  const readyHomesKey = useMemo(
    () =>
      (Array.isArray(drives.data) ? drives.data : [])
        .filter((d) => d.mounted !== false && (d.state == null || d.state === "as_is"))
        .map((d) => d.id)
        .sort()
        .join("\0"),
    [drives.data],
  );
  const knownReadyHomesRef = useRef(null);
  useEffect(() => {
    if (!drives.isSuccess) return;
    if (readyHomesKey === knownReadyHomesRef.current) return;
    let active = true;
    let timer;
    // Record the key only when lunad reports no pending work. A failed request
    // or a partial sweep leaves it unset and schedules another pass, so a home
    // that is still away can finish the cleanup once it comes back.
    const sweep = () => {
      postJson("/api/v1/photos/reconcile", {})
        .then((answer) => {
          if (!active) return;
          if (answer?.retry_needed) {
            timer = window.setTimeout(sweep, 2000);
            return;
          }
          knownReadyHomesRef.current = readyHomesKey;
        })
        .catch(() => {
          if (active) timer = window.setTimeout(sweep, 2000);
        });
    };
    sweep();
    return () => {
      active = false;
      if (timer) window.clearTimeout(timer);
    };
  }, [drives.isSuccess, readyHomesKey]);

  // A staged form with a live receipt is not retry work: lunad settles it at
  // expiry on its own clock. Keep a slow safety sweep going anyway, so a page
  // left open does not depend on the drive list changing or on the form being
  // opened again. This timer lives apart from the ready-home effect above:
  // a normal drive poll updates dataUpdatedAt, which re-runs that effect with
  // an unchanged key and would otherwise cancel its pending sweep.
  useEffect(() => {
    if (!drives.isSuccess) return;
    let active = true;
    let timer;
    const sweep = () => {
      postJson("/api/v1/photos/reconcile", {})
        .then(() => {
          if (active) timer = window.setTimeout(sweep, 60_000);
        })
        .catch(() => {
          if (active) timer = window.setTimeout(sweep, 60_000);
        });
    };
    timer = window.setTimeout(sweep, 60_000);
    return () => {
      active = false;
      if (timer) window.clearTimeout(timer);
    };
  }, [drives.isSuccess]);

  // A `#albums/<home>/<id>` hash names an album, not an object — resolve it
  // once the list arrives (deep link on load, or a back/forward nav that
  // outran the albums query).
  useEffect(() => {
    const pending = pendingAlbumRef.current;
    if (!pending) return;
    const list = Array.isArray(albums.data) ? albums.data : [];
    const found = list.find(
      (a) => a.id === pending.id && a.home_drive_id === pending.home,
    );
    if (found) {
      pendingAlbumRef.current = null;
      albumRevalidatedRef.current = null;
      tryOpenAlbum(found);
      return;
    }
    // A slow list is still allowed to deliver the album. Wait for a successful
    // answer (and for a refetch to actually settle) before calling a link dead
    // — an error must not be dressed up as a deleted album. A paused offline
    // refresh keeps the cached success but never lands, so it must not eject
    // the link before reconnect.
    if (!albums.isSuccess || albums.isFetching || albums.isPaused) return;
    // The cached list can predate a newly shared album (Albums was already
    // open when the link was followed). Revalidate once before concluding the
    // target is absent, then wait for that refetch to settle through the deps
    // above: isFetching holds us while it runs, and the settled answer either
    // opens the album or, if it is still missing, passes the guard below.
    const key = `${pending.home}\0${pending.id}`;
    if (albumRevalidatedRef.current !== key) {
      albumRevalidatedRef.current = key;
      // A mocked/fast refetch can settle without a visible isFetching change;
      // nudge the resolver explicitly once it finishes so the settled answer
      // is always evaluated.
      void Promise.resolve(albums.refetch()).finally(() => {
        setPendingAlbumTick((tick) => tick + 1);
      });
      return;
    }
    pendingAlbumRef.current = null;
    albumRevalidatedRef.current = null;
    // Release the `?y=`/`p=` restore too: while it is pending, hash sync stays
    // blocked and the dead link survives every later album card and URL change.
    restoreRef.current = { y: 0, photo: null, album: null, pages: 0, done: true };
    haptic("warning");
    setAlbumView(null);
    setViewLabel(null);
    setLightbox(null);
    setSlideshow(false);
    setAlbumExitNotice("That album no longer exists.");
    // Lands on the Albums grid, where the notice lives, and writes a clean
    // `#albums` through the now-unblocked hash sync.
    window.location.hash = "albums";
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refetch is stable; the settled query fields above are the real triggers
  }, [albums.data, albums.isSuccess, albums.isFetching, albums.isPaused, tryOpenAlbum, pendingAlbumTick]);

  const looking = photoQuery.isLoading || (indexing && photos.length === 0);
  // Only a successful, empty drives answer means "no drives". An error (above
  // all status 0, offline) must never be dressed up as an empty library.
  const noDrives = drives.isSuccess && driveList.length === 0;
  // lunad's rescan (api/photos.rs) only arms `as_is` drives with a live mount.
  // A Member's drive list is access-filtered but still lists drives that are
  // unplugged or mounted read-only, so an eligible drive must be checked before
  // offering the action. Admins keep their usual Rescan unless every listed
  // drive is known to be unusable — lunad would answer 400 for those.
  const hasRescanDrive = driveList.some((d) =>
    d.mounted !== false
    && (isAdmin
      ? d.mount_point !== "" && (d.state == null || d.state === "as_is")
      : d.state === "as_is"));
  const canRescan = isAdmin
    ? !drives.isSuccess || driveList.length === 0 || hasRescanDrive
    : drives.isSuccess && hasRescanDrive;
  const memberAlbumsGatePending =
    !isAdmin &&
    noDrives &&
    (albums.isLoading || albums.isPending || (!albums.isFetched && !albums.isError));
  const memberAlbumOnly = !isAdmin && noDrives && !memberAlbumsGatePending && albumList.length > 0;
  // Only a timeline view owns this error. Places and Duplicates disable the
  // timeline query, so a failed refetch of that disabled query must not show an
  // unrelated "Try again" on a working map or duplicate list.
  const photosLoadError =
    photoQuery.isError && showTimeline && !looking && !placesMapOverview && !duplicatesView
      ? apiErrorMessage(photoQuery.error, "Luna couldn't open Photos. Try again.")
      : null;
  // A status-0 answer means Luna answered nothing at all — the device is
  // offline or Luna is down. That is different from an empty drive list, and
  // from a failed *next* page: when pages are already cached, the timeline and
  // day picker stay usable and the inline notice owns the retry. Only a
  // first-page failure takes over the whole screen.
  const hasCachedPages = (photoQuery.data?.pages?.length ?? 0) > 0;
  // Places and Duplicates disable the timeline query, so its empty cache says
  // nothing about whether those views already have an answer on screen. Check
  // the active view's own cache: a status-0 refresh must not replace a
  // populated map or duplicate list with the full-page connection screen.
  // A failed refresh keeps `data` but clears `isSuccess`, so judge by the
  // retained data — the map and duplicate list stay up with an inline error.
  const hasCachedPlaces =
    activeSegment === "places" && Array.isArray(places.data);
  const hasCachedDuplicates =
    duplicatesView && !!duplicates.data;
  // The Albums grid is its own view with an inline retry, fed by the albums
  // query rather than the timeline. A status-0 drives refresh must not hide a
  // populated grid behind the full-page connection screen.
  const hasCachedAlbums =
    activeSegment === "albums"
    && !albumView
    && !viewLabel
    && !duplicatesView
    && filterActiveCount === 0
    && albumList.length > 0;
  const hasCachedView =
    hasCachedPages || hasCachedPlaces || hasCachedDuplicates || hasCachedAlbums;
  const connectionError =
    (drives.isError
      && /** @type {any} */ (drives.error)?.status === 0
      && !hasCachedView
      ? drives.error
      : null)
    || (photoQuery.isError
      && /** @type {any} */ (photoQuery.error)?.status === 0
      // The timeline can be fetched behind a view that does not show it (the
      // Albums grid, a Places map). Its status-0 failure must not replace a
      // working view with the connection screen; that view owns its own retry.
      && showTimeline
      && !placesMapOverview
      && !duplicatesView
      && !hasCachedView
      ? photoQuery.error
      : null);
  const connectionMessage = connectionError
    ? apiErrorMessage(connectionError, "Couldn't reach Luna. Check this device's connection and try again.")
    : null;

  // An album can be deleted, lose its share, or live on a drive that was
  // unplugged while it was open. Its photos request then answers 404/403; say
  // why, leave the dead view, and land on the album list with nothing stale
  // pointing at the old list.
  useEffect(() => {
    const err = /** @type {any} */ (photoQuery.error);
    if (!albumView || !photoQuery.isError || !err) return;
    const status = err.status;
    if (status !== 404 && status !== 403) return;
    const code = String(err.code || "").toLowerCase();
    const message = String(err.message || "");
    let notice;
    if (status === 403 || /access|permission|forbidden/.test(code)) {
      notice = "You no longer have access to that album.";
    } else if (/isn[’']t mounted|not mounted|can[’']t find that drive|couldn[’']t open this drive/i.test(message)) {
      notice = "That drive isn't mounted. Plug it in and try again.";
    } else {
      notice = "That album no longer exists.";
    }
    haptic("warning");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a dead album must leave the view and say why
    setAlbumView(null);
    setViewLabel(null);
    setLightbox(null);
    setSlideshow(false);
    endSelection();
    setAddToAlbumTarget(null);
    // The hashchange exit never sees this album leave — it was cleared above.
    // Clear its scope here as the tab-switch path does, or a surviving filter
    // keeps the Albums grid hidden behind a filtered timeline.
    setFilters({ ...EMPTY_FILTERS });
    setQ("");
    setSearch("");
    setAlbumExitNotice(notice);
    window.location.hash = "albums";
    queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
    queryClient.invalidateQueries({ queryKey: ["photos"] });
  }, [albumView, photoQuery.isError, photoQuery.error, queryClient, endSelection]);
  const noPhotos =
    !looking &&
    !indexing &&
    !photoQuery.isLoading &&
    !photoQuery.isError &&
    photos.length === 0 &&
    driveList.length > 0 &&
    activeSegment === "library" &&
    !search &&
    !albumView &&
    filterActiveCount === 0;
  const albumOnlyLibraryEmpty =
    memberAlbumOnly &&
    !looking &&
    !photoQuery.isLoading &&
    photos.length === 0 &&
    activeSegment === "library" &&
    !search &&
    !albumView &&
    filterActiveCount === 0;
  // Empty states are mutually exclusive: layered search+filters gets its own
  // card, then search alone, filters alone, then the bare context cards.
  const scopedEmpty =
    !photoQuery.isLoading &&
    !photoQuery.isError &&
    photos.length === 0 &&
    (activeSegment === "library" ||
      activeSegment === "favorites" ||
      !!albumView ||
      !!viewLabel ||
      filterActiveCount > 0);
  const searchAndFiltersEmpty = scopedEmpty && !placesMapOverview && !!search && filterActiveCount > 0;
  const filtersEmpty =
    scopedEmpty &&
    !placesMapOverview &&
    !search &&
    filterActiveCount > 0 &&
    (driveList.length > 0 || !!albumView || !!viewLabel || activeSegment === "albums" || activeSegment === "places");
  const noFavorites =
    !photoQuery.isLoading &&
    !photoQuery.isError &&
    photos.length === 0 &&
    driveList.length > 0 &&
    activeSegment === "favorites" &&
    !search &&
    filterActiveCount === 0;
  const searchEmpty = scopedEmpty && !!search && filterActiveCount === 0;
  const albumEmpty =
    !photoQuery.isLoading &&
    !photoQuery.isError &&
    photos.length === 0 &&
    !!albumView &&
    !search &&
    filterActiveCount === 0;
  const indexingProgress =
    indexing && foundCount > 0
      ? indexingDriveLabel
        ? `Found ${foundCount} ${foundCount === 1 ? "photo" : "photos"} on ${indexingDriveLabel}`
        : `Found ${foundCount} ${foundCount === 1 ? "photo" : "photos"}`
      : null;

  const favorite = useMutation({
    /** @param {PhotosPhoto} photo */
    mutationFn: async (photo) => {
      const body = { drive_id: photo.drive_id, path: photo.path };
      if (photo.favorited) {
        await deleteJson("/api/v1/photos/favorites", {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      } else {
        await putJson("/api/v1/photos/favorites", body);
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["photos"] }),
    onError: (err) => setError(apiErrorMessage(err)),
  });

  /** Finish one confirmed lightbox move, whether its DELETE answered or a
   * receipt reconciled a lost answer. `keepReceiptId` leaves the operation id
   * in place when the fallback proved the move but receipt repair failed. */
  const finishSingleTrash = (photo, { keepReceiptId = false } = {}) => {
    setTrashPhoto(null);
    setLightbox(null);
    if (!keepReceiptId) forgetTrashMove(photo);
    addToast({
      type: "success",
      message: "Moved to Trash.",
      description: (
        <>
          You can restore it from <PathTrail steps={["Files", "Trash"]} />.
        </>
      ),
    });
    queryClient.invalidateQueries({ queryKey: ["photos"] });
    queryClient.invalidateQueries({ queryKey: ["photos-duplicates"] });
    queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
  };

  const trash = useMutation({
    /**
     * Take a Trash snapshot before the delete so a lost answer can still be
     * checked against it if the receipt is unavailable.
     */
    onMutate: async ({ photo }) =>
      snapshotForTrashBatch([photo], undefined, trashBaselineRef.current),
    /**
     * The lightbox sends the same operation id and size as a bulk move. A lost
     * answer can then be settled by receipt without touching a replacement at
     * the original path.
     * @param {{ photo: PhotosPhoto, op: string }} args
     */
    mutationFn: async ({ photo, op }) => {
      if (operationIdExpired(op)) {
        // Drop the stale id and keep the path blocked: the only way to try
        // again is a fresh confirmation from a refreshed grid.
        blockTrashPath(photo);
        throw new Error(EXPIRED_MOVE_MESSAGE);
      }
      // Only a generation recorded by the indexer can name this file. A
      // delete-time capture would prove the replacement at a reused path,
      // not the row the person selected.
      if (!listedGeneration(photo)) {
        blockTrashPath(photo);
        throw new Error(UNINDEXED_PHOTO_MESSAGE);
      }
      const key = photoSelectionKey(photo);
      // A prior confirm whose answer was lost keeps its baseline here. Probe
      // before another DELETE: the receipt alone settles a landed move even
      // when the path was reused or the grant revoked.
      if (trashBaselineRef.current.has(key)) {
        const { moved, receiptSettled } = await probeTrashMove(
          photo,
          undefined,
          trashBaselineRef.current,
          op,
        );
        if (moved) return { reconciled: true, keepReceiptId: !receiptSettled };
      }
      let url = `/api/v1/drives/${photo.drive_id}/files?path=${encodeURIComponent(photo.path)}&op=${encodeURIComponent(op)}`;
      if (typeof photo.size === "number") {
        url += `&size=${photo.size}`;
        url += `&ident=${encodeURIComponent(photoIdentityToken(photo))}`;
        const generation = listedGeneration(photo);
        if (generation) url += `&generation=${encodeURIComponent(generation)}`;
      }
      // Keep the id only now that a DELETE is actually attempted. A cancelled
      // dialog must not leave an id that later looks expired on confirmation.
      trashOpRef.current.set(key, op);
      await deleteJson(url);
      return { reconciled: false, keepReceiptId: false };
    },
    onSuccess: ({ keepReceiptId }, { photo }) => finishSingleTrash(photo, { keepReceiptId }),
    onError: async (err, { photo, op }, before) => {
      if (
        err.message === EXPIRED_MOVE_MESSAGE ||
        err.message === UNINDEXED_PHOTO_MESSAGE ||
        isExpiredReceiptError(err)
      ) {
        // The photo may already be in Trash and the path may now hold someone
        // else's file. Close both dialogs and keep the path blocked so no
        // stale confirmation can send a fresh DELETE at that path.
        blockTrashPath(photo);
        setTrashPhoto(null);
        setLightbox(null);
        setError(null);
        reportBlockedTrashPhotos([photo]);
        queryClient.invalidateQueries({ queryKey: ["photos"] });
        queryClient.invalidateQueries({ queryKey: ["photos-duplicates"] });
        queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
        return;
      }
      // The DELETE may have landed before the answer was lost. Only its
      // receipt can prove that when the path was reused or a grant revoked.
      const { moved: landed, receiptSettled } = await probeTrashMove(
        photo,
        before,
        trashBaselineRef.current,
        op,
      );
      // Keep the pre-delete baseline for both outcomes. A fallback success with
      // an unsettled receipt keeps the id, but the next confirmation probes
      // only when the photo still has its baseline: without it the retry would
      // send another DELETE at a path that may now hold someone else's file.
      const baseline = trashBaselineFor(photo, before, trashBaselineRef.current);
      if (baseline) trashBaselineRef.current.set(photoSelectionKey(photo), baseline);
      if (landed) {
        // A fallback success with an unsettled receipt proves the file moved
        // but not that lunad finished its records. Keep the id so the next
        // probe can still repair that receipt instead of forgetting it here.
        finishSingleTrash(photo, { keepReceiptId: !receiptSettled });
        return;
      }
      setError(apiErrorMessage(err));
    },
  });

  /**
   * Remove only the photos this batch confirmed moved from the live selection.
   * Keys matter: a refresh drops moved photos from `selectedItems` while their
   * keys can still be selected. Photos skipped because their Trash listing was
   * unreadable stay selected, so the person can still act on them.
   * @param {PhotosPhoto[]} moved
   */
  const deselectMovedPhotos = (moved) => {
    const live = selectionRef.current;
    const movedKeys = new Set(moved.map(photoSelectionKey));
    const owned = [...live.selected].filter((key) => movedKeys.has(key));
    if (!owned.length) return;
    // Leave selection mode only when this batch took the last selected photo;
    // a skipped or failed photo keeps the action bar visible.
    if (owned.length === live.selected.size) {
      live.exit();
      setAddToAlbumTarget(null);
    } else {
      live.deselectItems(moved);
    }
  };

  /**
   * Name the photos Luna could not check, separately from the moves. This runs
   * only once the batch settles, so the move count is final and no eligible
   * photo is still waiting in a retry list.
   * @param {PhotosPhoto[]} skipped
   */
  const reportSkippedTrashPhotos = (skipped) => {
    if (!skipped.length) return;
    addToast({
      type: "warning",
      message: "Some photos weren't moved.",
      description: "Luna couldn't check Trash on that drive. They're still in your library.",
    });
  };

  /**
   * Name photos whose operation id outlived its receipt, separately from the
   * moves. Their ids and baselines are already dropped, so the only way to
   * try again is a fresh confirmation from a refreshed grid.
   * @param {PhotosPhoto[]} blocked
   */
  const reportBlockedTrashPhotos = (blocked) => {
    if (!blocked.length) return;
    const one = blocked.length === 1;
    addToast({
      type: "warning",
      message: one ? "Luna couldn't check that move." : "Luna couldn't check those moves.",
      description: one
        ? "Refresh Photos, then select the photo again to try. It may already be in Trash."
        : "Refresh Photos, then select them again to try. They may already be in Trash.",
    });
  };

  /** Forget a photo once its move is confirmed: neither its baseline nor its
   * receipt id may outlive the delete, or a later batch could reuse the id. */
  const forgetTrashMove = (photo) => {
    const key = photoSelectionKey(photo);
    trashBaselineRef.current.delete(key);
    trashOpRef.current.delete(key);
    refreshedTrashRowsRef.current.delete(key);
  };

  /** @param {PhotosPhoto} photo */
  const isTrashPathBlocked = (photo) =>
    blockedTrashPathsRef.current.has(photoSelectionKey(photo));

  /** @param {PhotosPhoto} photo @returns {PhotosPhoto} */
  const freshTrashRow = (photo) =>
    refreshedTrashRowsRef.current.get(photoSelectionKey(photo)) || photo;

  /**
   * Block a path whose move can no longer be proved. Drop the retained id and
   * the stale selection, but keep the path on the blocked list: only a fetch
   * from this view started after this moment may release it. The cutoff is
   * the block time, not the stamp of the row that supplied the photo -- a
   * request already in flight then must not release the block when it lands.
   * @param {PhotosPhoto} photo
   */
  const blockTrashPath = (photo) => {
    const key = photoSelectionKey(photo);
    blockedTrashPathsRef.current.set(key, {
      fingerprint: photoFingerprint(photo),
      startedAt: Date.now(),
      queryKey: duplicatesView ? DUPLICATES_QUERY_KEY : jumpListKey,
    });
    refreshedTrashRowsRef.current.delete(key);
    forgetTrashMove(photo);
    deselectMovedPhotos([photo]);
  };

  /**
   * Finish the photos a batch confirmed moved, whether their deletes answered
   * or a probe reconciled a lost response. Close only the dialog that started
   * the batch, deselect only those photos, and refresh the changed views once.
   * Skipped photos get their own warning so the two outcomes stay distinct;
   * so do photos whose receipt expired, which must leave the stale selection
   * before anyone can confirm them from a refreshed grid.
   * @param {PhotosPhoto[]} moved
   * @param {number | undefined} token
   * @param {PhotosPhoto[]} [skipped]
   * @param {PhotosPhoto[]} [blocked]
   * @param {Set<string>} [keepIds] photos whose receipt repair has not finished; their ids stay for a later probe
   */
  const finishTrashBatch = (moved, token, skipped = [], blocked = [], keepIds = new Set()) => {
    // A batch that finishes after its dialog was dismissed must not close a
    // newer confirmation that happens to be open now.
    if (trashBulkOpenRef.current && trashBulkTokenRef.current === token) {
      trashBulkOpenRef.current = false;
      setTrashBulk(null);
    }
    deselectMovedPhotos(moved);
    // A blocked photo is not in the batch any more. Drop it from the live
    // selection too, or a stale selection could confirm a replacement before
    // the grid has refreshed.
    deselectMovedPhotos(blocked);
    if (moved.length) {
      addToast({
        type: "success",
        message: moved.length === 1 ? "Moved to Trash." : `Moved ${moved.length} items to Trash.`,
        description: (
          <>
            You can restore them from <PathTrail steps={["Files", "Trash"]} />.
          </>
        ),
      });
    }
    reportSkippedTrashPhotos(skipped);
    reportBlockedTrashPhotos(blocked);
    for (const photo of moved) {
      if (!keepIds.has(photoSelectionKey(photo))) forgetTrashMove(photo);
    }
    queryClient.invalidateQueries({ queryKey: ["photos"] });
    queryClient.invalidateQueries({ queryKey: ["photos-duplicates"] });
    queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
  };

  const trashMany = useMutation({
    /**
     * `trashed` is filled as each delete succeeds, so a partial failure can
     * retry only the items that are still there. `token` is the dialog this
     * batch was started from. `before` is the original pre-batch snapshot,
     * carried by the retry list so a lost delete's Trash entry still counts as
     * new on the next attempt. `skipped` carries unreadable drives forward so
     * their warning survives a retry. `allSkipped` is set explicitly rather
     * than inferred from the narrowed item counts, which can be equal when an
     * unreadable drive and a lost delete share a batch. The returned snapshot
     * goes to `onError` so the reconciliation probe can compare against it.
     * `ops` carries the per-photo operation ids through retries: the same id
     * must reach lunad so a replay returns the recorded receipt. `blocked`
     * carries photos whose id outlived the receipt, so a later attempt never
     * sends a fresh DELETE at a path that may now hold someone else's file.
     * `keepIds` holds photos settled by a fallback whose receipt is still
     * incomplete. It lives on the mutation arguments because TanStack passes
     * only `onMutate`'s result to `onError`, never mutationFn's return value.
     * @param {{ items: PhotosPhoto[], trashed: PhotosPhoto[], token?: number, before?: Record<string, Set<string>|null>, skipped?: PhotosPhoto[], ops?: Map<string, string>, blocked?: PhotosPhoto[], allSkipped?: boolean, keepIds?: Set<string> }} args
     * @returns {Promise<Record<string, Set<string>|null>>}
     */
    // Mutation callbacks receive `onMutate`'s result as their third argument;
    // a value returned by mutationFn is not passed to onError. Capture the
    // pre-delete Trash snapshot here so the reconciliation probe can compare
    // against it.
    onMutate: async (args) => {
      const { items, before, skipped: carriedSkipped } = args;
      const snapshot = await snapshotForTrashBatch(items, before, trashBaselineRef.current);
      // Reconciliation needs a baseline for each drive: without one, a
      // landed-but-unconfirmed delete could become its own baseline on retry
      // and strand the batch. A Member can only read some drives, so skip
      // those photos instead of blocking the ones Luna can move.
      const eligible = items.filter((photo) => trashBaselineFor(photo, snapshot, trashBaselineRef.current));
      const skipped = items.filter((photo) => !trashBaselineFor(photo, snapshot, trashBaselineRef.current));
      args.skipped = [...(carriedSkipped || []), ...skipped];
      args.allSkipped = !eligible.length;
      if (!eligible.length) {
        throw new Error("Luna couldn't check Trash. Try moving these photos again.");
      }
      // TanStack passes this same variables object to mutationFn; narrow its
      // items so only eligible drives are deleted.
      args.items = eligible;
      return snapshot;
    },
    mutationFn: async (args) => {
      const { items, trashed, before, ops } = args;
      /** @type {PhotosPhoto[]} */
      const blocked = args.blocked || (args.blocked = []);
      // Keep this set on the arguments: when a later photo fails, onError must
      // preserve the ids already reconciled here instead of starting a new set.
      /** @type {Set<string>} */
      const keepIds = args.keepIds || (args.keepIds = new Set());
      for (const photo of items) {
        const key = photoSelectionKey(photo);
        const op = ops?.get(key);
        // A path blocked earlier, or an id past lunad's one-day receipt
        // window, is one photo's failure: skip it and keep deleting the rest.
        // Both drop the retained id and keep the path blocked so only a fresh
        // confirmation from a refreshed grid can try that path again.
        if (isTrashPathBlocked(photo) || operationIdExpired(op)) {
          blockTrashPath(photo);
          ops?.delete(key);
          blocked.push(photo);
          continue;
        }
        // Only a generation recorded by the indexer can name this file. A
        // delete-time capture would vouch for a replacement at this path.
        if (!listedGeneration(photo)) {
          blockTrashPath(photo);
          ops?.delete(key);
          blocked.push(photo);
          continue;
        }
        // A photo whose first delete landed but whose answer was lost carries
        // its own pre-delete Trash baseline into this retry. Probe before
        // sending another DELETE: another client may have put a replacement at
        // the path in the meantime, and that DELETE would remove their file.
        // The receipt answers this without needing the original path at all.
        if (trashBaselineRef.current.has(key)) {
          const { moved, receiptSettled } = await probeTrashMove(
            photo,
            /** @type {Record<string, Set<string>|null>|undefined} */ (before),
            trashBaselineRef.current,
            op,
          );
          if (moved) {
            trashed.push(photo);
            // The fallback can prove the file landed while lunad still has
            // bookkeeping to repair. Keep the id so the next probe can settle
            // that receipt instead of losing it with the photo.
            if (receiptSettled) forgetTrashMove(photo);
            else keepIds.add(key);
            continue;
          }
        }
        // Send the size from the photo row as an identity precondition: if a
        // different file now sits at this path, lunad refuses instead of
        // trashing the replacement.
        let url = `/api/v1/drives/${photo.drive_id}/files?path=${encodeURIComponent(photo.path)}`;
        if (op) url += `&op=${encodeURIComponent(op)}`;
        if (typeof photo.size === "number") {
          url += `&size=${photo.size}`;
          url += `&ident=${encodeURIComponent(photoIdentityToken(photo))}`;
          const generation = listedGeneration(photo);
          if (generation) url += `&generation=${encodeURIComponent(generation)}`;
        }
        // Retain the attempted id for a retry after a lost answer. A photo
        // that was never deleted has no id waiting to expire in `trashOpRef`.
        if (op) trashOpRef.current.set(key, op);
        try {
          await deleteJson(url);
        } catch (err) {
          // lunad can age the receipt out while this request is in flight.
          // Its 409 is one photo's block, not a failure of the whole batch.
          if (isExpiredReceiptError(err)) {
            blockTrashPath(photo);
            ops?.delete(key);
            blocked.push(photo);
            continue;
          }
          throw err;
        }
        trashed.push(photo);
      }
      return keepIds;
    },
    onSuccess: (_keepIds, args) => {
      const { items, token, skipped, blocked = [], keepIds = new Set() } = args;
      const blockedKeys = new Set(blocked.map(photoSelectionKey));
      finishTrashBatch(
        items.filter((photo) => !blockedKeys.has(photoSelectionKey(photo))),
        token,
        skipped,
        blocked,
        keepIds,
      );
    },
    onError: async (err, args, before) => {
      const { items, trashed, token, skipped, ops, blocked, allSkipped } = args;
      // mutationFn kept the ids of photos reconciled before this failure. Do
      // not create a fresh set here: forgetTrashMove would then drop those ids
      // and a later confirmation would send a new DELETE at a reused path.
      /** @type {Set<string>} */
      const keepIds = args.keepIds || (args.keepIds = new Set());
      // Nothing was deletable: keep the selection and report the failure where
      // it belongs instead of announcing a zero-item success. The explicit
      // flag matters because `items` has already been narrowed to eligible
      // photos, so its length can equal `skipped` in a mixed batch.
      if (allSkipped) {
        const message = "Luna couldn't check Trash. Try moving these photos again.";
        if (trashBulkOpenRef.current && trashBulkTokenRef.current === token) setError(message);
        else addToast({ type: "error", message });
        return;
      }
      // The delete that threw may have reached Luna before the connection
      // dropped. Ask for its receipt first: only the operation id can prove the
      // move when another client has reused the path or a Member's grant has
      // been revoked. Without a receipt, a stat + new Trash entry is the
      // fallback. lunad answers 404 for a missing path (`not_found`) but also
      // for a drive that isn't there (`unknown_drive`), and a concurrent rename
      // makes the original path disappear without putting anything in Trash.
      // Require both a `not_found` stat and a NEW Trash entry for this path,
      // compared by identity to the batch's start snapshot — entry names are
      // wall-clock stamps that say nothing about this attempt. A Member whose
      // grant was revoked on deletion gets 403 instead; that path is gone too,
      // but the new Trash entry must still match this photo. Any other answer
      // keeps the item in the retry list: one harmless 404 beats skipping a
      // photo that never left the library.
      // Blocked photos never reached DELETE and must not be retried from a
      // stale grid. Only the first still-unsettled photo can be the one that
      // threw; the rest stay in the retry list.
      const settled = new Set([...trashed, ...(blocked || [])].map(photoSelectionKey));
      const pending = items.filter((photo) => !settled.has(photoSelectionKey(photo)));
      const failed = pending[0];
      const failedKey = failed ? photoSelectionKey(failed) : undefined;
      const probe = failed
        ? await probeTrashMove(
          failed,
          /** @type {Record<string, Set<string>|null>} */ (before),
          trashBaselineRef.current,
          ops?.get(photoSelectionKey(failed)),
        )
        : { moved: false, receiptSettled: false };
      const landedInTrash = probe.moved;
      const retry = pending.slice(landedInTrash ? 1 : 0);
      // The uncertain one counts as moved only when the probe confirmed it.
      const confirmed = failed && landedInTrash ? [...trashed, failed] : trashed;
      for (const photo of confirmed) {
        const key = photoSelectionKey(photo);
        // A fallback success with an unsettled receipt proves the file landed
        // but not that lunad finished its records. Keep this photo's id so a
        // later probe can still repair the receipt.
        if (
          failedKey
          && key === failedKey
          && landedInTrash
          && !probe.receiptSettled
        ) {
          keepIds.add(failedKey);
          continue;
        }
        // A photo reconciled earlier in this batch already has its id kept.
        if (keepIds.has(key)) continue;
        forgetTrashMove(photo);
      }
      if (failed) {
        // Keep the baseline that predates this photo's own delete. A retry with
        // no receipt must probe before another DELETE, and a fresh listing
        // would already contain the landed entry if this dialog is dismissed.
        // This also covers a fallback success whose receipt is still unsettled.
        const baseline = trashBaselineFor(failed, before, trashBaselineRef.current);
        if (baseline) trashBaselineRef.current.set(photoSelectionKey(failed), baseline);
      }
      if (retry.length === 0) {
        // The final delete landed but its response was lost. Treat the batch
        // like an all-success one so it gets a toast, selection cleanup and a
        // single refresh instead of finishing silently with an empty list.
        finishTrashBatch(confirmed, token, skipped, blocked, keepIds);
        return;
      }
      // Confirmably moved photos changed the grid and album covers whether or
      // not the dialog is still open. Drop their keys from the selection now:
      // if this dialog is dismissed and reopened, its batch holds only the
      // photos still in the grid and the live selection must agree with it.
      if (confirmed.length) deselectMovedPhotos(confirmed);
      if (confirmed.length) {
        queryClient.invalidateQueries({ queryKey: ["photos"] });
        queryClient.invalidateQueries({ queryKey: ["photos-duplicates"] });
        queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
      }
      // Only the dialog that started this batch may get its retry list. A
      // later failure must not revive one the person dismissed, or replace a
      // newer confirmation's selection with this batch's leftovers.
      if (trashBulkOpenRef.current && trashBulkTokenRef.current === token) {
        trashBulkOpenRef.current = true;
        // Keep each surviving photo paired with the snapshot taken before the
        // first delete, so a landed-but-unconfirmed delete is not mistaken for
        // an old Trash entry when the retry runs. Carry the operation ids so
        // the retry asks for the same receipt. Carry skipped photos too, so
        // their warning is still reported when this retry finally settles.
        setTrashBulk({ items: retry, before, skipped, ops, blocked });
        setError(apiErrorMessage(err));
      } else {
        // The dialog is gone, so there is no inline home for this failure.
        addToast({
          type: "error",
          message: "Some photos could not be moved to Trash.",
          description: "Select the photos that are still in your library and try again.",
        });
        reportBlockedTrashPhotos(blocked || []);
      }
    },
  });

  const createAlbum = useMutation({
    /** @param {{ name: string, items?: PhotosPhoto[] }} args */
    mutationFn: async ({ name, items }) => {
      const album = await postJson("/api/v1/photos/albums", { name });
      if (items?.length) {
        await postJson(`/api/v1/photos/albums/${album.home_drive_id}/${album.id}/items`, {
          items: items.map((p) => ({ drive_id: p.drive_id, path: p.path })),
        });
      }
      return album;
    },
    onSuccess: (album) => {
      addToast({ type: "success", message: "Album created." });
      setNewAlbumOpen(false);
      setNewAlbumName("");
      setNewAlbumSeed(null);
      selection.exit();
      setAddToAlbumTarget(null);
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
      queryClient.invalidateQueries({ queryKey: ["photos"] });
      if (shareAfterCreate && album) {
        setShareAfterCreate(false);
        setShareAlbum(album);
      }
    },
    onError: (err) => {
      haptic("error");
      setError(apiErrorMessage(err));
    },
  });

  const setAlbumCover = useMutation({
    /** @param {PhotosPhoto} photo */
    mutationFn: async (photo) => {
      if (!albumView) return;
      await patchJson(`/api/v1/photos/albums/${albumView.home_drive_id}/${albumView.id}`, {
        cover_path: photo.path,
        cover_drive_id: photo.drive_id,
      });
    },
    onSuccess: () => {
      addToast({ type: "success", message: "Album cover set." });
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
    },
    onError: (err) => {
      haptic("error");
      setError(apiErrorMessage(err, "Luna couldn't set that album cover."));
    },
  });

  const renameAlbumMut = useMutation({
    /** @param {{ album: PhotosAlbum, name: string }} args */
    mutationFn: ({ album, name }) =>
      patchJson(`/api/v1/photos/albums/${album.home_drive_id}/${album.id}`, { name }),
    onSuccess: (_d, { album, name }) => {
      addToast({ type: "success", message: "Album renamed." });
      setRenameAlbum(null);
      setAlbumView((cur) =>
        cur && cur.id === album.id ? { ...cur, name } : cur,
      );
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
    },
    onError: (err) => {
      haptic("error");
      setError(apiErrorMessage(err));
    },
  });

  const deleteAlbum = useMutation({
    /** @param {PhotosAlbum} album */
    mutationFn: (album) =>
      deleteJson(`/api/v1/photos/albums/${album.home_drive_id}/${album.id}`),
    onSuccess: (_data, album) => {
      addToast({ type: "success", message: "Album deleted." });
      setTrashAlbum(null);
      setAlbumView((current) =>
        current && current.id === album.id && current.home_drive_id === album.home_drive_id
          ? null
          : current,
      );
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
      queryClient.invalidateQueries({ queryKey: ["photos"] });
    },
    onError: (err) => {
      haptic("error");
      setError(apiErrorMessage(err));
    },
  });

  const applyAlbumPick = useMutation({
    /** @param {{ changes: Array<{ album: { id?: string, home_drive_id?: string }, add?: PhotosPhoto[], remove?: PhotosPhoto[] }>, close?: () => void }} args */
    mutationFn: async ({ changes }) => {
      for (const change of changes) {
        const base = `/api/v1/photos/albums/${change.album.home_drive_id}/${change.album.id}/items`;
        if (change.add?.length) {
          await postJson(base, {
            items: change.add.map((p) => ({ drive_id: p.drive_id, path: p.path })),
          });
        }
        for (const item of change.remove || []) {
          await deleteJson(base, {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ drive_id: item.drive_id, path: item.path }),
          });
        }
      }
    },
    onSuccess: (_data, vars) => {
      addToast({ type: "success", message: "Albums updated." });
      if (vars.close) vars.close();
      else setAlbumPick(null);
      selection.exit();
      setAddToAlbumTarget(null);
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
      queryClient.invalidateQueries({ queryKey: ["photos"] });
    },
    onError: (err) => setError(apiErrorMessage(err)),
  });

  const removeFromAlbum = useMutation({
    /** @param {PhotosPhoto[]} items */
    mutationFn: async (items) => {
      if (!albumView) return;
      for (const photo of items) {
        await deleteJson(
          `/api/v1/photos/albums/${albumView.home_drive_id}/${albumView.id}/items`,
          {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ drive_id: photo.drive_id, path: photo.path }),
          },
        );
      }
    },
    onSuccess: (_d, items) => {
      selection.exit();
      setAddToAlbumTarget(null);
      addToast({
        type: "success",
        message: items.length === 1
          ? "Removed from the album."
          : `Removed ${items.length} photos from the album.`,
      });
      queryClient.invalidateQueries({ queryKey: ["photos"] });
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
    },
    onError: (err) => setError(apiErrorMessage(err)),
  });

  const bulkFavorite = useMutation({
    /** @param {PhotosPhoto[]} items */
    mutationFn: async (items) => {
      for (const photo of items) {
        if (!photo.favorited) {
          await putJson("/api/v1/photos/favorites", {
            drive_id: photo.drive_id,
            path: photo.path,
          });
        }
      }
    },
    onSuccess: (_d, items) => {
      selection.exit();
      setAddToAlbumTarget(null);
      addToast({
        type: "success",
        message: items.length === 1 ? "Added to Favorites." : `Added ${items.length} photos to Favorites.`,
      });
      queryClient.invalidateQueries({ queryKey: ["photos"] });
    },
    onError: (err) => setError(apiErrorMessage(err)),
  });

  /**
   * Photos go through the file task card: progress, clashes and failures show
   * there, and the toast says how many arrived.
   * @param {File[]} files
   */
  const uploadFiles = useCallback(
    (files) => {
      const writable = (drives.data || []).find(
        (d) => d.state === "as_is" && d.mount_point,
      ) || (drives.data || [])[0];
      if (!writable?.id) {
        setError(
          isAdmin
            ? "Luna has no drive for photos yet. Add a drive in Files first."
            : "Luna has no drive for photos yet. Ask an Admin to add one.",
        );
        return;
      }
      fileOps.startUpload({
        source: driveSource,
        driveId: writable.id,
        files,
        kind: "gallery",
        destFolder: "Photos",
        destLabel: writable.label,
        invalidateKeys: [["photos"], ["photos-status"]],
        afterFinish: () => rescanRef.current(),
      });
    },
    [drives.data, fileOps, isAdmin],
  );

  const [downloadingSelected, setDownloadingSelected] = useState(false);

  async function downloadSelected(items) {
    if (!items.length || downloadingSelected) return;
    if (items.length > PHOTOS_DOWNLOAD_MAX) {
      addToast({
        type: "error",
        message: `You can download up to ${PHOTOS_DOWNLOAD_MAX} photos at once.`,
        description: "Select fewer photos and try again.",
      });
      return;
    }
    setDownloadingSelected(true);
    let writable = null;
    try {
      try {
        writable = await openDownloadFile(PHOTOS_DOWNLOAD_FILENAME);
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        // Fall back to the browser download when the picker is unavailable.
      }
      const res = await apiFetch("/api/v1/photos/download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: items.map((p) => ({ drive_id: p.drive_id, path: p.path })),
        }),
      });
      if (!res.ok) {
        throw new PhotosDownloadError(await downloadErrorMessage(res));
      }
      const contentType = res.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
      if (contentType !== "application/zip") {
        await cancelDownloadResponse(res);
        throw new PhotosDownloadError("Luna returned an invalid download. Try again.");
      }
      if (writable) {
        await saveDownloadResponse(res, PHOTOS_DOWNLOAD_FILENAME, writable);
        writable = null;
      } else {
        await saveDownloadResponse(res, PHOTOS_DOWNLOAD_FILENAME);
      }
    } catch (error) {
      await abortDownloadFile(writable);
      if (error?.name !== "AbortError") {
        addToast({
          type: "error",
          message: "Selected photos could not be downloaded.",
          description: downloadFailureDescription(error),
        });
      }
    } finally {
      setDownloadingSelected(false);
    }
  }

  const openPhoto = useCallback((photo) => {
    // W9 (luna/perf): ends in LightboxMedia once the preview, then the full photo, decode.
    perfStart("W9", { fromInput: true });
    perfStart("W9:full", { fromInput: true });
    // An explicit click wins over a deep-link restore still paging toward an
    // older `?p=` target. Disarm it: while it is pending, hash sync is blocked,
    // and a page arriving later would replace the photo just opened with the
    // restore's. Normal deep-link entry and Back/Forward never call this.
    if (!restoreRef.current.done) {
      restoreRef.current = { y: 0, photo: null, album: null, pages: 0, done: true };
    }
    setLightbox({ key: photoSelectionKey(photo) });
  }, []);

  const lightboxPhotos = photos;
  const lightboxName = lightbox ? lightboxPhotos.find((p) => photoSelectionKey(p) === lightbox.key)?.name : null;
  usePageTitle(lightboxName || albumView?.name || viewLabel || "Photos");

  const lightboxIndex = lightbox
    ? Math.max(0, lightboxPhotos.findIndex((p) => photoSelectionKey(p) === lightbox.key))
    : 0;

  const loadMore = useCallback(() => {
    // A failed next-page fetch stays an error until Try again is pressed. The
    // sentinel would otherwise keep asking for the same page on every query
    // update, so leave the retry to the page's error notice.
    // A completion refetch is also `isFetching`; paging now would cancel it
    // and lose the refreshed results.
    const firstPageRefreshing = photoQuery.isFetching && !photoQuery.isFetchingNextPage;
    if (
      photoQuery.hasNextPage
      && !photoQuery.isFetchingNextPage
      && !firstPageRefreshing
      // A paused offline refetch keeps isFetching false while it waits to
      // resume; paging now would replace it.
      && !photoQuery.isPaused
      && !photoQuery.isFetchNextPageError
    ) {
      photoQuery.fetchNextPage({ cancelRefetch: false });
    }
  }, [photoQuery]);

  // Date jump: keep fetching pages until the loaded span reaches the target
  // day, then scroll the closest day header into view. The target is bound to
  // its list at render time above, so this only ever runs for that list.
  useEffect(() => {
    if (!jumpTarget || photoQuery.isLoading) return;
    // A failed or offline-paused first page has no loaded days at all, so the
    // `!hasNextPage` coverage check below would call the target covered and
    // clear it with no day to scroll to. Hold the jump until page one actually
    // lands; retry/reconnect then finishes it. A next-page failure still leaves
    // loaded days, so jumps to those finish as before.
    if (!photoQuery.data?.pages?.length) return;
    // Cached pages can say a day is covered while a completion refetch (or a
    // paused offline refresh) is still about to change that answer. Wait for
    // it before clearing the jump target.
    if ((photoQuery.isFetching && !photoQuery.isFetchingNextPage) || photoQuery.isPaused) return;
    const target = jumpTarget.ymd;
    const { newest, oldest, undated } = loadedDaySpan;
    const covered =
      (oldest != null && oldest <= target)
      || (newest != null && target >= newest)
      || undated
      || !photoQuery.hasNextPage;
    // A failed page fetch stays an error until someone retries it. Without
    // this guard the coverage check below would fire the same request again
    // as soon as isFetchingNextPage clears, up to the 1000-page runaway limit.
    // Keep the target so the page's Try again can resume the jump once that
    // day arrives. But an old failure must not block a *new* jump to a day
    // already on screen: that jump needs no more pages at all.
    if (!covered && photoQuery.isFetchNextPageError) return;
    // A 30,000-photo library is ~375 pages at 80 per page. Keep going until
    // the loaded span actually covers the target; 1000 is only a runaway guard.
    if (!covered && photoQuery.hasNextPage && jumpPagesRef.current < 1000) {
      // isFetching is also true for fetchNextPage, so only hold a genuine
      // first-page refetch (a completion refresh) — otherwise TanStack Query
      // cancels it by default and the new results are lost.
      const firstPageRefreshing = photoQuery.isFetching && !photoQuery.isFetchingNextPage;
      if (!photoQuery.isFetchingNextPage && !firstPageRefreshing) {
        jumpPagesRef.current += 1;
        photoQuery.fetchNextPage({ cancelRefetch: false });
      }
      return;
    }
    const nearest = nearestDayKey(photos, target);
    setJumpTarget(null);
    jumpPagesRef.current = 0;
    if (!nearest) return;
    const reduced =
      typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // The timeline can draw the end of a page a little later (its first days
    // come first), so wait up to 2 s for the day to appear. Look inside the
    // active page's timeline: SlidePages keeps the outgoing page mounted
    // during a slide, and both pages can have a header for the same day.
    const giveUp = performance.now() + 2000;
    const scrollToDay = () => {
      const page = [...document.querySelectorAll("[data-slide-page]")].find(
        (el) => /** @type {HTMLElement} */ (el).dataset.slidePage === activePageKeyRef.current,
      );
      const el = page
        ?.querySelector('[data-slot="photo-timeline"]')
        ?.querySelector(`[id="day-${nearest}"]`);
      if (el) {
        jumpScrollRef.current = 0;
        el.scrollIntoView({ block: "start", behavior: reduced ? "auto" : "smooth" });
      } else if (performance.now() < giveUp) {
        jumpScrollRef.current = requestAnimationFrame(scrollToDay);
      } else {
        jumpScrollRef.current = 0;
      }
    };
    jumpScrollRef.current = requestAnimationFrame(scrollToDay);
  }, [jumpTarget, photos, loadedDaySpan, photoQuery]);

  useEffect(() => {
    const id = setTimeout(() => setSearch(q.trim()), 300);
    return () => clearTimeout(id);
  }, [q]);

  // Stable handlers so the memoized toolbar skips re-rendering on page updates.
  const { enter: enterSelect, exit: exitSelect, clear: clearSelect } = selection;
  // Selection and the "Add photos" album target are one session. Clear both
  // together so a later selection can't land in a stale album.
  const clearSelection = useCallback(() => {
    clearSelect();
    setAddToAlbumTarget(null);
  }, [clearSelect]);
  const exitSelection = useCallback(() => {
    exitSelect();
    setAddToAlbumTarget(null);
  }, [exitSelect]);
  const handleSelectModeChange = useCallback(
    (on) => (on ? enterSelect() : exitSelection()),
    [enterSelect, exitSelection],
  );
  const handleOpenDates = useCallback(() => setJumpOpen(true), []);
  const handleCloseFilters = useCallback(() => {
    setFiltersOpen(false);
    setFilterFocus("");
  }, []);
  const handleFiltersToDates = useCallback(() => {
    setFiltersOpen(false);
    setFilterFocus("");
    setJumpOpen(true);
  }, []);
  const handleApplyFilters = useCallback((next) => {
    setDuplicatesView(false);
    setFilters({ ...EMPTY_FILTERS, ...next, formats: [...(next.formats || [])] });
    setFiltersOpen(false);
    setFilterFocus("");
  }, []);
  const handleOpenFilters = useCallback(() => {
    setFilterFocus("");
    setFiltersOpen(true);
  }, []);
  const rescanAsync = rescan.mutateAsync;
  const handleRescan = useCallback(() => rescanAsync(), [rescanAsync]);

  const handleQueryChange = useCallback(
    (e) => {
      const next = e.target.value;
      setQ(next);
      if (!next.trim()) return;
      if (activeSegment === "places") handleSegmentChange("library");
    },
    [activeSegment, handleSegmentChange, setQ],
  );

  // Page-level drag-drop upload on library.
  useEffect(() => {
    if (activeSegment !== "library" || albumView || filters.place) return undefined;
    function onDragOver(e) {
      e.preventDefault();
    }
    function onDrop(e) {
      e.preventDefault();
      const files = [...(e.dataTransfer?.files || [])].filter(
        (f) => f.type.startsWith("image/") || f.type.startsWith("video/"),
      );
      if (files.length) uploadFiles(files);
    }
    const node = dropZoneRef.current || document.body;
    node.addEventListener("dragover", onDragOver);
    node.addEventListener("drop", onDrop);
    return () => {
      node.removeEventListener("dragover", onDragOver);
      node.removeEventListener("drop", onDrop);
    };
  }, [activeSegment, albumView, filters.place, uploadFiles]);

  // W7/W8 (luna/perf): the first screen of timeline thumbnails, and the
  // thumbnails once a scroll or day jump comes to rest.
  const timelineShown = showTimeline && photos.length > 0;
  // Both full-page states above return before the timeline mounts. A scroll
  // restore must not wait for a draw that cannot happen in those states.
  const timelineMounted =
    timelineShown && !connectionMessage && !(noDrives && !memberAlbumOnly);
  useEffect(() => {
    perfStart("W7", { fromInput: true, keep: true });
    return () => perfCancel("W7");
  }, []);
  useEffect(() => {
    if (timelineShown) perfWhenImagesShown("W7", TIMELINE_THUMBS);
  }, [timelineShown]);
  useEffect(() => {
    // W8 checks the thumbnails after every scroll, so only in detailed mode.
    if (!timelineShown || !perfDetailed()) return undefined;
    const onScrollEnd = () => {
      perfStart("W8");
      perfWhenImagesShown("W8", TIMELINE_THUMBS);
    };
    window.addEventListener("scrollend", onScrollEnd, { passive: true });
    return () => window.removeEventListener("scrollend", onScrollEnd);
  }, [timelineShown]);

  // Track window scroll into the hash (`?y=`) so a reload lands back here.
  useEffect(() => {
    if (!showTimeline || placesMapOverview) return undefined;
    scrollPosRef.current = window.scrollY;
    let t;
    const onScroll = () => {
      scrollPosRef.current = window.scrollY;
      if (!restoreRef.current.done) return;
      clearTimeout(t);
      t = setTimeout(writeHash, 150);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      clearTimeout(t);
    };
  }, [showTimeline, placesMapOverview, writeHash]);

  // A timeline draws only its first screenful before the rest follows in a
  // background render (PhotoTimeline's FIRST_PAINT_PHOTOS). A `?y=` restore
  // must not clamp to that short frame: Forward into a cached album with no
  // more pages would save a shallow scroll and rewrite the hash before the
  // rest of the list appears. The timeline reports the array it finished
  // drawing, and null while a fresh timeline is still on its first frame, so a
  // new page or a remount on the same cached list waits for its own draw.
  const drawnListRef = useRef(/** @type {PhotosPhoto[]|null} */ (null));
  const [drawTick, setDrawTick] = useState(0);
  const onTimelineDrawn = useCallback((/** @type {PhotosPhoto[]|null} */ list) => {
    drawnListRef.current = list;
    setDrawTick((t) => t + 1);
  }, []);

  const actionModalOpen =
    newAlbumOpen
    || albumPick != null
    || trashPhoto != null
    || trashBulk != null
    || sharePhoto != null
    || shareAlbum != null
    || renameAlbum != null
    || jumpOpen
    || lightbox != null
    || filtersOpen;
  useStrandedErrorToast(error, actionModalOpen, () => setError(null));

  // One rail for every scoped view: albums, smart albums, and any active
  // filter (dates, places, kind, month-day…) show the same Back + label +
  // Save-as-album bar.
  const detailChrome =
    albumView ||
    viewLabel ||
    duplicatesView ||
    (filterActiveCount > 0 && !placesMapOverview);

  // One key per page inside Photos. Detail views push in from the right; the
  // four segments follow the direction the multiway selector moved.
  const pageKey = duplicatesView
    ? "duplicates"
    : albumView
      ? `album:${albumView.id}`
      : viewLabel
        ? `view:${viewLabel}`
        : `${activeSegment}:${
            filters.place?.key
            || (filters.monthDay ? "month-day" : "")
            // On Places, a drawn area swaps the map for its photos: a new page.
            || (activeSegment === "places" && placeBboxParam ? "area" : "")
          }`;
  // The jump's queued header lookup reads this when its frame fires: the page
  // on screen is the only one whose day ids it may scroll to.
  activePageKeyRef.current = pageKey;
  const reduceMotion = useReducedMotion();

  // Where this page sits for the slide (SlidePages): detail views sit past
  // the segments, so opening one comes in from the right and Back returns
  // from the left; segments follow the selector.
  const pagePosition = [detailChrome ? 1 : 0, segmentOrder];

  // The map page fills the window (fixed-height Page). Leaving it, the page
  // keeps that layout until the map has slid out: resizing the leaving map
  // makes it drop and redraw its tiles mid-slide.
  const [mapPage, setMapPage] = useState({ key: pageKey, map: placesMapOverview, lingers: false });
  if (mapPage.key !== pageKey) {
    setMapPage({
      key: pageKey,
      map: placesMapOverview,
      lingers: mapPage.map && !placesMapOverview && !reduceMotion,
    });
  }
  const mapLayout = placesMapOverview || mapPage.lingers;
  const handlePagesSettled = useCallback(() => {
    setMapPage((m) => (m.lingers ? { ...m, lingers: false } : m));
  }, []);

  // The connection screen returns before SlidePages mounts, so its onSettled
  // callback never ends a Places map exit. Clear the flag during render (the
  // same pattern as the key change above): after a retry the timeline must
  // remount at its normal height with scroll restore unblocked.
  if (connectionMessage && mapPage.lingers) {
    setMapPage((m) => ({ ...m, lingers: false }));
  }

  // Restore `#…?y=&p=` on load: keep paging until the saved depth is reachable
  // and the photo is in the list, then scroll and reopen the lightbox. This
  // sits after the map layout so it can wait for a map page to slide out before
  // it measures the scroller.
  useEffect(() => {
    const r = restoreRef.current;
    if (r.done || photoQuery.isLoading) return;
    // Hold the target until the request settles. A failed first page leaves
    // neither `hasNextPage` nor the photo, so the fall-through below would
    // clear `p=` before Try again can load the list; page 60 can likewise
    // still be in flight when the page cap is reached. Pausing on a next-page
    // error also keeps the sentinel from retrying the same page on every
    // query update, up to the 60-page bound, throughout an outage. The page's
    // Try again re-issues that page, and a successful retry resumes us here.
    // A paused query reports none of loading, fetching or error while the
    // first page waits for the network, so hold until it resumes and settles.
    if (
      photoQuery.isError
      || photoQuery.isPaused
      || photoQuery.isFetching
      || photoQuery.isFetchingNextPage
      || photoQuery.isFetchNextPageError
    ) return;
    // An album photo's `p=` belongs to the album's own list. The unscoped
    // list can settle before the albums request, so finalizing from it would
    // drop `p=` before the album ever opens. Wait until that album is open —
    // its scoped query is then the one this effect pages and searches.
    if (
      r.album
      && (
        pendingAlbumRef.current
        || albumView?.id !== r.album.id
        || albumView?.home_drive_id !== r.album.home
      )
    ) return;
    // Hold a scroll restore until the timeline has drawn every loaded photo,
    // and until a Places map we just left has slid out. While that map lingers,
    // Page keeps its fixed viewport height and the cached timeline behind it
    // reports a clipped scroll height; measuring here would save `y=0` or fetch
    // pages that only look missing because the page cannot grow yet.
    if (
      r.y > 0
      && (mapPage.lingers || (timelineMounted && drawnListRef.current !== photos))
    ) return;
    const photoHit = r.photo
      ? photos.findIndex((p) => photoSelectionKey(p) === r.photo)
      : -1;
    const needY =
      r.y > 0
      && document.documentElement.scrollHeight < r.y + window.innerHeight;
    const needPhoto = !!r.photo && photoHit < 0;
    // The fetching guard above holds us through the refresh handed off below:
    // reaching here means it settled, so coverage is re-checked with its data.
    if ((needY || needPhoto) && photoQuery.hasNextPage && r.pages < 60) {
      if (!photoQuery.isFetchingNextPage) {
        r.pages += 1;
        // A scan completion may have started a refetch in the gap between
        // effects. Page from the cached pages without cancelling it.
        photoQuery.fetchNextPage({ cancelRefetch: false });
      }
      return;
    }
    // The listing ran out before the photo turned up. Indexing can add it to a
    // page we already cached, but that scan's refresh is still queued here
    // (the status and indexing handlers defer it while restore is pending).
    // Run that one refresh now and hold the target until its data arrives,
    // then re-check coverage below. Without this, finalizing here would strip
    // `p=` before the refreshed page can show the photo.
    if (needPhoto && !restoreRefreshHandoffRef.current && pendingIdleRefreshRef.current) {
      pendingIdleRefreshRef.current = null;
      restoreRefreshHandoffRef.current = true;
      lastIdleRefreshAtRef.current = Date.now();
      queryClient.invalidateQueries(
        { queryKey: ["photos"] },
        { cancelRefetch: false },
      );
      queryClient.invalidateQueries({ queryKey: ["photos-places"] });
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
      return;
    }
    r.done = true;
    // Let a queued scan refresh re-check its hold now that paging is over.
    setRestoreDoneTick((t) => t + 1);
    if (r.y > 0) {
      const max = Math.max(
        0,
        document.documentElement.scrollHeight - window.innerHeight,
      );
      scrollPosRef.current = Math.min(r.y, max);
      window.scrollTo(0, scrollPosRef.current);
    }
    if (r.photo && photoHit >= 0) setLightbox({ key: r.photo });
    else if (!r.photo) setLightbox(null);
    writeHash();
  }, [photos, photoQuery, writeHash, restoreTick, albumView, timelineMounted, drawTick, mapPage.lingers, queryClient]);

  // A switch scrolls the new page to the top; the deep-link `?y=` must not
  // carry the old page's depth to it.
  const handlePageChange = useCallback(() => {
    scrollPosRef.current = window.scrollY;
  }, []);

  // Cheap probe: does the library hold photos taken on today's month-day in
  // previous years? It only drives the dismissable "On this day" pill — the
  // view itself is just the monthDay filter.
  const showOnThisDayPeek =
    activeSegment === "library" &&
    !detailChrome &&
    !search &&
    !onThisDayDismissed;
  const memories = useQuery({
    queryKey: ["photos-memories", todaySpec.mmdd],
    queryFn: () =>
      getJson(
        photosUrl({ monthDay: todaySpec.mmdd, to: todaySpec.to, limit: 80 }),
      ),
    enabled: showOnThisDayPeek,
  });
  const memoriesCount = memories.data?.items?.length || 0;
  const memoriesThumb =
    (memories.data?.items || []).find((p) => p.thumb)?.thumb || "";

  // Prefill name for "Save as album" from whichever detail view is open.
  const detailAlbumName =
    viewLabel ||
    filters.place?.label ||
    monthDayLabel(filters.monthDay) ||
    rangeFromFilters?.label ||
    "Filtered photos";
  // A member whose last shared album disappears lands on the no-access screen,
  // which returns before the page's usual notice slot — build it once so both
  // screens can show why the album is gone.
  const albumExitNoticeView = albumExitNotice ? (
    <PageNotice variant="warning" className="mb-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span>{albumExitNotice}</span>
        <Button
          size="sm"
          variant="outline"
          surface="primary"
          onClick={() => setAlbumExitNotice(null)}
        >
          Dismiss
        </Button>
      </div>
    </PageNotice>
  ) : null;

  if (connectionMessage) {
    return (
      <Page title="Photos" titleId="photos-title">
        <EmptyState
          icon={PlugZap}
          title="Couldn't reach Luna"
          description="Check this device's connection, then try again."
          action={
            <Button
              variant="primary"
              onClick={() => {
                queryClient.invalidateQueries({ queryKey: ["drives"] });
                // Retry the request that owns the visible view. Places and
                // Duplicates disable the timeline query, so refetching it here
                // would surface an unrelated timeline error on a working map
                // or duplicate list.
                if (duplicatesView) duplicates.refetch();
                else if (placesMapOverview) places.refetch();
                // A failed next-page fetch (a date jump that ran out of loaded
                // days) kept its target, so refetching would only reload the
                // pages already on screen. Retry the page that actually failed
                // so the jump can resume when that day arrives.
                else if (photoQuery.isFetchNextPageError) photoQuery.fetchNextPage();
                else photoQuery.refetch();
                // The album lookup is a separate request. An outage on an album
                // deep link can leave it failed after drives and the photo list
                // recover, stranding the link on an empty Albums grid.
                if (activeSegment === "albums" && !albumView && !duplicatesView) {
                  albums.refetch();
                }
              }}
            >
              Try again
            </Button>
          }
        />
      </Page>
    );
  }

  if (noDrives && !memberAlbumOnly) {
    if (memberAlbumsGatePending) {
      return (
        <Page title="Photos" titleId="photos-title">
          <PhotosLoadingStatus label="Loading photos…" />
        </Page>
      );
    }
    // The Albums probe is how a Member with no drives finds shared photos. An
    // error there must offer its own retry instead of claiming there is nothing
    // to open — the list may hold albums the person can see.
    if (!isAdmin && albums.isError) {
      return (
        <Page title="Photos" titleId="photos-title">
          <EmptyState
            icon={PlugZap}
            title="Couldn't load albums"
            description={apiErrorMessage(albums.error, "Luna couldn't load albums. Try again.")}
            action={
              <Button
                variant="primary"
                loading={albums.isFetching}
                onClick={() => albums.refetch()}
              >
                Try again
              </Button>
            }
          />
        </Page>
      );
    }
    return (
      <Page title="Photos" titleId="photos-title">
        {albumExitNoticeView}
        <EmptyState
          icon={PlugZap}
          title={isAdmin ? "No drives yet" : "No photos you can open yet"}
          description={
            isAdmin
              ? "Plug in a drive and add it in Files. Luna then looks for photos on it automatically."
              : "Ask an Admin to share a drive, folder, or album with photos. Luna will show them here once you have access."
          }
          action={
            isAdmin ? (
              <Button variant="primary" asChild>
                <Link to="/files">Go to Files</Link>
              </Button>
            ) : undefined
          }
        />
      </Page>
    );
  }

  return (
    <Page
      title="Photos"
      titleId="photos-title"
      headerClassName="mb-8 shrink-0"
      className={
        mapLayout
          ? "flex h-[100dvh] max-h-[100dvh] flex-col overflow-hidden pb-6 xl:pb-[108px]"
          : undefined
      }
    >
      <div
        ref={dropZoneRef}
        className={mapLayout ? "flex min-h-0 flex-1 flex-col" : "shrink-0"}
      >
      <PhotosToolbar
        segments={SEGMENTS}
        segment={activeSegment}
        onSegmentChange={handleSegmentChange}
        query={q}
        onQueryChange={handleQueryChange}
        searchOpen={searchOpen}
        onSearchOpenChange={setSearchOpen}
        selectMode={selection.selectMode}
        onSelectModeChange={handleSelectModeChange}
        onOpenDates={handleOpenDates}
        onOpenFilters={handleOpenFilters}
        filterActiveCount={filterActiveCount}
        columns={columns}
        onColumnsChange={setColumns}
        showSelect={showTimeline || duplicatesView}
        onRescan={canRescan ? handleRescan : undefined}
        rescanPending={rescan.isPending}
        onOpenShortcuts={shortcutsSheet ? shortcutsSheet.open : undefined}
      />
      <SlidePages
        pageKey={pageKey}
        position={pagePosition}
        onPageChange={handlePageChange}
        onSettled={handlePagesSettled}
        className={mapLayout ? "min-h-0 flex-1 grid-rows-[minmax(0,1fr)]" : ""}
        pageClassName={placesMapOverview ? "flex min-h-0 flex-col" : ""}
        innerClassName={placesMapOverview ? "flex min-h-0 flex-1 flex-col" : undefined}
      >
      {filterChips.length > 0 && (
        <div
          key={filterChips.map((c) => c.id).join(",")}
          className="mb-4 flex flex-wrap gap-2 animate-nav-slide-in"
          data-slot="photos-filter-chips"
        >
          {filterChips.map((chip) => (
            <button
              key={chip.id}
              type="button"
              className="inline-flex items-center gap-2 rounded-pill surface-secondary border-2 border-primary/20 px-3 py-1.5 text-sm font-mono hover:border-accent transition-colors"
              onClick={() => {
                haptic("light");
                setFilters((prev) => clearFilterChip(prev, chip.id));
              }}
              aria-label={`Remove filter ${chip.label}`}
            >
              <span className="max-w-[14rem] truncate">{chip.label}</span>
              <span aria-hidden="true">×</span>
            </button>
          ))}
          <Button
            type="button"
            size="sm"
            variant="outline"
            surface="primary"
            onClick={() => {
              setFilters({ ...EMPTY_FILTERS });
            }}
          >
            Clear filters
          </Button>
        </div>
      )}
      {albumExitNotice && activeSegment === "albums" && !albumView && albumExitNoticeView}
      {showPageLevelError(photosLoadError, actionModalOpen) && (
        <PageNotice variant="error" className="mb-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>{photosLoadError}</span>
            <Button
              size="sm"
              variant="outline"
              surface="primary"
              onClick={() => {
                // A failed next-page fetch (a date jump that ran out of loaded
                // days) kept its target, so refetching would only reload the
                // pages already on screen. Retry the page that actually failed
                // so the jump can resume when that day arrives.
                if (photoQuery.isFetchNextPageError) photoQuery.fetchNextPage();
                else photoQuery.refetch();
              }}
            >
              Try again
            </Button>
          </div>
        </PageNotice>
      )}

      {statusLastError && (activeSegment === "library" || photos.length > 0) && (
        <PageNotice variant="warning" className="mb-4">
          {statusLastError}
        </PageNotice>
      )}

      {detailChrome && (
        <div
          key={
            filters.place?.key
            || filters.monthDay
            || (albumView ? `${albumView.home_drive_id}:${albumView.id}` : "detail")
            || (duplicatesView ? "duplicates" : null)
            || viewLabel
            || filters.kind
            || rangeFromFilters?.label
            || "filter"
          }
          data-slot="photos-detail-chrome"
          className="mb-4 flex flex-wrap items-center justify-between gap-3 animate-nav-slide-in"
        >
          <div className="flex items-center gap-3 min-w-0">
            <Button
              variant="outline"
              surface="primary"
              size="sm"
              onClick={() => {
                // Album views push a history entry — pop it so Back lands on
                // the albums grid through the same path browser Back takes.
                if (window.history.state?.lunaPhotosDetail) {
                  window.history.back();
                  return;
                }
                pendingAlbumRef.current = null;
                // A deep link opened directly has no pushed entry to pop, so
                // this branch clears the view itself. Disarm its `?y=`/`p=`
                // restore too: while it is pending, hash sync stays blocked
                // and the URL would keep pointing at the album just left.
                restoreRef.current = { y: 0, photo: null, album: null, pages: 0, done: true };
                setAlbumView(null);
                setViewLabel(null);
                setDuplicatesView(false);
                setFilters({ ...EMPTY_FILTERS });
                setQ("");
                setSearch("");
              }}
            >
              <ArrowLeft size={14} /> Back
            </Button>
            <p className="font-mono text-sm truncate">
              {duplicatesView
                ? "Possible duplicates"
                : filters.place?.label
                || monthDayLabel(filters.monthDay)
                || albumView?.name
                || viewLabel
                || rangeFromFilters?.label
                || (filters.undated ? "Undated" : null)
                || (filters.albumMembership === "none" ? "Not in an album" : null)
                || (filters.albumMembership === "any" ? "In an album" : null)
                || (filters.kind === "video" ? "Videos" : null)
                || (filters.kind === "image" ? "Photos" : null)
                || filterChips.map((c) => c.label).join(" · ")
                || search}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {!albumView && photos.length > 0 && (
              <Button
                variant="secondary"
                surface="primary"
                size="sm"
                onClick={() => {
                  setNewAlbumSeed(photos);
                  setNewAlbumName(detailAlbumName);
                  setNewAlbumOpen(true);
                }}
              >
                Save as album
              </Button>
            )}
            {filters.place && (
              <Button
                variant="outline"
                surface="primary"
                size="sm"
                onClick={() => {
                  setFilterFocus("where");
                  setFiltersOpen(true);
                }}
              >
                Draw a custom area…
              </Button>
            )}
            {albumView && canManageAlbum(albumView, user) && (
              <Button
                variant="secondary"
                surface="primary"
                size="sm"
                onClick={() => {
                  setRenameAlbum(albumView);
                  setRenameValue(albumView.name || "");
                }}
              >
                <Pencil size={14} /> Rename
              </Button>
            )}
            {albumView && (
              <Button
                variant="secondary"
                surface="primary"
                size="sm"
                aria-label="Share album"
                onClick={() => {
                  setError(null);
                  setShareAlbum(albumView);
                }}
              >
                <Share2 size={14} /> Share
              </Button>
            )}
          </div>
        </div>
      )}

      {photoQuery.isLoading && photos.length === 0 && activeSegment === "library" && (
        <PhotosLoadingStatus label="Loading library…" />
      )}

      {indexing && photos.length === 0 && !photoQuery.isLoading && activeSegment === "library" && (
        <Card className="mb-4">
          <p className="font-mono text-sm">Looking through your drives</p>
          <p className="mt-2 text-sm">
            Luna is finding photos in the background. They&apos;ll show up here as they&apos;re found.
          </p>
          {indexingProgress && <p className="mt-2 text-sm font-mono">{indexingProgress}</p>}
        </Card>
      )}

      {indexing && photos.length > 0 && activeSegment === "library" && indexingProgress && (
        <p className="mb-3 text-sm font-mono" role="status" aria-live="polite">
          {indexingProgress}
        </p>
      )}

      {showOnThisDayPeek && memoriesCount > 0 && (
        <div className="mb-4 animate-nav-slide-in" data-slot="memories-pill">
          <div className="inline-flex items-center rounded-pill border-2 border-primary/20 surface-secondary transition-colors hover:border-accent">
            <button
              type="button"
              className="inline-flex items-center gap-2 py-1.5 pl-1.5 pr-3 font-mono text-sm"
              onClick={() => {
                haptic("selection");
                setFilters({ ...EMPTY_FILTERS, monthDay: "today" });
              }}
            >
              {memoriesThumb ? (
                <img
                  src={memoriesThumb}
                  alt=""
                  className="h-6 w-6 rounded-full object-cover"
                />
              ) : (
                <Sparkles size={14} aria-hidden="true" />
              )}
              <span>
                On this day · {memoriesCount}
                {memories.data?.has_more ? "+" : ""}{" "}
                {memoriesCount === 1 && !memories.data?.has_more ? "photo" : "photos"}
              </span>
            </button>
            <button
              type="button"
              aria-label="Dismiss On this day"
              className="mr-1.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-primary hover:text-secondary"
              onClick={() => {
                haptic("light");
                try {
                  localStorage.setItem(
                    ON_THIS_DAY_DISMISS_KEY,
                    dayKey(Math.floor(Date.now() / 1000)),
                  );
                } catch {
                  /* ignore */
                }
                setOnThisDayDismissed(true);
              }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {noPhotos && (
        <EmptyState
          icon={ImageIcon}
          title="No photos yet"
          description="Add pictures to a drive, or drop them onto this page, and Luna will show them here."
          action={
            canRescan ? (
              <Button
                variant="primary"
                loading={rescan.isPending}
                onClick={() => rescan.mutate()}
              >
                Rescan drives
              </Button>
            ) : undefined
          }
        />
      )}

      {albumOnlyLibraryEmpty && (
        <EmptyState
          icon={ImageIcon}
          title="Shared photos are in Albums"
          description="Someone shared albums with you. Open Albums to see them."
          action={
            <Button variant="primary" onClick={() => handleSegmentChange("albums")}>
              Open albums
            </Button>
          }
        />
      )}

      {searchAndFiltersEmpty && (
        <EmptyState
          icon={ImageIcon}
          title="No matches"
          description={`Nothing matched “${search}”${albumView ? " in this album" : ""} with these filters on. Try another word, or clear a filter chip.`}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                variant="primary"
                onClick={() => {
                  // A real album keeps its filters cleared in place: the empty
                  // state says "in this album", matching the filter-only Clear
                  // filters button. A smart album/detail view owns the filters,
                  // so leave it the way Back does and let the grid return.
                  if (!albumView && (viewLabel || duplicatesView)) {
                    if (window.history.state?.lunaPhotosDetail) {
                      window.history.back();
                      return;
                    }
                    pendingAlbumRef.current = null;
                    setViewLabel(null);
                    setDuplicatesView(false);
                  }
                  setFilters({ ...EMPTY_FILTERS });
                  setQ("");
                  setSearch("");
                }}
              >
                Clear filters
              </Button>
              <Button
                variant="outline"
                onClick={() => {
                  setQ("");
                  setSearch("");
                }}
              >
                Clear search
              </Button>
            </div>
          }
        />
      )}

      {searchEmpty && (
        <EmptyState
          icon={ImageIcon}
          title="No matches"
          description={`Nothing matched “${search}”${albumView ? " in this album" : ""}. Try another word or clear the search.`}
        />
      )}

      {photoQuery.isLoading && photos.length === 0 && activeSegment === "favorites" && (
        <PhotosLoadingStatus label="Loading favorites…" />
      )}

      {noFavorites && (
        <EmptyState
          icon={ImageIcon}
          title="No favorites yet"
          description="Open a photo and tap the heart to save it here."
        />
      )}

      {activeSegment === "albums" && !albumView && !viewLabel && !duplicatesView && filterActiveCount === 0 && (
        <>
        {albums.isError && albumList.length > 0 && (
          <EmptyState
            icon={PlugZap}
            title="Couldn't load albums"
            description="Try again in a moment."
            action={
              <Button
                size="sm"
                variant="primary"
                loading={albums.isFetching}
                onClick={() => albums.refetch()}
              >
                Try again
              </Button>
            }
          />
        )}
        <AlbumsPanel
          albums={albumList}
          loading={albums.isLoading}
          error={
            albums.isError && albumList.length === 0
              ? apiErrorMessage(albums.error, "Luna couldn't load albums. Try again.")
              : null
          }
          retrying={albums.isFetching}
          onRetry={() => albums.refetch()}
          currentUser={user}
          onOpen={(album) => {
            // A hashchange can name an album missing from a list that is still
            // refetching. If that lookup stays armed, its settled refetch would
            // eject the album opened here and rewrite the URL to `#albums`.
            // Disarm it and the `?y=`/`p=` restore bound to the old link first.
            pendingAlbumRef.current = null;
            if (!restoreRef.current.done) {
              restoreRef.current = { y: 0, photo: null, album: null, pages: 0, done: true };
            }
            tryOpenAlbum(album);
          }}
          onCreate={() => setNewAlbumOpen(true)}
          onDelete={(album) => {
            setError(null);
            setTrashAlbum(album);
          }}
          onShare={(album) => {
            setError(null);
            setShareAlbum(album);
          }}
          onRename={(album) => {
            setRenameAlbum(album);
            setRenameValue(album.name || "");
          }}
          onSmart={(smart, saved) => {
            // An unresolved album hash can still be pending from a refetch.
            // Disarm it and its `?y=`/`p=` restore before opening a smart
            // album, or the settled lookup could eject the view just opened.
            pendingAlbumRef.current = null;
            if (!restoreRef.current.done) {
              restoreRef.current = { y: 0, photo: null, album: null, pages: 0, done: true };
            }
            setAlbumView(null);
            setQ("");
            setSearch("");
            setSearchOpen(false);
            if (smart === "duplicates") {
              setViewLabel(null);
              setFilters({ ...EMPTY_FILTERS });
              setDuplicatesView(true);
              setSegment("albums");
              return;
            }
            const labels = {
              videos: "Videos",
              last30: "Last 30 days",
              onthisday: "On this day",
              screenshots: "Screenshots",
              unalbumed: "Not in an album",
              undated: "No date",
            };
            setDuplicatesView(false);
            if (smart === "saved" && saved?.filters) {
              setViewLabel(saved.name || "Saved filter");
              setFilters({
                ...EMPTY_FILTERS,
                ...saved.filters,
                formats: [...(saved.filters?.formats || [])],
              });
              return;
            }
            setViewLabel(labels[smart] || "Smart album");
            if (smart === "videos") {
              setFilters({ ...EMPTY_FILTERS, kind: "video" });
            }
            if (smart === "onthisday") {
              setFilters({ ...EMPTY_FILTERS, monthDay: "today" });
            }
            if (smart === "screenshots") {
              setFilters({ ...EMPTY_FILTERS });
              setQ("Screenshot");
              setSearch("Screenshot");
              setSearchOpen(true);
            }
            if (smart === "last30") {
              const toDate = new Date();
              const fromDate = new Date(Date.now() - 30 * 86400 * 1000);
              const toYmd = `${toDate.getFullYear()}-${String(toDate.getMonth() + 1).padStart(2, "0")}-${String(toDate.getDate()).padStart(2, "0")}`;
              const fromYmd = `${fromDate.getFullYear()}-${String(fromDate.getMonth() + 1).padStart(2, "0")}-${String(fromDate.getDate()).padStart(2, "0")}`;
              setFilters({
                ...EMPTY_FILTERS,
                dateFrom: fromYmd,
                dateTo: toYmd,
              });
            }
            if (smart === "unalbumed") {
              setFilters({ ...EMPTY_FILTERS, albumMembership: "none" });
            }
            if (smart === "undated") {
              setFilters({ ...EMPTY_FILTERS, undated: true });
            }
          }}
        />
        </>
      )}

      {placesMapOverview && (
        <div className="flex min-h-0 flex-1 flex-col">
          <Suspense fallback={null}>
            <PlacesMap
              places={places.data || NO_PLACES}
              loading={places.isLoading}
              error={placesError}
              onRetry={() => places.refetch()}
              filtered={filterActiveCount > 0}
              drawMode={placesDrawMode}
              onDrawModeChange={setPlacesDrawMode}
              onSelect={(p) => {
                setPlacesDrawMode(false);
                setFilters((prev) =>
                  p.drawn
                    ? { ...prev, place: null, placeBbox: p.place_bbox || null }
                    : {
                        ...prev,
                        placeBbox: null,
                        place: {
                          key: p.key,
                          label: p.label,
                          place_bbox: p.place_bbox || null,
                        },
                      },
                );
              }}
            />
          </Suspense>
        </div>
      )}

      {albumEmpty && (
        <EmptyState
          icon={ImageIcon}
          title="This album is empty"
          description="Add photos from the library, or share the album so others can add photos."
          action={
            canManageAlbum(albumView, user) ? (
              <Button
                variant="primary"
                onClick={() => {
                  setAddToAlbumTarget(albumView);
                  if (activeSegment === "library") {
                    selection.enter();
                  } else {
                    pendingSelectRef.current = true;
                    handleSegmentChange("library");
                  }
                }}
              >
                Add photos
              </Button>
            ) : undefined
          }
        />
      )}
      {filtersEmpty && (
        <EmptyState
          icon={ImageIcon}
          title="No photos match these filters"
          description="Try clearing a filter chip, or clear all filters and look again."
          action={
            <Button
              variant="primary"
              onClick={() => {
                setFilters({ ...EMPTY_FILTERS });
              }}
            >
              Clear filters
            </Button>
          }
        />
      )}

      {showTimeline && photos.length > 0 && (
        <PhotoTimeline
          photos={photos}
          hasMore={!!photoQuery.hasNextPage}
          loadingMore={photoQuery.isFetchingNextPage}
          pagingError={!!photoQuery.isFetchNextPageError}
          onLoadMore={loadMore}
          onOpen={openPhoto}
          selectMode={selection.selectMode}
          selectedKeys={selection.selected}
          onToggle={(photo) => selection.toggle(photo)}
          onLongPress={(photo) => {
            selection.enter();
            selection.toggle(photo);
          }}
          onDayClick={(ymd) => {
            if (!dayBoundsLocal(ymd)) return;
            setFilters((prev) => ({ ...prev, dateFrom: ymd, dateTo: ymd, undated: false }));
          }}
          onSelectDay={(dayPhotos) => selection.selectItems(dayPhotos)}
          onDeselectDay={(dayPhotos) => selection.deselectItems(dayPhotos)}
          columns={/** @type {3|4|5|6} */ (columns)}
          onDrawComplete={onTimelineDrawn}
        />
      )}

      {duplicatesView && (
        <div className="space-y-6" data-slot="duplicates-view">
          {duplicates.isLoading && <PhotosLoadingStatus label="Looking for duplicates…" />}
          {duplicates.isError && (
            <EmptyState
              icon={ImageIcon}
              title="Couldn't check for duplicates"
              description="Try again in a moment."
              action={
                <Button
                  size="sm"
                  variant="primary"
                  loading={duplicates.isFetching}
                  onClick={() => duplicates.refetch()}
                >
                  Try again
                </Button>
              }
            />
          )}
          {!duplicates.isLoading && !duplicates.isError && (duplicates.data?.groups || []).length === 0 && (
            <EmptyState
              icon={ImageIcon}
              title="No possible duplicates"
              description="Luna didn't find photos that share the same name and size."
            />
          )}
          {(duplicates.data?.groups || []).map((group) => (
            <div key={group.key} className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-mono text-sm">
                  {group.name} · {group.items?.length || 0} copies
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  surface="primary"
                  onClick={() => selection.selectItems(group.items || [])}
                >
                  Select group
                </Button>
              </div>
              <div className="grid grid-cols-3 gap-1 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
                {(group.items || []).map((photo, index) => (
                  <PhotoThumb
                    key={photoSelectionKey(photo)}
                    photo={photo}
                    index={index}
                    selected={selection.selected.has(photoSelectionKey(photo))}
                    selectMode={selection.selectMode}
                    onOpen={selection.selectMode ? undefined : openPhoto}
                    onToggle={(p) => selection.toggle(p)}
                    onLongPress={(p) => {
                      selection.enter();
                      selection.toggle(p);
                    }}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      </SlidePages>

      <SelectionActionBar
        count={selection.selectedCount}
        visible={selection.selectMode}
        onSelectAll={() => selection.selectAllInView()}
        favoriting={bulkFavorite.isPending}
        busy={
          downloadingSelected ||
          trashMany.isPending ||
          removeFromAlbum.isPending ||
          applyAlbumPick.isPending
        }
        onClear={clearSelection}
        onFavorite={() => bulkFavorite.mutate(selection.selectedItems)}
        onAddToAlbum={() => {
          if (addToAlbumTarget) {
            // Keep the target until the mutation succeeds: if the request
            // fails, the selection stays and another press retries into the
            // same album instead of opening the generic picker. onSuccess
            // clears it, as do Clear, Escape and leaving selection mode.
            applyAlbumPick.mutate({
              changes: [{ album: addToAlbumTarget, add: selection.selectedItems }],
            });
          } else {
            setAlbumPick(selection.selectedItems);
          }
        }}
        onNewAlbum={() => {
          setShareAfterCreate(false);
          setNewAlbumSeed(selection.selectedItems);
          setNewAlbumOpen(true);
        }}
        onRemoveFromAlbum={
          albumView
            ? () => removeFromAlbum.mutate(selection.selectedItems)
            : undefined
        }
        onShare={() => {
          setShareAfterCreate(true);
          setNewAlbumSeed(selection.selectedItems);
          setNewAlbumName(
            selection.selectedCount === 1
              ? /** @type {PhotosPhoto|undefined} */ (selection.selectedItems[0])?.name?.replace(/\.[^.]+$/, "") || "Shared photos"
              : `Shared ${selection.selectedCount} photos`,
          );
          setNewAlbumOpen(true);
        }}
        onDownload={() => downloadSelected(selection.selectedItems)}
        onTrash={() => {
          // A stale row from a failed refresh, or one the indexer has not
          // given a generation, cannot name a file for a delete. Keep both
          // out of the confirmation entirely.
          const blocked = selection.selectedItems.filter(
            (p) => isTrashPathBlocked(p) || !listedGeneration(p),
          );
          const eligible = selection.selectedItems
            .filter((p) => !isTrashPathBlocked(p) && listedGeneration(p))
            .map(freshTrashRow);
          if (blocked.length) {
            deselectMovedPhotos(blocked);
            reportBlockedTrashPhotos(blocked);
          }
          if (!eligible.length) return;
          trashBulkTokenRef.current += 1;
          trashBulkOpenRef.current = true;
          // No operation id until the person confirms. Allocating on open
          // would let a cancelled batch leave an id that expires while the
          // photo stays in the library, blocking the next confirmation.
          setTrashBulk({ items: eligible });
        }}
      />

      {lightbox && (
        <PhotoLightbox
          photos={lightboxPhotos}
          photoKey={lightbox.key}
          index={lightboxIndex}
          onClose={() => {
            // A pushed `?p=` entry pops — Forward can reopen the photo.
            if (window.history.state?.lunaPhotosDetail) {
              window.history.back();
            } else {
              setLightbox(null);
            }
            setSlideshow(false);
          }}
          onIndexChange={(i) => {
            const next = lightboxPhotos[i];
            // Low priority: the page behind re-renders after the slide's first
            // frames instead of competing with them.
            if (next) startTransition(() => setLightbox({ key: photoSelectionKey(next) }));
          }}
          onFavorite={(p) => favorite.mutate(p)}
          onShare={setSharePhoto}
          onAlbum={(p) => setAlbumPick([p])}
          onTrash={(photo) => {
            const row = freshTrashRow(photo);
            if (isTrashPathBlocked(row) || !listedGeneration(row)) {
              reportBlockedTrashPhotos([row]);
              return;
            }
            setTrashPhoto({ photo: row });
          }}
          onSetCover={albumView ? (p) => setAlbumCover.mutate(p) : undefined}
          slideshow={slideshow}
          onSlideshowChange={setSlideshow}
          favoriting={favorite.isPending}
        />
      )}

      {sharePhoto && (
        <ShareSheet
          subject={{ kind: "path", driveId: sharePhoto.drive_id, path: sharePhoto.path }}
          onClose={() => setSharePhoto(null)}
          overlayClassName={ABOVE_LIGHTBOX_OVERLAY_CLASS}
        />
      )}

      <ConfirmModal
        open={!!trashPhoto}
        onClose={() => {
          setTrashPhoto(null);
          setError(null);
        }}
        onConfirm={() => {
          if (!trashPhoto) return;
          // Confirm the row this dialog opened with. A refresh that released a
          // path block while it was open describes another generation, which
          // needs its own confirmation from a freshly opened dialog.
          const photo = trashPhoto.photo;
          if (freshTrashRow(photo) !== photo) {
            blockTrashPath(photo);
            reportBlockedTrashPhotos([photo]);
            setTrashPhoto(null);
            return;
          }
          // A receipt may have expired while the dialog was open.
          if (isTrashPathBlocked(photo) || !listedGeneration(photo)) {
            blockTrashPath(photo);
            reportBlockedTrashPhotos([photo]);
            setTrashPhoto(null);
            return;
          }
          // Allocate on confirmation, not when the dialog opened. An id from
          // a cancelled confirmation could age past the receipt window while
          // the photo was never deleted, and then block a real delete. An
          // already attempted move keeps its id so the retry finds its receipt.
          const op = trashOpRef.current.get(photoSelectionKey(photo)) || newOperationId();
          trash.mutate({ photo, op });
        }}
        title="Move to trash?"
        message="Luna will move this file to Trash on its drive. You can restore it from Files later."
        variant="danger-undoable"
        confirmLabel="Move to trash"
        loading={trash.isPending}
        error={trashPhoto ? error : null}
        overlayClassName={ABOVE_LIGHTBOX_OVERLAY_CLASS}
      />

      <ConfirmModal
        open={!!trashBulk}
        onClose={() => {
          trashBulkOpenRef.current = false;
          setTrashBulk(null);
          setError(null);
        }}
        onConfirm={() => {
          if (!trashBulk) return;
          // The first failure's inline error must not outlive the retry: if
          // this succeeds, closing the dialog would strand it as an error
          // toast next to the success one.
          setError(null);
          // A path can become blocked while this dialog is open. Keep it out
          // of the delete and report it instead of minting a fresh id for a
          // row that may name a same-size replacement.
          const blockedNow = trashBulk.items.filter(isTrashPathBlocked);
          const items = trashBulk.items.filter((p) => !isTrashPathBlocked(p));
          for (const photo of blockedNow) blockTrashPath(photo);
          if (!items.length) {
            reportBlockedTrashPhotos(blockedNow);
            trashBulkOpenRef.current = false;
            setTrashBulk(null);
            return;
          }
          /** @type {Map<string, string>} */
          const ops = new Map();
          for (const photo of items) {
            const key = photoSelectionKey(photo);
            // Reuse the id of a move already attempted, so a retry settles
            // from its receipt instead of deleting a replacement at the path.
            // A photo whose earlier dialog was cancelled has no id to reuse.
            // An expired id was dropped when that photo was reported as
            // blocked, so it can never be carried into a fresh confirmation.
            ops.set(key, trashOpRef.current.get(key) || newOperationId());
          }
          trashMany.mutate({
            items,
            trashed: [],
            token: trashBulkTokenRef.current,
            before: trashBulk.before,
            skipped: trashBulk.skipped,
            blocked: [...(trashBulk.blocked || []), ...blockedNow],
            ops,
          });
        }}
        title="Move selected to trash?"
        message={`Luna will move ${trashBulk?.items.length || 0} items to Trash. You can restore them from Files later.`}
        variant="danger-undoable"
        confirmLabel="Move to trash"
        loading={trashMany.isPending}
        error={trashBulk ? error : null}
      />

      <ConfirmModal
        open={!!trashAlbum}
        onClose={() => {
          setTrashAlbum(null);
          setError(null);
        }}
        onConfirm={() => trashAlbum && deleteAlbum.mutate(trashAlbum)}
        title="Delete album?"
        message={`Delete "${trashAlbum?.name || "this album"}"? Its photos stay in your library. Everyone it is shared with loses access, and its share links stop working.`}
        variant="danger"
        confirmLabel="Delete album"
        icon={Trash2}
        loading={deleteAlbum.isPending}
        error={trashAlbum ? error : null}
      />


      {newAlbumOpen && (
        <ModalCard title="New album" onClose={() => {
          setNewAlbumOpen(false);
          setNewAlbumSeed(null);
          setShareAfterCreate(false);
          setError(null);
        }}>
          {({ close }) => (
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                createAlbum.mutate({
                  name: newAlbumName.trim(),
                  items: newAlbumSeed || undefined,
                });
              }}
            >
              <ShakeTarget shake={error}>
                <label className="block text-sm">
                  <span className="block translate-x-5">Album name</span>
                  <input
                    value={newAlbumName}
                    onChange={(e) => setNewAlbumName(e.target.value)}
                    placeholder="e.g. Family Trip to Beijing"
                    className="mt-1 w-full rounded-large-element surface-primary border-2 border-secondary/30 px-3 py-2 focus:border-accent focus:outline-none"
                    autoFocus
                    required
                  />
                </label>
              </ShakeTarget>
              {newAlbumSeed?.length ? (
                <p className="text-sm">
                  Adds {newAlbumSeed.length} selected {newAlbumSeed.length === 1 ? "photo" : "photos"}.
                </p>
              ) : null}
              <ModalErrorNotice error={error} />
              <div className="flex gap-2">
                <Button type="submit" loading={createAlbum.isPending}>
                  Create
                </Button>
                <Button type="button" variant="outline" onClick={close}>
                  Cancel
                </Button>
              </div>
            </form>
          )}
        </ModalCard>
      )}

      {renameAlbum && (
        <ModalCard title="Rename album" onClose={() => setRenameAlbum(null)}>
          {({ close }) => (
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                renameAlbumMut.mutate({ album: renameAlbum, name: renameValue.trim() });
              }}
            >
              <label className="block text-sm">
                <span className="block translate-x-5">Album name</span>
                <input
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  placeholder="e.g. Summer 2026"
                  className="mt-1 w-full rounded-large-element surface-primary border-2 border-secondary/30 px-3 py-2 focus:border-accent focus:outline-none"
                  required
                  autoFocus
                />
              </label>
              <ModalErrorNotice error={error} />
              <div className="flex gap-2">
                <Button type="submit" loading={renameAlbumMut.isPending}>
                  Save
                </Button>
                <Button type="button" variant="outline" onClick={close}>
                  Cancel
                </Button>
              </div>
            </form>
          )}
        </ModalCard>
      )}

      <AddToAlbumModal
        open={!!albumPick}
        albums={albums.data || []}
        photos={/** @type {Array<{ drive_id: string, path: string }>} */ (albumPick || [])}
        albumsLoading={!!albumPick && (albums.isLoading || albums.isPending || (albums.isFetching && !albums.data))}
        applying={applyAlbumPick.isPending}
        error={albumPick ? error : null}
        overlayClassName={ABOVE_LIGHTBOX_OVERLAY_CLASS}
        onClose={() => {
          setAlbumPick(null);
          setError(null);
        }}
        onApply={(changes, close) => {
          if (!albumPick?.length) return;
          applyAlbumPick.mutate({ changes, close });
        }}
      />

      <ShareSheet
        open={!!shareAlbum}
        subject={
          shareAlbum
            ? { kind: "album", driveId: shareAlbum.home_drive_id, albumId: shareAlbum.id }
            : null
        }
        overlayClassName={ABOVE_LIGHTBOX_OVERLAY_CLASS}
        onClose={() => {
          setShareAlbum(null);
          // The owner needs the card's Shared chip to reflect new grants.
          queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
        }}
      />

      <DayJumpModal
        open={jumpOpen}
        onClose={() => setJumpOpen(false)}
        onJump={(ymd) => {
          jumpPagesRef.current = 0;
          // A new jump binds to the list after the changes below are applied.
          jumpListRef.current = null;
          const bounds = dayBoundsLocal(ymd);
          // Jumping scrolls the timeline — leave single-day/duplicates/month-day
          // views first so there is a timeline position to land on.
          setFilters((prev) =>
            prev.monthDay || (prev.dateFrom && prev.dateFrom === prev.dateTo)
              ? { ...prev, monthDay: "", dateFrom: "", dateTo: "" }
              : prev,
          );
          setDuplicatesView(false);
          if (!showTimeline) handleSegmentChange("library");
          setJumpTarget({ ymd, label: bounds?.label || ymd });
        }}
      />

      {jumpTarget && photoQuery.isFetchingNextPage && (
        <div
          role="status"
          className="fixed bottom-6 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-pill surface-secondary px-4 py-2 font-mono text-xs shadow-xl ring-2 ring-accent"
        >
          <Spinner size="sm" decorative className="text-primary" />
          <span>Jumping to {jumpTarget.label}…</span>
        </div>
      )}

      <PhotosFilterSheet
        open={filtersOpen}
        value={filters}
        places={places.data || NO_PLACES}
        focusSection={filterFocus}
        onClose={handleCloseFilters}
        onOpenDates={handleFiltersToDates}
        onApply={handleApplyFilters}
      />

      </div>
    </Page>
  );
}

function PhotosLoadingStatus({ label }) {
  return (
    <div
      className="flex items-center justify-center gap-3 py-20 text-secondary"
      role="status"
      aria-live="polite"
    >
      <p className="text-sm font-mono">{label}</p>
      <Spinner size="lg" decorative className="text-secondary" />
    </div>
  );
}

PhotosLoadingStatus.propTypes = {
  label: PropTypes.string.isRequired,
};

function AlbumsPanel({
  albums,
  loading,
  error,
  retrying,
  onRetry,
  currentUser,
  onOpen,
  onCreate,
  onShare,
  onDelete,
  onRename,
  onSmart,
}) {
  const [sort, setSort] = useState("newest");
  const sorted = useMemo(() => {
    const list = [...(albums || [])];
    if (sort === "oldest") list.sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
    else if (sort === "name") {
      list.sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" }));
    } else if (sort === "most") {
      list.sort((a, b) => (b.item_count || 0) - (a.item_count || 0));
    } else {
      list.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    }
    return list;
  }, [albums, sort]);

  if (loading) {
    return <PhotosLoadingStatus label="Loading albums…" />;
  }
  if (error) {
    return (
      <EmptyState
        icon={PlugZap}
        title="Couldn't load albums"
        description={error}
        action={
          <Button variant="primary" loading={retrying} onClick={onRetry}>
            Try again
          </Button>
        }
      />
    );
  }
  // Read per render — cheap localStorage hit, and picks up filters saved from
  // the filter sheet without a remount.
  const savedFilters = readSavedFilters();
  return (
    <div className="space-y-4">
      <div
        className="flex flex-wrap items-center gap-x-3 gap-y-2 animate-nav-slide-in"
        data-slot="albums-toolbar"
      >
        <Dropdown
          options={[
            { value: "videos", label: "Videos" },
            { value: "last30", label: "Last 30 days" },
            { value: "onthisday", label: "On this day" },
            { value: "screenshots", label: "Screenshots" },
            { value: "duplicates", label: "Possible duplicates" },
            { value: "unalbumed", label: "Not in an album" },
            { value: "undated", label: "No date" },
            ...savedFilters.map((item) => ({ value: `saved:${item.id}`, label: item.name })),
          ]}
          value=""
          placeholder="Smart albums"
          onChange={(choice) => {
            if (choice.startsWith("saved:")) {
              const item = savedFilters.find((f) => `saved:${f.id}` === choice);
              if (item) onSmart("saved", item);
            } else {
              onSmart(choice);
            }
          }}
          bg="secondary"
          fullWidth
          className="w-36"
          aria-label="Smart albums"
        />
        <div className="ml-auto flex items-center gap-2">
          <Dropdown
            options={[
              { value: "newest", label: "Newest" },
              { value: "oldest", label: "Oldest" },
              { value: "name", label: "Name" },
              { value: "most", label: "Most photos" },
            ]}
            value={sort}
            onChange={setSort}
            bg="secondary"
            fullWidth
            className="w-36"
            aria-label="Sort albums"
          />
          <Button variant="secondary" surface="primary" size="sm" className="min-h-[34px] w-36" onClick={onCreate}>
            <Plus size={16} /> New album
          </Button>
        </div>
      </div>
      {sorted.length === 0 ? (
        <EmptyState
          icon={ImageIcon}
          title="No albums yet"
          description="Create an album to group photos, or share one so others can add pictures too."
          action={
            <Button variant="primary" onClick={onCreate}>
              New album
            </Button>
          }
        />
      ) : (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4">
          {sorted.map((album, index) => {
            const manage = canManageAlbum(album, currentUser);
            return (
            <div
              key={`${album.home_drive_id}-${album.id}`}
              className="rounded-large-element surface-secondary overflow-hidden animate-cascade-in motion-reduce:animate-none"
              style={{
                animationDelay: `${Math.min(index, 30) * 35}ms`,
                animationFillMode: "backwards",
              }}
              data-slot="album-card"
            >
              <button
                type="button"
                className="block w-full text-left"
                onClick={() => {
                  haptic("medium");
                  onOpen(album);
                }}
              >
                <div className="aspect-square surface-primary relative">
                  {album.cover_thumb ? (
                    <img src={album.cover_thumb} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover" />
                  ) : (
                    <span className="flex h-full items-center justify-center">
                      <ImageIcon size={24} />
                    </span>
                  )}
                </div>
                <div className="p-3">
                  <div className="flex items-baseline gap-2">
                    <p className="min-w-0 flex-1 font-mono text-sm truncate">{album.name}</p>
                    <p className="shrink-0 text-xs">
                      {album.item_count} {album.item_count === 1 ? "photo" : "photos"}
                    </p>
                  </div>
                  {!manage && <p className="text-xs mt-1">Shared with you</p>}
                </div>
              </button>
              <div className="px-3 pb-3 flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="min-w-0 flex-1"
                  aria-label={`Share album ${album.name}`}
                  onClick={() => onShare(album)}
                >
                  <Share2 size={14} /> Share
                </Button>
                {manage && (
                  <>
                    <Button
                      variant="ghost"
                      size="iconSm"
                      surface="secondary"
                      className="shrink-0"
                      aria-label={`Rename album ${album.name}`}
                      onClick={() => onRename(album)}
                    >
                      <Pencil size={16} aria-hidden="true" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="iconSm"
                      surface="secondary"
                      className="shrink-0"
                      aria-label={`Delete album ${album.name}`}
                      onClick={() => onDelete(album)}
                    >
                      <Trash2 size={16} aria-hidden="true" />
                    </Button>
                  </>
                )}
              </div>
            </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

AlbumsPanel.propTypes = {
  albums: PropTypes.array,
  loading: PropTypes.bool,
  error: PropTypes.string,
  retrying: PropTypes.bool,
  onRetry: PropTypes.func,
  currentUser: PropTypes.shape({
    id: PropTypes.string,
    role: PropTypes.string,
  }),
  onOpen: PropTypes.func,
  onCreate: PropTypes.func,
  onShare: PropTypes.func,
  onDelete: PropTypes.func,
  onRename: PropTypes.func,
  onSmart: PropTypes.func,
};

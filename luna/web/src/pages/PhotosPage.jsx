/* eslint-disable react-refresh/only-export-components -- page exports helpers used by tests */
import { startTransition, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  Crop,
  EyeOff,
  FolderPlus,
  GitMerge,
  Image as ImageIcon,
  Images,
  ListChecks,
  MoreHorizontal,
  Pencil,
  PlugZap,
  Plus,
  Power,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  Users,
  X,
} from "lucide-react";
import Share from "@libreloom/ui/components/common/ShareIcon.jsx";
import { Link } from "react-router-dom";
import PathTrail from "@libreloom/ui/components/common/PathTrail.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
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
import { showPageLevelError } from "../lib/modalScopedError";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import PhotosToolbar from "../components/photos/PhotosToolbar.jsx";
import PlacesMapShell from "../components/photos/PlacesMapShell.jsx";
import {
  EMPTY_FILTERS,
  clearFilterChip,
  countActiveFilters,
  filterChipList,
  monthDayLabel,
  readSavedFilters,
} from "../components/photos/photosFilters.js";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import PhotoTimeline, { dayKey } from "../components/photos/PhotoTimeline.jsx";
import { ABOVE_LIGHTBOX_OVERLAY_CLASS } from "../components/photos/lightboxConstants.js";
import AddToAlbumModal from "../components/photos/AddToAlbumModal.jsx";
import FaceCrop from "../components/photos/FaceCrop.jsx";
import PeopleRow from "../components/photos/PeopleRow.jsx";
import PeopleView from "../components/photos/PeopleView.jsx";
import NamePersonModal from "../components/photos/NamePersonModal.jsx";
import MergePeopleModal from "../components/photos/MergePeopleModal.jsx";
import PersonFacesModal from "../components/photos/PersonFacesModal.jsx";
import {
  DeleteFaceDataDialog,
  TurnOffPeopleDialog,
} from "../components/photos/PeopleDialogs.jsx";
import {
  findPersonEntry,
  invalidatePeopleQueries,
  normalizePeopleData,
  peopleApi,
} from "../lib/photosPeople.js";

import SelectionActionBar from "../components/photos/SelectionActionBar.jsx";
import DayJumpModal, {
  dayBoundsLocal,
  nearestDayKey,
} from "../components/photos/DayJumpModal.jsx";
import PhotoThumb from "../components/photos/PhotoThumb.jsx";
import { fetchListingAhead, takeListingPage } from "../components/photos/listingAhead.js";
import { whenNearIdle } from "../components/photos/nearViewport.js";
import { gridThumbSrcSet, isLunadThumb } from "../components/photos/thumbSrc.js";
import SlidePages from "../components/common/SlidePages.jsx";
import { useFlipList } from "@libreloom/ui/motion/useFlip.js";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import useMultiSelect, { photoSelectionKey } from "../hooks/useMultiSelect.js";
import { resetSelectMode, setSelectMode } from "../components/photos/selectModeStore.js";
import useSnapshotList from "../hooks/useSnapshotList.js";
import { useAuth } from "../context/AuthContext";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import { useMotionInstant } from "@libreloom/ui/hooks/useMotionPreference.js";
import { perfCancel, perfDetailed, perfStart, perfWhenImagesShown } from "../lib/perf.js";
import { INDEXING_REFRESH_MS, indexingRefreshDelay } from "../lib/photosIndexing.js";
import useIndexRescan from "../hooks/useIndexRescan.js";
import lazyWithPreload from "../lib/lazyWithPreload.js";
import { driveSource, fileListKey } from "../lib/fileSource.jsx";
import { whenIdleAndStill } from "../lib/whenStill.js";
import { photosPlacesQuery } from "../lib/photosPlaces.js";
import { useShortcut, useShortcutsSheet } from "@libreloom/ui/context/ShortcutsContext.jsx";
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
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/** @typedef {import("../components/photos/PhotoThumb.jsx").PhotosPhoto} PhotosPhoto */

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
/** How long typing pauses before the full photo-content/OCR/meaning pass. */
export const PHOTOS_FULL_SEARCH_MS = 500;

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

/**
 * Patch one photo's favorite flag inside a cached infinite photo listing.
 * Pages and items that do not match come back as the same objects, so only
 * the affected tile re-renders. Non-listing data (status, albums, places) is
 * returned untouched.
 *
 * @param {any} data
 * @param {{ drive_id?: string, path?: string }} photo
 * @param {boolean} favorited
 * @returns {any}
 */
export function patchCachedFavorite(data, photo, favorited) {
  if (!data || !Array.isArray(data.pages)) return data;
  let changed = false;
  const pages = data.pages.map((page) => {
    if (!page || !Array.isArray(page.items)) return page;
    let pageChanged = false;
    const items = page.items.map((item) => {
      if (item.drive_id !== photo.drive_id || item.path !== photo.path) return item;
      if (Boolean(item.favorited) === favorited) return item;
      pageChanged = true;
      return { ...item, favorited };
    });
    if (!pageChanged) return page;
    changed = true;
    return { ...page, items };
  });
  return changed ? { ...data, pages } : data;
}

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
const NO_ALBUMS = [];
const NO_PHOTOS = [];
const NO_PAGES = [];
const NO_PEOPLE = [];
const ALBUM_NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" });

/**
 * Extend a flattened photo list and its favorite lookup when an infinite query
 * only appended pages. Every earlier page and item keeps its identity, so a
 * deep scroll pays for the new page instead of flattening and re-indexing all
 * loaded photos on each append.
 *
 * @param {any[]} pages
 * @param {{ pages: any[], photos: PhotosPhoto[], favoritedByKey: Map<string, boolean> }} prev
 * @returns {{ pages: any[], photos: PhotosPhoto[], favoritedByKey: Map<string, boolean>, appended: boolean }}
 */
export function extendPhotoList(pages, prev) {
  const oldPages = prev.pages;
  let appended = pages !== oldPages && pages.length > oldPages.length;
  if (appended) {
    for (let i = 0; i < oldPages.length; i += 1) {
      if (pages[i] !== oldPages[i]) {
        appended = false;
        break;
      }
    }
  }
  if (appended) {
    const photos = prev.photos.slice();
    const favoritedByKey = prev.favoritedByKey;
    for (let i = oldPages.length; i < pages.length; i += 1) {
      const items = pages[i]?.items;
      if (!Array.isArray(items)) continue;
      for (let j = 0; j < items.length; j += 1) {
        const photo = items[j];
        photos.push(photo);
        const key = photoSelectionKey(photo);
        if (key && !favoritedByKey.has(key)) favoritedByKey.set(key, Boolean(photo.favorited));
      }
    }
    return { pages, photos, favoritedByKey, appended: true };
  }
  if (pages === oldPages) return { ...prev, appended: false };
  const photos = /** @type {PhotosPhoto[]} */ (pages.flatMap((p) => p.items || []));
  const favoritedByKey = new Map();
  for (let i = 0; i < photos.length; i += 1) {
    const key = photoSelectionKey(photos[i]);
    if (key && !favoritedByKey.has(key)) favoritedByKey.set(key, Boolean(photos[i].favorited));
  }
  return { pages, photos, favoritedByKey, appended: false };
}

const PlacesMap = lazyWithPreload(() => import("../components/photos/PlacesMap.jsx"));
const PhotoLightbox = lazyWithPreload(() => import("../components/photos/PhotoLightbox.jsx"));
const ShareSheet = lazyWithPreload(() => import("../components/share/ShareSheet.jsx"));
const PhotosFilterSheet = lazyWithPreload(() => import("../components/photos/PhotosFilterSheet.jsx"));

const sheetFallback = (
  <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center">
    <Spinner decorative />
  </div>
);
const aboveLightboxSheetFallback = (
  <div className={`pointer-events-none fixed inset-0 ${ABOVE_LIGHTBOX_OVERLAY_CLASS} grid place-items-center`}>
    <Spinner decorative />
  </div>
);
const lightboxFallback = (
  <div className="pointer-events-none fixed inset-0 z-[80] grid place-items-center">
    <Spinner decorative />
  </div>
);
const albumsQuery = {
  queryKey: ["photos-albums"],
  queryFn: () => getJson("/api/v1/photos/albums"),
};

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
 *   person?: string | string[],
 *   quick?: boolean,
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
  person,
  quick,
  limit,
  offset,
} = {}) {
  const params = new URLSearchParams();
  params.set("limit", String(limit || 80));
  params.set("offset", String(offset || 0));
  if (q) params.set("q", q);
  if (quick) params.set("quick", "1");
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
  if (person) {
    const value = Array.isArray(person) ? person.filter(Boolean).join(",") : String(person);
    if (value) params.set("person", value);
  }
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
 * @returns {{ segment: string, day?: string, albumHome?: string, albumId?: string, onThisDay?: boolean, people?: boolean, personId?: string, y?: number, photo?: string }}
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
  if (head === "people") return { segment: "library", people: true, ...extra };
  if (head.startsWith("person/")) {
    const id = head.slice("person/".length);
    if (id) {
      try {
        return { segment: "library", personId: decodeURIComponent(id), ...extra };
      } catch {
        /* ignore */
      }
    }
    return { segment: "library", ...extra };
  }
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
  const newAlbumNameId = useId();
  const renameAlbumNameId = useId();
  const initialHash =
    typeof window !== "undefined" ? parsePhotosHash(window.location.hash) : { segment: DEFAULT_SEGMENT };

  const [segment, setSegment] = useState(initialHash.segment || DEFAULT_SEGMENT);
  const activeSegment = SEGMENT_IDS.includes(segment) ? segment : DEFAULT_SEGMENT;
  const segmentOrder = SEGMENT_IDS.indexOf(activeSegment);
  const [error, setError] = useState(null);
  const { addToast } = useToast();
  const [search, setSearch] = useState("");
  const [fullSearch, setFullSearch] = useState("");
  const [queryCommand, setQueryCommand] = useState({ text: "", reset: 0 });
  const replaceSearch = useCallback((text) => {
    setQueryCommand((previous) => ({ text, reset: previous.reset + 1 }));
    setSearch(text);
    setFullSearch("");
  }, []);
  useEffect(() => {
    if (!search) return undefined;
    const id = setTimeout(() => setFullSearch(search), PHOTOS_FULL_SEARCH_MS);
    return () => clearTimeout(id);
  }, [search]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filterSheetMounted, setFilterSheetMounted] = useState(false);
  if (filtersOpen && !filterSheetMounted) setFilterSheetMounted(true);
  const [filterFocus, setFilterFocus] = useState("");
  const shortcutsSheet = useShortcutsSheet();
  const [duplicatesView, setDuplicatesView] = useState(false);
  const [filters, setFilters] = useState(() => {
    const init =
      /** @type {import("../components/photos/photosFilters.js").PhotosFilters} */ ({
        ...EMPTY_FILTERS,
        monthDay: initialHash.onThisDay ? "today" : "",
        personIds: initialHash.personId ? [initialHash.personId] : [],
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
  const [peopleView, setPeopleView] = useState(
    /** @type {"people"|null} */ (initialHash.people ? "people" : null),
  );
  const [personViewEntry, setPersonViewEntry] = useState(
    /** @type {import("../components/photos/PeopleRow.jsx").PersonEntry|null} */ (null),
  );
  const pendingPersonRef = useRef(initialHash.personId || null);
  const [nameTarget, setNameTarget] = useState(
    /** @type {import("../components/photos/PeopleRow.jsx").PersonEntry|null} */ (null),
  );
  const [nameMode, setNameMode] = useState(/** @type {"name"|"rename"} */ ("name"));
  const [nameError, setNameError] = useState("");
  const [mergePerson, setMergePerson] = useState(
    /** @type {import("../components/photos/PeopleRow.jsx").PersonEntry|null} */ (null),
  );
  const [mergeError, setMergeError] = useState("");
  const [facesTarget, setFacesTarget] = useState(
    /** @type {import("../components/photos/PeopleRow.jsx").PersonEntry|null} */ (null),
  );
  const [facesError, setFacesError] = useState("");
  const [turnOffOpen, setTurnOffOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [peopleAdminError, setPeopleAdminError] = useState("");
  const [peoplePendingDrives, setPeoplePendingDrives] = useState(
    /** @type {Array<string|object>} */ ([]),
  );
  const [onThisDayDismissed, setOnThisDayDismissed] = useState(readOnThisDayDismissed);
  const [lightbox, setLightbox] = useState(/** @type {{ key: string, originEl?: HTMLElement|null }|null} */ (null));
  const [slideshow, setSlideshow] = useState(false);
  const [sharePhoto, setSharePhoto] = useState(null);
  const [sharePhotoMounted, setSharePhotoMounted] = useState(false);
  if (sharePhoto != null && !sharePhotoMounted) setSharePhotoMounted(true);
  const [trashPhoto, setTrashPhoto] = useState(null);
  const [trashBulk, setTrashBulk] = useState(/** @type {object[]|null} */ (null));
  const [trashAlbum, setTrashAlbum] = useState(null);
  const [shareAlbum, setShareAlbum] = useState(null);
  const [shareAlbumMounted, setShareAlbumMounted] = useState(false);
  if (shareAlbum != null && !shareAlbumMounted) setShareAlbumMounted(true);
  const [albumPick, setAlbumPick] = useState(/** @type {object[]|null} */ (null));
  const pendingCreateAlbumRef = useRef(/** @type {object[]|null} */ (null));
  const [newAlbumOpen, setNewAlbumOpen] = useState(false);
  const [albumError, setAlbumError] = useState(null);
  const [newAlbumName, setNewAlbumName] = useState("");
  const [newAlbumSeed, setNewAlbumSeed] = useState(/** @type {object[]|null} */ (null));
  const [shareAfterCreate, setShareAfterCreate] = useState(false);
  const [renameAlbum, setRenameAlbum] = useState(null);
  const [renameValue, setRenameValue] = useState("");
  const [jumpOpen, setJumpOpen] = useState(false);
  const [jumpTarget, setJumpTarget] = useState(
    /** @type {{ ymd: string, label: string }|null} */ (null),
  );
  const jumpPagesRef = useRef(0);
  const jumpFrameRef = useRef(0);
  const cancelJumpScroll = useCallback(() => {
    if (jumpFrameRef.current) cancelAnimationFrame(jumpFrameRef.current);
    jumpFrameRef.current = 0;
  }, []);
  const [columns, setColumns] = useState(readGridCols);
  const scrollPosRef = useRef(0);
  const restoreRef = useRef({
    y: initialHash.y || 0,
    photo: initialHash.photo || null,
    pages: 0,
    done: !(initialHash.y > 0 || initialHash.photo),
  });
  // Bumped when a hashchange re-arms the restore above, so the restore
  // effect re-runs even when no query data moved.
  const [restoreTick, setRestoreTick] = useState(0);
  // `#albums/<home>/<id>` names an album, not an object — the hash can only
  // open the album once the albums query has delivered it.
  const pendingAlbumRef = useRef(
    initialHash.albumId
      ? { home: initialHash.albumHome, id: initialHash.albumId }
      : null,
  );
  const hashStateRef = useRef(
    /** @type {{ activeSegment: string, albumView: PhotosAlbum|null, viewLabel: string|null, filters: import("../components/photos/photosFilters.js").PhotosFilters, duplicatesView: boolean, lightbox: { key: string }|null, peopleView: "people"|null, personViewEntry: import("../components/photos/PeopleRow.jsx").PersonEntry|null }|null} */ (null),
  );
  hashStateRef.current = {
    activeSegment,
    albumView,
    viewLabel,
    filters,
    duplicatesView,
    lightbox,
    peopleView,
    personViewEntry,
  };

  // Compose + write the deep-link hash. `?y=`/`p=` ride on list views only and
  // stay replaceState — scrolling must not flood history.
  const writeHash = useCallback(() => {
    const s = hashStateRef.current;
    if (!s) return;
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
    else if (s.peopleView === "people") base = "#people";
    else if (s.personViewEntry?.id) base = `#person/${encodeURIComponent(s.personViewEntry.id)}`;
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
    const isPeopleHead = (h) => h === "#people" || h.startsWith("#person/");
    const openingPeople =
      isPeopleHead(base) &&
      !isPeopleHead(curHead) &&
      (s.peopleView === "people" || Boolean(s.personViewEntry));
    const openingPhoto =
      s.lightbox && !parsePhotosHash(window.location.hash).photo;
    if ((detail(base) && !detail(curHead)) || openingPhoto || openingPeople) {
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
  }, [activeSegment, albumView, viewLabel, filters, duplicatesView, lightbox, peopleView, personViewEntry, writeHash]);

  const tryOpenAlbum = useCallback(
    /** @param {PhotosAlbum} album */
    (album) => setAlbumView(album),
    [],
  );

  useEffect(() => {
    const onHashChange = () => {
      const parsed = parsePhotosHash(window.location.hash);
      if (SEGMENT_IDS.includes(parsed.segment)) setSegment(parsed.segment);
      setFilters((prev) => {
        const next = { ...prev, monthDay: parsed.onThisDay ? "today" : "" };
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
        // People views are separate pushed details; leaving one clears the
        // person filter, and Forward back into `#person/<id>` restores it.
        next.personIds = parsed.personId ? [parsed.personId] : [];
        const prevPeople = prev.personIds || [];
        const peopleSame =
          prevPeople.length === next.personIds.length &&
          prevPeople.every((id, index) => id === next.personIds[index]);
        // Our own hash writes echo back here; keep the same object when
        // nothing changed so the page doesn't re-render and re-query.
        const same =
          next.monthDay === prev.monthDay &&
          next.dateFrom === prev.dateFrom &&
          next.dateTo === prev.dateTo &&
          next.undated === prev.undated &&
          next.place === prev.place &&
          peopleSame;
        return same ? prev : next;
      });
      if (parsed.people) {
        pendingPersonRef.current = null;
        setPeopleView("people");
        setPersonViewEntry(null);
        setDuplicatesView(false);
      } else if (parsed.personId) {
        setPeopleView(null);
        const found = findPersonEntry(
          queryClient.getQueryData(["photos-people"]),
          parsed.personId,
        );
        if (found) {
          pendingPersonRef.current = null;
          setPersonViewEntry(found);
        } else {
          pendingPersonRef.current = parsed.personId;
          setPersonViewEntry(null);
        }
        setDuplicatesView(false);
      } else {
        pendingPersonRef.current = null;
        setPeopleView(null);
        setPersonViewEntry(null);
      }
      if (!parsed.photo) {
        setLightbox(null);
        setSlideshow(false);
      }
      if (parsed.photo || parsed.y) {
        // Back/forward onto a `?y=`/`?p=` entry restores scroll and reopens
        // the photo through the same page-until-found restore a load runs.
        restoreRef.current = {
          y: parsed.y || 0,
          photo: parsed.photo || null,
          pages: 0,
          done: false,
        };
        setRestoreTick((t) => t + 1);
      }
      if (parsed.albumId) {
        // Back/forward (or a pasted link) names the album — reopen it. If the
        // albums query hasn't landed yet, the resolver effect picks it up.
        const list = queryClient.getQueryData(["photos-albums"]);
        const found = Array.isArray(list)
          ? list.find(
              (a) => a.id === parsed.albumId && a.home_drive_id === parsed.albumHome,
            )
          : null;
        if (found) tryOpenAlbum(found);
        else pendingAlbumRef.current = { home: parsed.albumHome, id: parsed.albumId };
      } else {
        pendingAlbumRef.current = null;
        setAlbumView(null);
        setViewLabel(null);
      }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [queryClient, tryOpenAlbum]);

  const handleSegmentChange = useCallback(
    (next) => {
      if (!SEGMENT_IDS.includes(next)) return;
      if (next === activeSegment) {
        if (!peopleView && !personViewEntry) return;
        pendingPersonRef.current = null;
        setPeopleView(null);
        setPersonViewEntry(null);
        setFilters({ ...EMPTY_FILTERS, personIds: [] });
        window.location.hash = next;
        return;
      }
      if (next === "places") PlacesMap.preload().catch(() => {});
      setPlacesDrawMode(false);
      setAlbumView(null);
      setViewLabel(null);
      setDuplicatesView(false);
      setPeopleView(null);
      setPersonViewEntry(null);
      pendingPersonRef.current = null;
      setFilters({ ...EMPTY_FILTERS, personIds: [] });
      window.location.hash = next;
      setSegment(next);
    },
    [
      activeSegment,
      peopleView,
      personViewEntry,
      setPlacesDrawMode,
      setAlbumView,
      setViewLabel,
      setDuplicatesView,
      setFilters,
      setSegment,
    ],
  );

  const drives = useQuery({ queryKey: ["drives"], queryFn: getDrives });
  const photosStatus = useQuery({
    queryKey: ["photos-status"],
    queryFn: () => getJson("/api/v1/photos/status"),
    // Reading for search runs after the scan, and its count drives the pill's
    // progress and ETA, so keep asking while either job is live.
    refetchInterval: (query) => {
      const data = query.state.data;
      if (data?.busy || data?.search_reading) return 1500;
      if (data?.people_reading) return 5000;
      return 8000;
    },
  });
  const peopleQuery = useQuery({
    queryKey: ["photos-people"],
    queryFn: ({ signal }) =>
      getJson("/api/v1/photos/people?all=1&hidden=1", signal ? { signal } : undefined),
    retry: false,
    refetchInterval: (query) => (query.state.data?.scanning ? 5000 : false),
  });
  const peopleData = useMemo(() => normalizePeopleData(peopleQuery.data), [peopleQuery.data]);
  const peopleAvailable = peopleData.enabled && peopleData.memoryOk;
  const peopleEntries = peopleAvailable ? peopleData.people : NO_PEOPLE;
  const hiddenPeopleEntries = peopleAvailable ? peopleData.hiddenPeople : NO_PEOPLE;
  /** @type {Record<string, string>} */
  const peopleFacetNames = {};
  const cachedFacets = /** @type {any} */ (queryClient.getQueryData(["photos-filter-facets"]));
  if (cachedFacets && Array.isArray(cachedFacets.people)) {
    for (const person of cachedFacets.people) {
      if (person?.id && person.name) peopleFacetNames[person.id] = person.name;
    }
  }
  for (const entry of [...peopleEntries, ...hiddenPeopleEntries]) {
    if (entry?.id && entry.name) peopleFacetNames[entry.id] = entry.name;
  }
  const peopleDisabled =
    peopleQuery.isSuccess && (!peopleData.enabled || !peopleData.memoryOk);
  if (
    peopleDisabled &&
    (peopleView || personViewEntry || (filters.personIds?.length ?? 0) > 0)
  ) {
    pendingPersonRef.current = null;
    if (peopleView) setPeopleView(null);
    if (personViewEntry) setPersonViewEntry(null);
    if (filters.personIds?.length) setFilters({ ...filters, personIds: [] });
  }

  useEffect(() => {
    const pending = pendingPersonRef.current;
    if (!pending || !peopleQuery.isSuccess) return;
    const found = findPersonEntry(peopleQuery.data, pending);
    pendingPersonRef.current = null;
    if (found) {
      setPeopleView(null);
      setPersonViewEntry(found);
      setFilters((prev) => ({ ...prev, personIds: [found.id] }));
    } else {
      setFilters((prev) =>
        prev.personIds?.length ? { ...prev, personIds: [] } : prev,
      );
    }
  }, [peopleQuery.data, peopleQuery.isSuccess]);

  const suggestionsQuery = useQuery({
    queryKey: ["photos-people-suggestions", nameTarget?.id || ""],
    queryFn: ({ signal }) =>
      nameTarget?.id
        ? peopleApi.suggestions(nameTarget.id, signal ? { signal } : undefined)
        : Promise.resolve({ suggestions: [] }),
    enabled: Boolean(nameTarget?.id && nameMode === "name"),
    retry: false,
  });
  const nameSuggestions = Array.isArray(suggestionsQuery.data?.suggestions)
    ? suggestionsQuery.data.suggestions
    : NO_PEOPLE;
  const personFacesQuery = useQuery({
    queryKey: ["photos-person-faces", facesTarget?.id || ""],
    queryFn: ({ signal }) =>
      facesTarget?.id
        ? peopleApi.faces(facesTarget.id, signal ? { signal } : undefined)
        : Promise.resolve({ faces: [] }),
    enabled: Boolean(facesTarget?.id && facesTarget?.can_edit),
    retry: false,
  });
  const personFaces = Array.isArray(personFacesQuery.data?.faces)
    ? personFacesQuery.data.faces
    : NO_PEOPLE;
  const personFacesError = personFacesQuery.isError
    ? apiErrorMessage(personFacesQuery.error, "Luna couldn't load faces. Try again.")
    : "";
  const drivesEmpty =
    !drives.isLoading && Array.isArray(drives.data) && drives.data.length === 0;
  // Members may have shared albums with no folder grants — probe albums before
  // treating an empty drives list as “nothing to open.”
  const albums = useQuery({
    ...albumsQuery,
    enabled:
      activeSegment === "albums" ||
      !!albumPick ||
      newAlbumOpen ||
      (!isAdmin && drivesEmpty),
  });

  // Get album names only after the Library has stopped scrolling. The
  // Places code (Leaflet) preloads the same way, so opening the map does
  // not pay its download and parse inside the page slide; the places
  // themselves still load when the user opens the map.
  useEffect(() => {
    if (activeSegment !== "library" || /** @type {any} */ (navigator).connection?.saveData) return undefined;
    return whenIdleAndStill(() => {
      queryClient.prefetchQuery(albumsQuery);
      PlacesMap.preload().catch(() => {});
    });
  }, [activeSegment, queryClient]);

  // Toolbar / filter sheet dates -> unix range. A day click sets a single-day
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
          ? `${filters.dateFrom} to ${filters.dateTo}`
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
  const filterChips = filterChipList(filters, peopleFacetNames);

  const listKey = useMemo(
    () => [
      "photos",
      activeSegment,
      search,
      filters.place?.key || "",
      placeBboxParam,
      albumView ? `${albumView.home_drive_id}:${albumView.id}` : "",
      (filters.personIds || []).join(","),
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
    person: filters.personIds?.length ? filters.personIds.join(",") : undefined,
  };

  // The map plots the photos the filters keep, so it takes the list's filters
  // (minus the picked place, which sends you to the list instead).
  const placesUrl = placesUrlFor(
    photosUrl({ ...listOpts, place: undefined, placeBbox: undefined }),
  );
  const places = useQuery({
    ...photosPlacesQuery(placesUrl),
    placeholderData: keepPreviousData,
    enabled: activeSegment === "places",
  });

  const canList = !placesMapOverview && !duplicatesView && !peopleView;
  const searchPollMs = () => {
    if (!search) return false;
    if (photosStatus.data?.busy) return 1200;
    if (photosStatus.data?.search_reading) return 3000;
    return false;
  };
  // The quick pass runs on every keystroke (names, dates, places, filters);
  // a stale request is aborted by its key changing. The previous grid stays
  // up while the next answer loads.
  const fetchPage = (pageParam, signal, quick) =>
    takeListingPage(
      photosUrl({ ...listOpts, quick, offset: pageParam }),
      (url) => getJson(url, signal ? { signal } : undefined),
      { first: !pageParam },
    );
  const quickSearch = Boolean(search);
  const fullSearchActive = quickSearch && fullSearch === search;
  const quickKey = useMemo(
    () => (quickSearch ? [...listKey, "quick"] : listKey),
    [listKey, quickSearch],
  );
  const quickQuery = useInfiniteQuery({
    queryKey: quickKey,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => fetchPage(pageParam, signal, quickSearch),
    getNextPageParam: (last) => (last?.has_more ? last.next_offset : undefined),
    enabled: canList,
    placeholderData: search ? keepPreviousData : undefined,
    refetchInterval: () => {
      if (!search || fullSearchActive) return false;
      return searchPollMs();
    },
  });
  // The full pass (photo content, OCR text, meaning) starts after a short
  // pause and replaces the quick answer once it lands; the quick grid stays
  // on screen and interactive while it loads.
  const fullQuery = useInfiniteQuery({
    queryKey: [...listKey, "full"],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => fetchPage(pageParam, signal, false),
    getNextPageParam: (last) => (last?.has_more ? last.next_offset : undefined),
    enabled: canList && fullSearchActive,
    refetchInterval: () => (fullSearchActive ? searchPollMs() : false),
  });
  const useFullSearch = fullSearchActive && fullQuery.data !== undefined;
  const photoQuery = useFullSearch ? fullQuery : quickQuery;
  const activeQuick = quickSearch && !useFullSearch;

  // Fetch the page after the last one shown as soon as that one lands, so a
  // jump to the end of the timeline finds it already here (listingAhead.js).
  const lastListPage = photoQuery.data?.pages?.at(-1);
  const nextListUrl =
    canList && lastListPage?.has_more
      ? photosUrl({
          ...listOpts,
          quick: activeQuick,
          offset: lastListPage.next_offset,
        })
      : "";
  useEffect(() => {
    if (nextListUrl) fetchListingAhead(nextListUrl, (url) => getJson(url, { priority: "low" }));
  }, [nextListUrl]);

  const duplicates = useQuery({
    queryKey: ["photos-duplicates"],
    queryFn: () => getJson("/api/v1/photos/duplicates?limit=50"),
    enabled: duplicatesView,
  });

  const duplicatePhotos = useMemo(
    () => (duplicates.data?.groups || []).flatMap((g) => g.items || []),
    [duplicates.data],
  );
  const duplicateFavoritedByKey = useMemo(() => {
    const map = new Map();
    for (const photo of duplicatePhotos) {
      const key = photoSelectionKey(photo);
      if (key && !map.has(key)) map.set(key, Boolean(photo.favorited));
    }
    return map;
  }, [duplicatePhotos]);

  const listingRef = useRef(null);
  if (!listingRef.current) {
    listingRef.current = { pages: NO_PAGES, photos: NO_PHOTOS, favoritedByKey: new Map() };
  }
  const listingPages = photoQuery.data?.pages || NO_PAGES;
  const listing = duplicatesView
    ? { pages: NO_PAGES, photos: duplicatePhotos, favoritedByKey: duplicateFavoritedByKey, appended: false }
    : extendPhotoList(listingPages, listingRef.current);
  if (!duplicatesView && listingRef.current.pages !== listing.pages) {
    listingRef.current = {
      pages: listing.pages,
      photos: listing.photos,
      favoritedByKey: listing.favoritedByKey,
    };
  }
  const photos = listing.photos;
  const favoritedByKey = listing.favoritedByKey;
  // Keep the append hint stable for the life of this `photos` array: another
  // render with the same list must not re-run the timeline's grouping check.
  const appendedRef = useRef({ photos, appended: !duplicatesView && listing.appended });
  if (appendedRef.current.photos !== photos) {
    appendedRef.current = { photos, appended: !duplicatesView && listing.appended };
  }
  const photosAppended = appendedRef.current.appended;

  // Newest/oldest loaded day keys (YYYY-MM-DD). Pages load contiguously from
  // the top (taken_at DESC, undated last), so once `oldest` reaches the jump
  // target every closer day is already on the page.
  // Compared as timestamps, then turned into day keys once: a later moment is
  // never an earlier day.
  const loadedDaySpan = useMemo(() => {
    if (!jumpTarget) return { newest: null, oldest: null, undated: false };
    let newest = null;
    let oldest = null;
    let undated = false;
    for (const p of photos) {
      const ts = p.taken_at;
      if (!ts) {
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
  }, [jumpTarget, photos]);

  // Keep multi-select items in sync with visible photos.
  const selection = useMultiSelect({ items: photos, appended: photosAppended });
  // Checking the incremental favorite lookup short-circuits on the first
  // non-favorite without resolving every selected photo into an array on each
  // click and page append.
  const allSelectedFavorited = useMemo(() => {
    if (selection.selectedCount === 0) return false;
    let inView = 0;
    for (const key of selection.selected) {
      if (!favoritedByKey.has(key)) continue;
      inView += 1;
      if (!favoritedByKey.get(key)) return false;
    }
    return inView > 0;
  }, [selection.selected, selection.selectedCount, favoritedByKey]);

  useEffect(() => {
    selection.exit();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only reset when the segment changes
  }, [activeSegment]);

  const { selectMode, exit: exitPhotoSelection } = selection;
  useEffect(() => {
    if (selectMode) queryClient.prefetchQuery(albumsQuery);
  }, [selectMode, queryClient]);
  // Mirror the mode for the thumb cells, which read it in their handlers
  // instead of taking it as a prop (a prop made all 60 re-render on entry).
  useEffect(() => {
    setSelectMode(selectMode);
  }, [selectMode]);
  useEffect(() => () => resetSelectMode(), []);
  useEffect(() => {
    if (!selectMode) return undefined;
    function onKey(e) {
      if (e.key === "Escape") exitPhotoSelection();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectMode, exitPhotoSelection]);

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
  // Finding photos is quick; reading what they show and the text in them
  // runs on after, so a search can miss photos for a while.
  const searchReading = !!photosStatus.data?.search_reading;
  const peopleReading = !!photosStatus.data?.people_reading;
  const peopleLeftRaw = photosStatus.data?.people_left;
  const peopleLeft =
    typeof peopleLeftRaw === "number" && peopleLeftRaw > 0 ? peopleLeftRaw : null;
  const photosUnread = Number(photosStatus.data?.photos_unread) || 0;
  const filesUnread = Number(photosStatus.data?.files_unread) || 0;
  // `photos_unread` counts photo vectors; `files_unread` is the content
  // reader's real leftover (it also covers photo text). Show the larger one
  // so the pill never claims less work than is left.
  const searchLeft = Math.max(photosUnread, filesUnread) || null;
  const foundCount = Number(photosStatus.data?.found_count) || 0;
  const indexingDriveLabel =
    typeof photosStatus.data?.drive_label === "string" && photosStatus.data.drive_label.trim()
      ? photosStatus.data.drive_label.trim()
      : null;
  // While indexing, new photos appear without a refresh. Every refetch reloads
  // every loaded page and re-lays-out the whole timeline, so only do it when
  // the found count has actually moved, and wait longer the more pages are
  // loaded (see indexingRefreshDelay).
  const foundCountRef = useRef(foundCount);
  foundCountRef.current = foundCount;
  const loadedPagesRef = useRef(0);
  loadedPagesRef.current = photoQuery.data?.pages?.length ?? 0;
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
      queryClient.invalidateQueries({ queryKey: ["photos"] });
      queryClient.invalidateQueries({ queryKey: ["photos-places"] });
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
    }, INDEXING_REFRESH_MS);
    return () => clearInterval(id);
  }, [indexing, queryClient]);

  const wasIndexingRef = useRef(false);
  useEffect(() => {
    if (wasIndexingRef.current && !indexing) {
      queryClient.invalidateQueries({ queryKey: ["photos"] });
      queryClient.invalidateQueries({ queryKey: ["photos-places"] });
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
      queryClient.invalidateQueries({ queryKey: ["photos-status"] });
    }
    wasIndexingRef.current = indexing;
  }, [indexing, queryClient]);

  const driveList = drives.data || [];
  const albumList = Array.isArray(albums.data) ? albums.data : [];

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
    if (!found) return;
    pendingAlbumRef.current = null;
    tryOpenAlbum(found);
  }, [albums.data, tryOpenAlbum]);

  const looking = photoQuery.isLoading || (indexing && photos.length === 0);
  const noDrives = !drives.isLoading && driveList.length === 0;
  const memberAlbumsGatePending =
    !isAdmin &&
    noDrives &&
    (albums.isLoading || albums.isPending || (!albums.isFetched && !albums.isError));
  const memberAlbumOnly = !isAdmin && noDrives && !memberAlbumsGatePending && albumList.length > 0;
  const fullSearchChecking =
    Boolean(search) && fullSearchActive && !useFullSearch && !fullQuery.isError;
  const fullSearchError =
    (fullSearchActive && fullQuery.isError) || (useFullSearch && fullQuery.isError)
      ? fullQuery.error
      : null;
  const quickSearchError =
    !fullSearchActive && !useFullSearch && quickQuery.isError ? quickQuery.error : null;
  const photosError = fullSearchError || quickSearchError;
  const photosLoadError =
    photosError && !looking
      ? apiErrorMessage(
          photosError,
          search
            ? "Luna couldn't search your photos. Try again."
            : "Luna couldn't open Photos. Try again.",
        )
      : null;
  const retryPhotos = () => {
    if (fullSearchError) void fullQuery.refetch();
    else void quickQuery.refetch();
  };
  const searchUpdating =
    Boolean(search) && !useFullSearch && (quickQuery.isFetching || quickQuery.isPlaceholderData);
  let searchStatusText = "";
  if (search && !photosLoadError) {
    if (fullSearchChecking) {
      searchStatusText = "Checking what photos show and read…";
    } else if (searchReading || indexing) {
      searchStatusText = "Still indexing photos for search; matches will fill in.";
    } else if (searchUpdating && photos.length > 0) {
      searchStatusText = "Searching names, dates, and places…";
    }
  }
  const searchRanked =
    Boolean(search) &&
    (photoQuery.data?.pages?.[0]?.search?.ranked ??
      photos.some((photo) => photo.match && photo.match !== "filter"));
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
    !peopleView &&
    filterActiveCount === 0;
  const albumOnlyLibraryEmpty =
    memberAlbumOnly &&
    !looking &&
    !photoQuery.isLoading &&
    photos.length === 0 &&
    activeSegment === "library" &&
    !search &&
    !albumView &&
    !peopleView &&
    filterActiveCount === 0;
  // Empty states are mutually exclusive: layered search+filters gets its own
  // card, then search alone, filters alone, then the bare context cards.
  const scopedEmpty =
    !peopleView &&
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
    (driveList.length > 0 || !!albumView || !!viewLabel || !!personViewEntry || activeSegment === "albums" || activeSegment === "places");
  const noFavorites =
    !peopleView &&
    !photoQuery.isLoading &&
    !photoQuery.isError &&
    photos.length === 0 &&
    driveList.length > 0 &&
    activeSegment === "favorites" &&
    !search &&
    filterActiveCount === 0;
  const searchEmpty = scopedEmpty && !!search && filterActiveCount === 0;
  const albumEmpty =
    !peopleView &&
    !photoQuery.isLoading &&
    !photoQuery.isError &&
    photos.length === 0 &&
    !!albumView &&
    !search &&
    filterActiveCount === 0;
  const { rescan, rescanning } = useIndexRescan();
  const failedDrives = isAdmin && Array.isArray(photosStatus.data?.issues) && Array.isArray(drives.data)
    ? [...new Map(
        photosStatus.data.issues
          .map((i) => drives.data.find((d) => d.id === i.drive_id && d.state === "as_is"))
          .filter(Boolean)
          .map((d) => [d.id, { id: d.id, label: d.label }]),
      ).values()]
    : [];
  const indexIssue = failedDrives.length
    ? { failedDrives, onRescan: rescan, rescanning }
    : null;
  const peopleOnly = peopleReading && !indexing && !searchReading;
  const indexStatus =
    indexing || searchReading || peopleReading || indexIssue
      ? {
          // The toolbar opens its chip slot when `finding` is true; a
          // people-only scan marks `peopleOnly` so the chip reports people.
          finding: indexing || peopleOnly,
          peopleOnly,
          reading: searchReading,
          peopleReading,
          peopleLeft,
          foundCount,
          driveLabel: indexingDriveLabel,
          left: searchLeft,
          issue: indexIssue,
        }
      : null;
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
      return { favorited: !photo.favorited };
    },
    // The heart shows the requested state at once, but its animation stays in
    // flight until this mutation's promise resolves: only after the favorite
    // endpoint and the photo-list refetch below have both confirmed it.
    onMutate: async (photo) => {
      const lists = {
        queryKey: /** @type {any} */ (["photos"]),
        predicate: (query) => Array.isArray(/** @type {any} */ (query.state.data)?.pages),
      };
      await queryClient.cancelQueries(lists);
      queryClient.setQueriesData(lists, (data) =>
        patchCachedFavorite(data, photo, !photo.favorited),
      );
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["photos"] }),
    onError: (err, photo) => {
      const lists = {
        queryKey: /** @type {any} */ (["photos"]),
        predicate: (query) => Array.isArray(/** @type {any} */ (query.state.data)?.pages),
      };
      queryClient.setQueriesData(lists, (data) =>
        patchCachedFavorite(data, photo, Boolean(photo.favorited)),
      );
      setError(apiErrorMessage(err));
    },
  });

  /** Files shows the same photos: mark those drives' folder lists and Trash stale. */
  function invalidateFilesFor(/** @type {{ drive_id?: string }[]} */ photos) {
    for (const id of new Set(photos.map((p) => p.drive_id).filter(Boolean))) {
      queryClient.invalidateQueries({ queryKey: fileListKey(driveSource, id) });
    }
    queryClient.invalidateQueries({ queryKey: ["recents"] });
  }

  const trash = useMutation({
    /** @param {{ drive_id: string, path: string }} photo */
    mutationFn: async (photo) => {
      await deleteJson(
        `/api/v1/drives/${photo.drive_id}/files?path=${encodeURIComponent(photo.path)}`,
      );
    },
    onSuccess: (_d, photo) => {
      setTrashPhoto(null);
      setLightbox(null);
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
      invalidateFilesFor([photo]);
    },
    onError: (err) => setError(apiErrorMessage(err)),
  });

  const trashMany = useMutation({
    /** @param {PhotosPhoto[]} items */
    mutationFn: async (items) => {
      for (const photo of items) {
        await deleteJson(
          `/api/v1/drives/${photo.drive_id}/files?path=${encodeURIComponent(photo.path)}`,
        );
      }
    },
    onSuccess: (_d, items) => {
      setTrashBulk(null);
      selection.exit();
      addToast({
        type: "success",
        message: items.length === 1 ? "Moved to Trash." : `Moved ${items.length} items to Trash.`,
        description: (
          <>
            You can restore them from <PathTrail steps={["Files", "Trash"]} />.
          </>
        ),
      });
      queryClient.invalidateQueries({ queryKey: ["photos"] });
      invalidateFilesFor(items);
    },
    onError: (err) => setError(apiErrorMessage(err)),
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
      setAlbumError(null);
      setNewAlbumOpen(false);
      setNewAlbumName("");
      setNewAlbumSeed(null);
      selection.exit();
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
      queryClient.invalidateQueries({ queryKey: ["photos"] });
      if (shareAfterCreate && album) {
        setShareAfterCreate(false);
        setShareAlbum(album);
      }
    },
    onError: (err) => {
      haptic("error");
      setAlbumError(apiErrorMessage(err));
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
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
      queryClient.invalidateQueries({ queryKey: ["photos"] });
    },
    onError: (err) => setError(apiErrorMessage(err)),
  });

  // Stable handlers for AddToAlbumModal: its effects key on onClose/onApply,
  // so inline closures would re-run album membership checks on page appends.
  const albumPickRef = useRef(albumPick);
  albumPickRef.current = albumPick;
  const { mutate: applyAlbumPickMutate } = applyAlbumPick;
  const handleAlbumPickClose = useCallback(() => {
    setAlbumPick(null);
    setError(null);
    const pending = pendingCreateAlbumRef.current;
    pendingCreateAlbumRef.current = null;
    if (pending) {
      setShareAfterCreate(false);
      setNewAlbumName("");
      setAlbumError(null);
      setNewAlbumSeed(pending);
      setNewAlbumOpen(true);
    }
  }, []);
  const handleAlbumPickCreate = useCallback((picked, close) => {
    pendingCreateAlbumRef.current = picked;
    close();
  }, []);
  const handleAlbumPickApply = useCallback((changes, close) => {
    if (!albumPickRef.current?.length) return;
    applyAlbumPickMutate({ changes, close });
  }, [applyAlbumPickMutate]);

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
      addToast({
        type: "success",
        message: items.length === 1 ? "Added to Favorites." : `Added ${items.length} photos to Favorites.`,
      });
      queryClient.invalidateQueries({ queryKey: ["photos"] });
    },
    onError: (err) => setError(apiErrorMessage(err)),
  });

  const bulkUnfavorite = useMutation({
    /** @param {PhotosPhoto[]} items */
    mutationFn: async (items) => {
      for (const photo of items) {
        if (!photo.favorited) continue;
        await deleteJson("/api/v1/photos/favorites", {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            drive_id: photo.drive_id,
            path: photo.path,
          }),
        });
      }
    },
    onSuccess: (_d, items) => {
      selection.exit();
      addToast({
        type: "success",
        message:
          items.length === 1
            ? "Removed from Favorites."
            : `Removed ${items.length} photos from Favorites.`,
      });
      queryClient.invalidateQueries({ queryKey: ["photos"] });
    },
    onError: (err) => setError(apiErrorMessage(err)),
  });

  const resetPeopleDetailToLibrary = useCallback(() => {
    pendingPersonRef.current = null;
    setPeopleView(null);
    setPersonViewEntry(null);
    setAlbumView(null);
    setViewLabel(null);
    setDuplicatesView(false);
    replaceSearch("");
    setFilters({ ...EMPTY_FILTERS, personIds: [] });
  }, [replaceSearch]);

  const openPerson = useCallback((entry) => {
    if (!entry?.id) return;
    pendingPersonRef.current = null;
    setPeopleView(null);
    setPersonViewEntry(entry);
    setAlbumView(null);
    setViewLabel(null);
    setDuplicatesView(false);
    setPlacesDrawMode(false);
    setFiltersOpen(false);
    setFilterFocus("");
    setLightbox(null);
    setSlideshow(false);
    replaceSearch("");
    setSegment("library");
    setFilters({ ...EMPTY_FILTERS, personIds: [entry.id] });
  }, [replaceSearch]);

  const openPersonFromFace = useCallback((person) => {
    if (!person?.id) return;
    const found = findPersonEntry(peopleQuery.data, person.id);
    openPerson(
      found || {
        id: person.id,
        kind: "person",
        name: person.name || null,
        count: photos.length,
        can_edit: Boolean(person.can_edit),
        cover: null,
      },
    );
  }, [peopleQuery.data, openPerson, photos.length]);

  const openNameGroup = useCallback((entry) => {
    if (!entry?.id || entry.can_edit === false) return;
    setNameError("");
    setNameMode("name");
    setNameTarget(entry);
  }, []);

  const openRenamePerson = useCallback((entry) => {
    if (!entry?.id || entry.can_edit === false) return;
    setNameError("");
    setNameMode("rename");
    setNameTarget(entry);
  }, []);

  const openFacesPerson = useCallback((entry) => {
    if (!entry?.id || entry.can_edit === false) return;
    setFacesError("");
    setFacesTarget(entry);
  }, []);

  const openMergePerson = useCallback((entry) => {
    if (!entry?.id || entry.can_edit === false) return;
    setMergeError("");
    setMergePerson(entry);
  }, []);

  const namePerson = useMutation({
    /** @param {{ target: any, name: string, mode: "name"|"rename" }} vars */
    mutationFn: ({ target, name }) => peopleApi.rename(target.id, name),
    onSuccess: (_data, { target, name, mode }) => {
      setNameTarget(null);
      setNameError("");
      addToast({
        type: "success",
        message: mode === "rename" ? "Person renamed." : "Name saved.",
      });
      setPersonViewEntry((current) =>
        current && current.id === target.id
          ? { ...current, kind: "person", name }
          : current,
      );
      invalidatePeopleQueries(queryClient);
    },
    onError: (err) => {
      setNameError(apiErrorMessage(err, "Luna couldn't save that name. Try again."));
    },
  });

  const mergePeople = useMutation({
    /** @param {{ source: any, target: any, from: "name"|"merge" }} vars */
    mutationFn: ({ source, target }) => peopleApi.merge(source.id, target.id),
    onSuccess: (_data, { source, target }) => {
      setNameTarget(null);
      setMergePerson(null);
      setNameError("");
      setMergeError("");
      addToast({
        type: "success",
        message: "People merged.",
        description: target?.name ? (
          <>
            Merged with <InlinePill>{target.name}</InlinePill>.
          </>
        ) : undefined,
      });
      setPersonViewEntry((current) =>
        current && current.id === source.id ? target : current,
      );
      setFilters((prev) => {
        if (!prev.personIds?.includes(source.id)) return prev;
        return { ...prev, personIds: [target.id] };
      });
      invalidatePeopleQueries(queryClient);
    },
    onError: (err, vars) => {
      const message = apiErrorMessage(err, "Luna couldn't merge those people. Try again.");
      if (vars?.from === "merge") setMergeError(message);
      else setNameError(message);
    },
  });

  const splitFaces = useMutation({
    /** @param {{ target: any, faces: string[] }} vars */
    mutationFn: ({ target, faces }) => peopleApi.split(target.id, faces),
    onSuccess: () => {
      setFacesTarget(null);
      setFacesError("");
      addToast({ type: "success", message: "Faces removed." });
      invalidatePeopleQueries(queryClient);
    },
    onError: (err) => {
      setFacesError(apiErrorMessage(err, "Luna couldn't remove those faces. Try again."));
    },
  });

  const hidePerson = useMutation({
    /** @param {any} entry */
    mutationFn: (entry) => peopleApi.setHidden(entry.id, true),
    onSuccess: () => {
      addToast({
        type: "success",
        message: "Hidden for you.",
        description: (
          <>
            You can show them again in People with{" "}
            <InlinePill>Show hidden people</InlinePill>.
          </>
        ),
      });
      resetPeopleDetailToLibrary();
      invalidatePeopleQueries(queryClient);
    },
    onError: (err) => {
      setError(apiErrorMessage(err, "Luna couldn't hide this person. Try again."));
    },
  });

  const unhidePerson = useMutation({
    /** @param {any} entry */
    mutationFn: (entry) => peopleApi.setHidden(entry.id, false),
    onSuccess: () => {
      addToast({ type: "success", message: "Shown again." });
      invalidatePeopleQueries(queryClient);
    },
    onError: (err) => {
      setError(apiErrorMessage(err, "Luna couldn't show this person. Try again."));
    },
  });

  const turnOffPeople = useMutation({
    mutationFn: () => peopleApi.setSettings(false),
    onSuccess: () => {
      setPeopleAdminError("");
      setTurnOffOpen(false);
      addToast({ type: "success", message: "People in photos turned off." });
      resetPeopleDetailToLibrary();
      invalidatePeopleQueries(queryClient);
    },
    onError: (err) => {
      setPeopleAdminError(
        apiErrorMessage(err, "Luna couldn't turn off people in photos. Try again."),
      );
    },
  });

  const deletePeopleData = useMutation({
    mutationFn: () => peopleApi.deleteAll(),
    onSuccess: (data) => {
      setPeoplePendingDrives(
        Array.isArray(data?.pending_drives) ? data.pending_drives : [],
      );
      setPeopleAdminError("");
      setDeleteOpen(false);
      addToast({ type: "success", message: "Face data deleted." });
      resetPeopleDetailToLibrary();
      invalidatePeopleQueries(queryClient);
    },
    onError: (err) => {
      setPeopleAdminError(
        apiErrorMessage(err, "Luna couldn't delete face data. Try again."),
      );
    },
  });

  const handlePeopleBack = useCallback(() => {
    if (window.history.state?.lunaPhotosDetail) {
      window.history.back();
      return;
    }
    pendingPersonRef.current = null;
    setPeopleView(null);
    setPersonViewEntry(null);
    setFilters((prev) => (prev.personIds?.length ? { ...prev, personIds: [] } : prev));
  }, []);

  const personEntry = personViewEntry;
  const personCount = personEntry
    ? (Number.isFinite(Number(personEntry.count)) ? Number(personEntry.count) : photos.length)
    : 0;
  const personCountLabel = `${personCount} ${personCount === 1 ? "photo" : "photos"}`;
  const namedPeopleCandidates = useMemo(
    () =>
      peopleEntries.filter(
        (entry) =>
          entry &&
          entry.kind === "person" &&
          Boolean(entry.name) &&
          entry.id !== mergePerson?.id,
      ),
    [peopleEntries, mergePerson?.id],
  );
  const peoplePendingDriveNames = peoplePendingDrives
    .map((drive) => {
      if (typeof drive === "string") return drive;
      if (drive && typeof drive === "object") {
        const record = /** @type {{ name?: string, label?: string, path?: string }} */ (drive);
        return record.name || record.label || record.path || "";
      }
      return "";
    })
    .filter(Boolean);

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

  const openPhoto = useCallback((photo, originEl = null) => {
    // W9 (luna/perf): ends in LightboxMedia once the preview, then the full photo, decode.
    perfStart("W9", { fromInput: true });
    perfStart("W9:full", { fromInput: true });
    // Low priority: let the tile's press release paint before the viewer's
    // mount takes the main thread, or the tile stays pushed in longer.
    startTransition(() => setLightbox({ key: photoSelectionKey(photo), originEl }));
  }, []);

  // The viewer keeps the list it opened with. A background refresh can insert
  // new photos at the top while it is open; following the live list would shift
  // the open photo's index and remount its pane, reloading the image under the
  // person. The grid behind still refreshes, and the viewer sees the new
  // photos the next time it opens.
  const lightboxPhotos = useSnapshotList(photos, lightbox != null, photoSelectionKey);
  const lightboxKey = lightbox?.key || "";
  const lightboxIndex = useMemo(
    () => (lightboxKey ? lightboxPhotos.findIndex((p) => photoSelectionKey(p) === lightboxKey) : -1),
    [lightboxPhotos, lightboxKey],
  );
  const lightboxName = lightboxPhotos[lightboxIndex]?.name;
  usePageTitle(lightboxName || albumView?.name || viewLabel || "Photos");

  const { hasNextPage, isFetchingNextPage, fetchNextPage } = photoQuery;
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) {
      fetchNextPage();
    }
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  const selectDayFilter = useCallback((ymd) => {
    if (!dayBoundsLocal(ymd)) return;
    setFilters((prev) => ({ ...prev, dateFrom: ymd, dateTo: ymd, undated: false }));
  }, []);

  // Date jump: keep fetching pages until the loaded span reaches the target
  // day, then scroll the closest day header into view.
  useEffect(() => cancelJumpScroll, [activeSegment, filters, search, cancelJumpScroll]);
  useEffect(() => {
    if (!jumpTarget || photoQuery.isLoading) return;
    const target = jumpTarget.ymd;
    const { newest, oldest, undated } = loadedDaySpan;
    const covered =
      (oldest != null && oldest <= target)
      || (newest != null && target >= newest)
      || undated
      || !photoQuery.hasNextPage;
    if (!covered && jumpPagesRef.current < 50) {
      if (!photoQuery.isFetchingNextPage) {
        jumpPagesRef.current += 1;
        photoQuery.fetchNextPage();
      }
      return;
    }
    const nearest = nearestDayKey(photos, target);
    setJumpTarget(null);
    jumpPagesRef.current = 0;
    if (!nearest) return;
    const reduced = motionIsInstant();
    // The timeline can draw the end of a page a little later (its first
    // days come first), so wait up to 2 s for the day to appear.
    const giveUp = performance.now() + 2000;
    const scrollToDay = () => {
      jumpFrameRef.current = 0;
      const el = document.getElementById(`day-${nearest}`);
      if (el) el.scrollIntoView({ block: "start", behavior: reduced ? "auto" : "smooth" });
      else if (performance.now() < giveUp) jumpFrameRef.current = requestAnimationFrame(scrollToDay);
    };
    cancelJumpScroll();
    jumpFrameRef.current = requestAnimationFrame(scrollToDay);
  }, [jumpTarget, photos, loadedDaySpan, photoQuery, cancelJumpScroll]);

  // Stable handlers so the memoized toolbar skips re-rendering on page updates.
  const { enter: enterSelect, exit: exitSelect } = selection;
  const handleSelectModeChange = useCallback(
    (on) => (on ? enterSelect() : exitSelect()),
    [enterSelect, exitSelect],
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
    setPeopleView(null);
    setPersonViewEntry(null);
    pendingPersonRef.current = null;
    setDuplicatesView(false);
    setFilters({
      ...EMPTY_FILTERS,
      ...next,
      formats: [...(next.formats || [])],
      personIds: [...(next.personIds || [])],
    });
    setFiltersOpen(false);
    setFilterFocus("");
  }, []);
  const handleOpenFilters = useCallback(() => {
    setFilterFocus("");
    setFiltersOpen(true);
  }, []);
  const clearAllFilters = useCallback(() => {
    pendingPersonRef.current = null;
    setPeopleView(null);
    setPersonViewEntry(null);
    setFilters({ ...EMPTY_FILTERS, personIds: [] });
  }, []);
  const handleQueryInput = useCallback((text) => {
    if (activeSegment === "places" && text.trim()) handleSegmentChange("library");
  }, [activeSegment, handleSegmentChange]);
  const handleQueryChange = useCallback((event) => {
    const value = String(event.target.value || "");
    const next = value.trim();
    if (next && (peopleView || personViewEntry)) {
      pendingPersonRef.current = null;
      setPeopleView(null);
      setPersonViewEntry(null);
      setFilters((prev) =>
        prev.personIds?.length ? { ...prev, personIds: [] } : prev,
      );
    }
    setQueryCommand((previous) =>
      previous.text === value ? previous : { ...previous, text: value },
    );
    setSearch(next);
    if (!next) setFullSearch("");
    if (activeSegment === "places" && next) handleSegmentChange("library");
  }, [activeSegment, handleSegmentChange, peopleView, personViewEntry]);

  // Boolean() because the album/label terms are truthiness tests, not booleans.
  const showTimeline = Boolean(
    !duplicatesView &&
      !peopleView &&
      (activeSegment === "library" ||
        activeSegment === "favorites" ||
        (activeSegment === "places" && !placesMapOverview) ||
        (activeSegment === "albums" &&
          (albumView || viewLabel || filterActiveCount > 0))),
  );

  // W7/W8 (luna/perf): the first screen of timeline thumbnails, and the
  // thumbnails once a scroll or day jump comes to rest.
  const timelineShown = showTimeline && photos.length > 0;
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

  // Restore `#…?y=&p=` on load: keep paging until the saved depth is reachable
  // and the photo is in the list, then scroll and reopen the lightbox.
  useEffect(() => {
    const r = restoreRef.current;
    if (r.done || photoQuery.isLoading) return;
    const photoHit = r.photo
      ? photos.findIndex((p) => photoSelectionKey(p) === r.photo)
      : -1;
    const needY =
      r.y > 0
      && document.documentElement.scrollHeight < r.y + window.innerHeight;
    const needPhoto = !!r.photo && photoHit < 0;
    if ((needY || needPhoto) && photoQuery.hasNextPage && r.pages < 60) {
      if (!photoQuery.isFetchingNextPage) {
        r.pages += 1;
        photoQuery.fetchNextPage();
      }
      return;
    }
    r.done = true;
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
  }, [photos, photoQuery, writeHash, restoreTick]);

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
    || filtersOpen
    || nameTarget != null
    || mergePerson != null
    || facesTarget != null
    || turnOffOpen
    || deleteOpen;
  useStrandedErrorToast(error, actionModalOpen, () => setError(null));

  // One rail for every scoped view: albums, smart albums, any active filter
  // (dates, places, kind, month-day…) and the pushed People views show a
  // Back + title bar.
  const detailChrome = Boolean(
    peopleView ||
      personViewEntry ||
      albumView ||
      viewLabel ||
      duplicatesView ||
      (filterActiveCount > 0 && !placesMapOverview),
  );

  // One key per page inside Photos. Detail views push in from the right; the
  // four segments follow the direction the multiway selector moved.
  const pageKey = peopleView === "people"
    ? "people"
    : personViewEntry
      ? `person:${personViewEntry.id}`
      : duplicatesView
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

  const peopleRowEntries = useMemo(
    () => peopleEntries.filter((entry) => entry && entry.kind !== "face"),
    [peopleEntries],
  );
  const showPeopleRow = Boolean(
    peopleAvailable &&
      activeSegment === "library" &&
      !search.trim() &&
      filterActiveCount === 0 &&
      !albumView &&
      !duplicatesView &&
      !viewLabel &&
      !placesMapOverview &&
      !peopleView &&
      !personViewEntry &&
      peopleRowEntries.length > 0,
  );
  const reduceMotion = useMotionInstant();

  // Where this page sits for the slide (SlidePages): detail views sit past
  // the segments, so opening one comes in from the right and Back returns
  // from the left; segments follow the selector.
  const pagePosition = [detailChrome ? 1 : 0, segmentOrder];

  // The map page fills the window (fixed-height Page). Leaving it, the page
  // keeps that layout until the map has slid out: resizing the leaving map
  // makes it drop and redraw its tiles mid-slide.
  //
  // Mounting Leaflet is the other half of the stall in both directions: its
  // init, tile elements and first clusters are one long main-thread task
  // (50-120ms measured in the motion pass), so starting it in the entering
  // cell drops frames from the slide that carries the map in, and the
  // leaving page's unmount shares the landing frame with the layout flip
  // back. So a Places entry slides in as the bare map card (placesMapShell
  // below) and the map mounts only once the slide has settled, a frame
  // later still, so its task does not share the landing frame with the
  // leaving page's unmount. The layout flip back likewise waits a frame
  // after settling instead of relayouting the whole page in that frame.
  // Loaded straight onto #places there is no slide to protect, and with
  // reduced motion the switch is instant, so the map mounts at once.
  const [mapPage, setMapPage] = useState({
    key: pageKey,
    rev: 0,
    map: placesMapOverview,
    lingers: false,
    mounted: placesMapOverview || !!reduceMotion,
  });
  if (mapPage.key !== pageKey) {
    setMapPage({
      key: pageKey,
      rev: mapPage.rev + 1,
      map: placesMapOverview,
      lingers: (mapPage.map || mapPage.lingers) && !placesMapOverview && !reduceMotion,
      mounted: placesMapOverview && !!reduceMotion,
    });
  }
  const mapLayout = placesMapOverview || mapPage.lingers;
  const mapPageRef = useRef(mapPage);
  mapPageRef.current = mapPage;
  const handlePagesSettled = useCallback(() => {
    // Guarded by revision, not key: leaving and re-entering Places within
    // two frames reuses the same key, and a stale callback must not mount
    // the map into the new slide.
    const settledRev = mapPageRef.current.rev;
    requestAnimationFrame(() => {
      setMapPage((m) => (m.rev === settledRev && m.lingers ? { ...m, lingers: false } : m));
      requestAnimationFrame(() => {
        setMapPage((m) => (m.rev === settledRev && m.map && !m.mounted ? { ...m, mounted: true } : m));
      });
    });
  }, []);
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
  // The probe only feeds the dismissable pill, so it waits until the first
  // screen of timeline thumbnails has loaded (or a short fallback time). Its
  // JSON and thumbnail no longer compete with the thumbnails W7 waits for.
  const [memoriesReady, setMemoriesReady] = useState(false);
  useEffect(() => {
    if (!showOnThisDayPeek || !timelineShown || memoriesReady) return undefined;
    let cancelIdle = () => {};
    const fallback = setTimeout(() => {
      cancelIdle();
      setMemoriesReady(true);
    }, 3000);
    cancelIdle = whenNearIdle(() => {
      clearTimeout(fallback);
      setMemoriesReady(true);
    });
    return () => {
      cancelIdle();
      clearTimeout(fallback);
    };
  }, [showOnThisDayPeek, timelineShown, memoriesReady]);
  const memories = useQuery({
    queryKey: ["photos-memories", todaySpec.mmdd],
    queryFn: () =>
      getJson(
        photosUrl({ monthDay: todaySpec.mmdd, to: todaySpec.to, limit: 80 }),
      ),
    enabled: showOnThisDayPeek && memoriesReady,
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

  // The Places card with no map in it yet: what slides in while Leaflet
  // waits for the slide to settle (see mapPage above), and what stands in
  // if the map code is still loading when the slide lands. Same card, draw
  // pill and map box as the real map, without importing Leaflet.
  const placesMapShell = <PlacesMapShell decorative />;

  if (noDrives && !memberAlbumOnly) {
    if (memberAlbumsGatePending) {
      return (
        <Page title="Photos" titleId="photos-title">
          <PhotosLoadingStatus label="Loading photos…" />
        </Page>
      );
    }
    return (
      <Page title="Photos" titleId="photos-title">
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
                <Link to="/files">Go to Files <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" /></Link>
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
          ? "flex h-[100dvh] max-h-[100dvh] flex-col overflow-y-auto pb-[max(var(--map-bottom-padding),var(--page-bottom-clearance,0px))] scroll-pb-[var(--page-bottom-clearance,0px)] [--map-bottom-padding:1.5rem] xl:[--map-bottom-padding:108px]"
          : undefined
      }
    >
      <div
        className={mapLayout ? "flex min-h-64 flex-1 flex-col" : "shrink-0"}
      >
      <PhotosToolbar
        segments={SEGMENTS}
        segment={activeSegment}
        onSegmentChange={handleSegmentChange}
        query={queryCommand.text}
        queryReset={queryCommand.reset}
        onQueryInput={handleQueryInput}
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
        onOpenShortcuts={shortcutsSheet ? shortcutsSheet.open : undefined}
        indexStatus={indexStatus}
      />
      <SlidePages
        pageKey={pageKey}
        position={pagePosition}
        bleed="calc(var(--spacing) * 8)"
        onPageChange={handlePageChange}
        onSettled={handlePagesSettled}
        className={mapLayout ? "min-h-0 flex-1 grid-rows-[minmax(0,1fr)]" : ""}
        pageClassName={placesMapOverview ? "flex min-h-0 flex-col" : ""}
        innerClassName={placesMapOverview ? "flex min-h-0 flex-1 flex-col" : undefined}
      >
      <div
        className="m-expand"
        data-open={filterChips.length > 0 ? "true" : "false"}
        data-slot="photos-filter-chips"
        inert={filterChips.length === 0 || undefined}
      >
        <div className="min-h-0 overflow-clip">
          <div
            key={filterChips.map((c) => c.id).join(",")}
            className="mb-4 flex flex-wrap gap-2"
          >
            {filterChips.map((chip) => (
              <button
                key={chip.id}
                type="button"
                className="m-late inline-flex items-center gap-2 rounded-pill surface-secondary border-2 border-primary/20 px-3 py-1.5 text-sm font-mono hover:border-accent m-state"
                onClick={() => {
                  haptic("light");
                  if (chip.id === "people") {
                    pendingPersonRef.current = null;
                    setPeopleView(null);
                    setPersonViewEntry(null);
                  }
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
              className="m-late"
              onClick={() => {
                haptic("light");
                clearAllFilters();
              }}
            >
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Clear filters
            </Button>
          </div>
        </div>
      </div>
      {showPageLevelError(photosLoadError, actionModalOpen) && (
        <PageNotice variant="error" className="mb-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p>{photosLoadError}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              surface="primary"
              onClick={retryPhotos}
            >
              <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
              Try again
            </Button>
          </div>
        </PageNotice>
      )}
      {searchStatusText && (
        <div
          role="status"
          aria-live="polite"
          data-slot="photos-search-status"
          className="mb-4 flex items-center gap-2 text-sm text-secondary"
        >
          <Spinner size="sm" decorative className="shrink-0 text-secondary" />
          <span>{searchStatusText}</span>
        </div>
      )}
      {peoplePendingDriveNames.length > 0 && (
        <PageNotice variant="info" className="mb-4">
          <p>
            Face data will be removed from{" "}
            {peoplePendingDriveNames.map((name, index) => (
              <span key={`${name}-${index}`}>
                {index > 0 ? (index === peoplePendingDriveNames.length - 1 ? " and " : ", ") : null}
                <InlinePill>{name}</InlinePill>
              </span>
            ))}{" "}
            when next connected and unlocked.
          </p>
        </PageNotice>
      )}

      {peopleView === "people" && !personEntry ? (
        <div
          key="people"
          data-slot="photos-detail-chrome"
          className="m-late mb-4 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex min-w-0 items-center gap-3">
            <Button
              variant="outline"
              surface="primary"
              size="sm"
              onClick={handlePeopleBack}
            >
              <ArrowLeft size={14} aria-hidden="true" /> Back
            </Button>
            <p className="truncate font-mono text-sm">People</p>
          </div>
        </div>
      ) : personEntry ? (
        <div
          key={`person:${personEntry.id}`}
          data-slot="photos-detail-chrome"
          className="m-late mb-4 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex min-w-0 items-center gap-3">
            <Button
              variant="outline"
              surface="primary"
              size="sm"
              onClick={handlePeopleBack}
            >
              <ArrowLeft size={14} aria-hidden="true" /> Back
            </Button>
            <FaceCrop cover={personEntry.cover} size={32} />
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <p className="max-w-[14rem] truncate font-mono text-sm sm:max-w-xs">
                {personEntry.name || "Unnamed group"}
              </p>
              <p className="text-sm text-secondary">{personCountLabel}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {personEntry.can_edit && (
              <>
                <Button
                  variant="secondary"
                  surface="primary"
                  size="sm"
                  onClick={() => openRenamePerson(personEntry)}
                >
                  <Pencil size={ICON_SIZE.sm} aria-hidden="true" /> Rename
                </Button>
                <Button
                  variant="secondary"
                  surface="primary"
                  size="sm"
                  onClick={() => openFacesPerson(personEntry)}
                >
                  <Users size={ICON_SIZE.sm} aria-hidden="true" /> Faces
                </Button>
                <Button
                  variant="secondary"
                  surface="primary"
                  size="sm"
                  onClick={() => openMergePerson(personEntry)}
                >
                  <GitMerge size={ICON_SIZE.sm} aria-hidden="true" /> Merge
                </Button>
              </>
            )}
            <Button
              variant="outline"
              surface="primary"
              size="sm"
              loading={hidePerson.isPending}
              onClick={() => hidePerson.mutate(personEntry)}
            >
              <EyeOff size={ICON_SIZE.sm} aria-hidden="true" /> Hide for me
            </Button>
            {isAdmin && (
              <Dropdown
                menu
                align="end"
                menuLabel="People options"
                options={[
                  { value: "turn-off", label: "Turn off people", icon: Power },
                  { value: "delete", label: "Delete face data", icon: Trash2 },
                ]}
                value=""
                onChange={(choice) => {
                  setPeopleAdminError("");
                  if (choice === "turn-off") setTurnOffOpen(true);
                  else if (choice === "delete") setDeleteOpen(true);
                }}
                renderTrigger={({ open, toggle, onKeyDown }) => (
                  <Button
                    type="button"
                    size="iconSm"
                    variant={open ? "primary" : "ghost"}
                    surface="primary"
                    className="shrink-0"
                    haptic={false}
                    aria-label="More options"
                    aria-haspopup="menu"
                    aria-expanded={open}
                    onClick={toggle}
                    onKeyDown={onKeyDown}
                  >
                    <MoreHorizontal size={16} aria-hidden="true" />
                  </Button>
                )}
              />
            )}
          </div>
        </div>
      ) : null}

      {detailChrome && !peopleView && !personEntry && (
        <div
          key={
            filters.place?.key
            || filters.monthDay
            || (albumView ? `${albumView.home_drive_id}:${albumView.id}` : "detail")
            || (duplicatesView ? "duplicates" : null)
            || viewLabel
            || filters.kind
            || rangeFromFilters?.label
            || (filters.personIds?.length ? filters.personIds.join(",") : "")
            || "filter"
          }
          data-slot="photos-detail-chrome"
          className="m-late mb-4 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-3 min-w-0">
            <Button
              variant="outline"
              surface="primary"
              size="sm"
              onClick={() => {
                // Album and People views push a history entry — pop it so Back
                // lands on the previous view through the same path browser
                // Back takes.
                if (window.history.state?.lunaPhotosDetail) {
                  window.history.back();
                  return;
                }
                pendingAlbumRef.current = null;
                pendingPersonRef.current = null;
                setAlbumView(null);
                setViewLabel(null);
                setDuplicatesView(false);
                setPeopleView(null);
                setPersonViewEntry(null);
                setFilters({ ...EMPTY_FILTERS, personIds: [] });
                replaceSearch("");
              }}
            >
              <ArrowLeft size={14} aria-hidden="true" /> Back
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
                className="m-late"
                onClick={() => {
                  setNewAlbumSeed(photos);
                  setNewAlbumName(detailAlbumName);
                  setNewAlbumOpen(true);
                }}
              >
                <FolderPlus size={ICON_SIZE.sm} aria-hidden="true" />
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
                <Crop size={ICON_SIZE.sm} aria-hidden="true" />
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
                <Share size={14} /> Share
              </Button>
            )}
          </div>
        </div>
      )}

      {peopleView === "people" && !personEntry && (
        <PeopleView
          people={peopleEntries}
          hiddenPeople={hiddenPeopleEntries}
          onOpenPerson={openPerson}
          onNameGroup={openNameGroup}
          onUnhide={(entry) => {
            setError(null);
            unhidePerson.mutate(entry);
          }}
        />
      )}

      {showPeopleRow && (
        <div className="mb-4">
          <PeopleRow
            people={peopleRowEntries}
            onOpenPerson={openPerson}
            onNameGroup={openNameGroup}
            onShowAll={() => setPeopleView("people")}
          />
        </div>
      )}

      {photoQuery.isLoading && photos.length === 0 && activeSegment === "library" && !peopleView && (
        <PhotosLoadingStatus
          label={search ? "Searching…" : personEntry ? "Loading photos…" : "Loading library…"}
          spinnerFirst={!!search}
        />
      )}

      {indexing && photos.length === 0 && !photoQuery.isLoading && activeSegment === "library" && !peopleView && (
        <Card className="mb-4" noHeightAnim={false}>
          <p className="font-mono text-sm">Looking through your drives</p>
          <p className="mt-2 text-sm">
            Luna is finding photos in the background. They&apos;ll show up here as they&apos;re found.
          </p>
          {indexingProgress && <p className="mt-2 text-sm font-mono">{indexingProgress}</p>}
        </Card>
      )}

      {showOnThisDayPeek && memoriesCount > 0 && (
        <div className="mb-4" data-slot="memories-pill">
          <div className="inline-flex items-center rounded-pill border-2 border-primary/20 surface-secondary m-state hover:border-accent">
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
                  srcSet={isLunadThumb(memoriesThumb) ? gridThumbSrcSet(memoriesThumb) : undefined}
                  sizes={isLunadThumb(memoriesThumb) ? "24px" : undefined}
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
              className="mr-1.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full m-state hover:bg-primary hover:text-secondary"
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
          description="Add pictures to a drive and Luna will show them here."
        />
      )}

      {albumOnlyLibraryEmpty && (
        <EmptyState
          icon={ImageIcon}
          title="Shared photos are in Albums"
          description="Someone shared albums with you. Open Albums to see them."
          action={
            <Button variant="primary" onClick={() => handleSegmentChange("albums")}>
              <Images size={ICON_SIZE.sm} aria-hidden="true" />
              Open albums
            </Button>
          }
        />
      )}

      {searchAndFiltersEmpty && (
        <EmptyState
          icon={ImageIcon}
          title={searchReading || indexing ? "Nothing matched yet" : "No matches"}
          description={`Nothing matched “${search}”${albumView ? " in this album" : ""} with these filters on. ${
            searchReading || indexing
              ? "Luna is still indexing photos for search, so matches may still appear."
              : "Try another word, or clear a filter chip."
          }`}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                variant="primary"
                onClick={() => {
                  clearAllFilters();
                }}
              >
                <X size={ICON_SIZE.sm} aria-hidden="true" />
                Clear filters
              </Button>
              <Button
                variant="outline"
                onClick={() => {
                  replaceSearch("");
                }}
              >
                <X size={ICON_SIZE.sm} aria-hidden="true" />
                Clear search
              </Button>
            </div>
          }
        />
      )}

      {searchEmpty && (
        <EmptyState
          icon={ImageIcon}
          title={searchReading || indexing ? "Nothing matched yet" : "No matches"}
          description={`Nothing matched “${search}”${albumView ? " in this album" : ""}. ${
            searchReading || indexing
              ? "Luna is still indexing photos for search, so matches may still appear."
              : "Try another word or clear the search."
          }`}
        />
      )}

      {photoQuery.isLoading && photos.length === 0 && activeSegment === "favorites" && (
        <PhotosLoadingStatus label={search ? "Searching…" : "Loading favorites…"} spinnerFirst={!!search} />
      )}

      {noFavorites && (
        <EmptyState
          icon={ImageIcon}
          title="No favorites yet"
          description="Open a photo and tap the heart to save it here."
        />
      )}

      {activeSegment === "albums" && !albumView && !viewLabel && !duplicatesView && filterActiveCount === 0 && (
        <AlbumsPanel
          albums={albums.data || []}
          loading={albums.isLoading}
          currentUser={user}
          onOpen={tryOpenAlbum}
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
            setAlbumView(null);
            replaceSearch("");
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
                personIds: [...(saved.filters?.personIds || [])],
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
              replaceSearch("Screenshot");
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
      )}

      {placesMapOverview && (
        <div className="flex min-h-0 flex-1 flex-col">
          {mapPage.mounted ? (
            <Suspense fallback={placesMapShell}>
              <PlacesMap
                places={places.data || NO_PLACES}
                loading={places.isLoading}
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
          ) : (
            placesMapShell
          )}
        </div>
      )}

      {albumEmpty && (
        <EmptyState
          icon={ImageIcon}
          title="This album is empty"
          description="Add photos from the library, or share the album so others can add photos."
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
                clearAllFilters();
              }}
            >
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Clear filters
            </Button>
          }
        />
      )}

      {showTimeline && photos.length > 0 && (
        <PhotoTimeline
          photos={photos}
          appended={photosAppended}
          hasMore={!!photoQuery.hasNextPage}
          loadingMore={photoQuery.isFetchingNextPage}
          onLoadMore={loadMore}
          onOpen={openPhoto}
          selectMode={selection.selectMode}
          selectedKeys={selection.selected}
          onToggle={selection.toggle}
          onLongPress={selection.toggle}
          onDayClick={searchRanked ? undefined : selectDayFilter}
          onSelectDay={selection.selectItems}
          onDeselectDay={selection.deselectItems}
          columns={/** @type {3|4|5|6} */ (columns)}
          groupedByMatch={searchRanked}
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
                  <ListChecks size={ICON_SIZE.sm} aria-hidden="true" />
                  Select group
                </Button>
              </div>
              <div className="grid grid-cols-3 gap-1 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
                {(group.items || []).map((photo) => (
                  <PhotoThumb
                    key={photoSelectionKey(photo)}
                    photo={photo}
                    selected={selection.selected.has(photoSelectionKey(photo))}
                    onOpen={openPhoto}
                    onToggle={selection.toggle}
                    onLongPress={selection.toggle}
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
        onSelectAll={selection.selectAllInView}
        favoriting={bulkFavorite.isPending || bulkUnfavorite.isPending}
        allFavorited={allSelectedFavorited}
        busy={
          downloadingSelected ||
          trashMany.isPending ||
          removeFromAlbum.isPending ||
          applyAlbumPick.isPending
        }
        onCancel={exitPhotoSelection}
        onFavorite={() => {
          const items = selection.getSelectedItems();
          if (!items.length) return;
          if (items.every((photo) => photo.favorited)) bulkUnfavorite.mutate(items);
          else bulkFavorite.mutate(items);
        }}
        onAddToAlbum={
          albumList.length > 0
            ? () => setAlbumPick(selection.getSelectedItems())
            : undefined
        }
        onNewAlbum={() => {
          setShareAfterCreate(false);
          setNewAlbumSeed(selection.getSelectedItems());
          setNewAlbumOpen(true);
        }}
        onRemoveFromAlbum={
          albumView
            ? () => removeFromAlbum.mutate(selection.getSelectedItems())
            : undefined
        }
        onShare={() => {
          const picked = selection.getSelectedItems();
          setShareAfterCreate(true);
          setNewAlbumSeed(picked);
          setNewAlbumName(
            selection.selectedCount === 1
              ? /** @type {PhotosPhoto|undefined} */ (picked[0])?.name?.replace(/\.[^.]+$/, "") || "Shared photos"
              : `Shared ${selection.selectedCount} photos`,
          );
          setNewAlbumOpen(true);
        }}
        onDownload={() => downloadSelected(selection.getSelectedItems())}
        onTrash={() => setTrashBulk(selection.getSelectedItems())}
      />

      {lightbox && (
        <Suspense fallback={lightboxFallback}>
          <PhotoLightbox
            photos={lightboxPhotos}
            photoKey={lightboxKey}
            originEl={lightbox.originEl || null}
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
              if (next) {
                startTransition(() => setLightbox((prev) => (
                  prev ? { ...prev, key: photoSelectionKey(next) } : { key: photoSelectionKey(next) }
                )));
              }
            }}
            onFavorite={(p) => favorite.mutateAsync(p)}
            canEdit
            onPhotoSaved={(saved) => {
              queryClient.invalidateQueries({ queryKey: ["photos"] });
              queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
              queryClient.invalidateQueries({ queryKey: ["photos-places"] });
              queryClient.invalidateQueries({ queryKey: ["photos-status"] });
              invalidateFilesFor([{ drive_id: saved.driveId }]);
            }}
            onShare={setSharePhoto}
            onAlbum={(p) => setAlbumPick([p])}
            onTrash={setTrashPhoto}
            onSetCover={albumView ? (p) => setAlbumCover.mutate(p) : undefined}
            slideshow={slideshow}
            onSlideshowChange={setSlideshow}
            onOpenPerson={openPersonFromFace}
            onPeopleChanged={() => invalidatePeopleQueries(queryClient)}
          />
        </Suspense>
      )}

      <NamePersonModal
        open={Boolean(nameTarget)}
        mode={nameMode}
        target={nameTarget}
        suggestions={nameMode === "name" ? nameSuggestions : NO_PEOPLE}
        busy={
          namePerson.isPending ||
          (mergePeople.isPending && mergePeople.variables?.from === "name")
        }
        error={nameError}
        onClose={() => {
          if (namePerson.isPending || mergePeople.isPending) return;
          setNameTarget(null);
          setNameError("");
        }}
        onSave={(name) => {
          if (!nameTarget) return;
          setNameError("");
          namePerson.mutate({ target: nameTarget, name, mode: nameMode });
        }}
        onMerge={(suggestion) => {
          if (!nameTarget) return;
          setNameError("");
          mergePeople.mutate({ source: nameTarget, target: suggestion, from: "name" });
        }}
        overlayClassName={ABOVE_LIGHTBOX_OVERLAY_CLASS}
      />

      <MergePeopleModal
        open={Boolean(mergePerson)}
        person={mergePerson}
        candidates={namedPeopleCandidates}
        busy={mergePeople.isPending && mergePeople.variables?.from === "merge"}
        error={mergeError}
        onClose={() => {
          if (mergePeople.isPending) return;
          setMergePerson(null);
          setMergeError("");
        }}
        onMerge={(candidate) => {
          if (!mergePerson) return;
          setMergeError("");
          mergePeople.mutate({ source: mergePerson, target: candidate, from: "merge" });
        }}
        overlayClassName={ABOVE_LIGHTBOX_OVERLAY_CLASS}
      />

      <PersonFacesModal
        open={Boolean(facesTarget)}
        person={facesTarget}
        faces={personFaces}
        busy={splitFaces.isPending}
        error={facesError || personFacesError}
        onClose={() => {
          if (splitFaces.isPending) return;
          setFacesTarget(null);
          setFacesError("");
        }}
        onRemove={(faceIds) => {
          if (!facesTarget) return;
          setFacesError("");
          splitFaces.mutate({ target: facesTarget, faces: faceIds });
        }}
        overlayClassName={ABOVE_LIGHTBOX_OVERLAY_CLASS}
      />

      <TurnOffPeopleDialog
        open={turnOffOpen}
        busy={turnOffPeople.isPending}
        error={peopleAdminError}
        onClose={() => {
          if (turnOffPeople.isPending) return;
          setTurnOffOpen(false);
          setPeopleAdminError("");
        }}
        onConfirm={() => turnOffPeople.mutate()}
      />
      <DeleteFaceDataDialog
        open={deleteOpen}
        busy={deletePeopleData.isPending}
        error={peopleAdminError}
        pendingDrives={peoplePendingDrives}
        onClose={() => {
          if (deletePeopleData.isPending) return;
          setDeleteOpen(false);
          setPeopleAdminError("");
        }}
        onConfirm={() => deletePeopleData.mutate()}
      />

      {sharePhotoMounted && (
        <Suspense fallback={aboveLightboxSheetFallback}>
          <ShareSheet
            open={!!sharePhoto}
            subject={
              sharePhoto
                ? { kind: "path", driveId: sharePhoto.drive_id, path: sharePhoto.path }
                : null
            }
            onClose={() => setSharePhoto(null)}
            overlayClassName={ABOVE_LIGHTBOX_OVERLAY_CLASS}
          />
        </Suspense>
      )}

      <ConfirmModal
        open={!!trashPhoto}
        onClose={() => {
          setTrashPhoto(null);
          setError(null);
        }}
        onConfirm={() => trashPhoto && trash.mutate(trashPhoto)}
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
          setTrashBulk(null);
          setError(null);
        }}
        onConfirm={() => trashBulk && trashMany.mutate(trashBulk)}
        title="Move selected to trash?"
        message={`Luna will move ${trashBulk?.length || 0} items to Trash. You can restore them from Files later.`}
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
        <ModalCard
          title="New album"
          overlayClassName={ABOVE_LIGHTBOX_OVERLAY_CLASS}
          onClose={() => {
            setNewAlbumOpen(false);
            setNewAlbumSeed(null);
            setShareAfterCreate(false);
            setAlbumError(null);
            setError(null);
          }}
        >
          {({ close }) => (
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                const name = newAlbumName.trim();
                if (!name) {
                  setAlbumError("Give the album a name.");
                  return;
                }
                setAlbumError(null);
                createAlbum.mutate({
                  name,
                  items: newAlbumSeed || undefined,
                });
              }}
            >
              <ShakeTarget shake={albumError}>
                <FieldLabel htmlFor={newAlbumNameId} surface="secondary">
                  Album name
                </FieldLabel>
                <input
                  id={newAlbumNameId}
                  value={newAlbumName}
                  onChange={(e) => {
                    setNewAlbumName(e.target.value);
                    setAlbumError(null);
                  }}
                  placeholder="e.g. Family Trip to Beijing"
                  className="w-full rounded-large-element surface-primary border-2 border-secondary/30 px-5 py-2 focus:border-accent focus:outline-none"
                  autoFocus
                  required
                />
              </ShakeTarget>
              {newAlbumSeed?.length ? (
                <p className="text-sm">
                  Adds {newAlbumSeed.length} selected {newAlbumSeed.length === 1 ? "photo" : "photos"}.
                </p>
              ) : null}
              <ModalErrorNotice error={albumError} />
              <div className="flex gap-2">
                <Button type="submit" loading={createAlbum.isPending}>
                  <Plus size={ICON_SIZE.sm} aria-hidden="true" />
                  Create
                </Button>
                <Button type="button" variant="outline" onClick={close}>
                  <X size={ICON_SIZE.sm} aria-hidden="true" />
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
              <FieldLabel htmlFor={renameAlbumNameId} surface="secondary">
                Album name
              </FieldLabel>
              <input
                id={renameAlbumNameId}
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                placeholder="e.g. Summer 2026"
                className="w-full rounded-large-element surface-primary border-2 border-secondary/30 px-5 py-2 focus:border-accent focus:outline-none"
                required
                autoFocus
              />
              <ModalErrorNotice error={error} />
              <div className="flex gap-2">
                <Button type="submit" loading={renameAlbumMut.isPending}>
                  <Save size={ICON_SIZE.sm} aria-hidden="true" />
                  Save
                </Button>
                <Button type="button" variant="outline" onClick={close}>
                  <X size={ICON_SIZE.sm} aria-hidden="true" />
                  Cancel
                </Button>
              </div>
            </form>
          )}
        </ModalCard>
      )}

      <AddToAlbumModal
        open={!!albumPick}
        albums={albums.data || NO_ALBUMS}
        photos={/** @type {Array<{ drive_id: string, path: string }>} */ (albumPick || NO_PHOTOS)}
        albumsLoading={!!albumPick && (albums.isLoading || albums.isPending || (albums.isFetching && !albums.data))}
        applying={applyAlbumPick.isPending}
        error={albumPick ? error : null}
        overlayClassName={ABOVE_LIGHTBOX_OVERLAY_CLASS}
        onClose={handleAlbumPickClose}
        onCreateAlbum={handleAlbumPickCreate}
        onApply={handleAlbumPickApply}
      />

      {shareAlbumMounted && (
        <Suspense fallback={aboveLightboxSheetFallback}>
          <ShareSheet
            open={!!shareAlbum}
            subject={
              shareAlbum
                ? { kind: "album", driveId: shareAlbum.home_drive_id, albumId: shareAlbum.id }
                : null
            }
            overlayClassName={ABOVE_LIGHTBOX_OVERLAY_CLASS}
            onClose={() => setShareAlbum(null)}
          />
        </Suspense>
      )}

      <DayJumpModal
        open={jumpOpen}
        onClose={() => setJumpOpen(false)}
        onJump={(ymd) => {
          cancelJumpScroll();
          jumpPagesRef.current = 0;
          const bounds = dayBoundsLocal(ymd);
          // Jumping scrolls the timeline — leave single-day/duplicates/month-day
          // and person views first so there is a timeline position to land on.
          pendingPersonRef.current = null;
          setPeopleView(null);
          setPersonViewEntry(null);
          setFilters((prev) => {
            const next = {
              ...prev,
              ...(prev.monthDay || (prev.dateFrom && prev.dateFrom === prev.dateTo)
                ? { monthDay: "", dateFrom: "", dateTo: "" }
                : {}),
              personIds: [],
            };
            return next;
          });
          setDuplicatesView(false);
          if (!showTimeline) handleSegmentChange("library");
          setJumpTarget({ ymd, label: bounds?.label || ymd });
        }}
      />

      {jumpTarget && photoQuery.isFetchingNextPage && (
        <div
          role="status"
          className="fixed bottom-[max(1.5rem,var(--page-bottom-clearance,0px))] left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-pill surface-secondary px-4 py-2 font-mono text-xs ring-2 ring-accent"
        >
          <Spinner size="sm" decorative className="text-primary" />
          <span>Jumping to {jumpTarget.label}…</span>
        </div>
      )}

      {filterSheetMounted && (
        <Suspense fallback={sheetFallback}>
          <PhotosFilterSheet
            open={filtersOpen}
            value={filters}
            placesUrl={placesUrl}
            focusSection={filterFocus}
            onClose={handleCloseFilters}
            onOpenDates={handleFiltersToDates}
            onApply={handleApplyFilters}
          />
        </Suspense>
      )}

      </div>
    </Page>
  );
}

function PhotosLoadingStatus({ label, spinnerFirst = false }) {
  return (
    <div
      className="flex items-center justify-center gap-3 py-20 text-secondary"
      role="status"
      aria-live="polite"
    >
      {spinnerFirst && <Spinner size="lg" decorative className="text-secondary" />}
      <p className="text-sm font-mono">{label}</p>
      {!spinnerFirst && <Spinner size="lg" decorative className="text-secondary" />}
    </div>
  );
}

PhotosLoadingStatus.propTypes = {
  label: PropTypes.string.isRequired,
  spinnerFirst: PropTypes.bool,
};

function AlbumsPanel({
  albums,
  loading,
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
      list.sort((a, b) => ALBUM_NAME_COLLATOR.compare(String(a.name || ""), String(b.name || "")));
    } else if (sort === "most") {
      list.sort((a, b) => (b.item_count || 0) - (a.item_count || 0));
    } else {
      list.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    }
    return list;
  }, [albums, sort]);

  const albumGridRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  useFlipList(albumGridRef, `${sort}:${sorted.map((a) => `${a.home_drive_id}-${a.id}`).join("|")}`);

  if (loading) {
    return <PhotosLoadingStatus label="Loading albums…" />;
  }
  // Read per render — cheap localStorage hit, and picks up filters saved from
  // the filter sheet without a remount.
  const savedFilters = readSavedFilters();
  return (
    <div className="space-y-4">
      <div
        className="flex flex-wrap items-center gap-x-3 gap-y-2"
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
              <Plus size={ICON_SIZE.sm} aria-hidden="true" />
              New album
            </Button>
          }
        />
      ) : (
        <div ref={albumGridRef} className="m-late grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4">
          {sorted.map((album) => {
            const manage = canManageAlbum(album, currentUser);
            return (
            <div
              key={`${album.home_drive_id}-${album.id}`}
              data-flip-key={`${album.home_drive_id}-${album.id}`}
              className={`rounded-large-element surface-secondary overflow-hidden`}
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
                      {album.item_count} {album.item_count === 1 ? "item" : "items"}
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
                    <Share size={14} /> Share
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

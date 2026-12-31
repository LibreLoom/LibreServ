/* eslint-disable react-refresh/only-export-components -- filter sheet exports helpers used by PhotosPage */
import { lazy, memo, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { CalendarDays, CalendarOff, CalendarRange, Check, Save, Trash2, X } from "lucide-react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import ModalCard, { EXIT_ANIMATION_MS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import { InfoHint, TermHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { getJson } from "../../lib/api";
import { photosPlacesQuery } from "../../lib/photosPlaces.js";
import { GeozoneMapPlaceholder } from "./GeozoneMapFrame.jsx";
import FaceCrop from "./FaceCrop.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const GeozoneMap = lazy(() => import("./GeozoneMap.jsx"));
const EMPTY_LIST = [];

function FilterPlacesMap({ url, open, value, onChange }) {
  const { data } = useQuery({
    ...photosPlacesQuery(url),
    enabled: open,
    placeholderData: keepPreviousData,
  });
  return (
    <Suspense fallback={<GeozoneMapPlaceholder value={value} onChange={onChange} />}>
      <GeozoneMap places={data || EMPTY_LIST} value={value} onChange={onChange} />
    </Suspense>
  );
}

export const SAVED_FILTERS_KEY = "luna.photos.savedFilters";

/** @typedef {{
 *   dateFrom?: string,
 *   dateTo?: string,
 *   undated?: boolean,
 *   monthDay?: ""|"today"|string,
 *   placeBbox?: [number, number, number, number]|null,
 *   place?: {key?: string, label?: string, place_bbox?: number[]|null}|null,
 *   cameraMake?: string,
 *   cameraModel?: string,
 *   lens?: string,
 *   isoMin?: string,
 *   isoMax?: string,
 *   focalMin?: string,
 *   focalMax?: string,
 *   flash?: ""|"on"|"off"|"any",
 *   kind?: ""|"image"|"video",
 *   orientation?: ""|"landscape"|"portrait"|"square",
 *   formats?: string[],
 *   hasGps?: ""|"yes"|"no"|"any",
 *   albumMembership?: ""|"any"|"none",
 *   minMegapixels?: string,
 *   minDuration?: string,
 *   maxDuration?: string,
 *   hourFrom?: string,
 *   hourTo?: string,
 *   timePreset?: ""|"morning"|"afternoon"|"evening"|"night",
 *   personIds?: string[],
 * }} PhotosFilters */

/**
 * A place marker as `/api/v1/photos/places` returns it (`PlaceMarker` in
 * `crates/lunad/src/photos/mod.rs`).
 *
 * @typedef {{ key: string, id?: string, label: string, lat: number, lon: number, cover_thumb?: string }} PhotosPlace
 */

/**
 * `/api/v1/photos/filter-facets` (`FilterFacets` in
 * `crates/lunad/src/photos/mod.rs`). The older `lens`/`extensions`/`iso`/
 * `focal`/`flash` spellings are still read below as fallbacks.
 *
 * @typedef {{
 *   cameras?: Array<{ make: string, model: string, count: number }>,
 *   lenses?: Array<{ lens: string, count: number }|string>,
 *   lens?: Array<{ name?: string, label?: string }|string>,
 *   formats?: Array<{ ext: string, count: number }|string>,
 *   extensions?: Array<{ name?: string, ext?: string }|string>,
 *   iso_range?: { min: number, max: number },
 *   focal_range?: { min: number, max: number },
 *   iso?: boolean,
 *   focal?: boolean,
 *   flash?: boolean,
 *   people?: Array<{
 *     id: string,
 *     name?: string|null,
 *     count?: number,
 *     cover?: import("./FaceCrop.jsx").FaceCover|null,
 *   }>,
 * }} PhotosFacets
 */

export const EMPTY_FILTERS = /** @type {PhotosFilters} */ ({
  dateFrom: "",
  dateTo: "",
  undated: false,
  monthDay: "",
  placeBbox: null,
  place: null,
  cameraMake: "",
  cameraModel: "",
  lens: "",
  isoMin: "",
  isoMax: "",
  focalMin: "",
  focalMax: "",
  flash: "",
  kind: "",
  orientation: "",
  formats: [],
  hasGps: "",
  albumMembership: "",
  minMegapixels: "",
  minDuration: "",
  maxDuration: "",
  hourFrom: "",
  hourTo: "",
  timePreset: "",
  personIds: [],
});

/**
 * Count how many filter dimensions are active (for toolbar badge / chips).
 * @param {PhotosFilters|null|undefined} filters
 */
export function countActiveFilters(filters) {
  if (!filters) return 0;
  let n = 0;
  if (filters.undated) n += 1;
  else if (filters.dateFrom || filters.dateTo) n += 1;
  if (filters.monthDay) n += 1;
  if (filters.placeBbox?.length === 4) n += 1;
  if (filters.place) n += 1;
  if (filters.cameraMake || filters.cameraModel) n += 1;
  if (filters.lens) n += 1;
  if (filters.isoMin || filters.isoMax) n += 1;
  if (filters.focalMin || filters.focalMax) n += 1;
  if (filters.flash && filters.flash !== "any") n += 1;
  if (filters.kind) n += 1;
  if (filters.orientation) n += 1;
  if (filters.formats?.length) n += 1;
  if (filters.hasGps && filters.hasGps !== "any") n += 1;
  if (filters.albumMembership === "any" || filters.albumMembership === "none") n += 1;
  if (filters.minMegapixels) n += 1;
  if (filters.minDuration || filters.maxDuration) n += 1;
  if (
    filters.timePreset ||
    (filters.hourFrom !== "" && filters.hourFrom != null) ||
    (filters.hourTo !== "" && filters.hourTo != null)
  ) {
    n += 1;
  }
  if (filters.personIds?.length) n += 1;
  return n;
}

/**
 * Display label for the `monthDay` filter: "today" is the dynamic
 * On-this-day value; an explicit MM-DD reads as a yearly date.
 * @param {string} [value]
 */
export function monthDayLabel(value) {
  if (!value) return "";
  if (value === "today") return "On this day";
  const [m, d] = value.split("-").map(Number);
  if (!m || !d || m > 12 || d > 31) return "On this day";
  return `Every ${new Date(2000, m - 1, d).toLocaleDateString(undefined, { month: "long", day: "numeric" })}`;
}

/** @param {string[]} names */
function joinPeopleNames(names) {
  if (names.length <= 1) return names.join("");
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * @param {PhotosFilters} filters
 * @param {Record<string, string>|null} [peopleNames]
 * @returns {Array<{ id: string, label: string }>}
 */
export function filterChipList(filters, peopleNames = null) {
  /** @type {Array<{ id: string, label: string }>} */
  const chips = [];
  if (!filters) return chips;
  if (filters.undated) {
    chips.push({ id: "dates", label: "Undated" });
  } else if (filters.dateFrom || filters.dateTo) {
    const a = filters.dateFrom || "…";
    const b = filters.dateTo || "…";
    chips.push({ id: "dates", label: a === b ? a : `${a} to ${b}` });
  }
  if (filters.monthDay) {
    chips.push({ id: "monthDay", label: monthDayLabel(filters.monthDay) });
  }
  if (filters.personIds?.length) {
    const names = filters.personIds
      .map((id) => (peopleNames && typeof peopleNames === "object" ? peopleNames[id] : ""))
      .filter(Boolean);
    const label =
      names.length === filters.personIds.length && names.length > 0
        ? `People: ${joinPeopleNames(names)}`
        : "People";
    chips.push({ id: "people", label });
  }
  if (filters.placeBbox?.length === 4) {
    chips.push({ id: "placeBbox", label: "Map area" });
  }
  if (filters.place) {
    chips.push({ id: "place", label: filters.place.label || "Place" });
  }
  if (filters.cameraMake || filters.cameraModel) {
    chips.push({
      id: "camera",
      label: [filters.cameraMake, filters.cameraModel].filter(Boolean).join(" "),
    });
  }
  if (filters.lens) chips.push({ id: "lens", label: `Lens: ${filters.lens}` });
  if (filters.isoMin || filters.isoMax) {
    chips.push({
      id: "iso",
      label: `ISO ${filters.isoMin || "…"}–${filters.isoMax || "…"}`,
    });
  }
  if (filters.focalMin || filters.focalMax) {
    chips.push({
      id: "focal",
      label: `${filters.focalMin || "…"}–${filters.focalMax || "…"} mm`,
    });
  }
  if (filters.flash && filters.flash !== "any") {
    chips.push({ id: "flash", label: filters.flash === "on" ? "Flash on" : "Flash off" });
  }
  if (filters.kind === "image") chips.push({ id: "kind", label: "Photos" });
  if (filters.kind === "video") chips.push({ id: "kind", label: "Videos" });
  if (filters.orientation) {
    chips.push({
      id: "orientation",
      label: filters.orientation[0].toUpperCase() + filters.orientation.slice(1),
    });
  }
  if (filters.formats?.length) {
    chips.push({ id: "formats", label: filters.formats.join(", ").toUpperCase() });
  }
  if (filters.hasGps === "yes") chips.push({ id: "hasGps", label: "Has location" });
  if (filters.hasGps === "no") chips.push({ id: "hasGps", label: "No location" });
  if (filters.albumMembership === "any") {
    chips.push({ id: "albumMembership", label: "In an album" });
  }
  if (filters.albumMembership === "none") {
    chips.push({ id: "albumMembership", label: "Not in an album" });
  }
  if (filters.minMegapixels) {
    chips.push({ id: "minMegapixels", label: `≥ ${filters.minMegapixels} MP` });
  }
  if (filters.minDuration || filters.maxDuration) {
    chips.push({
      id: "duration",
      label: `Video ${filters.minDuration || "0"}–${filters.maxDuration || "∞"} s`,
    });
  }
  if (filters.timePreset) {
    const labels = {
      morning: "Morning",
      afternoon: "Afternoon",
      evening: "Evening",
      night: "Night",
    };
    chips.push({ id: "timeOfDay", label: labels[filters.timePreset] || "Time of day" });
  } else if (filters.hourFrom !== "" || filters.hourTo !== "") {
    chips.push({
      id: "timeOfDay",
      label: `${filters.hourFrom || "0"}–${filters.hourTo || "24"}h`,
    });
  }
  return chips;
}

/**
 * @param {PhotosFilters} filters
 * @param {string} chipId
 */
export function clearFilterChip(filters, chipId) {
  const next = {
    ...filters,
    formats: [...(filters.formats || [])],
    personIds: [...(filters.personIds || [])],
  };
  switch (chipId) {
    case "people":
      next.personIds = [];
      break;
    case "dates":
      next.dateFrom = "";
      next.dateTo = "";
      next.undated = false;
      break;
    case "monthDay":
      next.monthDay = "";
      break;
    case "placeBbox":
      next.placeBbox = null;
      break;
    case "place":
      next.place = null;
      break;
    case "camera":
      next.cameraMake = "";
      next.cameraModel = "";
      break;
    case "lens":
      next.lens = "";
      break;
    case "iso":
      next.isoMin = "";
      next.isoMax = "";
      break;
    case "focal":
      next.focalMin = "";
      next.focalMax = "";
      break;
    case "flash":
      next.flash = "";
      break;
    case "kind":
      next.kind = "";
      break;
    case "orientation":
      next.orientation = "";
      break;
    case "formats":
      next.formats = [];
      break;
    case "hasGps":
      next.hasGps = "";
      break;
    case "albumMembership":
      next.albumMembership = "";
      break;
    case "minMegapixels":
      next.minMegapixels = "";
      break;
    case "duration":
      next.minDuration = "";
      next.maxDuration = "";
      break;
    case "timeOfDay":
      next.timePreset = "";
      next.hourFrom = "";
      next.hourTo = "";
      break;
    default:
      break;
  }
  return next;
}

export function readSavedFilters() {
  try {
    const raw = localStorage.getItem(SAVED_FILTERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeSavedFilters(list) {
  try {
    localStorage.setItem(SAVED_FILTERS_KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}

const TIME_PRESETS = {
  morning: { from: "5", to: "11", label: "Morning (5–11)" },
  afternoon: { from: "11", to: "17", label: "Afternoon" },
  evening: { from: "17", to: "21", label: "Evening" },
  night: { from: "21", to: "5", label: "Night" },
};

/** @returns {{ from: string, to: string }} */
export function datePresetRange(preset) {
  const now = new Date();
  const ymd = (d) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  if (preset === "last7") {
    const from = new Date(now.getTime() - 6 * 86400 * 1000);
    return { from: ymd(from), to: ymd(now) };
  }
  if (preset === "thisMonth") {
    const from = new Date(now.getFullYear(), now.getMonth(), 1);
    return { from: ymd(from), to: ymd(now) };
  }
  if (preset === "thisYear") {
    const from = new Date(now.getFullYear(), 0, 1);
    return { from: ymd(from), to: ymd(now) };
  }
  return { from: "", to: "" };
}

const inputClass =
  "w-full rounded-large-element surface-primary border-2 border-secondary/30 px-5 py-2 text-sm font-mono focus:border-accent focus:outline-none no-focus-outline";

const sectionClass = "space-y-3 rounded-large-element surface-primary p-4";

/**
 * @param {{
 *   open: boolean,
 *   value: PhotosFilters,
 *   onClose: () => void,
 *   onApply: (filters: PhotosFilters) => void,
 *   onOpenDates?: () => void,
 *   places?: PhotosPlace[],
 *   placesUrl?: string,
 *   focusSection?: ""|"when"|"where"|"camera"|"look"|string,
 * }} props
 */
function PhotosFilterSheet({
  open,
  value,
  onClose,
  onApply,
  onOpenDates,
  places = EMPTY_LIST,
  placesUrl,
  focusSection = "",
}) {
  const [draft, setDraft] = useState(() => ({ ...EMPTY_FILTERS, ...value }));
  const filterId = useId();
  const camerasQuery = useQuery({
    queryKey: ["photos-cameras"],
    queryFn: ({ signal }) => getJson("/api/v1/photos/cameras", { signal }),
    enabled: open,
    retry: false,
    staleTime: 30_000,
  });
  const facetsQuery = useQuery({
    queryKey: ["photos-filter-facets"],
    queryFn: ({ signal }) => getJson("/api/v1/photos/filter-facets", { signal }),
    enabled: open,
    retry: false,
    staleTime: 30_000,
  });
  const cameras = Array.isArray(camerasQuery.data?.cameras) ? camerasQuery.data.cameras : EMPTY_LIST;
  const facets = /** @type {PhotosFacets|null} */ (facetsQuery.data && typeof facetsQuery.data === "object" ? facetsQuery.data : null);
  const [saved, setSaved] = useState(readSavedFilters);
  const saveNameRef = useRef(/** @type {HTMLInputElement|null} */ (null));
  const [justCleared, setJustCleared] = useState(false);
  const clearedTimer = useRef(0);
  // Keep the dialog mounted through its exit, but unmount it while closed so
  // a closed sheet builds no tree when the page re-renders.
  const [rendered, setRendered] = useState(open);
  if (open && !rendered) setRendered(true);
  useEffect(() => {
    if (open || !rendered) return undefined;
    const timer = window.setTimeout(
      () => setRendered(false),
      motionIsInstant() ? 0 : EXIT_ANIMATION_MS,
    );
    return () => window.clearTimeout(timer);
  }, [open, rendered]);
  const [mapNear, setMapNear] = useState(false);
  const [previousOpen, setPreviousOpen] = useState(open);
  if (open !== previousOpen) {
    setPreviousOpen(open);
    if (open) setMapNear(false);
  }
  const showMap = !placesUrl || mapNear || focusSection === "where" || typeof IntersectionObserver === "undefined";

  const observeMap = useCallback((/** @type {HTMLDivElement|null} */ target) => {
    if (!open || showMap || !target) return undefined;
    let timer = 0;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      // Not on the entrance: mounting the map (Leaflet's init) was a ~50ms
      // task, and it landed on the dialog's first frames. A quarter of a
      // second later the sheet has settled and the map is below the fold.
      timer = window.setTimeout(() => setMapNear(true), 250);
    }, { rootMargin: "120px" });
    observer.observe(target);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [open, showMap]);

  useEffect(() => () => window.clearTimeout(clearedTimer.current), []);

  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync draft from applied filters when sheet opens
    setDraft({
      ...EMPTY_FILTERS,
      ...value,
      formats: [...(value?.formats || [])],
      personIds: [...(value?.personIds || [])],
      placeBbox: value?.placeBbox ? [...value.placeBbox] : null,
      place: value?.place
        ? {
            ...value.place,
            place_bbox: value.place.place_bbox ? [...value.place.place_bbox] : null,
          }
        : null,
      undated: !!value?.undated,
      albumMembership: value?.albumMembership || "",
    });
    setSaved(readSavedFilters());
  }, [open, value]);

  useEffect(() => {
    if (!open || !focusSection) return undefined;
    const id = `filter-${focusSection}`;
    const t = window.setTimeout(() => {
      document.getElementById(id)?.scrollIntoView({ behavior: motionIsInstant() ? "auto" : "smooth", block: "start" });
    }, 80);
    return () => clearTimeout(t);
  }, [open, focusSection]);

  const cameraOptions = useMemo(() => {
    const opts = [{ value: "", label: "Any camera" }];
    for (const cam of cameras) {
      const make = cam.make || "";
      const model = cam.model || "";
      const valueKey = `${make}\0${model}`;
      const label = [make, model].filter(Boolean).join(" ") || "Unknown";
      opts.push({
        value: valueKey,
        label: cam.count ? `${label} (${cam.count})` : label,
      });
    }
    return opts;
  }, [cameras]);

  const cameraValue =
    draft.cameraMake || draft.cameraModel
      ? `${draft.cameraMake || ""}\0${draft.cameraModel || ""}`
      : "";

  const lensOptions = useMemo(() => {
    const list = facets?.lenses || facets?.lens || [];
    if (!Array.isArray(list) || !list.length) return null;
    return [
      { value: "", label: "Any lens" },
      ...list.map((l) => {
        const name = typeof l === "string" ? l : l.name || l.label || "";
        return { value: name, label: name };
      }),
    ];
  }, [facets]);

  const formatOptions = useMemo(() => {
    const list = facets?.formats || facets?.extensions || [];
    if (Array.isArray(list) && list.length) {
      return list.map((f) => (typeof f === "string" ? f : f.name || f.ext || "")).filter(Boolean);
    }
    return ["jpg", "heic", "png", "mp4", "mov"];
  }, [facets]);

  const showLensExposure = !!(lensOptions || facets?.iso || facets?.focal || facets?.flash);

  function patch(partial) {
    setDraft((prev) => ({ ...prev, ...partial }));
  }

  function changeArea(bbox) {
    patch(bbox ? { placeBbox: bbox, place: null } : { placeBbox: null });
  }

  function applyTimePreset(key) {
    if (!key) {
      patch({ timePreset: "", hourFrom: "", hourTo: "" });
      return;
    }
    const preset = TIME_PRESETS[key];
    if (!preset) return;
    patch({ timePreset: key, hourFrom: preset.from, hourTo: preset.to });
  }

  function clearAll() {
    setDraft({ ...EMPTY_FILTERS, formats: [], personIds: [] });
    setJustCleared(true);
    window.clearTimeout(clearedTimer.current);
    clearedTimer.current = window.setTimeout(() => setJustCleared(false), 1500);
  }

  function saveCurrent() {
    const name = (saveNameRef.current?.value || "").trim();
    if (!name) return;
    const next = [
      {
        id: `${Date.now()}`,
        name,
        filters: {
          ...draft,
          formats: [...(draft.formats || [])],
          personIds: [...(draft.personIds || [])],
        },
      },
      ...saved.filter((s) => s.name !== name),
    ].slice(0, 20);
    writeSavedFilters(next);
    setSaved(next);
    if (saveNameRef.current) saveNameRef.current.value = "";
  }

  function toggleFormat(fmt) {
    const cur = new Set(draft.formats || []);
    if (cur.has(fmt)) cur.delete(fmt);
    else cur.add(fmt);
    patch({ formats: [...cur] });
  }

  function togglePerson(id) {
    const cur = draft.personIds || [];
    patch({
      personIds: cur.includes(id) ? cur.filter((personId) => personId !== id) : [...cur, id],
    });
  }

  const peopleFacets = Array.isArray(facets?.people)
    ? facets.people.filter((person) => person && person.id)
    : EMPTY_LIST;
  const selectedPeople = draft.personIds || EMPTY_LIST;

  if (!rendered) return null;

  return (
    <ModalCard
      open={open}
      title="Filters"
      size="lg"
      onClose={onClose}
      footer={({ close }) => (
        <div className="flex flex-wrap gap-2 justify-end">
          <Button type="button" variant="outline" onClick={clearAll} aria-live="polite">
            {justCleared ? <Check className="w-4 h-4" aria-label="Filters cleared" /> : "Clear all"}
          </Button>
          <Button
            type="button"
            onClick={() => {
              onApply(draft);
              close();
            }}
          >
            <Check size={ICON_SIZE.sm} aria-hidden="true" />
            Apply
          </Button>
        </div>
      )}
    >
      <div className="space-y-4" data-slot="photos-filter-sheet">
        <section className={sectionClass} aria-labelledby="filter-when-heading" id="filter-when">
          <h3 id="filter-when-heading" className="font-mono text-sm">When</h3>
          <p className="text-sm">Show photos taken between these dates.</p>
          <div className="flex flex-wrap gap-2">
            {[
              { id: "last7", label: "Last 7 days" },
              { id: "thisMonth", label: "This month" },
              { id: "thisYear", label: "This year" },
            ].map((preset) => (
              <Button
                key={preset.id}
                type="button"
                size="sm"
                variant="outline"
                surface="primary"
                onClick={() => {
                  const range = datePresetRange(preset.id);
                  patch({ dateFrom: range.from, dateTo: range.to, undated: false });
                }}
              >
                <CalendarDays size={ICON_SIZE.sm} aria-hidden="true" />
                {preset.label}
              </Button>
            ))}
            <Button
              type="button"
              size="sm"
              variant={draft.undated ? "secondary" : "outline"}
              aria-pressed={Boolean(draft.undated)}
              surface="primary"
              onClick={() =>
                patch({
                  undated: !draft.undated,
                  dateFrom: "",
                  dateTo: "",
                })
              }
            >
              <CalendarOff size={ICON_SIZE.sm} aria-hidden="true" />
              Undated
            </Button>
            <Button
              type="button"
              size="sm"
              variant={draft.monthDay ? "secondary" : "outline"}
              aria-pressed={Boolean(draft.monthDay)}
              surface="primary"
              onClick={() => patch({ monthDay: draft.monthDay ? "" : "today" })}
            >
              <CalendarDays size={ICON_SIZE.sm} aria-hidden="true" />
              On this day
            </Button>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex-1 min-w-[8rem]">
              <FieldLabel htmlFor={`${filterId}-date-from`} surface="primary">
                From
              </FieldLabel>
              <input
                id={`${filterId}-date-from`}
                type="date"
                value={draft.dateFrom || ""}
                disabled={!!draft.undated}
                onChange={(e) => patch({ dateFrom: e.target.value, undated: false })}
                className={inputClass}
                aria-label="From date"
              />
            </div>
            <div className="flex-1 min-w-[8rem]">
              <FieldLabel htmlFor={`${filterId}-date-to`} surface="primary">
                To
              </FieldLabel>
              <input
                id={`${filterId}-date-to`}
                type="date"
                value={draft.dateTo || ""}
                disabled={!!draft.undated}
                onChange={(e) => patch({ dateTo: e.target.value, undated: false })}
                className={inputClass}
                aria-label="To date"
              />
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              surface="primary"
              onClick={() => patch({ dateFrom: "", dateTo: "", undated: false })}
            >
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Clear dates
            </Button>
            {onOpenDates && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                surface="primary"
                onClick={() => {
                  onOpenDates();
                  onClose();
                }}
              >
                <CalendarRange size={ICON_SIZE.sm} aria-hidden="true" />
                Jump to a day…
              </Button>
            )}
          </div>
        </section>

        {peopleFacets.length > 0 && (
          <section className={sectionClass} aria-labelledby="filter-people-heading" id="filter-people">
            <div className="flex items-start justify-between gap-2">
              <h3 id="filter-people-heading" className="font-mono text-sm">People</h3>
              {selectedPeople.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  surface="primary"
                  onClick={() => patch({ personIds: [] })}
                >
                  <X size={ICON_SIZE.sm} aria-hidden="true" />
                  Clear
                </Button>
              )}
            </div>
            <p className="text-sm">Luna shows photos that include everyone you pick.</p>
            <div className="max-h-48 overflow-y-auto pr-1">
              <div className="flex flex-wrap gap-2">
                {peopleFacets.map((person) => {
                  const active = selectedPeople.includes(person.id);
                  return (
                    <Button
                      key={person.id}
                      type="button"
                      size="sm"
                      variant={active ? "secondary" : "outline"}
                      aria-pressed={Boolean(active)}
                      surface="primary"
                      onClick={() => togglePerson(person.id)}
                    >
                      <FaceCrop cover={person.cover} size={24} />
                      <span className="max-w-[10rem] truncate">{person.name || "Unnamed person"}</span>
                      <span className="shrink-0 text-xs">{Number(person.count) || 0}</span>
                    </Button>
                  );
                })}
              </div>
            </div>
          </section>
        )}

        <section className={sectionClass} aria-labelledby="filter-where-heading" id="filter-where">
          <h3 id="filter-where-heading" className="font-mono text-sm flex items-center gap-2">
            Where
            <InfoHint
              label="Location filter help"
              surface="primary"
              content={
                <>
                  Draw an area on the map. Luna shows only photos with a{" "}
                  <TermHint content="Location tags some phones and cameras store with a photo.">
                    GPS
                  </TermHint>{" "}
                  location inside the area.
                </>
              }
            />
          </h3>
          <div ref={observeMap}>
            {showMap ? (
              placesUrl ? (
                <FilterPlacesMap url={placesUrl} open={open} value={draft.placeBbox || null} onChange={changeArea} />
              ) : (
                <Suspense fallback={<GeozoneMapPlaceholder value={draft.placeBbox || null} onChange={changeArea} />}>
                  <GeozoneMap places={places} value={draft.placeBbox || null} onChange={changeArea} />
                </Suspense>
              )
            ) : (
              <GeozoneMapPlaceholder value={draft.placeBbox || null} onChange={changeArea} />
            )}
          </div>
        </section>

        <section className={sectionClass} aria-labelledby="filter-camera">
          <h3 id="filter-camera" className="font-mono text-sm flex items-center gap-2">
            Camera
            <InfoHint
              label="Camera filter help"
              surface="primary"
              content={
                <>
                  Luna reads the camera from the{" "}
                  <TermHint content="Details the camera wrote into the photo file, like make and model.">
                    EXIF
                  </TermHint>{" "}
                  data in each photo it has scanned.
                </>
              }
            />
          </h3>
          <Dropdown
            options={cameraOptions}
            value={cameraValue}
            onChange={(v) => {
              if (!v) {
                patch({ cameraMake: "", cameraModel: "" });
                return;
              }
              const [make, model] = v.split("\0");
              patch({ cameraMake: make || "", cameraModel: model || "" });
            }}
            bg="secondary"
            fullWidth
            aria-label="Camera"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            surface="primary"
            onClick={() => patch({ cameraMake: "", cameraModel: "" })}
          >
            <X size={ICON_SIZE.sm} aria-hidden="true" />
            Clear
          </Button>
        </section>

        {showLensExposure && (
          <section className={sectionClass} aria-labelledby="filter-lens">
            <h3 id="filter-lens" className="font-mono text-sm">
              Lens / exposure
            </h3>
            {lensOptions && (
              <Dropdown
                options={lensOptions}
                value={draft.lens || ""}
                onChange={(v) => patch({ lens: v })}
                bg="secondary"
                fullWidth
                aria-label="Lens"
              />
            )}
            <div className="grid grid-cols-2 gap-2">
              <div>
                <FieldLabel htmlFor={`${filterId}-iso-min`} surface="primary">
                  ISO min
                </FieldLabel>
                <input
                  id={`${filterId}-iso-min`}
                  type="number"
                  min="0"
                  value={draft.isoMin || ""}
                  onChange={(e) => patch({ isoMin: e.target.value })}
                  placeholder="No minimum"
                  className={inputClass}
                />
              </div>
              <div>
                <FieldLabel htmlFor={`${filterId}-iso-max`} surface="primary">
                  ISO max
                </FieldLabel>
                <input
                  id={`${filterId}-iso-max`}
                  type="number"
                  min="0"
                  value={draft.isoMax || ""}
                  onChange={(e) => patch({ isoMax: e.target.value })}
                  placeholder="No maximum"
                  className={inputClass}
                />
              </div>
              <div>
                <FieldLabel htmlFor={`${filterId}-focal-min`} surface="primary">
                  Focal min (mm)
                </FieldLabel>
                <input
                  id={`${filterId}-focal-min`}
                  type="number"
                  min="0"
                  value={draft.focalMin || ""}
                  onChange={(e) => patch({ focalMin: e.target.value })}
                  placeholder="No minimum"
                  className={inputClass}
                />
              </div>
              <div>
                <FieldLabel htmlFor={`${filterId}-focal-max`} surface="primary">
                  Focal max (mm)
                </FieldLabel>
                <input
                  id={`${filterId}-focal-max`}
                  type="number"
                  min="0"
                  value={draft.focalMax || ""}
                  onChange={(e) => patch({ focalMax: e.target.value })}
                  placeholder="No maximum"
                  className={inputClass}
                />
              </div>
            </div>
            <Dropdown
              options={[
                { value: "", label: "Flash: any" },
                { value: "on", label: "Flash on" },
                { value: "off", label: "Flash off" },
              ]}
              value={draft.flash || ""}
              onChange={(v) => patch({ flash: v })}
              bg="secondary"
              fullWidth
              aria-label="Flash"
            />
          </section>
        )}

        <section className={sectionClass} aria-labelledby="filter-look-heading" id="filter-look">
          <h3 id="filter-look-heading" className="font-mono text-sm">Look</h3>
          <div className="space-y-2">
            <p className="text-sm">Type</p>
            <div className="flex flex-wrap gap-2">
              {[
                { value: "", label: "All" },
                { value: "image", label: "Photos" },
                { value: "video", label: "Videos" },
              ].map((opt) => (
                <Button
                  key={opt.value || "all"}
                  type="button"
                  size="sm"
                  variant={(draft.kind || "") === opt.value ? "secondary" : "outline"}
                  aria-pressed={Boolean((draft.kind || "") === opt.value)}
                  surface="primary"
                  onClick={() => patch({ kind: opt.value })}
                >
                  {opt.label}
                </Button>
              ))}
            </div>
          </div>
          <div className="space-y-2">
            <p className="text-sm flex items-center gap-1">
              Album membership
              <InfoHint
                label="Album membership help"
                surface="primary"
                content="Counts only albums on the same drive as the photo."
              />
            </p>
            <div className="flex flex-wrap gap-2">
              {[
                { value: "", label: "Any" },
                { value: "any", label: "In an album" },
                { value: "none", label: "Not in an album" },
              ].map((opt) => (
                <Button
                  key={opt.value || "album-any"}
                  type="button"
                  size="sm"
                  variant={(draft.albumMembership || "") === opt.value ? "secondary" : "outline"}
                  aria-pressed={Boolean((draft.albumMembership || "") === opt.value)}
                  surface="primary"
                  onClick={() => patch({ albumMembership: opt.value })}
                >
                  {opt.label}
                </Button>
              ))}
            </div>
          </div>
          <div className="space-y-2">
            <p className="text-sm">Orientation</p>
            <div className="flex flex-wrap gap-2">
              {[
                { value: "", label: "Any" },
                { value: "landscape", label: "Landscape" },
                { value: "portrait", label: "Portrait" },
                { value: "square", label: "Square" },
              ].map((opt) => (
                <Button
                  key={opt.value || "any-orient"}
                  type="button"
                  size="sm"
                  variant={(draft.orientation || "") === opt.value ? "secondary" : "outline"}
                  aria-pressed={Boolean((draft.orientation || "") === opt.value)}
                  surface="primary"
                  onClick={() => patch({ orientation: opt.value })}
                >
                  {opt.label}
                </Button>
              ))}
            </div>
          </div>
          <div className="space-y-2">
            <p className="text-sm">Format</p>
            <div className="flex flex-wrap gap-2">
              {formatOptions.map((fmt) => {
                const active = (draft.formats || []).includes(fmt);
                return (
                  <Button
                    key={fmt}
                    type="button"
                    size="sm"
                    variant={active ? "secondary" : "outline"}
                    aria-pressed={Boolean(active)}
                    surface="primary"
                    onClick={() => toggleFormat(fmt)}
                  >
                    {String(fmt).toUpperCase()}
                  </Button>
                );
              })}
            </div>
          </div>
          <div className="space-y-2">
            <p className="text-sm flex items-center gap-1">
              Has{" "}
              <TermHint
                surface="primary"
                content="A location tag some phones and cameras store with a photo."
              >
                GPS
              </TermHint>{" "}
              location
            </p>
            <div className="flex flex-wrap gap-2">
              {[
                { value: "", label: "Any" },
                { value: "yes", label: "Yes" },
                { value: "no", label: "No" },
              ].map((opt) => (
                <Button
                  key={opt.value || "gps-any"}
                  type="button"
                  size="sm"
                  variant={(draft.hasGps || "") === opt.value ? "secondary" : "outline"}
                  aria-pressed={Boolean((draft.hasGps || "") === opt.value)}
                  surface="primary"
                  onClick={() => patch({ hasGps: opt.value })}
                >
                  {opt.label}
                </Button>
              ))}
            </div>
          </div>
          <div>
            <FieldLabel htmlFor={`${filterId}-min-megapixels`} surface="primary">
              Min megapixels
            </FieldLabel>
            <input
              id={`${filterId}-min-megapixels`}
              type="number"
              min="0"
              step="0.1"
              value={draft.minMegapixels || ""}
              onChange={(e) => patch({ minMegapixels: e.target.value })}
              placeholder="No minimum"
              className={inputClass}
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <FieldLabel htmlFor={`${filterId}-video-min`} surface="primary">
                Video length min (s)
              </FieldLabel>
              <input
                id={`${filterId}-video-min`}
                type="number"
                min="0"
                value={draft.minDuration || ""}
                onChange={(e) => patch({ minDuration: e.target.value })}
                placeholder="No minimum"
                className={inputClass}
              />
            </div>
            <div>
              <FieldLabel htmlFor={`${filterId}-video-max`} surface="primary">
                Video length max (s)
              </FieldLabel>
              <input
                id={`${filterId}-video-max`}
                type="number"
                min="0"
                value={draft.maxDuration || ""}
                onChange={(e) => patch({ maxDuration: e.target.value })}
                placeholder="No maximum"
                className={inputClass}
              />
            </div>
          </div>
        </section>

        <section className={sectionClass} aria-labelledby="filter-tod">
          <h3 id="filter-tod" className="font-mono text-sm">Time of day</h3>
          <div className="flex flex-wrap gap-2">
            {Object.entries(TIME_PRESETS).map(([key, preset]) => (
              <Button
                key={key}
                type="button"
                size="sm"
                variant={draft.timePreset === key ? "secondary" : "outline"}
                aria-pressed={Boolean(draft.timePreset === key)}
                surface="primary"
                onClick={() => applyTimePreset(draft.timePreset === key ? "" : key)}
              >
                {preset.label}
              </Button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <FieldLabel htmlFor={`${filterId}-hour-from`} surface="primary">
                Hour from
              </FieldLabel>
              <input
                id={`${filterId}-hour-from`}
                type="number"
                min="0"
                max="23"
                value={draft.hourFrom || ""}
                onChange={(e) => patch({ timePreset: "", hourFrom: e.target.value })}
                placeholder="0–23"
                className={inputClass}
              />
            </div>
            <div>
              <FieldLabel htmlFor={`${filterId}-hour-to`} surface="primary">
                Hour to
              </FieldLabel>
              <input
                id={`${filterId}-hour-to`}
                type="number"
                min="0"
                max="24"
                value={draft.hourTo || ""}
                onChange={(e) => patch({ timePreset: "", hourTo: e.target.value })}
                placeholder="0–24"
                className={inputClass}
              />
            </div>
          </div>
        </section>

        <section className={sectionClass} aria-labelledby="filter-saved">
          <h3 id="filter-saved" className="font-mono text-sm">Saved filters</h3>
          <p className="text-sm">Save these filters to use again in this browser.</p>
          <div className="flex flex-wrap gap-2">
            <input
              ref={saveNameRef}
              type="text"
              placeholder="e.g. Phone only"
              aria-label="Saved filter name"
              className={`flex-1 min-w-[10rem] ${inputClass}`}
            />
            <Button type="button" size="sm" variant="secondary" surface="primary" onClick={saveCurrent}>
              <Save size={ICON_SIZE.sm} aria-hidden="true" />
              Save
            </Button>
          </div>
          {saved.length > 0 && (
            <ul className="space-y-2">
              {saved.map((item) => (
                <li
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-pill surface-secondary px-3 py-2"
                >
                  <span className="font-mono text-sm truncate">{item.name}</span>
                  <span className="flex gap-1">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() =>
                        setDraft({
                          ...EMPTY_FILTERS,
                          ...item.filters,
                          formats: [...(item.filters?.formats || [])],
                          personIds: [...(item.filters?.personIds || [])],
                        })
                      }
                    >
                      <Check size={ICON_SIZE.sm} aria-hidden="true" />
                      Apply
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        const next = saved.filter((s) => s.id !== item.id);
                        writeSavedFilters(next);
                        setSaved(next);
                      }}
                    >
                      <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                      Delete
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </ModalCard>
  );
}

export default memo(PhotosFilterSheet);

PhotosFilterSheet.propTypes = {
  open: PropTypes.bool.isRequired,
  value: PropTypes.object.isRequired,
  onClose: PropTypes.func.isRequired,
  onApply: PropTypes.func.isRequired,
  onOpenDates: PropTypes.func,
  places: PropTypes.arrayOf(PropTypes.object),
  placesUrl: PropTypes.string,
  focusSection: PropTypes.string,
};

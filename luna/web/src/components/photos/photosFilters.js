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

export function writeSavedFilters(list) {
  try {
    localStorage.setItem(SAVED_FILTERS_KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}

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

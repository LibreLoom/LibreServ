/* eslint-disable react-refresh/only-export-components -- timeline exports grouping helpers used by PhotosPage and tests */
import { memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Check, ChevronDown } from "lucide-react";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import PhotoThumb from "./PhotoThumb.jsx";
import { whenNearIdle } from "./nearViewport.js";
import { photoSelectionKey } from "../../hooks/useMultiSelect.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { useSpringExpand } from "@libreloom/ui/hooks/useSpringExpand.js";
import { usePresence } from "@libreloom/ui/motion/usePresence.js";
import { M3_TIME } from "@libreloom/ui/motion/index.js";

/** @typedef {import("./PhotoThumb.jsx").PhotosPhoto} PhotosPhoto */

/** @param {number|null|undefined} ts */
export function dayKey(ts) {
  if (!ts) return "undated";
  const d = new Date(ts * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// One formatter for every day header — toLocaleDateString builds a new one per
// call, which adds up over thousands of days.
const DAY_FORMAT = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
  year: "numeric",
  month: "long",
  day: "numeric",
});

/** @param {number|null|undefined} ts */
function dayLabel(ts) {
  if (!ts) return "Unknown date";
  return DAY_FORMAT.format(new Date(ts * 1000));
}

const COL_CLASS = {
  3: "grid-cols-3",
  4: "grid-cols-3 sm:grid-cols-4",
  5: "grid-cols-3 sm:grid-cols-4 md:grid-cols-5",
  6: "grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6",
};

// The column count each COL_CLASS shows at this screen width, as
// `--photo-cols` for the day grids' estimated height (index.css).
const COL_VARS = {
  3: "[--photo-cols:3]",
  4: "[--photo-cols:3] sm:[--photo-cols:4]",
  5: "[--photo-cols:3] sm:[--photo-cols:4] md:[--photo-cols:5]",
  6: "[--photo-cols:3] sm:[--photo-cols:4] md:[--photo-cols:5] lg:[--photo-cols:6]",
};

// A cell's width for each COL_CLASS, as `sizes` for the thumbnails' srcset:
// the whole viewport over the column count (a little over the real cell,
// so the browser errs toward the sharper thumbnail).
const COL_SIZES = {
  3: "34vw",
  4: "(min-width: 640px) 25vw, 34vw",
  5: "(min-width: 768px) 20vw, (min-width: 640px) 25vw, 34vw",
  6: "(min-width: 1024px) 17vw, (min-width: 768px) 20vw, (min-width: 640px) 25vw, 34vw",
};

/**
 * One day: sticky header plus its photo grid. Memoized with a custom check so
 * selecting a photo or loading the next page only re-renders the days it
 * touches, not every day on the page.
 */
const DaySection = memo(/** @param {any} props */ function DaySection({
  group,
  isCollapsed,
  selectedKeys,
  selectMode,
  gridClass,
  thumbSizes,
  hasToggle,
  hasLongPress,
  hasDayClick,
  hasSelectDay,
  onToggleCollapsed,
  onDayClick,
  onSelectDay,
  onDeselectDay,
  onOpen,
  onToggle,
  onLongPress,
  onDragStart,
  onDragEnter,
}) {
  const showDaySelect = Boolean(selectMode && hasSelectDay);
  const allSelected = showDaySelect && group.items.length > 0
    && group.items.every(({ photo }) => selectedKeys?.has(photoSelectionKey(photo)));
  // Days can number in the hundreds and their grids settle off screen, so skip
  // the per-day content observer: only a toggle needs measurement.
  const { outerRef, innerRef } = useSpringExpand(!isCollapsed, { trackContent: false });
  // Keep the day count pill mounted while it folds back out of the header,
  // and the day-select button while it folds out when select mode ends.
  const { present: countPresent } = usePresence(isCollapsed, { exit: M3_TIME.page });
  const { present: selectPresent } = usePresence(showDaySelect, { exit: M3_TIME.page });
  return (
    <section
      aria-labelledby={`day-${group.key}`}
    >
      {/* min-h-12 reserves the Select day button's height so mounting it in
          select mode does not grow every header and shift the grids below.
          No margin-bottom here: a sticky element's own margin shortens how far
          it stays pinned, so the 12px gap below lives on the grid instead. */}
      <div className="sticky top-0 z-10 flex min-h-12 flex-wrap items-center gap-2 surface-primary -mx-1 px-1 py-2">
        <button
          type="button"
          className="inline-flex h-7 w-7 items-center justify-center rounded-pill hover:bg-secondary hover:text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent m-state"
          aria-expanded={!isCollapsed}
          aria-controls={`day-grid-${group.key}`}
          aria-label={isCollapsed ? `Expand ${group.label}` : `Collapse ${group.label}`}
          onClick={() => onToggleCollapsed(group.key)}
        >
          <ChevronDown
            size={16}
            className={`m-indicator ${isCollapsed ? "-rotate-90" : ""}`}
            aria-hidden="true"
          />
        </button>
        {hasDayClick && group.key !== "undated" && !selectMode ? (
          <button
            type="button"
            id={`day-${group.key}`}
            onClick={() => {
              haptic("selection");
              onDayClick(group.key, group.label);
            }}
            className="font-mono text-sm text-left hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-pill"
          >
            {group.label}
          </button>
        ) : (
          <h2 id={`day-${group.key}`} className="font-mono text-sm">
            {group.label}
          </h2>
        )}
        {/* The wrappers stay mounted so their 0fr -> 1fr track transitions
            play when the pill/button arrives; the inner content is kept one
            exit longer by usePresence so it folds away instead of snapping. */}
        <div
          data-slot="photos-day-count"
          data-open={isCollapsed ? "true" : "false"}
          aria-hidden={!isCollapsed}
          inert={!isCollapsed}
          className={`m-slide grid shrink-0 min-w-0 ${
            isCollapsed
              ? "grid-cols-[1fr] opacity-100"
              : "grid-cols-[0fr] opacity-0 pointer-events-none"
          }`}
        >
          <div className="min-w-0 overflow-x-clip">
            {(isCollapsed || countPresent) && (
              <Pill className="shrink-0 whitespace-nowrap font-mono">
                {group.items.length} {group.items.length === 1 ? "photo" : "photos"}
              </Pill>
            )}
          </div>
        </div>
        {hasSelectDay && (
          <div
            data-slot="photos-day-select"
            data-open={showDaySelect ? "true" : "false"}
            aria-hidden={!showDaySelect}
            inert={!showDaySelect}
            className={`m-slide grid shrink-0 min-w-0 ${
              showDaySelect
                ? "grid-cols-[1fr] opacity-100"
                : "grid-cols-[0fr] opacity-0 pointer-events-none"
            }`}
          >
            <div className="min-w-0 overflow-x-clip px-1">
              {(showDaySelect || selectPresent) && (
                <Button
                  type="button"
                  size="sm"
                  variant={allSelected ? "secondary" : "outline"}
                  // outline has border-2, secondary doesn't — keep the 2px border
                  // box in both states and draw secondary's hover outline on that
                  // border instead of an outer ring-2 (which adds 4px visually).
                  className={allSelected ? "border-2 border-transparent hover:border-secondary hover:not-focus-visible:ring-0" : ""}
                  surface="primary"
                  // The label wrapper glides between the two cached label widths with
                  // m-flex-resize (see PhotoTimeline's sizers). Keep the generic hook
                  // off: one day button measures the live grid, and 59 pending
                  // select-mode buttons would each pin a width at mount.
                  smoothResize={false}
                  aria-pressed={allSelected}
                  onClick={() => {
                    const dayPhotos = group.items.map(({ photo }) => photo);
                    if (allSelected) onDeselectDay?.(dayPhotos);
                    else onSelectDay?.(dayPhotos);
                  }}
                >
                  <span
                    data-slot="photos-day-select-label"
                    className="m-flex-resize inline-flex shrink-0 min-w-0 items-center justify-center gap-2 overflow-x-clip whitespace-nowrap"
                    style={{
                      width: allSelected
                        ? "var(--photos-day-selected-w, auto)"
                        : "var(--photos-day-select-w, auto)",
                    }}
                  >
                    {allSelected && <Check size={14} aria-hidden="true" />}
                    {allSelected ? "Day selected" : "Select day"}
                  </span>
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
      <div
        ref={outerRef}
        id={`day-grid-${group.key}`}
        aria-hidden={isCollapsed}
        inert={isCollapsed}
        // No opacity transition here: it would promote the whole day grid to a
        // compositor layer whose bounds change every frame of the height
        // spring, re-rasterizing the photos on each frame. The clip reveals
        // and hides the grid; contain keeps its layout and paint isolated.
        // The horizontal padding/margin and inner vertical padding carry the
        // grid's 4px ring gutter inside this clip; without it the clip cut the
        // 2px selection/focus ring off the top and bottom rows. The smaller
        // top margin and negative bottom margin keep the open day's layout
        // footprint exactly where it was.
        className="mt-2 -mb-1 -mx-1 overflow-clip px-1 [contain:layout_paint]"
        data-open={isCollapsed ? "false" : "true"}
      >
        <div ref={innerRef} className="flow-root min-h-0 py-1">
          <div
            data-thumb-group
            className="photo-day-grid min-h-0 overflow-clip p-1 -m-1"
            style={/** @type {any} */ ({ "--day-photos": group.items.length })}
          >
            <div className={`grid gap-1 ${gridClass}`}>
              {group.items.map(({ photo }) => {
                const key = photoSelectionKey(photo);
                return (
                  <PhotoThumb
                    key={key || `${photo.drive_id}/${photo.path}`}
                    photo={photo}
                    sizes={thumbSizes}
                    selected={!!selectedKeys?.has(key)}
                    onOpen={onOpen}
                    onToggle={hasToggle ? onToggle : undefined}
                    onLongPress={hasLongPress ? onLongPress : undefined}
                    onDragSelectStart={hasToggle ? onDragStart : undefined}
                    onDragSelectEnter={hasToggle ? onDragEnter : undefined}
                  />
                );
              })}
            </div>
          </div>
        </div>
      </div>
      {/* Keeps the header pinned a few px past the last photo. The timeline's
          section gap is 8px smaller to leave the layout unchanged. */}
      <div className="h-2" aria-hidden="true" />
    </section>
  );
}, daySectionEqual);

/**
 * Same day, same photos, same selection within it, same view settings.
 * @param {any} prev
 * @param {any} next
 */
function daySectionEqual(prev, next) {
  for (const k of Object.keys(next)) {
    if (k === "group" || k === "selectedKeys") continue;
    if (prev[k] !== next[k]) return false;
  }
  const a = prev.group;
  const b = next.group;
  if (a !== b) {
    if (a.key !== b.key || a.label !== b.label || a.items.length !== b.items.length) return false;
    for (let i = 0; i < a.items.length; i++) {
      if (a.items[i].photo !== b.items[i].photo || a.items[i].index !== b.items[i].index) return false;
    }
  }
  if (prev.selectedKeys !== next.selectedKeys) {
    if (prev.selectedKeys?.size !== next.selectedKeys?.size) return false;
    for (const key of next.selectedKeys ?? []) if (!prev.selectedKeys?.has(key)) return false;
  }
  return true;
}

/**
 * @typedef {{ key: string, label: string, items: { photo: PhotosPhoto, index: number }[] }} DayGroup
 * @typedef {{ photos: PhotosPhoto[], groups: DayGroup[], at: Map<string, number>, photoDays: Map<string, string[]> }} DayGrouping
 */

/**
 * Photos grouped by day, each day where its first photo is. Given the last
 * grouping (`prev`) and a list that only adds photos to its end, the days
 * before the new photos keep their objects, so the timeline re-renders only
 * the day the new page continues and the days it adds, and only the new
 * photos are grouped. Any other change groups the whole list again.
 * @param {PhotosPhoto[]} photos
 * @param {DayGrouping | null} [prev]
 * @returns {DayGrouping}
 */
export function groupByDay(photos, prev = null) {
  let from = 0;
  if (prev && prev.photos.length > 0 && prev.photos.length <= photos.length) {
    const old = prev.photos;
    let same = true;
    for (let i = 0; i < old.length; i++) {
      if (old[i] !== photos[i]) {
        same = false;
        break;
      }
    }
    if (same) {
      if (old.length === photos.length) return { ...prev, photos };
      from = old.length;
    }
  }
  const groups = from ? prev.groups.slice() : [];
  const at = from ? new Map(prev.at) : new Map();
  /** @type {DayGrouping["photoDays"]} */
  const photoDays = from ? new Map(prev.photoDays) : new Map();
  /** @type {Map<number, DayGroup["items"]>} days given new photos, by position */
  const grown = new Map();
  for (let index = from; index < photos.length; index++) {
    const photo = photos[index];
    const key = dayKey(photo.taken_at);
    const photoKey = photoSelectionKey(photo);
    const days = photoDays.get(photoKey);
    if (!days?.includes(key)) photoDays.set(photoKey, days ? [...days, key] : [key]);
    let pos = at.get(key);
    if (pos === undefined) {
      pos = groups.length;
      at.set(key, pos);
      groups.push({ key, label: dayLabel(photo.taken_at), items: [] });
      grown.set(pos, groups[pos].items);
    }
    let items = grown.get(pos);
    if (!items) {
      items = groups[pos].items.slice();
      grown.set(pos, items);
    }
    items.push({ photo, index });
  }
  for (const [pos, items] of grown) {
    if (groups[pos].items !== items) groups[pos] = { ...groups[pos], items };
  }
  return { photos, groups, at, photoDays };
}

// Photos drawn in the first frame a timeline mounts; the rest follow in a
// background render React can pause. A page sliding in (SlidePages) can then
// start moving at once instead of waiting for every thumbnail, and the rest
// lands below the fold a moment later. A page the timeline asked for while
// scrolling is drawn the same way, in whole days: its first photos, the ones
// that can be on screen at the bottom of the timeline, start their thumbnails
// without waiting for the whole page to render (W8 in luna/perf).
const FIRST_PAINT_PHOTOS = 36;
// ...and never more days than fill a screen or so. A sparse library spreads
// those 36 photos over 36 day sections (each a sticky header, a grid and its
// own style/layout context): four screens of timeline mounted for four
// visible rows, on the frame the route change has to paint.
const FIRST_PAINT_DAYS = 10;
// The rest of the timeline draws in idle slices: at most this many photos and
// this many days each. One commit for the whole remainder measured 56-73ms on
// the built bundle; a slice of a day or two is a fraction of that, and the
// rest of a 60-day library lands within a few frames.
const REST_CHUNK = 24;
const REST_CHUNK_DAYS = 8;
// The rest of such a page waits for the thumbnails on screen to load, so
// building it doesn't hold back their paint; at most this long (ms).
const REST_WAIT_MAX_MS = 400;
/** And then for the browser to be idle, at most this long (ms). */
const REST_IDLE_MAX_MS = 300;

/**
 * How many photos the first frame draws: whole days up to FIRST_PAINT_DAYS of
 * them, and no more than FIRST_PAINT_PHOTOS (one long day is cut at the photo
 * budget; the rest of it follows with the rest of the page).
 * @param {DayGroup[]} groups
 */
function firstPaintCount(groups) {
  let photos = 0;
  let days = 0;
  for (const group of groups) {
    if (photos >= FIRST_PAINT_PHOTOS || days >= FIRST_PAINT_DAYS) break;
    photos += Math.min(group.items.length, FIRST_PAINT_PHOTOS - photos);
    days += 1;
  }
  return Math.max(photos, 1);
}

/**
 * The photo count the next slice draws: whole days, a few at a time, so a day
 * is never left half drawn and one commit never mounts a screenful of days.
 * @param {DayGroup[]} groups
 * @param {number} from
 * @param {number} photoChunk
 * @param {number} dayChunk
 */
function drawnAfter(groups, from, photoChunk, dayChunk) {
  let total = 0;
  let taken = 0;
  let days = 0;
  for (const group of groups) {
    const end = total + group.items.length;
    if (end <= from) {
      total = end;
      continue;
    }
    taken += end - Math.max(total, from);
    days += 1;
    total = end;
    if (taken >= photoChunk || days >= dayChunk) return end;
  }
  return Infinity;
}

/**
 * Date-grouped infinite photo grid.
 *
 * @param {{
 *   photos: PhotosPhoto[],
 *   hasMore?: boolean,
 *   loadingMore?: boolean,
 *   onLoadMore?: () => void,
 *   onOpen?: (photo: PhotosPhoto, originEl?: HTMLElement) => void,
 *   selectMode?: boolean,
 *   selectedKeys?: Set<string>,
 *   onToggle?: (photo: PhotosPhoto, opts?: { range?: boolean }) => void,
 *   onLongPress?: (photo: PhotosPhoto) => void,
 *   onDayClick?: (day: string, label: string) => void,
 *   onSelectDay?: (photos: PhotosPhoto[]) => void,
 *   onDeselectDay?: (photos: PhotosPhoto[]) => void,
 *   columns?: 3|4|5|6,
 * }} props
 */
function PhotoTimeline({
  photos,
  hasMore = false,
  loadingMore = false,
  onLoadMore = undefined,
  onOpen = undefined,
  selectedKeys = undefined,
  onToggle = undefined,
  onLongPress = undefined,
  onDayClick = undefined,
  onSelectDay = undefined,
  onDeselectDay = undefined,
  // Day sections still need the mode for their "select day" control; the
  // cells do not (they read selectModeStore at event time).
  selectMode = false,
  columns = 6,
}) {
  const sentinel = useRef(null);
  const root = useRef(/** @type {HTMLDivElement | null} */ (null));
  const daySelectSizer = useRef(/** @type {HTMLSpanElement | null} */ (null));
  const daySelectedSizer = useRef(/** @type {HTMLSpanElement | null} */ (null));
  const dragSelecting = useRef(false);
  const [collapsed, setCollapsed] = useState(/** @type {Set<string>} */ (new Set()));

  // The last grouping, so a new page groups only its own photos. Always a
  // complete grouping of some list; groupByDay checks it still applies.
  const lastGrouping = useRef(/** @type {DayGrouping | null} */ (null));
  const grouping = useMemo(() => groupByDay(photos, lastGrouping.current), [photos]);
  lastGrouping.current = grouping;
  const groups = grouping.groups;
  // A single click normally picks only a few keys. Look up their days instead
  // of comparing selection flags for every thumbnail on the timeline.
  const selectedByDay = useMemo(() => {
    /** @type {Map<string, Set<string>>} */
    const byDay = new Map();
    for (const photoKey of selectedKeys ?? []) {
      for (const day of grouping.photoDays.get(photoKey) ?? []) {
        let keys = byDay.get(day);
        if (!keys) byDay.set(day, keys = new Set());
        keys.add(photoKey);
      }
    }
    return byDay;
  }, [grouping, selectedKeys]);

  // How many photos are drawn, in list order (Infinity: all of them). The
  // first frame draws whole days up to a day and photo budget (firstPaintCount),
  // not a flat photo count: see FIRST_PAINT_DAYS.
  const [drawn, setDrawn] = useState(() => {
    const first = firstPaintCount(groups);
    return first >= photos.length ? Infinity : first;
  });
  // The photo count when the timeline last asked for a page, until it lands.
  const [askedAt, setAskedAt] = useState(-1);
  // True while the rest of an asked-for page waits for the screen's thumbnails.
  const [restWaits, setRestWaits] = useState(false);
  if (askedAt >= 0 && photos.length !== askedAt) {
    setAskedAt(-1);
    // Whole days only: a day drawn in part would show a short photo count
    // and select only part of itself.
    let upTo = 0;
    for (const group of groups) {
      upTo += group.items.length;
      if (upTo >= askedAt + FIRST_PAINT_PHOTOS) break;
    }
    if (drawn >= askedAt && upTo < photos.length) {
      setDrawn(upTo);
      setRestWaits(true);
    }
  }
  const drawAll = drawn >= photos.length;
  useEffect(() => {
    if (drawAll) return undefined;
    // Each commit adds at most REST_CHUNK_DAYS days (or REST_CHUNK photos), so
    // the remainder of a long first page is a run of small commits instead of
    // one long render on the frames the route change has to paint.
    const drawSlice = () => {
      startTransition(() => {
        setDrawn((current) =>
          drawnAfter(
            groups,
            current === Infinity ? photos.length : current,
            REST_CHUNK,
            REST_CHUNK_DAYS,
          ),
        );
        setRestWaits(false);
      });
    };
    // The rest of a just-landed page waits for the thumbnails on screen; every
    // later slice waits only for the next frame, so the timeline fills over a
    // few frames instead of in one commit - or over seconds of idle callbacks.
    if (!restWaits) {
      let cancelled = false;
      let frame = 0;
      let timer = 0;
      const nextFrame = () => {
        frame = requestAnimationFrame(() => {
          frame = 0;
          timer = window.setTimeout(() => {
            timer = 0;
            if (!cancelled) drawSlice();
          }, 0);
        });
      };
      if (typeof requestAnimationFrame === "function") nextFrame();
      else timer = window.setTimeout(drawSlice, 0);
      return () => {
        cancelled = true;
        if (frame) cancelAnimationFrame(frame);
        clearTimeout(timer);
      };
    }
    let idle = 0;
    let frame = 0;
    let started = false;
    const go = () => {
      if (started) return;
      started = true;
      // Once the browser is idle, so the thumbnails that just loaded are
      // decoded and painted first.
      if (typeof requestIdleCallback === "function") {
        idle = requestIdleCallback(drawSlice, { timeout: REST_IDLE_MAX_MS });
      } else {
        frame = requestAnimationFrame(() => {
          frame = 0;
          idle = window.setTimeout(drawSlice, 0);
        });
      }
    };
    const cancel = whenNearIdle(go);
    const timer = setTimeout(go, REST_WAIT_MAX_MS);
    return () => {
      cancel();
      clearTimeout(timer);
      if (frame) cancelAnimationFrame(frame);
      if (idle && typeof cancelIdleCallback === "function") cancelIdleCallback(idle);
      else if (idle) clearTimeout(idle);
    };
  }, [drawAll, restWaits, drawn, groups, photos.length]);
  const shownGroups = useMemo(() => {
    if (drawn >= photos.length) return groups;
    const out = [];
    let left = drawn;
    for (const group of groups) {
      if (left <= 0) break;
      out.push(group.items.length <= left ? group : { ...group, items: group.items.slice(0, left) });
      left -= group.items.length;
    }
    return out;
  }, [drawn, groups, photos.length]);

  useEffect(() => {
    const el = sentinel.current;
    // Not before every photo is drawn: the short first frame would show the
    // sentinel and fetch a page nobody scrolled to.
    if (!el || !hasMore || loadingMore || !drawAll || !onLoadMore) return undefined;
    // Two frames later: after a jump, the days now on screen draw in the
    // next frame and ask for their thumbnails then. Drawing the next page
    // first held those requests back behind its long render (W8).
    let frame = 0;
    let requested = false;
    const count = photos.length;
    const loadMore = () => {
      frame = 0;
      if (requested) return;
      requested = true;
      setAskedAt(count);
      onLoadMore();
    };
    const io = new IntersectionObserver(
      (entries) => {
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        if (requested || !entries.some((e) => e.isIntersecting)) return;
        if (typeof requestAnimationFrame !== "function") {
          loadMore();
          return;
        }
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(loadMore);
        });
      },
      { rootMargin: "1400px" },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [hasMore, loadingMore, onLoadMore, photos.length, drawAll]);

  useEffect(() => {
    function endDrag() {
      dragSelecting.current = false;
    }
    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);
    return () => {
      window.removeEventListener("pointerup", endDrag);
      window.removeEventListener("pointercancel", endDrag);
    };
  }, []);

  const toggleCollapsed = useCallback((key) => {
    haptic("light");
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // Stable handlers for the memoized thumbs: they read the latest props
  // through a ref, so selecting one photo re-renders one thumb, not the grid.
  const latest = useRef({ onOpen, onToggle, onLongPress, onDayClick, onSelectDay, onDeselectDay });
  latest.current = { onOpen, onToggle, onLongPress, onDayClick, onSelectDay, onDeselectDay };
  const dayClick = useCallback((key, label) => latest.current.onDayClick?.(key, label), []);
  const selectDay = useCallback((photos) => latest.current.onSelectDay?.(photos), []);
  const deselectDay = useCallback((photos) => latest.current.onDeselectDay?.(photos), []);
  const open = useCallback((p, originEl) => latest.current.onOpen?.(p, originEl), []);
  const toggle = useCallback((p, opts) => latest.current.onToggle?.(p, opts), []);
  const longPress = useCallback((p) => latest.current.onLongPress?.(p), []);
  const dragStart = useCallback(() => {
    dragSelecting.current = true;
  }, []);
  const dragEnter = useCallback((p) => {
    if (!dragSelecting.current) return;
    haptic("selection");
    latest.current.onToggle?.(p, { range: true });
  }, []);

  // Select day <-> Day selected swaps the button's label, so its natural width
  // changes by a few pixels. Measuring the live button at click time would
  // force a layout of the whole photo grid, so the two label widths are
  // watched offscreen with ResizeObserver and written as custom properties on
  // the timeline root. The memoized days read them from CSS without
  // re-rendering, and their label wrapper glides between the cached widths
  // with m-flex-resize.
  useEffect(() => {
    const rootEl = root.current;
    const selectEl = daySelectSizer.current;
    const selectedEl = daySelectedSizer.current;
    if (!rootEl || !selectEl || !selectedEl || typeof ResizeObserver !== "function") {
      return undefined;
    }
    let selectWidth = 0;
    let selectedWidth = 0;
    const apply = () => {
      if (selectWidth > 0) rootEl.style.setProperty("--photos-day-select-w", `${selectWidth}px`);
      if (selectedWidth > 0) {
        rootEl.style.setProperty("--photos-day-selected-w", `${selectedWidth}px`);
      }
    };
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentRect?.width;
        if (typeof width !== "number") continue;
        if (entry.target === selectEl) selectWidth = width;
        else if (entry.target === selectedEl) selectedWidth = width;
      }
      apply();
    });
    observer.observe(selectEl);
    observer.observe(selectedEl);
    return () => observer.disconnect();
  }, []);

  const gridClass = COL_CLASS[columns] || COL_CLASS[6];

  // A day grid off screen skips layout and stands in at an estimated height
  // (index.css), worked out from its photo count, the column count and this
  // width. A good guess keeps a jump where it landed: a wrong one moved the
  // page as days came into view, and the thumbnails asked for at the first
  // spot were not the ones left on screen (W8 in luna/perf). Set on the
  // element, not through a render.
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return undefined;
    let width = 0;
    const setWidth = (/** @type {number} */ next) => {
      const px = Math.round(next);
      if (px === width) return;
      width = px;
      el.style.setProperty("--timeline-w", `${px}px`);
    };
    setWidth(el.clientWidth);
    if (typeof ResizeObserver !== "function") return undefined;
    // Height changes on every frame of a day expand/collapse; only a width
    // change needs a new property write (which would restyle the timeline).
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      setWidth(entry?.contentRect?.width ?? el.clientWidth);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <div ref={root} className={`relative space-y-6 ${COL_VARS[columns] || COL_VARS[6]}`} data-slot="photo-timeline">
      {/* Invisible sizers carry the day button's exact label typography so
          ResizeObserver can cache both natural widths without a forced layout
          on click (the PhotosToolbar Select label does the same). */}
      <div aria-hidden="true" className="pointer-events-none invisible absolute left-0 top-0 flex">
        <span
          ref={daySelectSizer}
          className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap text-xs font-medium"
        >
          Select day
        </span>
        <span
          ref={daySelectedSizer}
          className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap text-xs font-medium"
        >
          <Check size={14} aria-hidden="true" />
          Day selected
        </span>
      </div>
      {shownGroups.map((group) => (
        <DaySection
          key={group.key}
          group={group}
          isCollapsed={collapsed.has(group.key)}
          selectedKeys={selectedByDay.get(group.key)}
          selectMode={selectMode}
          gridClass={gridClass}
          thumbSizes={COL_SIZES[columns] || COL_SIZES[6]}
          hasToggle={Boolean(onToggle)}
          hasLongPress={Boolean(onLongPress)}
          hasDayClick={Boolean(onDayClick)}
          hasSelectDay={Boolean(onSelectDay)}
          onToggleCollapsed={toggleCollapsed}
          onDayClick={dayClick}
          onSelectDay={selectDay}
          onDeselectDay={deselectDay}
          onOpen={open}
          onToggle={toggle}
          onLongPress={onLongPress ? longPress : undefined}
          onDragStart={dragStart}
          onDragEnter={dragEnter}
        />
      ))}
      <div ref={sentinel} className="h-8" aria-hidden="true" />
      {loadingMore && (
        <div
          className="flex items-center justify-center gap-2 py-4 text-secondary"
          role="status"
          aria-live="polite"
        >
          <p className="font-mono text-sm">Loading more…</p>
          <Spinner size="sm" decorative className="text-secondary shrink-0" />
        </div>
      )}
    </div>
  );
}

PhotoTimeline.propTypes = {
  photos: PropTypes.arrayOf(PropTypes.object).isRequired,
  hasMore: PropTypes.bool,
  loadingMore: PropTypes.bool,
  onLoadMore: PropTypes.func,
  onOpen: PropTypes.func,
  selectMode: PropTypes.bool,
  selectedKeys: PropTypes.instanceOf(Set),
  onToggle: PropTypes.func,
  onLongPress: PropTypes.func,
  onDayClick: PropTypes.func,
  onSelectDay: PropTypes.func,
  onDeselectDay: PropTypes.func,
  columns: PropTypes.oneOf([3, 4, 5, 6]),
};

export default memo(PhotoTimeline);

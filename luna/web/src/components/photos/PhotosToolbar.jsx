import PropTypes from "prop-types";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  CalendarDays,
  Check,
  Filter,
  Keyboard,
  LayoutGrid,
  MoreHorizontal,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { cn } from "@libreloom/ui/lib/utils.js";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { usePresence } from "@libreloom/ui/motion/usePresence.js";
import { M3_TIME, PRESENCE_SLACK_MS } from "@libreloom/ui/motion/index.js";
import PhotoIndexStatus from "./PhotoIndexStatus.jsx";

function useIsDesktop() {
  const read = () => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return true;
    }
    return window.matchMedia("(min-width: 768px)").matches;
  };
  const [desktop, setDesktop] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = () => setDesktop(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", mq.matches !== undefined ? onChange : onChange);
  }, []);
  return desktop;
}

const pillShell =
  "@container flex items-center gap-1 surface-secondary rounded-pill p-1 border-2 border-primary/20 focus-within:border-accent m-state";

// The field's width is the flex row's free space (flex: 1 1 0%, width: auto),
// so there is no computed width to transition here: the element that actually
// changes size is the index chip's slot next to it, which carries
// `m-flex-resize` (see `indexSlot` below) and widens the field as it grows.
const searchFieldShell =
  "relative flex-1 min-w-0 surface-primary rounded-pill";

const searchInputClass =
  "w-full pl-11 pr-9 py-2 bg-transparent text-secondary focus:outline-none no-focus-outline text-sm [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-cancel-button]:hidden";

/**
 * @param {{
 *   id: string,
 *   value: string,
 *   onChange: (e: any) => void,
 *   placeholder: string,
 *   className?: string,
 *   onClear?: () => void,
 * }} props
 */
function PhotosSearchInput({
  id,
  value,
  onChange,
  placeholder,
  className,
  onClear,
}) {
  return (
    <div className={cn(searchFieldShell, className)}>
      <Search
        size={18}
        className="absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none"
        aria-hidden="true"
      />
      <input
        id={id}
        type="search"
        placeholder={placeholder}
        value={value}
        onChange={onChange}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            e.preventDefault();
            haptic("light");
            if (onClear) onClear();
            else onChange({ target: { value: "" } });
          }
        }}
        aria-label="Search photos"
        className={searchInputClass}
      />
      {value ? (
        <button
          type="button"
          aria-label="Clear search"
          className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 hover:text-secondary rounded-pill m-state"
          onClick={() => {
            haptic("light");
            if (onClear) onClear();
            else onChange({ target: { value: "" } });
          }}
        >
          <X size={15} />
        </button>
      ) : null}
    </div>
  );
}

PhotosSearchInput.propTypes = {
  id: PropTypes.string.isRequired,
  value: PropTypes.string.isRequired,
  onChange: PropTypes.func.isRequired,
  placeholder: PropTypes.string.isRequired,
  className: PropTypes.string,
  onClear: PropTypes.func,
};

/**
 * Photos navigation bar:
 * - On large screens (desktop): unified single bar with search, actions, and category segments.
 * - On small screens (mobile): splits apart into two bars — search bar on top, category bar below it.
 *
 * @param {{
 *   segments: Array<{value:string,label:string}>,
 *   segment: string,
 *   onSegmentChange: (v: string) => void,
 *   query: string,
 *   onQueryChange: (e: any) => void,
 *   queryReset?: number,
 *   queryDelay?: number,
 *   onQueryInput?: (value: string) => void,
 *   searchOpen?: boolean,
 *   onSearchOpenChange?: (open: boolean) => void,
 *   selectMode?: boolean,
 *   onSelectModeChange?: (on: boolean) => void,
 *   onOpenDates?: () => void,
 *   onOpenFilters?: () => void,
 *   filterActiveCount?: number,
 *   columns?: number,
 *   onColumnsChange?: (n: number) => void,
 *   showSelect?: boolean,
 *   onRescan?: () => (void | Promise<unknown>),
 *   rescanPending?: boolean,
 *   onOpenShortcuts?: () => void,
 *   indexStatus?: {
 *     finding: boolean,
 *     reading: boolean,
 *     foundCount: number,
 *     driveLabel: string | null,
 *     left: number | null,
 *   } | null,
 *   isDesktop?: boolean,
 * }} props
 */
function PhotosToolbar({
  segments,
  segment,
  onSegmentChange,
  query,
  onQueryChange,
  queryReset = 0,
  queryDelay = 0,
  onQueryInput,
  selectMode = false,
  onSelectModeChange,
  onOpenDates,
  onOpenFilters,
  filterActiveCount = 0,
  columns = 6,
  onColumnsChange,
  showSelect = true,
  onRescan,
  rescanPending = false,
  onOpenShortcuts,
  indexStatus = null,
  isDesktop: isDesktopProp,
}) {
  const isDesktopAuto = useIsDesktop();
  const isDesktop = isDesktopProp !== undefined ? isDesktopProp : isDesktopAuto;
  const [draft, setDraft] = useState({ reset: queryReset, text: query });
  if (draft.reset !== queryReset) setDraft({ reset: queryReset, text: query });
  const queryInput = queryDelay && draft.reset === queryReset ? draft.text : query;
  const queryTimer = useRef(/** @type {ReturnType<typeof setTimeout>|null} */ (null));
  const commitQuery = useRef(onQueryChange);
  commitQuery.current = onQueryChange;
  useLayoutEffect(() => () => {
    if (queryTimer.current != null) clearTimeout(queryTimer.current);
    queryTimer.current = null;
  }, [queryReset, queryDelay]);
  const changeQuery = (event) => {
    if (!queryDelay) {
      onQueryChange(event);
      return;
    }
    const text = event.target.value;
    setDraft({ reset: queryReset, text });
    onQueryInput?.(text);
    if (queryTimer.current != null) clearTimeout(queryTimer.current);
    queryTimer.current = setTimeout(() => {
      queryTimer.current = null;
      commitQuery.current({ target: { value: text } });
    }, queryDelay);
  };
  const [rescanState, setRescanState] = useState("idle");
  const rescanTimerRef = useRef(/** @type {ReturnType<typeof setTimeout>|null} */ (null));

  const handleRescan = useCallback(async () => {
    haptic("medium");
    try {
      await onRescan?.();
      setRescanState("success");
    } catch {
      setRescanState("error");
    }
    if (rescanTimerRef.current) clearTimeout(rescanTimerRef.current);
    rescanTimerRef.current = setTimeout(() => setRescanState("idle"), 2400);
  }, [onRescan]);

  useEffect(
    () => () => {
      if (rescanTimerRef.current) clearTimeout(rescanTimerRef.current);
    },
    []
  );

  const rescanPhase = rescanPending ? "pending" : rescanState;
  const [rescanLeaving, setRescanLeaving] = useState(/** @type {string|null} */ (null));
  const rescanPhaseRef = useRef(rescanPhase);
  // When the phase changes, keep the outgoing state mounted for one swap
  // animation so the old icon + label can slide out instead of vanishing.
  if (rescanPhaseRef.current !== rescanPhase) {
    setRescanLeaving(rescanPhaseRef.current);
    rescanPhaseRef.current = rescanPhase;
  }

  useEffect(() => {
    if (!rescanLeaving) return undefined;
    // One full m-swap-out (fast spatial) plus a frame of slack.
    const t = setTimeout(() => setRescanLeaving(null), M3_TIME.swap + PRESENCE_SLACK_MS);
    return () => clearTimeout(t);
  }, [rescanLeaving]);

  const rescanReturning = rescanLeaving === "success" || rescanLeaving === "error";
  const hasSelect = Boolean(showSelect && onSelectModeChange);
  // The index chip is ~128px wide. It arrives while a scan runs and leaves when
  // the scan ends; the search field is the flex row's free space, so the chip's
  // own slot is the element whose size actually changes. The slot is a flex item
  // with a definite width (`max-content` against `0`), and `interpolate-size`
  // lets that keyword pair transition, so m-flex-resize's width transition runs
  // and the field widens/narrows with it. The -2px margins + the wrapper's 2px
  // padding cancel the two flex gaps the extra item adds, so both resting
  // layouts (chip present, chip absent) sit exactly where they did before the
  // slot existed.
  const chipOpen = Boolean(indexStatus && (indexStatus.finding || indexStatus.reading));
  // The status is owned by the page's query and goes null the moment the scan
  // ends. Keep the chip mounted (faded) for the width transition so the slot
  // still has content to measure while it collapses.
  const { present: chipPresent } = usePresence(chipOpen, { exit: M3_TIME.page });
  const lastIndexStatus = useRef(indexStatus);
  if (chipOpen) lastIndexStatus.current = indexStatus;

  // Select <-> Cancel swaps the button's label, so its natural width changes
  // by a few pixels. Measuring that width at click time with useSmoothResize
  // would force a synchronous layout of the whole photo grid, so instead the
  // two label widths are watched offscreen with ResizeObserver and the label
  // wrapper glides between those cached pixel widths with m-flex-resize.
  const selectSizerRef = useRef(/** @type {HTMLSpanElement|null} */ (null));
  const cancelSizerRef = useRef(/** @type {HTMLSpanElement|null} */ (null));
  const [selectLabelWidths, setSelectLabelWidths] = useState(
    /** @type {{ select: number, cancel: number }} */ ({ select: 0, cancel: 0 }),
  );
  useEffect(() => {
    if (typeof ResizeObserver !== "function") return undefined;
    const selectEl = selectSizerRef.current;
    const cancelEl = cancelSizerRef.current;
    if (!selectEl || !cancelEl) return undefined;
    const observer = new ResizeObserver((entries) => {
      /** @type {number|null} */
      let selectWidth = null;
      /** @type {number|null} */
      let cancelWidth = null;
      for (const entry of entries) {
        const width = entry.contentRect?.width;
        if (typeof width !== "number") continue;
        if (entry.target === selectEl) selectWidth = width;
        else if (entry.target === cancelEl) cancelWidth = width;
      }
      setSelectLabelWidths((prev) => {
        const next = {
          select: selectWidth ?? prev.select,
          cancel: cancelWidth ?? prev.cancel,
        };
        if (
          Math.abs(next.select - prev.select) < 0.01 &&
          Math.abs(next.cancel - prev.cancel) < 0.01
        ) {
          return prev;
        }
        return next;
      });
    });
    observer.observe(selectEl);
    observer.observe(cancelEl);
    return () => observer.disconnect();
  }, []);

  const indexSlot = (
    <div
      data-slot="photos-index-slot"
      className={cn(
        "m-flex-resize -mx-0.5 shrink-0 min-w-0 overflow-x-clip [interpolate-size:allow-keywords]",
        chipOpen ? "w-max" : "w-0",
      )}
      aria-hidden={!chipOpen}
    >
      {chipPresent ? (
        <span
          className={cn(
            "m-fade inline-flex px-0.5",
            chipOpen ? "opacity-100" : "opacity-0",
          )}
        >
          <PhotoIndexStatus status={chipOpen ? indexStatus : lastIndexStatus.current} />
        </span>
      ) : null}
    </div>
  );
  const selectLabelWidth = selectMode ? selectLabelWidths.cancel : selectLabelWidths.select;
  const selectButton = (
    <div
      data-slot="photos-select-wrapper"
      data-open={hasSelect ? "true" : "false"}
      className={cn(
        "grid shrink-0 min-w-0",
        "m-slide",
        hasSelect
          ? "grid-cols-[1fr] opacity-100"
          : "grid-cols-[0fr] opacity-0 pointer-events-none"
      )}
      aria-hidden={!hasSelect}
    >
      {/* overflow-x-clip only: a y-clip would cut the focus ring; px-1 gives
          the ring room so it isn't clipped on the sides either. */}
      <div className="relative min-w-0 overflow-x-clip px-1">
        {/* Invisible sizers carry the button's exact label typography so
            ResizeObserver can cache both natural widths without a forced
            layout on the click. */}
        <span
          ref={selectSizerRef}
          data-slot="photos-select-sizer"
          aria-hidden="true"
          className="pointer-events-none invisible absolute left-0 top-0 text-xs font-medium whitespace-nowrap"
        >
          Select
        </span>
        <span
          ref={cancelSizerRef}
          data-slot="photos-select-sizer"
          aria-hidden="true"
          className="pointer-events-none invisible absolute left-0 top-0 text-xs font-medium whitespace-nowrap"
        >
          Cancel
        </span>
        <Button
          type="button"
          size="sm"
          variant={selectMode ? "primary" : "ghost"}
          className="shrink-0 whitespace-nowrap"
          tabIndex={hasSelect ? 0 : -1}
          // The label wrapper glides between the cached label widths with
          // m-flex-resize. Keep the generic hook off: it would measure the
          // live button and force a layout of the whole photo grid.
          smoothResize={false}
          onClick={() => {
            haptic("selection");
            onSelectModeChange?.(!selectMode);
          }}
        >
          <span
            data-slot="photos-select-label"
            className="m-flex-resize inline-flex shrink-0 min-w-0 items-center justify-center whitespace-nowrap"
            style={selectLabelWidth > 0 ? { width: `${selectLabelWidth}px` } : undefined}
          >
            {selectMode ? "Cancel" : "Select"}
          </span>
        </Button>
      </div>
    </div>
  );

  const rescanContent = (/** @type {string} */ phase) => (
    <>
      {phase === "success" ? (
        <Check size={15} className="shrink-0 text-success" aria-hidden="true" />
      ) : phase === "error" ? (
        <X size={15} className="shrink-0 text-error" aria-hidden="true" />
      ) : (
        <span
          className={cn("inline-flex shrink-0", phase === "pending" && "m-spin")}
          aria-hidden="true"
        >
          <RefreshCw size={15} />
        </span>
      )}
      <span>
        {phase === "success"
          ? "Scan started"
          : phase === "error"
            ? "Scan did not start"
            : phase === "pending"
              ? "Rescanning drives…"
              : "Rescan drives"}
      </span>
    </>
  );

  const densityControl = onColumnsChange ? (
    <>
      <div className="flex items-center gap-1.5 pb-1.5 text-xs font-mono text-primary">
        <LayoutGrid size={13} className="shrink-0" aria-hidden="true" />
        <span>Grid density</span>
      </div>
      <SegmentedControl
        options={[3, 4, 5, 6].map((n) => ({
          value: String(n),
          label: String(n),
          title: `${n} columns`,
        }))}
        value={String(columns)}
        onChange={(value) => onColumnsChange(Number(value))}
        surface="secondary"
        aria-label="Grid density columns"
        className="w-full"
      />
    </>
  ) : null;

  // Conveyor swap: the outgoing icon + label stay mounted for one animation
  // and slide out through the row's clipped top edge while the incoming pair
  // rises from the bottom; returning to "Rescan drives" rolls the other way.
  // The enter animation only runs when a previous state is leaving, so
  // opening the menu doesn't replay it.
  const rescanRow = (
    <span aria-live="polite" className="relative block w-full overflow-hidden">
      <span
        key={rescanPhase}
        className={cn(
          "flex items-center gap-2.5",
          rescanLeaving &&
            (rescanReturning ? "m-swap-in-back" : "m-swap-in")
        )}
      >
        {rescanContent(rescanPhase)}
      </span>
      {rescanLeaving && (
        <span
          className="absolute inset-0 flex items-center pointer-events-none"
          aria-hidden="true"
        >
          <span
            className={cn(
              "flex items-center gap-2.5",
              rescanReturning ? "m-swap-out-back" : "m-swap-out"
            )}
          >
            {rescanContent(rescanLeaving)}
          </span>
        </span>
      )}
    </span>
  );

  const moreOptions = [
    onOpenDates && { value: "dates", label: "Jump to a day", icon: CalendarDays },
    onRescan && {
      value: "rescan",
      label: "Rescan drives",
      disabled: rescanPhase !== "idle",
      // The row shows its own progress, so the menu stays open for it.
      keepOpen: true,
      content: rescanRow,
    },
    onOpenShortcuts && { value: "shortcuts", label: "Keyboard shortcuts", icon: Keyboard },
  ].filter(Boolean);

  /** @param {string} choice */
  const onMoreChoice = (choice) => {
    if (choice === "dates") onOpenDates?.();
    else if (choice === "rescan") handleRescan();
    else if (choice === "shortcuts") onOpenShortcuts?.();
  };

  const iconButtons = (
    <div className="flex items-center shrink-0 pr-0.5">
      {onOpenFilters && (
        <Button
          type="button"
          size={filterActiveCount > 0 ? "sm" : "iconSm"}
          variant={filterActiveCount > 0 ? "primary" : "ghost"}
          surface="secondary"
          className={cn(
            "group shrink-0",
            filterActiveCount > 0 && "gap-1.5 pl-2.5 pr-1.5",
          )}
          aria-label={
            filterActiveCount > 0
              ? `Filters, ${filterActiveCount} active`
              : "Filters"
          }
          onClick={() => {
            haptic("light");
            onOpenFilters();
          }}
        >
          <Filter size={16} />
          {filterActiveCount > 0 && (
            <span
              className="inline-flex min-w-[1.125rem] h-[1.125rem] px-1 items-center justify-center rounded-pill surface-secondary group-hover:bg-primary group-hover:text-secondary text-[10px] font-mono leading-none m-state"
              aria-hidden="true"
            >
              {filterActiveCount > 9 ? "9+" : filterActiveCount}
            </span>
          )}
        </Button>
      )}
      {selectButton}
      <div className="pl-0.5 shrink-0">
        <Dropdown
          menu
          align="end"
          menuLabel="More options"
          options={moreOptions}
          value=""
          onChange={onMoreChoice}
          menuHeader={densityControl}
          renderTrigger={({ open, toggle, onKeyDown }) => (
            <Button
              type="button"
              size="iconSm"
              variant={open ? "primary" : "ghost"}
              className="shrink-0"
              haptic={false}
              aria-label="More options"
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={toggle}
              onKeyDown={onKeyDown}
            >
              <MoreHorizontal size={16} />
            </Button>
          )}
        />
      </div>
    </div>
  );

  const clearQuery = () => {
    changeQuery({ target: { value: "" } });
  };

  if (isDesktop) {
    return (
      <div data-slot="photos-toolbar" className="mb-6 space-y-3">
        <div className={cn(pillShell, "flex items-center whitespace-nowrap")}>
          <PhotosSearchInput
            id="photo-search"
            value={queryInput}
            onChange={changeQuery}
            placeholder="Search photos, for example “september 19” or “last summer”…"
            onClear={clearQuery}
          />
          {indexSlot}
          {iconButtons}
          <div className="shrink-0">
            <SegmentedControl
              options={segments}
              value={segment}
              onChange={onSegmentChange}
              surface="secondary"
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div data-slot="photos-toolbar" className="mb-6 space-y-3">
      {/* Top bar on small screens: Search bar + actions */}
      <div className={cn(pillShell, "flex items-center")}>
        <PhotosSearchInput
          id="photo-search-mobile"
          value={queryInput}
          onChange={changeQuery}
          placeholder="Search photos, for example “september 19” or “last summer”…"
          onClear={clearQuery}
        />
        {indexSlot}
        {iconButtons}
      </div>

      {/* Bottom bar on small screens: Category bar below the search bar */}
      <div className={cn(pillShell, "justify-center")}>
        <SegmentedControl
          options={segments}
          value={segment}
          onChange={onSegmentChange}
          surface="secondary"
          className="w-full"
        />
      </div>
    </div>
  );
}

export default memo(PhotosToolbar);

PhotosToolbar.propTypes = {
  segments: PropTypes.arrayOf(
    PropTypes.shape({
      value: PropTypes.string.isRequired,
      label: PropTypes.string.isRequired,
    }),
  ).isRequired,
  segment: PropTypes.string.isRequired,
  onSegmentChange: PropTypes.func.isRequired,
  query: PropTypes.string.isRequired,
  onQueryChange: PropTypes.func.isRequired,
  searchOpen: PropTypes.bool,
  onSearchOpenChange: PropTypes.func,
  selectMode: PropTypes.bool,
  onSelectModeChange: PropTypes.func,
  onOpenDates: PropTypes.func,
  onOpenFilters: PropTypes.func,
  filterActiveCount: PropTypes.number,
  columns: PropTypes.number,
  onColumnsChange: PropTypes.func,
  showSelect: PropTypes.bool,
  onRescan: PropTypes.func,
  rescanPending: PropTypes.bool,
  onOpenShortcuts: PropTypes.func,
  indexStatus: PropTypes.shape({
    finding: PropTypes.bool,
    reading: PropTypes.bool,
    foundCount: PropTypes.number,
    driveLabel: PropTypes.string,
    left: PropTypes.number,
  }),
  queryReset: PropTypes.number,
  queryDelay: PropTypes.number,
  onQueryInput: PropTypes.func,
  isDesktop: PropTypes.bool,
};

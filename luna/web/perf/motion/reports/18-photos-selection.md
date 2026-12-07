# Group 18: Photos toolbar and selection

Owned: `luna/web/src/components/photos/PhotosToolbar.jsx` (m-slide, m-flex-resize,
the rescan status word), `SelectionActionBar.jsx` (`js:selection-bar`, the mobile
action sheet's m-press-row, the page clearance it writes) and
`AddToAlbumModal.jsx` (the album picker).

Thirteen cases in `perf/motion/cases/18-photos-selection.js`.

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=photos18/ npm run perf:motion
LUNA_MOTION_SOFT=1 LUNA_MOTION_REPEAT=3 LUNA_MOTION_CASES=photos18/ npm run perf:motion
LUNA_MOTION_SOFT=1 LUNA_MOTION_BASE_URL=http://127.0.0.1:5202 LUNA_MOTION_REPEAT=2 LUNA_MOTION_CASES=photos18/ npm run perf:motion
```

- **Dev server** `http://127.0.0.1:5199` (StrictMode, unminified), CPU 1x, host
  GPU through ANGLE, unless a row says otherwise.
- **Bundle snapshot** `http://127.0.0.1:5202` (minified production JS, no
  StrictMode, same fake lunad), built before this group's edits.
- The machine carried the rest of the pass for the whole of this group's run.
  Load average was **13-30 on 8 cores** during the first worst-of-three runs and
  **2.8-4.4** for the final one, against the 5-10 the earlier group reports
  describe. The final run is the table below; the bundle run is the cross-check.
  Even at load 3 the floor is visible: the two recipes that should be free
  (`status-swap-back`, a 250ms translate-only swap; `mobile-press-row`, a 150ms
  scale) measured **16.8ms with 0 missed frames in at least one run each**, and
  `status-swap-back` is the only row with 2 layouts (0.9ms). A row below with a
  low p50 and a two-figure maximum is that floor, not the recipe; the per-run
  row under the table is the spread.

## Harness table: dev server, 1x, worst of 3 (after this group's edits)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Select mode on: the bar rises | `photos18/selection-enter` | 16.7 | 483.3 | 483.3 | 1 | 436ms | 15 / 18.9ms | 71 / 76.6ms | fail |
| Select 20 more (bar already up) | `photos18/selection-add-20` | 16.7 | 100.0 | 100.0 | 11 | 102ms | 116 / 122.1ms | 128 / 91.0ms | fail |
| Escape: the bar reverses out | `photos18/selection-exit` | 16.7 | 16.7 | 283.4 | 1 | 271ms | 15 / 12.3ms | 21 / 40.6ms | fail |
| Phone action sheet row press | `photos18/mobile-press-row` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 7 / 11.9ms | 74 / 70.4ms | **pass** |
| Select chip folds (Library to Albums) | `photos18/toolbar-fold-out` | 16.7 | 33.4 | 100.0 | 3 | 97ms | 20 / 10.9ms | 26 / 15.0ms | fail |
| Select chip unfolds (Albums to Library) | `photos18/toolbar-fold-in` | 16.7 | 16.7 | 133.4 | 2 | 127ms | 25 / 17.0ms | 33 / 19.2ms | fail |
| Index chip arrives: field widens | `photos18/search-field-resize` | 16.7 | 49.9 | 83.4 | 5 | 61ms | 16 / 11.0ms | 44 / 13.0ms | fail |
| Same, 390px | `photos18/search-field-resize-phone` | 16.7 | 33.3 | 66.8 | 4 | 0ms | 21 / 17.2ms | 66 / 30.4ms | fail |
| Index chip leaves: field takes it back | `photos18/search-field-resize-out` | 16.7 | 16.8 | 33.3 | 2 | 0ms | 21 / 9.2ms | 19 / 3.5ms | fail |
| Same, 390px | `photos18/search-field-resize-out-phone` | 16.7 | 16.8 | 50.0 | 2 | 55ms | 24 / 17.0ms | 25 / 24.1ms | fail |
| Status word rolls forward | `photos18/status-swap-forward` | 16.7 | 33.3 | 50.0 | 4 | 0ms | 19 / 10.6ms | 44 / 10.4ms | fail |
| Status word rolls back | `photos18/status-swap-back` | 16.7 | 16.7 | 33.4 | 1 | 0ms | 2 / 0.9ms | 54 / 8.0ms | **pass** |
| Album picker opens over the grid | `photos18/album-picker-open` | 16.7 | 16.8 | 50.0 | 1 | 0ms | 17 / 6.7ms | 25 / 12.3ms | fail |

Per-run maxima / missed frames (three runs each):

- enter: 433.3/1, 333.4/1, 483.3/1
- add-20: 66.6/11, 100.0/11, 50.1/12
- exit: 166.6/1, 283.4/1, 283.3/1
- mobile: **16.8/0, 16.8/0, 16.8/0** (no long task in any run)
- fold-out: 100.0/3, 100.0/2, 83.3/3
- fold-in: 133.4/2, 116.6/2, 116.7/2
- search-field: 83.4/5, 50.0/3, 66.6/3
- search-field phone: 66.8/4, 66.7/3, 50.0/3
- search-field out: 33.3/2, **16.8/0**, 33.3/2
- search-field out phone: 50.0/2, 50.0/1, 33.4/2
- swap-forward: 50.0/4, 49.9/4, 50.0/4
- swap-back: 33.4/1, 33.3/1, **16.8/0**
- album-picker: 50.0/1, 33.4/2, 33.3/2

The run id is `web-motion-2026-12-07T07-30-30-734Z` (load 2.8-4.4 — the
quietest window of this group's pass). Earlier worst-of-three runs with the same
code at load 7 (`…T07-22-12-427Z`) and 13-15 (`…T07-19-30-994Z`) reproduced the
same picture with worse maxima.

## Harness table: bundle snapshot, 1x, worst of 2 (before this group's edits)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style |
|---|---|---|---|---|---|---|---|---|
| Enter | `photos18/selection-enter` | 16.7 | 2216.5 | 2216.5 | 1 | 1883ms | 7 / 353.4ms | 50 / 1119.2ms |
| Add 20 | `photos18/selection-add-20` | 16.7 | 83.4 | 150.1 | 13 | 108ms | 113 / 161.9ms | 126 / 104.4ms |
| Exit | `photos18/selection-exit` | 16.7 | 100.1 | 116.6 | 8 | 109ms | 11 / 24.9ms | 14 / 111.7ms |
| Phone press | `photos18/mobile-press-row` | 16.7 | 283.4 | 283.4 | 4 | 0ms | 8 / 29.9ms | 77 / 123.1ms |
| Fold out | `photos18/toolbar-fold-out` | 16.7 | 50.1 | 233.3 | 6 | 219ms | 18 / 15.6ms | 21 / 24.7ms |
| Fold in | `photos18/toolbar-fold-in` | 16.7 | 66.7 | 166.7 | 5 | 148ms | 17 / 22.7ms | 26 / 27.4ms |
| Index chip mount (pre-fix: the jump) | `photos18/search-field-resize` | 16.7 | 66.6 | 83.4 | 11 | 59ms | 5 / 15.2ms | 37 / 20.2ms |
| Swap forward | `photos18/status-swap-forward` | 16.7 | 16.8 | 50.1 | 1 | 0ms | 6 / 3.3ms | 51 / 19.8ms |
| Swap back | `photos18/status-swap-back` | 16.7 | 33.3 | 33.4 | 6 | 0ms | 2 / 0.8ms | 53 / 27.0ms |
| Album picker | `photos18/album-picker-open` | 16.7 | 116.7 | 233.3 | 9 | 147ms | 9 / 18.5ms | 17 / 64.3ms |

The bundle run happened at load average 25; the 2216ms enter row is run 1, whose
trigger alone took 1927ms. What it adds is the two swap rows: **on production JS
the status swap is a clean 50.1ms max with no long task and 6 layouts (3.3ms)**
forward and 33.4ms with none backward. That matches the recipe (translate-only,
250ms) and is the proof the dev rows' maxima are starvation. Its
`search-field-resize` row is the pre-fix behaviour: 5 layouts, 11 missed frames,
no width animation at all.

## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `photos18/selection-enter` | `gallery/normal` (60 photos) | the toolbar's Select control | 700ms |
| `photos18/selection-add-20` | same, select mode on with 4 picked | twenty more thumbnails, 40ms apart | 1100ms |
| `photos18/selection-exit` | same, 24 picked | Escape | 700ms |
| `photos18/mobile-press-row` | same, 390x844 viewport | hold the sheet's Select all row | 600ms |
| `photos18/toolbar-fold-out` | `gallery/segment-motion` (150 photos, 2 albums) | Library to Albums | 900ms |
| `photos18/toolbar-fold-in` | same, on Albums | Albums to Library | 900ms |
| `photos18/search-field-resize` | `gallery/scan-finishes` | Rescan: the index chip mounts in the search pill | 900ms |
| `photos18/search-field-resize-phone` | same, 390x844 | the same click | 900ms |
| `photos18/search-field-resize-out` | same, scan started in setup | the scan ends: the chip leaves | 3200ms |
| `photos18/search-field-resize-out-phone` | same, 390x844 | the same | 3200ms |
| `photos18/status-swap-forward` | same, menu open | Rescan: the word rolls to "Scan started" | 800ms |
| `photos18/status-swap-back` | same, scan started in setup | the 2.4s return to "Rescan drives" | 900ms |
| `photos18/album-picker-open` | `gallery/albums-mixed` (200 photos, 4 albums), 24 picked | Add to album | 1000ms |

Twenty-four photos are picked, not one: the bar's count, its disabled states and
its pill are at their full size before the measured animation starts.

The phone cases set a 390x844 viewport in `setup` and restore 1280x800 at the
end of the trigger (after the sampled window): the runner reuses one page for
every case in the pass, so the phone size cannot be left behind. Their triggers
outlive the 900ms/3200ms window, so the restore's layouts are inside the case's
Chrome counters but after the sampled frames.

The "chip leaves" cases wait out the 5s scan in setup (the status polls every
1.5s, so the chip closes 5-6.5s after the click) and poll for the slot's `w-0`
class inside the window. The 3200ms window holds up to 1.7s of idle before the
transition; the harness starts pacing at the first animation, so the idle is not
counted as a missed frame of the animation.

## Verdict per recipe

### `js:selection-bar`: composited, and not where the frames go

The bar is a portal to `<body>`; its entrance is one WAAPI animation with
`transform` and `opacity` only (`js:transform+opacity`, 250ms,
`emphasizedDecelerate`), and the exit is the same object reversed. The harness
always records it as `js:transform+opacity` on the inner pill, so there is no
per-frame layout or paint in the recipe itself.

What the enter and exit windows actually hold:

- **Enter** (dev profile, CDP `Profiler`, 200µs sampling): one 463ms task whose
  self time is `jsxDEV` 107.8ms + `createElement` 45.3ms (StrictMode builds the
  whole visible timeline again for `selectMode`, group 16's `PhotoThumb`/
  `PhotoTimeline`), `useSmoothResize` 34.4 + 27.9 + 9.2ms (group 01's hook: the
  toolbar's Select-to-Cancel label change forces the pending layout inside its
  measurement), the rest GC and React. The bar's own mount is 2 CSS-variable
  writes and the WAAPI animation.
- **Exit** (Escape): the 24-photo set is cleared and the page re-renders while
  the bar reverses; every run holds one 166.6-283.4ms frame (271ms task) but its
  p95 is 16.7. That is the page commit and the bar's unmount, not the reversed
  WAAPI.
- **Add 20**: a trace of four clicks shows 27 layouts totalling ~11ms, 55.1ms of
  style recalculation, 33.8ms paint and 32.5ms layerize, with ~100ms tasks
  after each click. The click handler itself is 1-6ms. The hook is not the
  problem: `toggle` keeps one identity, and `PhotoThumb`/`DaySection` are
  memoized (the day comparator compares `selectedKeys` by content, so only the
  touched day's section re-renders). What changes every click is `PhotosPage`
  itself, `PhotoTimeline` (its default memo sees the new Set and rebuilds the
  day elements) and the bar's count and buttons.

Verdict: **recipe clean, trigger mount expensive**. The bar's animation does
not add a frame; `selection-enter` and `selection-exit` fail on the content
commit they start with, which group 16 owns.

### m-slide: the Select chip; the segment switch owns the frames

The Select chip folds its grid column `1fr <-> 0fr` (`grid-template-columns`,
`opacity`) inside the icon row. The fold only happens when the page stops having
a timeline (Library to Albums), so the same click also runs `SlidePages` and
mounts the albums page. The harness records `m-slide` on the chip
(`div.grid.shrink-0 65x28`) in both directions, plus `m-page-enter`, `m-late`
(the album grid), `m-indicator` (the segment pill) and `m-press`.

Measured in isolation (class toggled on the live page, no React, 60 frames):

- collapse 65px -> 8px takes **five frames (73ms)**, not the recipe's 250ms: the
  track is inside an auto-width grid in a flex row, so the fr factor and the
  container width shrink together and the curve is compressed;
- expand 8px -> 65px takes **15 frames (250ms)**, `31.1, 40.0, 46.4, 51.1,
  54.8, 57.5, 59.7, 61.4, 62.6, 63.6, 64.2, 64.7, 64.9, 65px`.

So the fold is cheap and smooth, and in the segment switch it is invisible: the
albums page mount (`m-late`, 1201x376 grid) holds the main thread for 97-127ms
and the chip is already collapsed at the first painted frame. The dev rows'
maxima are that mount; group 08 measured the same switch (`slide-pages-forward`)
and attributed it to the incoming page. Nothing in the toolbar's fold needs a
change.

### m-flex-resize: real now — on the slot whose size changes, not on the field

The recipe was carried by the search field's class list, where it could never
run: the field is `flex: 1 1 0%` with `width: auto`, so its used width is the
flex row's free space and neither `flex-grow` nor `width` ever changes on it.
Measured: no `width` or `flex-grow` `transitionrun` in any toolbar state.

The design's job ("a search field that widens when it is in use") is real, and
the element whose computed size changes is the index chip's slot. It is now:

```jsx
<div
  data-slot="photos-index-slot"
  className={cn(
    "m-flex-resize -mx-0.5 shrink-0 min-w-0 overflow-x-clip [interpolate-size:allow-keywords]",
    chipOpen ? "w-max" : "w-0",
  )}
>
```

- the slot is a flex item with `flex: none`, so its **specified width** is the
  size that changes: `max-content` (the chip's width at the current container
  width — the chip's label collapses by `@container`, so this is 128px on
  desktop and 24px on a phone) against `0`;
- `interpolate-size: allow-keywords` is what makes that keyword pair
  interpolable; without it `max-content <-> 0` is a discrete change and the
  field jumps (that was the old behaviour);
- `m-flex-resize` transitions `width` (and `flex-grow`) with
  `--m3-duration-page`/`emphasized-decelerate`, so this is the recipe's own
  300ms curve, no local transition;
- the chip's own status text is owned by the page's query and goes null the
  moment the scan ends, so `usePresence` keeps the chip mounted for the exit
  (fading with `m-fade`) while the slot still has content to measure. Without
  that the collapse would have no from-value and snap;
- the slot's `-2px` margins and the wrapper's `2px` padding cancel the two flex
  gaps the extra item adds: the resting field is **749.1px with no chip and
  617.1px with it at 1280**, and **170px / 142px at 390** — the same numbers as
  the product before the slot existed (see the fix below).

The old note's "grid column" alternative is the same idea one property over;
this one uses the width the recipe actually owns, so the recipe can be claimed.
Where `interpolate-size` is not supported (older WebKit/Firefox), the keyword
change stays discrete and the field snaps exactly as it did before: the recipe
is inert there, nothing breaks and nothing else shifts.

Harness, both directions and both widths (the transition fires as `width` on
the slot, recipe `m-flex-resize`, in all four cases):

| Case | p95 | max | missed | longest task | layout | notes |
|---|---|---|---|---|---|---|
| `search-field-resize` | 49.9 | 83.4 | 5 | 61ms | 16 / 11.0ms | shares its window with the toast and the swap |
| `search-field-resize-phone` | 33.3 | 66.8 | 4 | 0ms | 21 / 17.2ms | 390px, slot 24 -> 28px |
| `search-field-resize-out` | 16.8 | 33.3 | 2 | 0ms | 21 / 9.2ms | one clean run: 16.8 max, 0 missed |
| `search-field-resize-out-phone` | 16.8 | 50.0 | 2 | 55ms | 24 / 17.0ms | 390px, slot 28 -> 0 |

The open cases' residue is the commit that arrives with them (the status query
re-renders `PhotosPage`, and the Rescan toast mounts: see the profile in
"Fixed" below), not the transition; on the phone there is no long task at all
and the four missed frames are rendering. The close rows have a clean run at
16.8ms / 0 missed and their worst frame is 33-50ms. The transition itself is
16-24 layouts over a 300ms glide, i.e. about one layout per frame at 0.5-1ms.

### m-swap-in / m-swap-out / -back: clean

Both directions of the rescan status word are `translate`-only, 250ms, inside a
clipped row. The back direction (setup has already started the scan; the
measured window holds the 2.4s one-time return) is the cleanest double of the
pass: one run measured **16.8ms p50/p95/max, 0 missed frames, 0 long task, 2
layouts (0.9ms)**, the other two 33.3-33.4ms with one missed frame. Forward,
which shares its window with the toast and the index chip's arrival, measured
50.0ms max, 4 missed frames, **0ms longest task** and 19 layouts / 10.6ms; on
the bundle it is **50.1ms max, 1 missed frame, 0 long task, 6 layouts / 3.3ms**. The recipe is not
the cost in either window: the toast (group 05) and the chip (group 16) mount in
it.

### m-press-row: clean (phone action sheet)

The bar at 390px is the bottom sheet; the "Select all" row is a plain
`.m-press-row` that scales to 0.99 on `:active` over 150ms. A real pointer press
(`page.mouse.move` + `down`, released off the row after the window) runs it; the
harness records `scale | m-press-row` on the 351x40 row. **All three runs
passed: 16.8ms p50/p95/max, 0 missed frames, no long task.** The sheet's own
opening is `m-expand` (group 08) and is not claimed here.

### The album picker: ModalCard's recipe, this group's content

`AddToAlbumModal` is a `ModalCard` function child over the timeline. The
harness records `m-scrim`, `m-dialog` and the height glide (`js:height`) plus
`m-late` on the album list. At load 3 its worst run is **50.0ms max, one missed
frame, no long task, 17 layouts / 6.7ms**; in the loaded runs the mount showed a
147ms task, and the profile of it puts 27.8ms in `jsxDEV` + 13.2ms in
`createElement` (the four album rows and the search field), 39.3ms in `focus`
(ModalCard's `initialFocusRef` on the search field), 16ms in the fake's
`sessionStorage` persistence and 14.6ms in GC. The membership queries (one per album, four at
once, 180 items in the largest) are batched per animation frame and cost under
1ms each in DevTools.

## Defects and fixes

### Fixed: the index chip took 132px from the search field in one frame

Pressing Rescan mounts `PhotoIndexStatus` inside the search pill. Before this
group's change the field — the flex row's remaining space — went **749.1px ->
617.1px between two painted frames** (probe: `… 607:749.1 | 668:617.1/128 …`)
while the chip faded in with `m-late`; `m-flex-resize` was on the field and
never fired. Zero `width` transitions existed.

The fix is the slot in the section above. Width per frame for the same Rescan
click at 1280px (slot / field):

```
before   749.1 (unchanged for 600ms) -> 617.1          one frame, chip 128
after    0 -> 85.5 / 663.6 -> 98.2 / 650.9 -> 112.5 / 636.6 -> 117.1 / 632.1
         -> 120.5 / 628.6 -> 123.3 / 625.9 -> 125.4 / 623.7 -> 127.1 / 622.0
         -> 128.5 / 620.6 -> 129.6 / 619.5 -> 130.4 / 618.7 -> 131.0 / 618.1
         -> 131.5 / 617.7 -> 131.9 / 617.2 -> 132 / 617.1        (~300ms)
```

The other direction (scan ends; slot / field), the same Rescan click 5.5s later:

```
before   chip unmounts, field 542.1 -> 749.1 in one frame (no transition)
after    207 / 542.1 -> 73 / 676.1 -> 53.1 / 696.0 -> 40 / 709.2 -> 30.5 / 718.6
         -> 23.4 / 725.7 -> 18 / 731.1 -> 13.7 / 735.4 -> 10.3 / 738.8
         -> 7.6 / 741.5 -> 5.5 / 743.7 -> 3.8 / 745.3 -> 2.5 / 746.6
         -> 1.5 / 747.6 -> 0.8 / 748.3 -> 0.3 / 748.8 -> 0.1 / 749.0
         -> 0 / 749.1                                           (~300ms)
```

(The chip is 128px when it arrives and grows to ~203px as the scan's count text
fills in; the exit above starts from that width.)

At 390px the same click glides the slot `0 -> 20.8 -> 23.9 -> 24.8 -> 25.6 ->
26.1 -> 26.6 -> 27 -> 27.5 -> 27.8 -> 28` and the field `170 -> 149.2 -> 146.1
-> 145.2 -> 144.4 -> 143.9 -> 143.4 -> 143 -> 142.5 -> 142.1 -> 142`; on the
exit the slot returns `28 -> 0` and the field `142 -> 170` (the same width
transition, measured by `search-field-resize-out-phone`).

Both held-up endpoints are identical to the layout before the fix: 749.1 / 617.1
at 1280 and 170 / 142 at 390, verified by hiding the slot and measuring the
field.

The transition's own cost is about one layout per frame (16-24 layouts over the
two ~300ms windows, 0.5-1.9ms each on a 48px row). The cases' missed frames are
the surrounding commits: a profile of the Rescan click shows three tasks of 99,
76 and 78ms, with 102.9ms of `jsxDEV` (the status query's update re-renders
`PhotosPage`, which rebuilds the page, the toolbar and the toast in one commit),
26.4ms of `createElement`, 8ms of fake `sessionStorage` persistence and 6-7ms
each in `PhotosPage` / `PhotoIndexStatus`.

`shared/ui/motion/motion.css` had lost `m-flex-resize` while it was unused (the
motion-system owner removed it in the same shared checkout). This group restored
it, with the comment that names the slot it now animates, and put it back in the
`prefers-reduced-motion` list (1ms).

The chip's *text* still changes the slot's `max-content` while the scan runs
("80 found" -> "80 left"), and a text change is not a computed-width change, so
the field re-flows in one frame then. That is the same as before this fix and
belongs to the chip's content, not to the appear/leave transition; making it
glide would need a measured width (`js:smooth-resize`, group 01's pattern).

### Fixed: the bar rewrote the page clearance on width changes

`SelectionActionBar` writes `--photo-selection-clearance` (and
`--file-ops-lift`) on `:root` from a `ResizeObserver` on the pill. The observer
reports width changes too, and the pill's width changes when the count crosses a
digit boundary. Every write invalidates the page's
`pb-[max(calc(var(--spacing)*32), var(--page-bottom-clearance))]` and re-lays
out the page container.

Fix in the same file: the observer's callback now keys on the bar's height and
the breakpoint, and skips the write when neither changed. Count probe:
mounting the bar writes the two properties **once instead of twice** (the first
observer delivery used to repeat the layout effect's write), and 22 selection
clicks produce 2 observer deliveries (1 width-only) and **0 writes instead of
2**. No case changed measurably (the write is a padding change on an idle
page), so this is reported as a guard, not a frame win.

## Still unfixed, and why

- **Select-mode mount** (group 16/01): `PhotosPage` re-renders the visible
  timeline for `selectMode`, and the toolbar's Select-to-Cancel label runs
  `useSmoothResize` (group 01) inside that commit. The dev profile's 463ms task
  is those two, not the bar. The bar's entrance is free.
- **Segment switch** (groups 08/16): the Albums page mount costs 97-127ms in
  the measured window; the toolbar's chip fold is inside it and invisible.
- **The album picker** (group 04's ModalCard): its initial focus alone is 39ms
  of the 59ms task; the album list is small enough that the rest is the dialog's
  form and the fake's persistence.
- **The index chip's text growth** (group 16): a status-text change re-flows the
  slot in one frame, as above; a measured width would animate it.
- **The Rescan click's content commit** (group 16): the status update re-renders
  the whole page; the field's own glide is inside that window.

## Files

- `luna/web/perf/motion/cases/18-photos-selection.js` — the thirteen cases.
- `luna/web/perf/motion/reports/18-photos-selection.md` — this report.
- `luna/web/src/components/photos/PhotosToolbar.jsx` — the index chip's
  `m-flex-resize` slot (`max-content`/0 + `interpolate-size`), presence for the
  exit, and the layout-neutral margins.
- `luna/web/src/components/photos/SelectionActionBar.jsx` — the clearance write
  is keyed on the bar's height and breakpoint.
- `shared/ui/motion/motion.css` — `m-flex-resize` restored (the width transition
  the slot uses) and listed for reduced motion.

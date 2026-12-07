# Group 16: the Photos timeline

Owned: `luna/web/src/pages/PhotosPage.jsx` and
`luna/web/src/components/photos/{PhotoTimeline,PhotoThumb,PhotoIndexStatus,PhotosFilterSheet,DayJumpModal}.jsx`.
Ten cases in `perf/motion/cases/16-photos-timeline.js`.

The brief lists m-expand, m-skeleton, m-check, m-press-row, m-late and
m-page-enter plus `js:timeline-scroll`. Two of those recipes are not in these
files at all, and no case claims them:

- **m-skeleton**: no Photos surface has a skeleton. A loading library is
  `PhotosLoadingStatus` (a spinner + label), and a running scan is a Card plus
  the toolbar's index chip; `gallery/scan-running` shows both. Skeleton coverage
  belongs to the groups that own one (06/12/13/24).
- **m-press-row**: only `SelectionActionBar.jsx` uses it (group 18's file).
  `PhotoThumb` presses with `m-press` (group 01's recipe).

The other recipes are proved through the cases below: m-expand (a date cluster,
and the filter-chip row), m-check (a thumbnail's selection badge), m-late (the
scan chip arriving), m-page-enter (the route's mount) and `js:timeline-scroll`
(a real wheel and a flick).

## How this was run

```sh
cd luna/web
# bundle snapshot (the pass's shared baseline), GPU through ANGLE
LUNA_MOTION_SOFT=1 LUNA_MOTION_BASE_URL=http://127.0.0.1:5202 \
  LUNA_MOTION_CASES=photos/ LUNA_MOTION_REPEAT=3 npm run perf:motion
# this group's own build of the same perf config, GPU, from this working tree
npx vite build --config vite.perf.config.js --outDir /tmp/opencode/dist-g16
npx vite preview --outDir /tmp/opencode/dist-g16 --port 5209
LUNA_MOTION_SOFT=1 LUNA_MOTION_BASE_URL=http://127.0.0.1:5209 \
  LUNA_MOTION_CASES=photos/ LUNA_MOTION_REPEAT=3 npm run perf:motion
```

- **Raster: GPU (ANGLE) in every table below.** Nothing here is a SwiftShader
  number. Thumbnails are inline SVG data URLs, so decode is not free even on
  the GPU.
- The bundle snapshot at 5202 was built before this group's edits; it is the
  **before** column. Because it may not be rebuilt, the **after** column is a
  private build of the same `vite.perf.config.js` (the fake, `DEV` forced true,
  minified, no StrictMode) from this working tree, served on 5209. It contains
  every worker's uncommitted edit in the tree, not only mine; the only photos
  files it changes are `PhotoTimeline.jsx` and `PhotosFilterSheet.jsx`.
- **The machine was not quiet.** The before run (`g16-bundle-x3`) ran at load
  average 8-13 on 8 cores; the after run (`g16-after-x3`) at 16-29, with up to
  six other browsers and two other builds alive. A later re-run of the *before*
  snapshot at load 27 produced a 333ms frame and 185ms of layout on the filter
  sheet, i.e. three times its own earlier numbers with the same code. The
  after table is therefore **not load-matched** and its absolute numbers are
  inflated; the load-matched evidence for the two fixes is the interleaved A/B
  below (three rounds of each tier, alternating, load 25), plus the traces.
  That after build was taken with 4-day slices; the shipped code slices 8 days,
  which changes only that build's deferred commits, not the first paint.
- The dev server (5199) was used only for mechanism traces. It is a poor tier
  for this group: StrictMode doubles the photo grid's render, and the dev-only
  `Agentation` toolbar (bundled into the perf build too, because that config
  forces `import.meta.env.DEV`) runs a 88-164ms timer on route changes. That
  timer is in every page-enter number on dev and cannot be attributed to the
  app from the bundle (it is inlined there).
- Cases run one at a time; every suspect was repeated three times and the
  runner reports the worst run (the per-run maxima are listed).

## Harness table: bundle snapshot, GPU, 1x, worst of 3 (before)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Photos route opening (60 photos, 59 days) | `photos/page-enter` | 16.7 | 16.8 | 83.3 | 3 | 70ms | 44 / 41.9ms | 80 / 40.0ms | fail |
| Date cluster folding, 817 photos loaded | `photos/timeline-collapse-day` | 16.7 | 33.3 | 50.0 | 4 | 52ms | 15 / 28.6ms | 17 / 10.2ms | fail |
| Date cluster unfolding | `photos/timeline-expand-day` | 16.7 | 16.8 | 33.4 | 1 | 0ms | 15 / 26.1ms | 16 / 5.7ms | **pass** |
| One thumbnail checked (60-photo grid) | `photos/select-thumb` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 18 / 10.9ms | 20 / 6.4ms | **pass** |
| Scan chip arriving (Rescan) | `photos/index-status-rescan` | 16.7 | 16.7 | 33.3 | 1 | 0ms | 6 / 4.2ms | 55 / 15.4ms | **pass** |
| Filter sheet opening | `photos/filter-sheet-open` | 16.7 | 83.3 | 100.0 | 9 | 97ms | 15 / 42.5ms | 75 / 69.5ms | fail |
| Filter applied, chips unfold | `photos/apply-filter` | 16.7 | 16.8 | 33.4 | 1 | 0ms | 27 / 17.6ms | 35 / 31.9ms | fail (1 of 3 runs 4 missed) |
| Day-jump dialog opening | `photos/day-jump-open` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 6 / 2.4ms | 22 / 9.5ms | **pass** |
| Slow wheel through 150 photos | `photos/scroll-wheel` | 16.7 | 16.8 | 33.4 | 3 | 0ms | 20 / 19.4ms | 50 / 21.9ms | fail |
| Fast flick through 150 photos | `photos/scroll-flick` | 16.7 | 16.8 | 33.4 | 3 | 0ms | 15 / 19.9ms | 30 / 15.7ms | fail |

Per-run maxima / missed (page-enter, collapse, expand, select, index, filter,
apply, jump, wheel, flick):

- page-enter 83.3/3, 66.7/3, 83.3/4
- collapse 16.8/0, 16.8/0, 50.0/4
- expand 16.7/0, 33.4/1, 16.8/0
- select 16.7/0, 16.8/0, 16.8/0
- index 16.8/0, 33.3/1, 33.3/1
- filter sheet 100.0/9, 49.9/3, 33.3/2
- apply 33.4/1, 33.3/1, 33.4/4
- jump 16.8/0, 16.8/0, 16.8/0
- wheel 33.4/3, 33.3/2, 16.8/0
- flick 16.8/0, 33.4/3, 33.4/6

## Harness table: this group's build, GPU, 1x, worst of 3 (after, load 16-29)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Photos route opening | `photos/page-enter` | 16.7 | 33.4 | 66.7 | 4 | 57ms | 29 / 44.3ms | 63 / 47.7ms | fail |
| Date cluster folding | `photos/timeline-collapse-day` | 16.7 | 33.3 | 66.7 | 6 | 59ms | 12 / 16.8ms | 12 / 4.8ms | fail |
| Date cluster unfolding | `photos/timeline-expand-day` | 16.7 | 100.0 | 100.0 | 8 | 83ms | 5 / 12.4ms | 6 / 4.5ms | fail |
| One thumbnail checked | `photos/select-thumb` | 16.7 | 33.4 | 100.1 | 3 | 94ms | 15 / 24.8ms | 16 / 20.4ms | fail |
| Scan chip arriving | `photos/index-status-rescan` | 16.7 | 16.8 | 33.3 | 1 | 0ms | 7 / 5.1ms | 54 / 15.7ms | **pass** |
| Filter sheet opening | `photos/filter-sheet-open` | 16.7 | 50.0 | 116.7 | 6 | 107ms | 12 / 50.0ms | 32 / 41.0ms | fail |
| Filter applied | `photos/apply-filter` | 16.7 | 33.4 | 100.0 | 10 | 0ms | 22 / 33.3ms | 29 / 59.7ms | fail |
| Day-jump dialog | `photos/day-jump-open` | 16.7 | 33.3 | 83.3 | 2 | 87ms | 6 / 12.7ms | 24 / 18.8ms | fail |
| Slow wheel | `photos/scroll-wheel` | 16.7 | 83.3 | 116.6 | 22 | 127ms | 17 / 82.8ms | 27 / 45.6ms | fail |
| Fast flick | `photos/scroll-flick` | 33.3 | 116.7 | 133.3 | 23 | 105ms | 16 / 128.5ms | 17 / 115.0ms | fail |

This table is **not evidence of a regression** and not evidence of much else:
it ran while other workers built and measured (load 16-29). The tell is
`photos/timeline-expand-day`, which this group's edits do not touch (the fold's
recipe and markup are unchanged; only the clip property moved): 33.4ms and 1
missed frame before, 83-100ms and 8 missed after. A later before-snapshot run
at load 27 also showed 333.4ms and 12 missed frames where the same code had
measured 100.0 and 9. The interleaved A/B below is the usable comparison.

## Load-matched A/B (three rounds per tier, alternating, load 25)

Each cell is one full case run: max frame / missed frames / longest task /
layout count and time.

| Case | tier | round 1 | round 2 | round 3 |
|---|---|---|---|---|
| `photos/page-enter` | before | 183.3 / 6 / 159ms / 46, 83.0ms | 266.6 / 13 / 203ms / 45, 153.1ms | 166.6 / 8 / 124ms / 46, 70.2ms |
| `photos/page-enter` | after | 66.7 / 6 / 54ms / 25, 39.7ms | 116.7 / 8 / 82ms / 26, 43.5ms | 300.0 / 10 / 252ms / 24, 68.4ms |
| `photos/filter-sheet-open` | before | 166.7 / 11 / 150ms / 15, 65.1ms | 116.7 / 10 / 143ms / 15, 62.8ms | 116.7 / 9 / 101ms / 15, 55.3ms |
| `photos/filter-sheet-open` | after | 150.0 / 5 / 134ms / 13, 70.9ms | 216.7 / 9 / 196ms / 12, 87.9ms | 200.0 / 4 / 208ms / 13, 114.9ms |

Even at load 25, the page-enter rows separate on the metric that load cannot
move - **46 layouts before, 24-26 after**, in every round - because the first
commit mounts 10 day sections instead of 36. The frame and task columns swing
by 100-250ms between rounds in both tiers (the third after round hit a 252ms
task with fewer layouts than either before round), so only the layout count is
signal at this load.

The filter-sheet rows do not separate: the map's move is a *timing* change,
not a reduction, and the sheet's own mount (60-100ms of React work) dominates
both tiers. See the LoAF trace under the fix.

An earlier A/B at load 17-22 on the same two cases (a build with 4-day slices
instead of 8) gave the same shape for page-enter - 46/45/46 layouts and
130-170ms tasks before, 30/31/30 layouts and 0-71ms tasks after.

The full after suite was run twice more at load 16-29. The last run
(`g16-after-final`, final code) recorded a **1466ms frame** in
`photos/timeline-expand-day`, a case these edits do not change (only the clip
property moved), with 24ms of layout in the whole window: that is a stalled
machine, not a page. The after table above is the load-16 run of a build with
4-day slices; the final build differs only in slice size.

A final mechanics run on the shipped build (`g16-final-check`, load 24) ran all
ten cases with 0 errors and every claimed recipe present (`m-page-enter`,
`m-expand`, `m-check`, `m-late`, and `m-fade` as the scrolls' only animation);
its frame numbers are not usable and are not quoted.


## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `photos/page-enter` | `dashboard/calm` | the Photos nav link, from the Dashboard | 1200ms |
| `photos/timeline-collapse-day` | `gallery/huge-library` (30,000 photos; 817 loaded as 97 days, 46,740px of timeline) | the chevron on a day in the middle of the timeline | 800ms |
| `photos/timeline-expand-day` | same, collapsed in setup | the same chevron | 800ms |
| `photos/select-thumb` | `gallery/normal` (60 photos, 59 days) | Select, then one tap on a cell | 500ms |
| `photos/index-status-rescan` | `gallery/scan-finishes` | More options -> Rescan drives (a 5s scan) | 900ms |
| `photos/filter-sheet-open` | `gallery/normal` | the toolbar's Filters button | 900ms |
| `photos/apply-filter` | `gallery/normal`, sheet open in setup | Videos, then Apply | 1200ms |
| `photos/day-jump-open` | `gallery/segment-motion` (150 photos, 61 days) | More options -> Jump to a day | 700ms |
| `photos/scroll-wheel` | `gallery/segment-motion`, both pages loaded | 14 wheel notches x 320px, 70ms apart | 1600ms |
| `photos/scroll-flick` | same | 14 wheel events x 700px back to back | 1600ms |

Sizes are measured, not guessed: `gallery/normal` lays out 59 day sections in
16,837px; after eight page loads `gallery/huge-library` holds 97 days and 817
photos in 46,740px; `gallery/segment-motion` holds 61 days and 150 photos in
17,406px. The filter sheet is 7 sections, 43 buttons, 297 nodes, 707x640.

**Harness caveat for the 30,000-photo scenario.** The dev fake keeps its world
in `sessionStorage` (`src/dev/boot.js` `keepWorld`) and re-serialises the whole
world on the main thread 300ms after any request batch. With `gallery/huge-library`
that is a **600-900ms task**: a scroll through it measured 599ms and the filter
sheet 556ms, all of it the fake. The cluster cases use the huge library because
the fold itself makes no request (and the setup waits 1.6s for the save to
finish); the scrolling, filter and mount cases use the 60- and 150-photo
libraries so the window measures the page. Anyone running a request-heavy case
on `gallery/huge-library` is measuring `persist.js`, not the app.

## Verdict per recipe

### m-page-enter: the fade is free, the mount is not

`m-page-enter` is an opacity animation on the page wrapper (1265x800): 8
layouts, no task, on Settings (group 08) and never a frame of its own here.
Everything in the page-enter row is the Photos mount: 44 layouts and 41.9ms of
layout on the bundle, and a 56-73ms task that is the timeline's *deferred*
render, not the fade. The trace (in-page rAF sampler, counts per 40ms, bundle
before):

```
+278ms  36 day sections, 10,286px   (first commit)
+427ms  59 day sections, 16,837px   (one deferred commit for the other 23 days)
```

and the task was a single `TimerHandler:setTimeout` (React's transition render)
of **56, 62, 63 and 73ms** over four bundle rounds, with only 5-7ms of render
and 3-5ms of layout inside it: it is JavaScript, and it is the day sections.

### m-expand: a cluster in a 46,740px timeline folds in a frame or two

Collapse and expand of a mid-timeline day (398px tall, 3-9 photos) measured
16 layouts / 16-35ms of layout across the whole 800ms window, i.e. about
**2.5ms a layout and under one layout per frame**, on the before snapshot. The
fold itself is clean in the expand direction (3 of 3 runs pass) and near-clean
in the collapse (2 of 3; the third had a 52ms task whose profile is ~30ms of
`ha haptic` + React and no layout). The recipe is not the cost; the paint of a
long page moving under the sticky headers is.

The filter chips are the same recipe at 36px tall and were recorded animating
in `photos/apply-filter` (`grid-template-rows` on a 1201x0 box) with the list
re-query.

### m-check: free

The badge is a 14x14 `<span>` transitioning scale and opacity; all three runs
of `photos/select-thumb` pass (16.7-16.8ms, 0 missed, 10.9ms of layout for the
whole window). The one 150ms outlier in the before table was the machine.

### m-late: the scan chip lands clean

`photos/index-status-rescan` recorded the chip's `m-late` (opacity + 4px
translate) together with the toolbar's swap (`m-swap-out`/`m-swap-in`, group
18) and the toast: 16.7-16.8ms frames, 0 missed in 2 of 3 runs, 1 in the third,
6 layouts / 4.2ms of layout. The chip is 128x24 and its work is the toolbar
row's own swap, which belongs to group 18.

### js:timeline-scroll: clean JS, no layout storm; the 33ms frames are raster

Both scroll cases on 150 photos over 61 days: **no long task in any run**, 15-20
layouts and 19-22ms of layout for a 1.6s window (about 1ms a layout), 30-50
style recalcs. The frames drop to 33ms in 2 of 3 runs (3-6 missed) with the
image `m-fade` transitions as the only animation. The cell is 197x197 of an
inline SVG; scrolling reveals 22 fresh thumbnails in the slow-wheel window. On
the after build's loaded-machine run the same case showed 82-128ms of *layout*
for the same kind of window, which is the machine (LayoutDuration is wall time
on a contended core), not a different code path. Nothing in the scroll path
reads layout per frame: `PhotoTimeline` sets `--timeline-w` from a
ResizeObserver, and `nearViewport.js` batches one position read per day group
per commit.

## Defects and fixes

### Fixed: the first frame mounted every day of the first 36 photos

`PhotoTimeline` drew `FIRST_PAINT_PHOTOS = 36` photos in the first commit,
whatever they weighed. In a library with one photo per day that is 36 day
sections - a sticky header, a grid and its own style/layout context each, over
10,286px - for the four rows a 1280x800 screen shows; then the remaining 23
days arrived in a single deferred commit.

Fix in `PhotoTimeline.jsx`:

1. The first frame now draws **whole days up to `FIRST_PAINT_DAYS = 10`** as
   well as `FIRST_PAINT_PHOTOS = 36` photos (`firstPaintCount`). A dense
   library (7.5 photos a day) still gets its 36 photos; a sparse one gets 10
   days instead of 36. The first screen is still 2,880px, 3.4 screens.
2. The rest draws in **slices of 8 days / 24 photos** (`drawnAfter`), each in
   its own transition posted after the next painted frame, so no single commit
   carries the whole remainder.

Trace, same 40ms sampler, bundle before vs this group's build:

```
before  +278ms 36 sections 10,286px   +427ms 59 sections 16,837px
after   +270ms 10 sections  2,880px   +378ms 18  +453ms 34  +569ms 50
        +605ms 58  +642ms 59 sections 16,837px
```

The first commit is 3.6x fewer sections, and the remainder is six commits of
8 days instead of one of 23. In the load-matched A/B (table above) page-enter
went from **46 layouts before to 24-26 after, in every round**; the longest task
went from 124-203ms to 54-252ms across the same rounds (the machine's noise
swamps the task column at load 25, the layout count does not move with it).

The timeline is complete ~640ms after the click instead of ~430ms: the extra
~200ms is 5 slices drawn below the fold, each under a frame's work in the
bundle (8 days ~20-25ms of JS).

### Fixed: the filter sheet mounted Leaflet on its entrance frames

Opening Filters mounted the Where map immediately: its section is on screen, so
the sheet's IntersectionObserver fired at once and `lazy()` pulled and
evaluated the `GeozoneMap` chunk. LoAF on the before snapshot, in-page click,
three rounds: the chunk's evaluation is a **54-68ms task at +136 to +171ms of
the click** - inside the dialog's 200ms entrance - and Leaflet's init adds a
46-108ms task at +395 to +407ms.

Fix in `PhotosFilterSheet.jsx`: the observer now waits 250ms before
`setMapNear(true)`, so the map mounts after the entrance. Same probe, after:
the chunk evaluates at **+416 to +617ms**, the map mounts at +792 to +884ms,
and the entrance commits are the sheet's own (54-87ms vendor work) with no map
in them. The map is below the When section and appears a third of a second
later; nothing the person is looking at moves.

The aggregate harness row for this case does not improve, because the sheet's
own mount is the bulk of it (see unfixed); the evidence is the timing above.

### Fixed (contract): the folding day grid was a scroll container

`PhotoTimeline` clipped its `m-expand` child with Tailwind's `overflow-hidden`,
which overrides the recipe's `overflow: clip` (`.m-expand > *`), exactly the
defect group 08 fixed in `CollapsibleSection`/`SlideCollapse`: `hidden` makes
every day grid a scroll container whose scrollable overflow Chrome recomputes
while the row resizes, and which the browser can scroll when focus moves inside
a folded day. Changed to `overflow-clip`.

Measured cost of not having it: none the harness can resolve (the fold rows are
16.7-16.8ms with 0 long tasks on the before snapshot, and the collapse's one
bad run was a task, not layout). The fix is the contract plus 97 scroll
containers removed from a 30,000-photo timeline.

### Fixed (case honesty): Playwright's accessible-name scan inside the window

`trigger` used `getByRole(..., { name })`. Playwright resolves that in the page
and computes accessible names there: on the 297-node filter sheet that was
**~82ms of injected-script work** (`isElementHiddenForAria` 32ms,
`getTextAlternativeInternal` 23ms, `computeAccessibleName` 8+7+6+6ms) inside
the measured window, opening the dialog it was measuring. The product pays none
of it. The filter-sheet, apply-filter and page-enter triggers now click in the
page (`clickToolbar`/`clickText`/an href lookup in `page.evaluate`), and the
comments say why. This also matters for every other group's route and dialog
cases.

## Unfixed, and why

- **The filter sheet's own mount is 60-100ms of React work** (bundle: a 46-87ms
  vendor task at +14 to +38ms of the click, 43 buttons / 297 nodes, plus the
  camera and facet queries). Deferring the map takes Leaflet off the entrance
  but not this. To pass, the sheet needs its lower sections (Camera, Look,
  Time of day, Saved filters) mounted after the first painted frame, the way
  `PhotoTimeline` now slices its grid: they are below the fold of a 640px
  sheet. That is a product-visible change (the sheet's scroll height grows a
  moment after it opens) so it is left as a recommendation rather than done
  inside a perf pass.
- **Leaflet's init is still a 46-108ms task**, now at +400 to +800ms after the
  sheet opens instead of on its first frames. `GeozoneMap` is group 19's file;
  a cheaper static preview (or mounting the map only when a drawn area is
  needed) is theirs to make.
- **The Photos route still mounts 10 day sections and the toolbar in the
  click's own commit** (bundle: 29-31 layouts, 33-58ms of layout; the task is
  under 50ms). Virtualising the timeline - mounting days by their scroll
  position - is the next structural step and is too large for this pass.
- **`Agentation`'s route-change timer is 88-164ms on dev** and, because
  `vite.perf.config.js` forces `import.meta.env.DEV`, it is inside the perf
  build too (inlined into the entry chunk, so it cannot be named there). It
  fires on some routes and not others; on the bundle, Dashboard -> Settings
  shows no long task while Dashboard -> Photos shows one. Any page-enter case
  in this pass carries it. Recommendation for the integrator: strip it from the
  perf build (`define: { "import.meta.env.DEV": ... }` is already
  special-cased; a `__LUNA_PERF__` define that gates `<Agentation />` would
  do), or hide it with a build flag.
- **Scrolling drops 2-6 frames of 33ms per 1.6s window** with no long task and
  ~1ms a layout: the paint of 197x197 thumbnails as they come into view. The
  fake's thumbnails are inline SVG, which Chrome decodes on the main thread;
  lunad serves raster thumbnails. A repeat against the real daemon is the only
  way to say whether this is real.
- **`gallery/huge-library` is not usable for any request-heavy case** in this
  harness: the fake's 300ms-deferred `saveState` of 30,000 photos is a 600-900ms
  main-thread task (see the caveat above). The scenario needs either a smaller
  world or a fake that does not persist it.

## Files

- `luna/web/perf/motion/cases/16-photos-timeline.js` - the ten cases.
- `luna/web/perf/motion/reports/16-photos-timeline.md` - this report.
- `luna/web/src/components/photos/PhotoTimeline.jsx` - first-paint day budget,
  sliced remainder, `overflow-clip` on the folding day grid.
- `luna/web/src/components/photos/PhotosFilterSheet.jsx` - the map mounts after
  the sheet's entrance.

# Group 12: file browser

`luna/web/src/components/files/FileBrowser.jsx` — the folder listing: the
breadcrumb/folder card, the browse/selection header, the virtualised row
window, the drag chip, the empty/error states, and the properties sheet it
mounts. Recipes: `m-late`, `m-late-down`, `m-layer`, `m-collapse-x`, `m-fade`,
`m-skeleton`, and the `js:file-browser-reveal` scroll.

The file's own motion is small (four transitions and one rAF scroll). The cost
is the commits around it: a path change, a selection, a sort, a filter, and the
viewer opening over the list. Of the four defects attributed to this file, two
are real on the production bundle (the listing's 235,658px height glide, which
was half the folder open's main thread, and the sort path's double render), one
is a dev-server cost that does not reproduce on the production bundle (the
selection), and the rest of the folder open belongs to the page tree and the
rows' icon group (group 11). The two production defects are fixed here.

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=file-browser/ LUNA_MOTION_REPEAT=2 \
  LUNA_MOTION_BASE_URL=http://127.0.0.1:5212 npm run perf:motion   # before
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=file-browser/ LUNA_MOTION_REPEAT=2 \
  LUNA_MOTION_BASE_URL=http://127.0.0.1:5211 npm run perf:motion   # after
```

- **Case prefix.** The ids are `file-browser/...`, not `files/...`: group 11
  owns the Files shell and its case ids already start with `files/`, so
  `LUNA_MOTION_CASES=files/` runs their 14 cases too (the first run of this
  group did, and included a 90 s timeout in one of theirs).
- **Tiers.** Three, in this order:
  1. `http://127.0.0.1:5202` — the shared reference production bundle (built
     20:32Z, before this group's edit), real minified JS. Runs `g12-prod-before`
     and `g12-prod-repeat3`. **These were measured before the harness switched
     to the GPU; they are software raster (SwiftShader).** The numbers used here
     are long tasks, script and commit work, which the switch does not change.
  2. **The A/B table** — two purpose-built production bundles of the same
     commit, differing only in this file: `/tmp/opencode/g12-before` (:5212) and
     `/tmp/opencode/g12-after` (:5211), built with
     `vite build --config vite.perf.config.js` (minified, DEV fake, **GPU
     (ANGLE)**, recorded in the results as `raster`). Runs `g12-bundle-before`
     and `g12-bundle-after`, worst of 2 runs each.
  3. The dev server (`http://127.0.0.1:5199`, StrictMode, unminified), runs
     `g12-dev-before` / `g12-dev-after`, for comparison with the other groups'
     numbers.
- **Machine.** Shared with three to five other workers' suites for the whole
  pass; load average 7-18 on 8 cores, and one worker was running with
  `LUNA_MOTION_CPU=4`. The runner reports the worst run, so a single 50-120 ms
  spike in one of two or three runs is listed as it measured, and where it
  matters the per-run values are given. The structural conclusions do not
  depend on frame pacing: they are the animation traces and the layout/style
  counts, which are the same on every run.

## Harness table A — production bundle, before the fix (`:5202`, software raster)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Selection toolbar (`m-late`) + selection commit | `file-browser/select-row` | 16.7 | 16.8 | 33.4 | 1 | 0 | 4 / 3.3ms | 14 / 6.2ms | **pass** |
| Browse controls returning (`m-late-down`) | `file-browser/selection-clear` | 16.7 | 16.8 | 99.9 | 1 | 95ms | 4 / 10.8ms | 13 / 14.9ms | fail |
| Filter chip (`m-collapse-x`) | `file-browser/filter-chip` | 16.7 | 33.3 | 33.3 | 4 | 0 | 15 / 16.5ms | 17 / 6.3ms | fail |
| Drag chip arriving (`m-late`) | `file-browser/move-chip-in` | 16.7 | 16.8 | 33.4 | 1 | 0 | 2 / 1.9ms | 12 / 3.1ms | fail (claim, see gap 1) |
| Drag chip leaving (`m-fade`) | `file-browser/move-chip-out` | 16.7 | 16.8 | 16.8 | 0 | 0 | 2 / 1.4ms | 13 / 6.9ms | fail (claim, see gap 1) |
| Viewer over the list (`m-layer`) | `file-browser/viewer-layer` | 16.7 | 116.6 | 116.7 | 9 | 62ms | 6 / 4.8ms | 19 / 30.6ms | fail |
| Reveal to a deep-linked row (`js:file-browser-reveal`) | `file-browser/reveal-deep-link` | 16.7 | 16.8 | 33.4 | 1 | 0 | 7 / 5.6ms | 48 / 15.1ms | **pass** |
| Empty listing (`m-late`) | `file-browser/open-empty-folder` | 16.7 | 16.8 | 16.8 | 0 | 0 | 15 / 5.3ms | 44 / 10.2ms | **pass** |
| Sort commit (no recipe claimed) | `file-browser/sort-change` | 16.7 | 16.7 | 16.8 | 0 | 0 | 17 / 10ms | 20 / 6.9ms | **pass** |
| Listing skeleton (`m-skeleton`) | `file-browser/skeleton` | — | — | — | — | — | — | — | **skip** (not in this file) |

`select-row` repeated alone three times on that build: 16.8, 16.8, 83.3 max;
long tasks 0, 0, 90ms. `selection-clear`: 16.8 every run, 0 long tasks.
The `filter-chip` row is the earlier Documents-folder version of that case; it
was widened to the 5,000-file folder for the A/B below, so its before/after pair
is in table B.

## Harness table B — production bundles, before → after (GPU, same commit)

Worst of 2 runs per case, `g12-bundle-before` (load 10.6) then
`g12-bundle-after` (load 13.9). "before" is `:5212`, "after" is `:5211`.

| Animation | Case | before p95 / max / missed / longest task / script | after p95 / max / missed / longest task / script | pass |
|---|---|---|---|---|
| Selection toolbar (`m-late`) | `select-row` | 16.8 / 49.9 / 1 / 58ms / 25.7ms | 16.8 / 49.9 / 1 / 58ms / 49.7ms | fail (1 frame) |
| Browse controls (`m-late-down`) | `selection-clear` | 33.3 / 116.7 / 2 / 120ms / 38.9ms | 16.7 / 16.8 / 0 / 0 / 12.0ms | **pass** |
| Filter chip (`m-collapse-x`) | `filter-chip` | 33.4 / 66.6 / 2 / 62ms / 35.5ms | 16.8 / 33.3 / 1 / 0 / 18.1ms | **pass** |
| Drag chip in (unclaimed) | `move-chip-in` | 16.7 / 50.0 / 1 / 65ms / 87.2ms | 33.3 / 50.0 / 2 / 54ms / 76.0ms | fail (1 spike) |
| Drag chip out (unclaimed) | `move-chip-out` | 16.7 / 16.8 / 0 / 0 / 19.5ms | 16.7 / 16.8 / 0 / 0 / 16.6ms | **pass** |
| Viewer over list (`m-layer`) | `viewer-layer` | 16.8 / 33.3 / 2 / 0 / 174.5ms | 16.8 / 33.4 / 2 / 0 / 126.2ms | fail (2 missed) |
| Reveal (`js:file-browser-reveal`) | `reveal-deep-link` | 16.8 / 116.6 / 2 / 58ms / 140.8ms | 16.8 / 50.0 / 1 / 0 / 115.2ms | **pass** |
| Empty listing (`m-late`) | `open-empty-folder` | 16.8 / 33.3 / 1 / 0 / 115.2ms | 16.7 / 50.0 / 1 / 54ms / 100.8ms | fail (1 spike) |
| Sort commit (unclaimed) | `sort-change` | 16.8 / 150.0 / 2 / 0 / 34.0ms | 16.8 / 16.8 / 0 / 0 / 24.9ms | **pass** |

Row-by-row: 1/10 passing before, 5/10 after (1 skip either way). The four rows
that still fail are single-frame or single-task spikes on a machine at load 11-14
(the selection and drag-chip commits are the same code in both bundles, so their
before/after difference is the machine, not the change). The two changes here
show up structurally, not in the noise: the listing no longer animates its
height at all (defect 2), and the sort no longer renders the browser twice
(defect 4).

## Harness table C — dev server (`:5199`, pessimistic), before the fix

| Case | max / missed / longest task / script |
|---|---|
| `select-row` | 116.8 / 4 / 98ms / 160.4ms |
| `selection-clear` | 83.3 / 2 / 79ms / 78.6ms |
| `filter-chip` | 66.7 / 1 / 79ms / 160.8ms |
| `viewer-layer` | 83.3 / 13 / 70ms / 326.4ms |
| `reveal-deep-link` | 233.4 / 4 / 218ms / 639.5ms |
| `open-empty-folder` | 66.6 / 3 / 69ms / 277.3ms |
| `sort-change` | 100.1 / 2 / 102ms / 171.1ms |

(`filter-chip` there is the Documents-folder version of the case, as in table
A; the widened version is in table B.)

The dev "after" run (`g12-dev-after`) was taken at load 17.7 with another
worker's suite in full flight; every case got worse than the table above,
including ones this group did not touch (`move-chip-out` 33.4 → 116.7), so it
measures the machine and is not reported as a result. The production bundles are
the comparable pair; the dev build is 2-4x these numbers anyway (StrictMode
double render + `jsxDEV`), which is what the other groups' dev numbers show.

## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `file-browser/select-row` | `files/thousands` (5,000 files) | the first row's checkbox | 600 ms |
| `file-browser/selection-clear` | same | `Clear` in the selection toolbar | 500 ms |
| `file-browser/filter-chip` | same, filter "File" (matches all 5,000, so the row set does not change) | `Clear the folder filter` | 500 ms |
| `file-browser/move-chip-in` | `files/look-dark` (Documents, 4 entries) | a Luna drag from another drive hovering the browser | 700 ms |
| `file-browser/move-chip-out` | same, drag already hovering | the first pointermove after it (end of drag) | 500 ms |
| `file-browser/viewer-layer` | same | open `notes.txt` from its row | 900 ms |
| `file-browser/reveal-deep-link` | `files/thousands` | a back/forward navigation to `?select=Big/File 04999.txt` | 900 ms |
| `file-browser/open-empty-folder` | `files/trash-empty` at the drive root | the Trash row (empty trash) | 700 ms |
| `file-browser/sort-change` | `files/thousands`, sort menu open in setup | `Newest first` in the open menu | 900 ms |
| `file-browser/skeleton` | `files/listing-slow` | skipped: FileBrowser renders no skeleton | — |

Two interactions are driven through the component's own handlers rather than a
pointer: the foreign drag (a `DragEvent` with a `DataTransfer` carrying
`application/x-luna-paths`, dispatched on the browser container) because
Playwright cannot start an HTML5 drag from another drive, and the deep link
(URL parked in `setup`, a `popstate` in `trigger`) because a deep link is
otherwise applied during the settle, outside every measured window.

## Defects

### D1 — opening a folder blocks 0.4-0.8 s of main thread (confirmed; half fixed here, half is group 11's)

Production, before any fix, two clicks on `files/thousands`:

| Click | frames p95 / max / missed | long tasks | script | task | layout |
|---|---|---|---|---|---|
| open `Big` (5,000 files) | 50 / 150 / 8 | 99, 152, 52ms | 360.1ms | 694.9ms | 19,000 / 24.0ms |
| open `Documents` (4 files) | 33 / 100 / 7 | 84, 99ms | 178.5ms | 500.9ms | 11,000 / 10.3ms |
| open `Big`, reduced motion | 17 / 83 / 2 | 65, 83ms | 176.1ms | 287.1ms | 7,000 / 7.2ms |
| open `Documents`, reduced motion | 17 / 100 / 1 | 89ms | 112.6ms | 223.9ms | 5,000 / 7.2ms |

What commits on a path change, in order of size:

1. **The listing Card's height glide (D2).** It is ~55% of the task: removing it
   with reduced motion takes the 5,000-file open from 694.9ms to 287.1ms of
   task, 19,000 to 7,000 layouts and 35,000 to 8,000 style recalcs. In that
   window reduced motion disables exactly two glides (the breadcrumb card's
   86 → 143px and the listing's to 235,658px), and the breadcrumb is 57px.
2. **The route tree re-render.** A path change is a `?path=` replace on the same
   route, so `App` → `FilesPage`/`FilePage` → `DriveFileExplorer` →
   `FileBrowser` all render, and every mounted `FileRow` rebuilds its action
   icon row. A CPU profile of the click (dev server, jsxDEV self time by owning
   component, opening `Documents`) puts **70.3ms in `FileBrowser`'s own JSX,
   31.4ms in `IconActions`, 25.4ms in `FileRow`, 15.9ms in `DriveFileExplorer`,
   9.0ms `Dropdown`, 7.9 `Button`, 7.8 `HeaderCard`, 6.3 `AnimatedCheckbox`,
   6.0 `Card`, 4.9 `SegmentedControl`, 4.0 `FilePage`** — i.e. two thirds of the
   React work is not this file, and a quarter of it is the rebuilt row icons.
3. **5,000 entries sorted and mapped in that urgent render.** `Big` vs
   `Documents` with the height glide already removed: +63ms script, +63ms task.
   `sortEntries` (Intl.Collator over 5,000 entries), `visiblePaths`,
   `visibleIndex` and `entryByPath` all have to exist before the first row of
   the new folder can be drawn; deferring them would show an unsorted or empty
   list. This is the only part of the open that is this file's, and it is ~20ms
   of the 63.

After (bundle A/B, GPU, alternating runs at load 10-12, same click):

| | before (`:5212`, 2 runs) | after (`:5211`, 2 runs) |
|---|---|---|
| task | 585.9 / 723.0ms | 572.0 / 386.6ms |
| worst long task | 163 / 184ms | 136 / 152ms and 66 / 110ms |
| layout counts | 25,000 / 21,000 | 15,000 / 16,000 |
| style | 44,000 / 38,000 (36.5 / 45.8ms) | 40,000 / 45,000 (36.2 / 31.8ms) |
| script | 318.6 / 423.3ms | 349.8 / 208.8ms |
| frames max / missed | 133 / 3 and 183 / 7 | 150 / 4 and 117 / 3 |

The layout count is the one number that moves the same way on every run
(25,000/21,000 → 15,000/16,000; dev A/B 15/5/14 → 5/5/5). What is left is a
60-150ms task of page rendering, plus the rows' icons: **group 11**
(`DriveFileExplorer.jsx`, `FilePage.jsx`, `FileRow.jsx`). Not edited here.

### D2 — the listing's Card animated its height to 235,658px (confirmed, fixed)

`<Card padding={false}>` wraps the whole listing, and `Card`'s default
`useAnimatedHeight` measures the inner box — which for a virtual list is the
virtualiser's total spacer. On the frozen production bundle, opening `Big`,
`document.getAnimations()` shows the card climbing through the whole list
height:

```
height | div.overflow-hidden.rounded-large-element | 1201x86      <- the breadcrumb card
height | div.overflow-hidden.rounded-large-element | 1201x121
height | div.overflow-hidden.rounded-large-element | 1201x155370
height | div.overflow-hidden.rounded-large-element | 1201x193777
height | div.overflow-hidden.rounded-large-element | 1201x219221
height | div.overflow-hidden.rounded-large-element | 1201x233708
height | div.overflow-hidden.rounded-large-element | 1201x235658
height | div.overflow-hidden.rounded-large-element | 1201x239108
height | div.overflow-hidden.rounded-large-element | 1201x239952
height | div.overflow-hidden.rounded-large-element | 1201x240047
```

`measure.js` labels that animation by the target's class, so it is recorded as
`js:height` under `m-page-enter`, never as `js:animated-height` (harness gap 2).
The isolation on the same build is D1's reduced-motion rows: 19,000 → 7,000
layouts, 35,000 → 8,000 style recalcs, 694.9 → 287.1ms of task, 8 → 2 missed
frames, max 150 → 83ms. It is also why the mobile-menu case saw a 240,500px
`js:height` glide.

Fix (`FileBrowser.jsx`, the listing Card):

```diff
        <Card
          padding={false}
+         // The listing is a virtual scroller: its height is the whole spacer
+         // (235,658px for a 5,000-file folder), not the rows on screen.
+         noHeightAnim
+         className={cn("overflow-hidden", listClassName)}
```

`overflow-hidden` moves onto the Card's surface because the animated path used
to carry the clip; without it the first and last rows paint over the card's
rounded corners. Screenshots of the Documents listing before and after are
identical in size (1201x239) and shape, corners included.

After: the same probe on the after bundle lists only the breadcrumb card's
86 → 130px glide; no height animation on the listing. Dev A/B of the same click:
layout counts 15/5/14 → 5/5/5, style 19/8/18 → 7/7/7.

The breadcrumb card keeps its glide: it is a 1201x60 surface that grows by
tens of pixels when `Up one folder` or the drop chip appears, which is what the
recipe is for.

The trade: in a short (non-virtual) folder the card's height now snaps when the
row count changes (delete, upload, clearing a filter) instead of gliding over
~200ms. A listing's height is its row count, so that glide fires on every
mutation and every filter keystroke, and the rows inside it never animated
either. `noHeightAnim={virtualOn}` would keep the glide for short folders, but
toggling it swaps Card's clip wrapper and remounts the whole list — it would
drop the virtualiser's state and scroll position the moment a filter crossed the
80-row line. One fixed value is the correct choice.

### D3 — selecting a file costs 79-119ms (not a production defect; dev server only)

Production (`:5202`): 42.5ms script, **0 long tasks**, max 33.4, pass. Three
repeats: 16.8, 16.8, 83.3 max, long tasks 0, 0, 90 — one spike, on a machine
that had another worker's browser at 100% CPU. The bundle A/B (worst of 2, load
10.6 / 13.9) shows the same 58ms task in both, because this group's two fixes do
not touch the selection path. Dev server: 98ms task, 116.8 max, and **50.4ms of
layout + 45.3ms of style** for the click — which is the 79-119ms group 02
measured.

Cause: a selection flip re-renders the whole browser, because the selection
state lives in `FileBrowser`. On the dev server that is 31.8ms of `jsxDEV` in
`FileBrowser` alone; on production the same click is ~40-55ms of task of which
25-50ms is script and the rest is one style/layout pass of the page. It fits in
a frame on an idle machine and does not under load. The recipes around it
(`m-check` on the tick, `m-late` on the 1149x32 toolbar) are opacity/scale on
small elements — 4 layouts and 3.3ms in the whole window.

Fix: none, and I do not think one is warranted. Splitting the browser's tree
(memoising the breadcrumb chrome, which is the largest selection-independent
block) would save part of a ~20ms render on production while risking the URL and
state behaviour the brief protects; the tick and the toolbar animate on the
compositor either way. Recorded rather than changed.

### D4 — changing the sort renders the browser twice (confirmed, fixed with `startTransition`)

Dev server: 102ms task, 171.1ms script, max 100.1, 15 layouts. Bundle before the
fix: worst of 2 runs had a 150ms frame, 34.0ms script. (`:5202`: 31.6ms script,
0 long tasks in its single run — on production this is a frame-and-a-half of
work, not a visible stall, but it is pure waste.)

Cause: `changeSort` set `sortKey` as an **urgent** update while the list draws
from `useDeferredValue(sortKey)`. That renders `FileBrowser` twice — once with
the old sort, where nothing visible changes, then again in the deferred pass
that sorts 5,000 entries, rebuilds `visiblePaths`/`visibleIndex`, re-keys the
virtualiser and re-renders the window. The sort menu's 100ms exit animation
starts under both.

Fix:

```diff
   function changeSort(next) {
-    setSortKey(next);
+    startTransition(() => setSortKey(next));
```

The sort key now lands in the same transition that produces the sorted list, so
there is one render instead of two, and the menu's exit is no longer behind an
urgent one. The `localStorage` write stays synchronous.

After (bundle A/B, worst of 2): max 16.8, 0 missed, 0 long tasks, script
34.0 → 24.9ms; both after runs clean (16.8 and 16.8). Before: one of two runs
had a 150ms frame.

No unit-test change: the sort tests click an option and then `await waitFor` the
menu to unmount before reading the row order, so the transition has committed by
then (`act` flushes it), and no test looks at the listing card's wrapper.

## The animations this group owns, measured

- **`m-late` — selection toolbar.** 1149x32 bar, `opacity` + `translate` only,
  4 layouts in the whole 600ms window: the recipe is free; the commit around it
  is D3. `m-late-down` for the browse controls is the same on 1149x38.
- **`m-late` / `m-fade` — the drag chip.** 166x32 button; arriving it fades and
  rises (2 layouts, 1.9ms), leaving it fades in place for 150ms and stays
  mounted for the 220ms exit (2 layouts, 1.4ms, 0 missed frames). Traced
  frame by frame: the class flips at +35ms with opacity 1.00, then 0.80 at
  +42ms, 0.45 at +58, 0.02 at +142, 0.00 at +158, and the node is removed at
  +282ms (the 220ms timer, counted from the commit). Both animations are
  recorded by the harness as `m-press` (harness gap 1), so the cases assert the
  class and the mid-fade opacity instead of claiming the recipe.
- **`m-collapse-x` — filter chip.** The one layout-animating recipe in this
  file: `max-width` + `margin-left` on a 26x26 chip inside the search pill, so
  every frame re-lays out the pill. 15-17 layouts and 11-18.7ms of layout per
  window; 0-2 missed frames. Small enough to keep, but not free. It is a shared
  recipe (`motion.css`, group 32) — a `clip-path`/`scaleX` collapse would be
  composited where `max-width` cannot be. Reported, not edited.
- **`m-layer` — the viewer over the list.** 1265x800, opacity only, 6 layouts.
  The missed frames in that window are the route re-render plus the viewer's own
  mount (62ms task / 9 missed on the older `:5202` build; 0 long tasks with the
  current `FileViewer`), i.e. groups 11 and 14.
- **`js:file-browser-reveal`.** A deep link to row 4,999 of 5,000: the
  virtualiser has no element for it, so `revealRow` jumps the window with
  `scrollToIndex` and calls `scrollIntoView({behavior: "smooth"})` one rAF
  later. The scroll itself is off the main thread; the cost is the window
  mounting ~15 rows around the target — 7-9 layouts, 9-13ms of layout, 42-48
  style recalcs, 0 long tasks, p95 16.8, max 50 in the worst run.
- **Folder drop and press feedback.** The drop highlight is an instant state
  (`bg-current/10` + an inset accent ring on the row, no transition); row
  presses are `m-press`/`m-state` (groups 01 and 11). The only animated piece of
  the drop UI is the chip above.
- **`m-skeleton`.** Not rendered by this file. A folder that is still loading
  shows the breadcrumb `Spinner` and a fixed-height placeholder
  (`<div className="h-11">`); the listing skeleton belongs to `FileSearch`
  (group 13). The case is skipped with that reason.

## Unfixed / not this file's

| What | Numbers | Owner |
|---|---|---|
| Folder open's remaining task: page tree re-render + each row's action icons | dev jsxDEV: `FileBrowser` 70.3, `IconActions` 31.4, `FileRow` 25.4, `DriveFileExplorer` 15.9 → prod task 60-150ms after D2 | group 11 (`DriveFileExplorer`, `FilePage`, `FileRow`) |
| Viewer opening over the list | 62ms task, 9 missed, 116.7 max on `:5202`; 33ms max once `FileViewer` was current | groups 14 / 11 |
| Selection commit | 40-55ms task idle, one 90ms spike under load | this file; see D3, deliberately not split |
| `m-collapse-x` lays out per frame | 15-17 layouts, 11-18.7ms layout, 1-2 missed | shared recipe, group 32 |

## Harness gaps found

1. **`recipeOf()` reads the class string in attribute order**, so a shared
   `Button`'s own `m-press`/`m-state` beats the caller's `m-late`/`m-fade`: the
   drag chip's entrance and exit are recorded as
   `opacity/translate m-press | button.m-press.m-state 166x32`. Same root cause
   as group 01's report (`m-state` markers); a recipe that a caller passes to a
   component needs to win, or press markers must be skipped.
2. **`useAnimatedHeight`'s WAAPI animation is labelled by the target's class**,
   so the listing's 235k glide is recorded as `js:height` under `m-page-enter`
   and can never satisfy a `js:animated-height` claim. The animation probes in
   this report are the record for D2.
3. **Layout/style counters are not usable as absolutes on this machine**
   (5,000-25,000 layout counts for a single click, on both bundles and on the
   dev server, while `LayoutDuration` stays in the tens of ms). Only their
   ratios between two bundles are meaningful.

## Files

- `luna/web/src/components/files/FileBrowser.jsx` — the listing Card's
  `noHeightAnim` (+ the clip it now carries itself), `startTransition` in
  `changeSort`.
- `luna/web/perf/motion/cases/12-file-browser.js` — the ten cases.
- `luna/web/perf/motion/reports/12-file-browser.md` — this report.
- No change to `FileBrowser.test.jsx`.

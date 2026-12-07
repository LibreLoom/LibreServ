# Group 13: search overlay

Owned files: `luna/web/src/components/files/FileSearch.jsx`,
`FileSearchRow.jsx`, `FileSearchStatus.jsx`, `FileSearchButton.jsx`.

Recipes: `m-dialog` + `m-scrim` (the overlay's entrance and exit),
`m-resize-y` (the results list is a measured-height scroller), `m-skeleton`
(the three placeholder rows), `m-late` (result rows, match dividers, the empty
state, the error notice, the indexing pill), and `m-fade` - which no FileSearch
file uses (see "The recipes, as measured").

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_REPEAT=3 LUNA_MOTION_CASES=search/ npm run perf:motion
LUNA_MOTION_SOFT=1 LUNA_MOTION_BASE_URL=http://127.0.0.1:5202 LUNA_MOTION_REPEAT=2 \
  LUNA_MOTION_CASES=search/ npm run perf:motion
```

- **Dev** = `http://127.0.0.1:5199` (StrictMode, unminified), CPU 1x. That is
  the pass line, and every row in the dev table is the worst of three runs.
- **Bundle** = the shared production snapshot on `http://127.0.0.1:5202`,
  minified, no StrictMode. Used for attribution only. It was built **before**
  this group's fix, so its rows are the *before* code in a real build; it is not
  rebuilt here.
- The machine was shared with the other groups for the whole pass. Load average
  moved between 3 and 30 on 8 cores; the dev table below is the quietest window
  each case got, with the load named per row, and the per-run maxima are listed
  so a reader can see the spread. On a saturated box the same cases miss 5-17
  frames where the quiet runs miss 0-1; that is the machine, not the recipe
  (`open-overlay` went from 416.6ms max to 16.8ms with no code change between
  runs at load 18 and load 12).
- Four rows - `open-overlay`, `open-overlay-dark`, `results-shrink`,
  `results-shrink-long` - were measured before their sampling windows were
  raised from 900/700ms to 1200/1000ms. At load 25 a stalled commit can push the
  entrance of the height glide past a 900ms window, and the case then reports
  "claimed recipe did not animate" for something that did animate; the
  committed windows leave room for that start delay, and the extra time is idle
  frames at the tail. The numbers below are from the same animation, not a
  different measurement.

## Harness table: dev server, worst of 3 runs

`load` is the machine's 1-minute load average during that case (8 cores, shared
with the other groups). It is there because it decides most of the failures:
the same recipe that misses 0 frames at load 12 misses 8 at load 25.

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | load | pass |
|---|---|---|---|---|---|---|---|---|---|---|
| Dialog + scrim, open over 5,000 files | `search/open-overlay` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 7 / 2.6ms | 40 / 13.1ms | ~12 | **pass** |
| Dialog + scrim, open in dark mode | `search/open-overlay-dark` | 16.7 | 16.8 | 50.0 | 1 | 0ms | 7 / 2.6ms | 41 / 18.0ms | ~12 | **pass** |
| Hint to skeleton on the first keystroke | `search/first-keystroke` | 16.7 | 16.8 | 33.4 | 1 | 0ms | 18 / 4.5ms | 55 / 10.9ms | ~12 | **pass** |
| First answer: skeleton to 23 rows | `search/results-grow` | 16.7 | 83.4 | 150.0 | 8 | 111ms | 30 / 25.6ms | 56 / 63.6ms | ~13 | fail |
| 23 rows to 1 | `search/results-shrink` | 16.7 | 16.7 | 50.0 | 1 | 0ms | 20 / 5.2ms | 21 / 4.8ms | ~13 | fail (2 of 3 runs pass) |
| 100 rows to 1 | `search/results-shrink-long` | 16.7 | 66.6 | 100.0 | 2 | 104ms | 23 / 9.6ms | 25 / 7.8ms | ~15 | fail |
| 100 rows replaced by 100 | `search/results-refine` | 16.7 | 116.7 | 233.3 | 4 | 229ms | 9 / 2.8ms | 10 / 3.5ms | ~19 | fail |
| One row to "nothing matched" | `search/no-results` | 16.7 | 16.8 | 100.1 | 4 | 0ms | 33 / 17.0ms | 59 / 26.8ms | ~18 | fail |
| The error notice arriving | `search/error` | 16.7 | 33.4 | 66.7 | 9 | 66ms | 34 / 21.5ms | 75 / 42.1ms | ~17 | fail (1 of 3 runs pass) |
| Exit while the answer is in flight | `search/close-in-flight` | 16.7 | 16.7 | 50.1 | 2 | 0ms | 19 / 5.5ms | 22 / 8.7ms | ~19 | fail (2 of 3 runs pass) |
| Five keystrokes in a few frames | `search/fast-typing` | 16.7 | 216.6 | 216.6 | 8 | 148ms | 19 / 91.5ms | 26 / 60.6ms | ~19 | fail (1 of 3 runs pass) |

Per-run maxima / missed frames:

- open-overlay: 16.8/0, 16.8/0, 16.8/0
- open-overlay-dark: 50.0/1, 16.8/0, 16.7/0
- first-keystroke: 16.8/0, 33.4/1, 16.8/0
- results-grow: 150.0/8, 116.6/7, 116.7/5 (tasks 111, 98, 105ms)
- results-shrink: 49.9/2 (58ms task), 50.0/1, 16.8/0
- results-shrink-long: 33.4/2 (54ms task), 100.0/2 (104ms), 83.4/4 (87ms)
- results-refine: 133.4/4 (106ms), 233.3/4 (229ms), 150.0/4 (148ms)
- no-results: 50.0/2, 66.6/3, 100.1/4
- error: 16.8/0, 49.9/5, 100.0/17
- close-in-flight: 50.1/2, 16.8/0, 16.8/0
- fast-typing: 216.6/8, 150.1/10, 83.4/10 (tasks 148, 65, 82ms)

Three things are worth separating in that list:

1. `open-overlay`, `open-overlay-dark` and `first-keystroke` are **clean**: one
   dropped frame in one run, no long task, layout under 5ms. (The same
   `open-overlay` once measured 416.6ms max / 386ms task at load 18 with no code
   change - see "Unfixed".)
2. `results-grow` and `results-refine` fail in every run at every load: 116-233ms
   frames and 105-229ms tasks. That is a content commit (see "Unfixed").
3. `results-shrink`, `no-results`, `error`, `close-in-flight` and `fast-typing`
   each have a 16.8ms/0-missed run in the same three-run set; only the loaded
   runs miss frames, and most have no long task at all. Those are the machine.

## Harness table: production snapshot, worst of 2 runs (code before this group's fix)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Dialog + scrim, open over 5,000 files | `search/open-overlay` | 16.7 | 16.7 | 33.4 | 1 | 0ms | 6 / 5.4ms | 38 / 25.2ms | **pass** |
| Dialog + scrim, open in dark mode | `search/open-overlay-dark` | 16.7 | 16.8 | 33.3 | 2 | 0ms | 6 / 2.1ms | 39 / 10.9ms | fail (2 missed) |
| First answer: hint to 23 rows | `search/results-grow` | 16.7 | 16.8 | 33.5 | 2 | 0ms | 25 / 14.5ms | 53 / 48.9ms | fail (2 missed) |
| 23 rows to 1 | `search/results-shrink` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 19 / 8.2ms | 20 / 8.9ms | **pass** |
| 100 rows to 1 | `search/results-shrink-long` | 16.7 | 16.8 | 50.0 | 1 | 60ms | 22 / 5.7ms | 25 / 6.1ms | fail (60ms task) |

The remaining cases were measured on the bundle too, but not at a load that
makes frame pacing meaningful (`no-results`, `error` and `results-refine`
re-ran at load 26). Their animation properties are the same as on dev - the
empty state and the error notice were both observed as `m-late` on the bundle -
and `results-refine` showed the same commit cost as on dev (193-216ms tasks, all
of it `jsxDEV`-free React DOM work), so nothing there changes the story.

Reading the two tables together: on the bundle the same animations hold 16.7ms
p50 with no long tasks except the 100-row shrink (60ms), and the two "fail"
rows miss 2 frames while the budget allows one - on a box that was still busy.
Everything that fails hard on dev (116-233ms frames in `results-grow` and
`results-refine`) has no long task on the bundle, i.e. it is the dev build's
commit cost of mounting result rows, not the motion.

## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `search/open-overlay` | `files/thousands` (`/files/d1?path=Big`) | click the header Search button over the 5,000-file folder: dialog entrance + scrim | 1200ms |
| `search/open-overlay-dark` | `files/look-dark` (`/files/d1?path=Documents`) | the same entrance on the dark surface, where the scrim is the other token | 1200ms |
| `search/first-keystroke` | `files/search-slow` (6s answers) | type `ph`: the hint is replaced by three skeleton rows | 900ms |
| `search/results-grow` | `files/search-many` (1,500 files, answer capped at 100) | type `report 00`: 23 hits; the first 12 rows paint, then the rest | 900ms |
| `search/results-shrink` | same, answer already at 23 rows | narrow to `report 005`: one row | 1000ms |
| `search/results-shrink-long` | same, answer already at the 100 cap | narrow to one row from a list clamped at the panel's max height | 1000ms |
| `search/results-refine` | same, 100 rows on screen | `report` to `report 0`: 90 of the 100 rows are different files | 900ms |
| `search/no-results` | `files/search-results` | `notes` (one row) to `zzzz`: the empty state replaces the list (the full answer is debounced by 700ms, so the empty state lands at ~+1s) | 1700ms |
| `search/error` | `files/search-error` | type `notes`: the query retries once, then the error notice mounts (~+1.1s) | 1800ms |
| `search/close-in-flight` | `files/search-results`, fake latency 600ms | type `notes`, Escape 120ms later: the exit runs, the answer lands after unmount | 1400ms |
| `search/fast-typing` | `files/search-results` | `notes` typed with `pressSequentially(..., { delay: 0 })` | 900ms |

The trigger is a one-task `.click()` from an in-page evaluate, not a Playwright
actionability wait: `HeaderCard` keeps an `aria-hidden` measuring copy of its
buttons, so the case clicks the reachable one with the same rule the component's
own `searchTrigger()` uses.

### Typing fast: what the case stresses, and what it costs

`search/fast-typing` sends five real key events with no delay. A throwaway probe
on the dev server at load 17 measured that burst two ways (ScriptDuration and
TaskDuration from `Performance.getMetrics`, 800ms after the last key):

| | script | task | layout | style | worst task |
|---|---|---|---|---|---|
| five real keystrokes | 216ms | 444ms | 27 | 33 | 83ms |
| five input events inside one task | 179ms | 266ms | 16 | 18 | 2 x 156ms |

Two things follow. Merging the keystrokes into one task does not merge the work:
React flushes each input event's state update, and the final query's answer still
mounts its rows, so the burst stays a script cost either way - it is the same
commit cost `results-grow` reports, not a per-keystroke pathology. And the
requests are cancelled correctly: the fake's log for the one-task burst shows
`q=not` and `q=note` answered as cancelled (`status 0`) and only `q=notes` (quick
and full) landing, so a fast typist does not queue five answers or flash five
result sets.

## The recipes, as measured

**`m-dialog` + `m-scrim`.** Sampled animation: `m3-dialog-in` on
`div.m-dialog` (618x226) and `m3-fade-in` on `div.m-scrim` (1265x800). After the
entrance (600ms) the panel reports `transform: none`, `scale: none`,
`will-change: auto`, `contain: none`, `animation: m3-dialog-in` with no running
animation, so no containing block or composited layer survives.

The scrim is opacity-only, in both themes:

| | light | dark |
|---|---|---|
| `backdrop-filter` / `filter` | `none` / `none` | `none` / `none` |
| animation | `m3-fade-in`, `cubic-bezier(0, 0, 0, 1)` | same |
| background | `oklab(0.9999 ... / 0.6)` (a white veil) | `oklab(0 0 0 / 0.6)` (a black veil) |

**`m-resize-y`.** The list's scroller sets `style.height` from the content's
`ResizeObserver` measurement, and `m-resize-y` transitions it. A frame trace of
the 23-to-1 shrink (dev; `used@time` is the scroller's used height and the
transition's `currentTime`):

```
23 rows, used 510, specified 1460        (3 frames, still)
 1 row,  used 510, specified 108         (the commit; the glide starts next frame)
used@time: 510@0 510@17 510@33 399@50 318@67 261@83 219@100 188@117
164@133 146@150 133@167 123@183 116@200 111@217 109@233 108
```

One new height per frame (13 frames of visible motion, every frame 17ms), and
the harness counts 20 layouts / 5.2ms across the whole 700ms window - about one
layout per frame at ~0.5ms. **So yes: one layout per frame on a 23-row list, and
the layout is not what stutters.** At the 100-row cap the layout cost is the
same (22-23 layouts, 7.8-9.6ms in the window); the difference is the React
commit, not the motion.

Two consequences worth knowing:

1. Growing past the panel's max height is mostly invisible: the specified height
   goes from 800px (12 rows) to 1460px (23 rows) over 250ms while the used
   height stays pinned at 510px in a 640px-tall panel. That is 15 frames of
   layout for a motion nobody can see. Measured cost: ~0.5ms a frame, so it is
   kept (the brief's rule for small surfaces).
2. Shrinking from the cap is visible immediately: the transition is below 640px
   within ~50ms, and the rest of the glide is the 510-to-108 collapse.

**`m-skeleton`.** Three 48px rows, `m3-skeleton` opacity only, while the first
answer is on its way (group 06 owns the recipe; this case proves it at the
search's own entry point, where the hint is replaced by the three rows). The
scenario answers in 6s, so the whole 900ms window is skeleton: 16.7ms p50, no
long task.

**`m-late`.** Every result row, the match dividers, the empty state (through
`EmptyState`'s `late` prop) and the error notice (through `PageNotice`'s) arrive
with `m-late` (opacity + translate). The empty-state case shows it landing while
the panel grows to it; the error case shows it at +1.1s after the retry.

**`m-fade` is unused.** No FileSearch file carries the class: the "no results"
fade the brief asks about is `m-late` on `EmptyState`, and the error notice is
`m-late` on `PageNotice`. Either this group's recipe list should drop `m-fade`,
or the empty state should move to `m-fade` (opacity only, no 4px rise); that is
a shared `EmptyState` decision, not this group's. It is not claimed anywhere in
`cases/13-file-search.js`.

## Defects and fixes

### Fixed: every answer rebuilt every row, because every hit was a new object

A search for one text can be answered twice: the quick name/text answer, then
the full one with passages and photos. `useFileSearch` switches between them
(and back, as soon as the text changes), and each is a *separate JSON body*, so
`parseSearchResponse` builds brand-new hit objects for rows that did not change
at all. `FileSearchRow` is memoized, but object identity is one of its props, so
every row rebuilt its whole subtree - a row plus its icon buttons and tooltip
registration, a hundred times - at the keystroke, before any row even needed to
change.

Fix in `FileSearch.jsx`: a `sameHit()` shallow comparison (with the `snippet`
array compared element by element) and a `previousHits` map keyed by
`drive_id:path`, so a hit that comes back with the same contents keeps the
object it already had. Rows that did not change now skip their render; rows that
did change, and rows that left, behave exactly as before.

Harness, worst of three runs on the dev server:

| Case | | p50 | p95 | max | missed | longest task | script in window |
|---|---|---|---|---|---|---|---|
| `search/results-shrink` (23 rows to 1) | before | 16.7 | 33.4 | 266.6 | 3 | 263ms | 323ms |
| | after | 16.7 | 16.7 | 50.0 | 1 | 0ms | 115ms |
| `search/results-shrink-long` (100 rows to 1) | before | 16.7 | 933.3 | 933.3 | 1 | 913ms | 930ms |
| | after | 16.7 | 66.6 | 100.0 | 2 | 104ms | 185ms |

The cost moved from `jsxDEV` 140-190ms and `FileSearchRow` 69ms + `IconActions`
28ms + `iconImageElement` 27ms per window to `jsxDEV` 29ms, with what is left
being the unmount of the rows that really left. This does not make either case
pass on the dev server on its own - see "Unfixed" - but it removes 200-800ms of
redundant render work per keystroke on the dev build.

The bundle row for `results-shrink` was already clean before the fix (0 missed,
0 long tasks), and a probe of `results-refine` on the bundle (before the fix)
took a 132ms task and a 117ms frame, so the row replacement costs real time in a
real build too; this fix removes the redundant half of it but cannot remove the
replacement itself.

### Measured and kept: the first-paint pacing of a long answer

`FIRST_ROWS = 12` paints the first 12 rows of a new answer and lifts the cap in
an immediately following `startTransition`, so the top of a long list appears
before the remaining rows are built. It costs a second commit and, when a list
is already on screen, it unmounts every row past 12 and mounts it again. That
looks like pure waste, so it was measured: pacing skipped whenever rows were
already on screen (`rowsShown <= FIRST_ROWS`), i.e. only pacing the first answer
for a text.

`search/results-refine` (100 rows replaced by 100, dev, 3 runs, worst; both
variants on the same fixed row code, and the "skipped" variant happened to run
at the *lower* load of the two, so the comparison is against the change):

| | p95 | max | missed | longest task | per-run maxima |
|---|---|---|---|---|---|
| first-paint pacing kept | 116.7 | 233.3 | 4 | 229ms | 133.4, 233.3, 150.0 |
| pacing skipped once rows are on screen | 816.7 | 816.7 | 2 | 802ms | 599.9, 400.0, 816.7 |

Without the split the whole replacement becomes one urgent, non-interruptible
commit (90 rows plus their buttons); with the split the 12-row commit stays
small and the rest is built in a transition that yields to the browser. The
churn is the cheaper of the two, so the pacing stays exactly as it was, and the
change was reverted.

## Unfixed

### The 100-row answer is still a heavy commit on a slow build

`search/results-grow` (first answer, 23 rows) and `search/results-refine` (100
rows replaced) fail the dev bar in every run: 116-233ms frames and 98-229ms
tasks at load 13-19, and 400-800ms for the same commit at load 25. On the
production snapshot `results-grow` shows 0 long tasks (max 33.5ms), and the
refine probe shows 132ms, so most of the dev number is the dev build's `jsxDEV`
cost of building result rows and their icon buttons, not the recipes: `layout`
and `style` stay at 3-26ms and 3-64ms per window, which is the signature of a
script commit.

What is left is a content cost this group cannot remove by itself:

- A result row is a row plus `IconActions` (up to six buttons) and its tooltip
  registration, all in `shared/ui` (groups 02/03 territory). A hundred of them
  replacing ninety others is ~130ms in a built bundle.
- The honest fix is to virtualise the result list the way `FileBrowser` does
  (`li[data-file-path]` renders ~22 rows for 5,000 files): only the rows in the
  panel's 640px viewport need to exist, and `m-resize-y` would then measure a
  spacer instead of 100 rows. That changes what the list *is*, so it belongs to
  the owner of this component, not to an animation pass.
- A cheaper stopgap exists but is not free: rendering the rows beyond the
  viewport with `actionsLive={false}` (the still icon picture) and waking them
  on scroll would cut the mount cost roughly in half. It was not done here
  because it changes when a row's buttons become reachable.

### `search/open-overlay` on dev: the page behind re-lays out when the scrollbar goes

With the dev server at load 18 the opening case once measured 416.6ms max with a
386ms task; on the same code at load 12 it is 16.8ms with no task, and the
production snapshot has no long task at all. The dev run opens three long tasks
(118, 114 and 95ms) and a 100µs CPU profile of that window attributes almost
nothing to FileSearch's own render - two samples for `FileSearch`, two for its
layout effects - while `useSmoothResize` and `FileBrowser`'s measuring both
appear. `lockBodyScroll()` sets `overflow: hidden` on the root without
reserving the scrollbar, so the 5,000-file page behind loses its 15px gutter and
re-lays out as the overlay opens. Fixing that is a change to
`shared/ui/utils/bodyScrollLock.js` (`scrollbar-gutter: stable` on the root, or
compensating padding), which is not this group's file.

### Closing inside the 170ms exit window

The case proves the required behaviour: with the answer arriving after the
overlay is gone, nothing animates and nothing warns (`overlay: 0`,
`document.getAnimations()` empty 1.2s later, no console errors or warnings,
`pageerror` none). An answer that lands *during* the 170ms exit still mounts rows
into a fading panel; Playwright could not reliably place the answer in that
window (the fill round-trip is longer than the remaining exit), so it is
unmeasured rather than fixed.

## Harness notes for the integrator

1. `search/error` needs `ms: 1800`, not 800: `useFileSearch`'s query retries
   once before `isError` is true, so the notice mounts at about +1.1s from the
   keystroke. A case that samples 800ms sees only the skeleton and reports a
   missing `m-late`.
2. `files/search-none` has *no* files (its seed is absent, so the default drive
   is empty), so it cannot show a list-to-empty transition. The "nothing
   matched" case uses `files/search-results` (`notes`, one row) asked for
   `zzzz` instead, and needs `ms: 1700`: `useFileSearch` keeps `searching` true
   until the *full* answer lands, and that search is debounced by 700ms, so the
   empty state only appears at about +1s.
3. `results-refine` claims only `m-resize-y`: a 100-row replacement that keeps
   100 rows does not reliably start `m-late` on the rows that are new, because
   they mount in the transition commit that also lifts the row cap.

## Files

- `luna/web/perf/motion/cases/13-file-search.js` - the eleven cases.
- `luna/web/perf/motion/reports/13-file-search.md` - this file.
- `luna/web/src/components/files/FileSearch.jsx` - `sameHit()` and the
  `previousHits` map, so an unchanged hit keeps its object identity.
- No markup changed, so `FileSearch.test.jsx` and `FileSearchRow.test.jsx` were
  not touched (and no test run was made, per the brief).

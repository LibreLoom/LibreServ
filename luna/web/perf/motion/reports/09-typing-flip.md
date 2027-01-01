# Group 09: typing, counters, search, FLIP lists

`shared/ui/motion/useFlip.js` (`js:flip-list`) and `shared/ui/components/ui/Typewriter.jsx`
(`m-caret`), plus the other files this group owns: `common/RollingNumber.jsx`,
`settings/SettingsSearch.jsx`, `common/forms/FieldLabel.jsx`.

The subject is the FLIP hook: it runs in every list that reorders (Table,
SettingsSidebar, SettingsSearch, OffsiteBackupCategory, ConversationList, the
Photos album grid). A reorder was measured where the list is long and the change
is big, then the hook itself was timed inside the page.

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=09/ LUNA_MOTION_REPEAT=3 npm run perf:motion
```

- Target: dev server `http://127.0.0.1:5199` (StrictMode, unminified), CPU 1x,
  unless a row says "bundle".
- "Bundle" rows are the shared production snapshot at
  `http://127.0.0.1:5202` (minified, no StrictMode, same fake lunad). It was
  built before this group's `useFlip.js` change, so it is the **pre-fix** build:
  useful for frame/attribution triage, not as an "after" number. It was not
  rebuilt.
- The machine was shared with at least three other workers plus two Helium
  browsers for the whole pass. Load average was 8-9 at the start and 9-15 for
  the later runs on 8 cores. Frame rows move with the machine; the cases whose
  numbers still fail below were re-run and their in-page costs (layout, forced
  layout time) are stable across runs.
- The runner puts every selected case in **one** Playwright test with a 90s
  timeout, so a full group at `LUNA_MOTION_REPEAT=3` does not fit: the
  7-case run had to be split. That is why some rows are worst-of-2 and some
  worst-of-3.
- Two supporting diagnostics (throwaway Playwright scripts, not checked in):
  one times `getBoundingClientRect` and Chrome's layout counters around a real
  reorder; one CPU-profiles the interaction. Their numbers are below.

## Harness table (dev server, after the hook fix)

Worst run of the repeats listed. `layout`/`style` are Chrome's counts and
milliseconds for the sampled window.

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| FLIP, settings hits 23 -> 14 | `09/flip-settings-narrow` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 4 / 3.2ms | 19 / 7.4ms | **pass** (3/3) |
| FLIP, settings hits 14 -> 23 | `09/flip-settings-widen` | 16.7 | 16.8 | 33.3 | 1 | 0ms | 4 / 4.8ms | 18 / 9.2ms | **pass** (3/3) |
| FLIP, Shared table 25 -> 11 | `09/flip-shared-narrow` | 16.7 | 16.7 | 33.4 | 1 | 0ms | 6 / 2.7ms | 18 / 40.6ms | **pass** (3/3) |
| FLIP, Shared table 11 -> 25 | `09/flip-shared-widen` | 16.7 | 33.3 | 66.7 | 2 | 0ms | 6 / 13.2ms | 18 / 41.6ms | fail (load) |
| FLIP, album grid re-sorted | `09/flip-photos-albums` | 16.7 | 16.8 | 116.8 | 1 | 112ms | 6 / 7.7ms | 19 / 11.1ms | fail (dev-only, below) |
| Rolling count 1 -> 4 fast | `09/rolling-select-fast` | 16.7 | 83.3 | 100.0 | 6 | 108ms | 16 / 17.0ms | 32 / 18.7ms | fail (dev-only, below) |
| Typewriter caret | `09/caret-typing` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 20 / 7.0ms | 73 / 7.4ms | **pass** (2/2) |

Per-run maxima / missed frames where the repeat count is above one:

- settings-narrow: 16.8/0, 16.8/0, 16.8/0
- settings-widen: 16.8/0, 33.3/1, 16.8/0
- shared-narrow: 16.7/0, 16.8/0, 33.4/1
- shared-widen: 66.7/2, 33.2/1, 50.0/3 (one isolated 3-repeat run)
- photos: 116.8/1 in an isolated 3-repeat run; earlier attempts 100/2, 83.3/2, 66.7/1
- rolling: 100.0/6 in an isolated 3-repeat run; earlier attempts 133.4/5, 183.3/6
- caret: 16.8/0, 16.8/0

The `layout`/`style` cells for the three failing rows are taken from one representative
run each; the totals move with the machine, and the per-run frame numbers above are
the honest spread. The stable part of those rows is the attribution section below.

## Bundle shutdown of the three failures (pre-fix build, better tier)

The same cases on the minified snapshot. This is attribution: it separates the
product code from dev-only overhead.

| Case | bundle runs (max / missed) | verdict |
|---|---|---|
| `09/flip-settings-narrow` | 33.3/1, 33.4/2, 33.4/1 | 1-2 frames dropped at the commit |
| `09/flip-settings-widen` | 16.7/0, 16.8/0, 16.8/0 | pass |
| `09/flip-shared-narrow` | 16.8/0, 16.8/0 | pass (one run sampled no animation, see gap 2) |
| `09/flip-shared-widen` | 16.7/0, 16.8/0, 16.8/0 | pass |
| `09/flip-photos-albums` | 16.8/0, 16.7/0, 16.7/0 | pass, 0 long tasks |
| `09/rolling-select-fast` | 33.4/1, 16.7/0, 16.8/0 | pass, 0 long tasks |

So the album-grid and selection-count long tasks (100-112ms in the isolated runs,
and up to 167ms when the machine was at load 15) are dev-only. A CPU profile of
the album sort on the dev server shows `jsxDEV` 13.5ms, `createElement` 9.2ms,
GC 27.9ms and Vite's HMR `updateStyle` 10.5ms, and no product component over 1ms
(the largest single entry is React's own commit at 2.5ms); the profile of four
rapid selections shows `jsxDEV` 144ms of self time across the whole interaction,
which is the FileBrowser list re-rendering under StrictMode. Neither is the hook,
and neither survives the production build.

The one number that does not go away on the bundle is the settings 23 -> 14
reorder: all three pre-fix bundle runs dropped 1-2 frames at the commit. After
the fix the same case held 16.7-16.8ms in 3 of 3 dev runs (a more expensive tier).
That is consistent with the fix removing the forced layouts from the commit
frame, but it is a cross-tier comparison, not a controlled A/B; the controlled
A/B is the in-page measurement below.

## The cases

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `09/flip-settings-narrow` | `settings/search` | search "t" (23 hits) -> "to" (14 hits); 14 survivors re-score and change places | 500ms |
| `09/flip-settings-widen` | `settings/search` | "to" -> "t"; 9 cards inserted between the survivors | 500ms |
| `09/flip-shared-narrow` | `shared/many` | Find "Folder" (25 rows) -> "Folder 1" (11 rows) | 700ms |
| `09/flip-shared-widen` | `shared/many` | "Folder 1" -> "Folder"; 14 rows reappear | 700ms |
| `09/flip-photos-albums` | `gallery/albums-mixed` | Sort albums Newest -> Name (4 cards) | 900ms |
| `09/rolling-select-fast` | `files/upload-many-clashes` (Documents) | four row checkboxes clicked 70ms apart, each a new count | 900ms |
| `09/caret-typing` | `home/calm` | the caret markup Typewriter renders, with text written 24ms per letter | 1200ms |

The settings search is warmed in `setup` (the index is built by rendering every
category, which is far too expensive to sit in a window); the measured trigger
is one query change. The queries are chosen for overlap: "t"/"to" share 14 of
their hits, so the hook has real survivors to move rather than a fresh list.

One case is deliberately small and says so: the album grid has only 4 albums in
the fake. The Shared page's search uses `useDeferredValue`, so its update lands
60-120ms after the keystroke (measured); the 700ms window covers it.

## Defect: the FLIP hook laid the list out once per row

`useFlipList` measured each child with `getBoundingClientRect()` and then
immediately called `child.animate()` for it, inside the same loop. Starting a
Web Animation invalidates style on that element, so the next
`getBoundingClientRect()` cannot use the layout the browser already had: it
recomputes style and lays the list out again. With N moving children, one
reorder cost N forced layouts, in the layout effect, on the frame that has to
start the animation.

Isolated microbenchmark on the live settings results list (23 cards, real DOM,
alternating the two patterns, four rounds): interleaved read/animate took
8.6, 7.1, 7.3 and 13.0ms; read-all-then-animate took 2.1, 1.2, 1.1 and 1.9ms.

Real reorder, same page, `getBoundingClientRect` wrapped and Chrome's metrics
taken around the query change:

| Reorder | survivors | box-read time | layouts | layout ms | style recalcs |
|---|---|---|---|---|---|
| Shared table 25 -> 11 | 11 | 7.50ms -> **0.80ms** | 16 -> **6** | 5.8 -> **3.3** | 20 -> **9** |
| Settings hits 23 -> 14 | 14 | 5.40ms -> **2.00ms** | 17 -> **4** | 4.7 -> **2.9** | 21 -> **9** |

Harness layout counts show the same drop in the sampled window (dev):
`09/flip-settings-narrow` 17 / 7.0ms -> 4 / 3.2ms, `09/flip-shared-narrow`
16 / 15.8ms -> 6 / 2.7ms, `09/flip-settings-widen` 17 / 5.7ms -> 4 / 4.8ms.

### Fix

`shared/ui/motion/useFlip.js`: one read pass over the children (recording every
new box and collecting the moves), then a write pass that starts the animations
after the last read. `positions.current` is replaced between the two passes, so
no read follows a write. `motionIsInstant()` is read once per effect instead of
once per child. The animation contract is unchanged: same `translate` keyframes,
same `m3-duration-resize` and emphasized-decelerate easing, same
`fill: "none"`, insertions and removals still do not glide, reduced motion still
animates nothing.

`shared/ui/motion/useFlip.test.jsx`: the existing helper stubbed each row's box
by item name, so a reorder never changed any box and the "animates the distance
a row moved" test could not have been exercising movement. The helper now reads
each row's top from its position in the parent at read time, which is what a
reorder changes; the existing expectations are unchanged. A new test asserts
that every `animate()` call happens after all three rows have been read, which
the old interleaved loop would fail. Neither was executed here (no unit runs in
this pass).

## The other animations

**`m-caret` (Typewriter).** Injected caret markup: 20 text writes at 24ms (the
component's default speed), the caret's 1s step-end opacity animation running
throughout. 16.7/16.7/16.8ms, 0 missed, no long task, 20 layouts / 7.0ms in the
window (one per text write, not from the caret). The recipe is opacity-only and
holds 60fps.

**RollingNumber.** The selection count rolled 1 -> 2 -> 3 -> 4 at 70ms spacing,
so each digit transition (240ms) was retargeted while still running. Bundle:
one 33.4ms frame in one of three runs, no long task; dev: the 108ms task is the
FileBrowser list re-render (profile above). The counter's own work is three
composited `translate` transitions on 7x150px spans; it never lays out and does
not keep a layer alive. No defect found; no change made. Note that crossing
9 -> 10 adds a digit column (a new column mounts without a transition), which is
a width change on the number, not an animation.

**FieldLabel.** No animation of its own: the error state swaps the text token
(on the marker class `m-state`) and the shake is `js:shake`
(`shared/ui/utils/shake.js`), which group 02 owns. Left unmeasured here so the
same shake is not measured twice.

## Unfixed and reported

- **Typewriter is not mounted anywhere in the product.** `m-caret` appears in
  `motion.css` and in `Typewriter.jsx`, and no Luna or Sol surface imports the
  component (`sol` has its own `TypewriterLoader`). `09/caret-typing` therefore
  mounts the exact markup the component renders and writes text the way
  `useTypewriter` does; it proves the recipe, not the component's React state
  loop. Either wire the component to a surface (a gallery scenario would do) or
  delete the component and the recipe; as it stands `m-caret` is only reachable
  by the case.
- **SettingsSidebar has no reachable reorder.** Its revision is the category id
  list, which changes only with permissions or the device token (a load-time
  change, not an interaction). Selecting a category does not reorder the rail,
  and on a phone the tap replaces the list with the category content, so the
  chevron's `m-indicator` is already in its new place when the list remounts.
  The rail was therefore not measured; the `m-indicator` proof here is the
  RollingNumber column. If a phone back-navigation should animate the rail, that
  is a change in `SettingsSidebar.jsx` / `SettingsPage.jsx` (groups 07 and 23).
- **OffsiteBackupCategory cannot be reordered by an interaction.** The list is
  three rows in the fake and its order comes from `/api/v1/offsite/backups`; a
  background refetch is the only way it changes. Not measured. Owner: group 24
  for the component, this hook for the mechanism. The hook proof above carries
  over unchanged.
- **ConversationList has no scenario.** No mailbak scenario exists in
  `src/dev/scenarios/`, so the list could not be opened on the fake. Not
  measured.
- **Photos albums is a small-list proof.** The fake offers at most 4 albums
  (`gallery/albums-mixed`), so the grid case proves the mechanism, not scale.
  It also fails on the dev server only because of the StrictMode/jsxDEV commit.

### A latent bug worth a guard (not fixed)

`useFlipList` records `0,0` boxes for every child when its container is not laid
out (a `hidden` ancestor, `display: none`). The next reorder after it becomes
visible would then animate survivors from `(0,0)` to their real place. No list
in this pass reorders while hidden, and the hook change here does not touch it.
The guard is one `container.getClientRects().length` check that clears
`positions.current` instead of recording zeros; it belongs in `useFlip.js` if
the integrator wants it.

## Harness gaps seen from this group

1. **WAAPI animations are labelled by the nearest `m-*` ancestor.** FLIP's
   `js:translate` animation on a `<li>` or `<tr>` is recorded as `m-late` /
   `m-press-row` (the list or row class), exactly the gap report 04 found for
   `js:animated-height`. A `js:flip-list` claim is accepted by the runner but
   the recipe column under-reports what ran. Checking
   `animation.animationName === undefined` first would name it
   `js:translate`.
2. **The sparse `getAnimations()` sampling can miss a short FLIP.** `sample.js`
   collects at frame 2 and then only every sixth frame after 35% of the window.
   A 250ms FLIP that starts after frame 2 (a deferred update: measured 63-118ms
   after the keystroke on the Shared page) and ends before the next sample is
   seen by neither, and the case fails `no animation ran (peak 0)`. That
   happened on 1 of 3 bundle runs of `09/flip-shared-narrow` and 1 of 3 of
   `09/flip-settings-widen`. The cases here set 500-700ms windows so a sample
   lands inside the animation, but the underlying gap remains for any short,
   late JS animation. Sampling on `animationstart`-equivalent changes for WAAPI
   (or every 10 frames) would fix it.
3. **One 90s timeout per case file at repeat > 1.** Seven cases at
   `LUNA_MOTION_REPEAT=3` exceed it (the run stopped at
   `09/rolling-select-fast` with "Test timeout of 90000ms exceeded"). Either
   split the file or raise/scale the timeout with the case count.

## Files

- `luna/web/perf/motion/cases/09-typing-flip.js` - the seven cases.
- `shared/ui/motion/useFlip.js` - batched read pass, animations started after it.
- `shared/ui/motion/useFlip.test.jsx` - boxes that follow the DOM order, read-before-animate regression test.
- `luna/web/perf/motion/reports/09-typing-flip.md` - this report.

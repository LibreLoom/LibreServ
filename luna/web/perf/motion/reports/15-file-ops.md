# Group 15: the file operations dock

`luna/web/src/components/files/fileOps/*` (`FileOpsDock`, `FileOpRow`,
`FileOpItemLine`, `RollingText`, `FileOpProgress`, `FileOpProblemsModal`) and
`luna/web/src/lib/fileOps/motion.js`: `js:file-ops` (Motion `AnimatePresence` +
spring transitions + a row's own height), and `m-position-y` (the card's
`bottom`, when the photos selection pill takes its spot).

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_REPEAT=3 LUNA_MOTION_CASES=file-ops/<case> npm run perf:motion
```

- Target: dev server `http://127.0.0.1:5199` (StrictMode, unminified), CPU 1x,
  unless a row says otherwise.
- **The machine was badly oversubscribed during this pass.** Load average ran
  9-17 on 8 cores with up to eight other workers' Playwright suites running at
  the same time. Two things follow, and both are in the numbers below:
  - The light control case `smoke/shortcuts-dialog` failed 2 of 3 runs on this
    machine (max 50.1ms and 100.0ms, longest task 84ms), so a single long task
    of 50-90ms in any row here cannot be told apart from the machine.
  - The dev server hot-reloads the page whenever *any* worker's edit lands, and
    the fake lunad lives in the page: a reload wipes a running job and the
    store then restores the job ids into "Luna has no record of this copy any
    more" rows. Three runs were hit and are not in the table (see
    "Discarded runs"). The case's setups now retry from a fresh page when they
    detect a reload.
- Because of that, the frame maxima below are **not** a verdict on the recipes.
  What survives the load is the counter data (layout/style deltas) and the
  CPU profiles, and those are what the fix is argued from.
- One run against the production preview `http://127.0.0.1:5202` (bundle built
  at 19:25Z, **before** this group's edit) is included where it separates real
  long tasks from dev overhead.

## Harness table: dev server, worst of 3 runs per case, after the fix

Each case was run alone three times (`LUNA_MOTION_REPEAT=3`), as the brief
asks; the runner reports the worst run. Load average at each run is given.

| Animation | Case | load | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|---|
| Card entering (job starts) | `file-ops/dock-in` | 11.5 | 16.7 | 16.7 | 83.3 | 2 | 107ms | 20 / 6.5ms | 48 / 36.4ms | fail |
| Details expanding | `file-ops/dock-expand` | 9.9 | 16.7 | 49.9 | 83.4 | 3 | 74ms | 22 / 20.5ms | 31 / 43.8ms | fail |
| Second job inserting a row | `file-ops/second-job` | 9.6 | 16.7 | 150.0 | 166.6 | 5 | 184ms | 16 / 5.8ms | 26 / 16.4ms | fail |
| Row + card leaving (Clear) | `file-ops/row-leave` | 9.2 | 16.7 | 33.3 | 33.3 | 2 | 0ms | 1 / 0.3ms | 12 / 24.9ms | fail (2 missed) |
| RollingText swap (Cancel) | `file-ops/label-cancel` | 7.6 | 16.7 | 16.8 | 66.7 | 1 | 63ms | 0 / 0ms | 11 / 2.2ms | fail (task) |
| Problems modal (15 rows) | `file-ops/problems-modal` | 15.0 | 16.7 | 616.7 | 616.7 | 2 | 578ms | 7 / 13.1ms | 16 / 23.7ms | fail |
| Card lifting above the pill | `file-ops/lift-above-selection` | 17.5 | 33.3 | 683.3 | 683.3 | 3 | 564ms | 8 / 31.5ms | 9 / 140.8ms | fail |
| Two copies + an upload ticking | `file-ops/ticks-three-ops` | 16.4 | 16.7 | 233.4 | 416.6 | 8 | 238ms | 12 / 19.1ms | 19 / 65.5ms | fail |

Per-run maxima / missed frames: dock-in 83.3/2, 50/2, 50/1; expand 66.6/2,
83.4/3, 66.8/2; second-job 116.7/5, 166.6/5, 133.3/4; row-leave 33.3/2,
33.3/1 (pass), 16.8/0 (pass); label-cancel 50/1, 66.7/1, 49.9/1.

A final full-group run at load 19.4 ran all eight cases without an error (so
the reload retry works); every one failed there on the machine's stalls
(`lift-above-selection` recorded an 866.7ms frame with 6 layouts, and the light
`smoke/shortcuts-dialog` control recorded 84ms tasks in the same period).

The last two rows were taken at load 15-17 with eight other suites on the box
and are machine stalls, not animation stalls: 600-700ms frames with 0-8
layouts in the window. The same `lift-above-selection` case measured max 316.6
(longest task 293ms) at load 9 and max 166.7 (132ms) in the production bundle.
`ticks-three-ops` passed in the production build (max 16.8, 0 missed, no long
task) and measured 33-67ms maxima in the calmer dev runs (before the last,
saturated one).

## Production bundle, one run each (pre-fix code), same machine

| Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|
| `file-ops/dock-in` | 16.7 | 33.3 | 66.7 | 4 | 60ms | 15 / 6.9ms | 51 / 69.3ms | fail |
| `file-ops/dock-expand` | 16.7 | 99.9 | 116.6 | 4 | 94ms | 16 / 16.1ms | 31 / 218.3ms | fail |
| `file-ops/second-job` | 16.7 | 66.6 | 100.0 | 7 | 63ms | 23 / 17.5ms | 27 / 242.8ms | fail |
| `file-ops/row-leave` | 16.7 | 16.8 | 50.0 | 1 | 0ms | 15 / 5.3ms | 28 / 53.5ms | **pass** |
| `file-ops/label-cancel` | 16.7 | 16.8 | 50.0 | 1 | 51ms | 0 / 0ms | 12 / 5.1ms | **fail (task)** |
| `file-ops/problems-modal` | 16.7 | 16.8 | 116.7 | 2 | 96ms | 5 / 14.9ms | 19 / 35.5ms | fail |
| `file-ops/lift-above-selection` | 16.7 | 66.6 | 166.7 | 5 | 132ms | 21 / 37.7ms | 29 / 139.9ms | fail |
| `file-ops/ticks-three-ops` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 2 / 1.9ms | 34 / 15.0ms | **pass** |

The two big style numbers (218ms in 700ms, 243ms in 900ms) are the per-frame
`:root` write this group fixed; the dev-server A/B below measures the same
window before and after the fix.

## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `file-ops/dock-in` | `files/copy-job` (`/files/d1?path=Photos`) | Copy 2024 to Backup drive, then "Start copying": the card mounts ~340ms later and springs up 28px + scale (350ms) | 900ms |
| `file-ops/dock-expand` | same, job running | "Show details": the rows section grows from 0, the row grows to its own height, the progress bar unfolds inside it | 700ms |
| `file-ops/second-job` | same, first job running and the card open | start a second copy: a second row grows into the stack and the card grows to hold both | 900ms |
| `file-ops/row-leave` | `files/copy-fails-drive-full` | the copy fails at ~46% (`Backup drive is full`), then "Clear": the row leaves and the card leaves with it (last operation) | 700ms |
| `file-ops/label-cancel` | `files/copy-job` | Cancel on a running copy: `RollingText` turns the header into "Stopped", the row's status line into "Cancelled", the progress bar leaves | 500ms |
| `file-ops/problems-modal` | `files/upload-many-clashes` | 15 uploads whose names are taken; "14 more problems" opens the modal, mounting all 15 decision rows in one commit | 900ms |
| `file-ops/lift-above-selection` | `files/copy-job`, then in-app navigation to `/photos` | shift-click a photo: the selection pill mounts, `--file-ops-lift` is set, and the card's `bottom` transitions 112px to 172px (`m-position-y`) | 800ms |
| `file-ops/ticks-three-ops` | `files/copy-job` | two copies plus a 3-file upload (fake latency 1500ms), card open, sampled while all three run: ~20 store emits | 2000ms |

`m-position-y` has one trigger in the app: `SelectionActionBar` is the only
component that sets `--file-ops-lift`, and only at 640px and wider (on a phone
the pill sits over the card instead). There is no other bar the card lifts
above.

The windows are real work: a 6-8s job on the fake's own clock
(`fsOpts.jobMs`), 15 real name clashes, a real delete-then-fail. The one piece
of fake driving is `setLatency`, used only to keep the third operation running
through the sampling window.

## Defect fixed: the page clearance was rewritten every frame of every height animation

`measureDock` in `FileOpsDock.jsx` kept the page's bottom space in step with the
card by writing `--file-ops-clearance` on `document.documentElement` from a
`ResizeObserver`. A row growing its height delivers one resize per frame, so
the card wrote a new value on every frame of every expand, insert and collapse.
`--file-ops-clearance` is inherited from `:root`, so each write invalidated the
style of the entire document, for a value that was already out of date by the
next frame.

Measured before the fix: the profiler's own counter, same window (click "Show
details", 700ms), interleaved with the fixed file on the same machine, three
pairs:

| pair | `--file-ops-clearance` writes in the window | RecalcStyleCount / ms |
|---|---|---|
| original 1 | 9 | 19 / **243ms** |
| fixed 1 | 2 | 22 / **31ms** |
| original 2 | 12 | 26 / **151ms** |
| fixed 2 | 1 | 23 / **70ms** |
| original 3 | 8 | 20 / **235ms** |
| fixed 3 | 1 | 24 / **91ms** |

The count barely moves (the same invalidations from Motion's own inline
`height` writes remain); the *cost per recalculation* drops because it is no
longer a full-document restyle. The production bundle shows the same thing in
the harness: `dock-expand` 31 recalcs / 218.3ms and `second-job` 27 / 242.8ms
in the un-fixed build (the table above).

Mounting the card also measured a forced layout: the ref callback ran
`getComputedStyle` + `offsetHeight` inside the commit that mounts the card, so
the page laid out twice. In the dock-in profile that showed as 17.6ms of self
time in `write` and 9-12 layouts in the window.

Fix, in `luna/web/src/components/files/fileOps/FileOpsDock.jsx`:

- `write()` is now called from a trailing 150ms timer (`CLEARANCE_SETTLE_MS`):
  the variable follows the card once it has stopped moving. Resizes,
  `transitionend` (the lift) and window resizes all go through the same timer.
- The first measurement is scheduled with `requestAnimationFrame` instead of
  running in the ref callback, so it reads a box the frame has already laid
  out.
- The timer and the frame are cancelled in the cleanup.

Interleaved A/B of the card-entering window (dock-in, 900ms), three pairs:

| pair | layouts / layout ms | style ms | longest task |
|---|---|---|---|
| original 1 | 10 / 4ms | 58 | 426ms of script+style |
| fixed 1 | 8 / 4ms | 36 | |
| original 2 | 12 / 17ms | 112 | |
| fixed 2 | 8 / 3ms | 33 | |
| original 3 | 10 / 5ms | 76 | |
| fixed 3 | 8 / 3ms | 39 | |

Two fewer layouts and roughly half the style time in every pair, and the
`synthetic` forced layout at mount is gone (`write` no longer appears in the
profile's self times). What is left in that window is the content commit
below, not the card's own motion.

`FileOpsDock.test.jsx`: the clearance test now waits for the settled write, and
asserts that a burst of three observer deliveries writes the variable once.

## Reported, not fixed: the long tasks are content commits, not motion

### The dock's mount shares its window with the page behind the copy dialog

`file-ops/dock-in` grows to 60ms (production) / 83-107ms (dev) in the frame
where the card mounts. The profile of that window (CDP, dev build):

```
jsxDEV (react_jsx-dev-runtime)   117.4ms
exports.createElement             23.6ms
commitMutationEffectsOnFiber      18.8ms
createProjectionNode (motion)     18.5ms
ProjectionNode (motion)           12.7ms
filterProps (motion)              11.0ms
useSmoothResize.read              38.8ms
```

Nothing there is the card's own animation: `jsxDEV` is React (dev build,
StrictMode double-render) rebuilding the Files page behind the dialog as the
copy dialog closes and the selection toolbar clears, plus the card's own ~30
nodes. `useSmoothResize.read` and the dialog's exit belong to `ModalCard` /
`Button` (groups 04 and 01). Two things a files owner could still do:

- `FileOpsDock` is `lazyWithPreload`'d in `App.jsx` and is not preloaded, so
  the first job of a session also evaluates that module inside this window
  (perf build: a separate chunk fetched at first mount). Preloading it when the
  app shell mounts would move that out; `App.jsx` is not my file.
- The copy dialog could hand over the job and close without the page beneath it
  re-rendering its whole browser (`DriveFileExplorer` / `FileBrowser`, groups 11
  and 12).

### The problems modal commits 15 decision rows at once

`file-ops/problems-modal`, opening the list: 298ms longest task in dev, **96ms
in the production bundle** (max frame 116.7, 2 missed). The profile is React
dev JSX (179.8ms of `jsxDEV` self time for the 15 rows), plus `ModalCard`'s own
`useSmoothResize.read` (31.0ms — the dialog measuring its height as the list
appears) and a `focus` (16.7ms). Each row is a sentence with an `InlinePill`
and three `Button`s, two of which wrap a `Tooltip` for their hint. 45 buttons
and their tooltips in one commit is the cost; the rows do **not** animate their
height on open (`AnimatePresence initial={false}` covers the mount), so this is
not a motion defect. A fix would be to render the problems list in batches (the
modal already scrolls) or to drop the per-button `Tooltip` inside the modal in
favour of the hint as visible text — both are design changes, so they are left
for the owner.

### `m-position-y` itself is clean; its case carries the photos selection commit

The lift is one `bottom` transition on the fixed card, 112px to 172px
(`calc(var(--file-ops-bottom) + var(--file-ops-lift))`), and the harness sees
exactly `bottom` on `div.fixed.inset-x-3` with `m-position-y`. The case still
measures a 132ms (production) / 293ms (dev, load 9) task in the same frame:
the shift-click on a photo re-renders the 60-photo timeline, which is
`PhotoTimeline`'s cost (group 16), not the card's. Pacing in that window is
otherwise fine (p95 16.8, one 56px lift over 300ms).

## Checked and found clean

- **Motion `layout` is not used here.** No component in this group sets a
  `layout` prop, so there is no per-frame layout measurement pass. Rows animate
  their own `height` (`ROW_SHOWN: height: "auto"`), which Motion resolves once
  to pixels. The cost is `layout` in the harness: 1 layout (0.3ms) for a row
  collapsing, 20 layouts / 6.5ms while the card enters, 22 / 20.5ms for the
  whole expand window. The surface is small (400x65 collapsed, at most
  ~400x540 open), so the height animation is kept: it is the design's "a row
  grows into the space it needs", and 20ms of layout over 700ms does not pace
  worse than the machine's own noise floor.
- **`AnimatePresence` does not keep removed rows around.** Traced a "Clear" on
  a failed row frame by frame: the card's opacity starts falling on the next
  frame (0.957 at +50ms), the exit runs its full 150ms and the element is gone
  from the DOM right after; the same for the 4s auto-clear after a finished
  job. No orphaned row or card.
- **A progress tick does not animate anything.** The store emits at most one
  progress snapshot per 100ms; the card re-renders (it subscribes for its
  header and summary), the rows re-render, and the bar's fill is a single
  `transform: scaleX()` (`m-progress-scale`). No transition is created per
  tick; the only animations per tick are the odometer columns whose digit
  changed (`translate` on `span.m-indicator`). The no-op-trigger case
  `ticks-three-ops` on the production build: max frame 16.8ms, 0 missed, 0
  long tasks, 2 layouts / 1.9ms over 2s.
- **`RollingText` does not restart per update.** Its key is the phrase, not the
  number (`dockSummaryParts` returns `key` from the words; `opStatus` is keyed
  by its plain text), so a percentage ticking ten times a second changes the
  `RollingNumber` digits and nothing else. The header swaps only when the words
  change: "Working on your files" to "Stopped" on Cancel, to "Finished" when
  the last job ends.

## Discarded runs

- Three dev runs were lost to another worker's edit reloading the page
  mid-setup (`file-ops/ticks-three-ops` timed out waiting for its third row;
  `second-job` measured rows reading "Luna has no record of this copy any
  more"). The setups now detect a reload (a `window` marker wiped by it) and
  redo the work from a fresh page, up to three times.
- The two `load 15-17` rows of the dev table (`problems-modal`,
  `lift-above-selection`, and the last `ticks-three-ops` run: 416ms max) are
  reported as measured but are the machine: the same cases measured 96-132ms
  longest task in the production build minutes before.

## Suite hazard worth fixing for everyone

The runner reuses one tab for the whole suite, and the job runner keeps the
accepted copy/move ids in `sessionStorage` (`luna.fileOps.jobs`, see
`lib/fileOps/jobRunner.js`) so a reload can pick its jobs back up. The fake
lunad lives in the page, so after the next `page.goto` those ids point at jobs
that no longer exist and the dock restores them as rows reading "Luna has no
record of this copy any more" — which then sit on the page for every later
case, over the bottom-right corner (and they never auto-clear: an errored row
waits for Clear). Any group that starts a copy or a move leaks that into the
next. My cases clear the key with `page.addInitScript` before the app boots,
which also cleans up after them for the groups that run later; a `sample.js`
style fix in the runner (clear the key, or a fresh context per case file)
would fix it for everyone.

## Files

- `luna/web/perf/motion/cases/15-file-ops.js` — the eight cases.
- `luna/web/src/components/files/fileOps/FileOpsDock.jsx` — settled page
  clearance, first measurement out of the mount commit.
- `luna/web/src/components/files/fileOps/FileOpsDock.test.jsx` — the settled
  write and the one-write-per-burst regression test.

# Group 22: SQLite and data views

`luna/web/src/components/files/forms/sqlite/*` and
`src/components/files/SqliteFileEditor.jsx`: the tables sidebar toggle and its
contents' fade (`m-fade`), the SQL pane's measured height over a result list
(`m-resize-y`), and the Table/Result hand-off (`m-handoff`). The sidebar's
`m-resize-x` width glide was measured, found to relayout the 60-row table every
frame, and replaced by the fade; see the fix below.

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=sqlite/ LUNA_MOTION_REPEAT=3 npm run perf:motion
```

- **Tier: dev server** `http://127.0.0.1:5199` (StrictMode, unminified),
  CPU 1x, raster **GPU through ANGLE** (`ANGLE (Intel, Mesa Intel(R) Iris(R) Xe
  Graphics (TGL GT2), OpenGL 4.6)`, checked with `WEBGL_debug_renderer_info`).
  This is where the fixed rows below come from.
- **Tier: production snapshot** `http://127.0.0.1:5202` (the prebuilt bundle,
  fake still included, minified, no StrictMode), built **before this group's
  edits**. It is the honest "before" bundle and the only production number
  available without rebuilding, which the brief forbids. It is labelled as such
  in every table.
- The machine was shared with other workers for the whole pass: load average
  5.7 to 28.3 on 8 cores, with other Playwright browsers and a Helium session at
  up to 100% CPU. The runner reports the worst of the repeats inside a run; the
  table below uses the least-loaded complete run of each case because the suite
  was re-run as the load moved. Single stalls with no main-thread task (for
  example `sql-pane-close` max 316.7ms with 0 long tasks) are another browser
  on the machine, not this code.
- The dev server full-reloads every client when another worker saves a module
  that cannot hot swap. One full run lost `sqlite/tables-expand` that way
  (`Execution context was destroyed`); its row below is a standalone run of the
  same case. Opening the editor now retries after such a reload (up to three
  attempts), which is why the later full runs have no such error.

### The fake has no database: the cases seed one

No scenario in `SCENARIOS.md` has a `.sqlite`/`.db` file, and the fake's
`bytesFor()` cannot produce one. Rather than skip, each case builds a real
SQLite database with `sql.js` **in the case process** (a 60-row `people` table
plus a 2-row `notes` table, about 12 KB), puts a file node in the fake world's
`Viewers` folder, and wraps `window.fetch` for that one content path only. The
route is opened with `pushState` + `popstate`, so no document reload throws the
seeded world away. The editor, its sql.js worker, the grid, the result table and
every recipe are the real ones; only the bytes come from the case. This is why
there is no skipped case in this group.

### A harness measurement note for the integrator

Resolving a Playwright locator by role and accessible name runs in the page. A
CPU profile of `tables-collapse` triggered with
`page.getByRole("button", { name: "Hide tables" })` spent about 100ms in
`getTextAlternativeInternal`, `computeAccessibleNameComposite`,
`getImplicitAriaRole`, `elementSafeTagName` and friends inside the measured
window - more than the app's own work. The triggers in this file use CSS
selectors (`button[aria-label="Hide tables"]`) or an element handle captured in
`setup`, and the setup steps use `dispatchEvent` so no tooltip is left hovering
in the window. Other groups measuring large surfaces should do the same.

## Harness table

### After this group's fixes - dev server, worst of 3 runs

Rows come from the least-loaded complete run of each case, because the suite was
re-run as the machine load moved; the note under the table records a later run's
spikes for the same code.

| Animation | Case | p50 | p95 | max | missed | longest task | layout (count/ms) | style (count/ms) | pass |
|---|---|---|---|---|---|---|---|---|---|
| Editor mount (baseline, no recipe claim) | `sqlite/editor-mount` | 16.7 | 66.7 | 166.6 | 11 | 172ms | 10 / 37.4 | 50 / 27.9 | fail (mount) |
| Tables sidebar collapse (`m-fade`) | `sqlite/tables-collapse` | 16.7 | 33.3 | 116.7 | 2 | 85ms | 1 / 11.2 | 12 / 5.4 | fail |
| Tables sidebar expand (`m-fade`) | `sqlite/tables-expand` | 16.7 | 16.8 | 116.6 | 1 | 93ms | 2 / 12.7 | 13 / 4.1 | fail |
| SQL pane opens (`m-resize-y`, 60-row table) | `sqlite/sql-pane-open` | 16.7 | 33.3 | 83.3 | 3 | 71ms | 10 / 8.2 | 11 / 7.1 | fail |
| SQL pane closes (`m-resize-y`, 60-row table) | `sqlite/sql-pane-close` | 16.7 | 33.4 | 316.7 | 3 | 0ms | 15 / 33.0 | 15 / 273.0 | fail |
| Table to Result (`m-handoff`) | `sqlite/handoff-to-result` | 16.7 | 33.3 | 83.3 | 2 | 0ms | 4 / 18.0 | 18 / 27.9 | fail |
| Result to Table (`m-handoff`) | `sqlite/handoff-to-table` | 16.7 | 16.8 | 100.0 | 1 | 59ms | 2 / 0.9 | 16 / 31.5 | fail |
| Run a 60-row query (result mount + `m-handoff`) | `sqlite/run-query` | 99.9 | 433.3 | 433.3 | 3 | 406ms | 3 / 46.4 | 9 / 139.4 | fail |

Per-run maxima / missed frames: mount 166.6/11, 166.6/10, 133.3/6; collapse
116.7/2, 116.7/1, 116.7/1 (the 116.7 frame is the commit, not a step of the
motion); expand 116.6/1, 66.7/1, 50.1/1 (that third run passed); sql-open 83.3/3,
66.7/4, 33.4/2; sql-close 50/2, 33.4/2, 316.7/3; handoff-result 83.3/2, 83.2/1,
66.6/1; handoff-table 100/1, 83.3/1, 66.7/1; run-query 366.7/3, 333.3/3,
433.3/3.

The SQL pane's close row carries 273ms of style recalc in the one run that also
had the 316.7ms frame; the other two runs in that case were 33.4ms frames.

A later full run of the same code at load 14-15 recorded 316.7ms
(`handoff-to-table`, 273ms of style recalc in two passes) and 983.3ms
(`run-query`, a 445ms task with 122.8ms of layout) for the same interactions.
The work is the same; the wall time is contention. That is why the table above
uses the least-loaded complete run of each case rather than the last one.

### Before this group's fixes - production snapshot 5202, worst of 1 (load 22-28)

| Animation | Case | p50 | p95 | max | missed | longest task | layout (count/ms) | style (count/ms) | pass |
|---|---|---|---|---|---|---|---|---|---|
| Editor mount (baseline) | `sqlite/editor-mount` | 16.7 | 116.6 | 150.0 | 11 | 149ms | 9 / 70.3 | 57 / 72.7 | fail (mount) |
| Tables sidebar collapse | `sqlite/tables-collapse` | 16.7 | 83.3 | 83.3 | 7 | 73ms | 7 / 118.0 | 9 / 10.3 | fail |
| Tables sidebar expand | `sqlite/tables-expand` | 50.0 | 116.6 | 116.6 | 8 | 96ms | 6 / 109.1 | 9 / 11.2 | fail |
| SQL pane opens | `sqlite/sql-pane-open` | 16.7 | 50.0 | 50.0 | 5 | 0ms | 13 / 6.2 | 21 / 8.3 | fail |
| SQL pane closes | `sqlite/sql-pane-close` | 16.7 | 33.4 | 66.6 | 5 | 0ms | 12 / 10.9 | 20 / 6.3 | fail |
| Table to Result | `sqlite/handoff-to-result` | 16.7 | 16.7 | 66.6 | 1 | 0ms | 2 / 1.2 | 20 / 30.6 | fail |
| Result to Table | `sqlite/handoff-to-table` | 16.7 | 33.2 | 133.3 | 2 | 108ms | 2 / 3.5 | 15 / 78.3 | fail |
| Run a 60-row query | `sqlite/run-query` | 16.7 | 116.6 | 183.3 | 3 | 147ms | 2 / 29.8 | 43 / 85.0 | fail |

### A/B of the fix, same tier (dev server), interleaved

Each pair is "original files, then fixed files" minutes apart on the same
loaded machine, `LUNA_MOTION_REPEAT=2`, worst of the two runs:

| Case | | p95 | max | longest task | layout |
|---|---|---|---|---|---|
| `sqlite/tables-collapse` | before | 333.3 | 333.3 | **305ms** | 12 / 93.0 |
| | after | 116.6 | 116.6 | **101ms** | 7 / 98.5 |
| `sqlite/tables-collapse` (round 2) | before | 483.3 | 483.3 | **463ms** | 4 / 33.7 |
| | after | 33.4 | 66.7 | **69ms** | 11 / 101.8 |
| `sqlite/handoff-to-table` | before | 516.6 | 516.6 | **435ms** | 1 / 0.7 |
| | after | 16.8 | 100.0 | **60ms** | 2 / 1.1 |
| `sqlite/handoff-to-table` (round 2) | before | 666.6 | 666.6 | **539ms** | 1 / 0.8 |
| | after | 283.3 | 283.3 | **231ms** | 2 / 1.3 |

The after round-2 handoff row is a load spike (its start delay, 293ms, is a
third of the window). The grid-rebuild work is gone in all four pairs; what is
left is the commit of the pieces that legitimately change plus the machine.
These A/Bs were taken while the sidebar still had its width glide, so the
collapse rows include that layout; the glide's removal is measured separately in
the fix below.

## What the cases exercise

| Case | Scenario and interaction | Window |
|---|---|---|
| `sqlite/editor-mount` | `files/view-text` seed, then open `Viewers/roster.sqlite` by route. Records the viewer route + `SqliteFileEditor` lazy chunk + sql.js wasm + first table load. No recipe claimed. | 1500ms |
| `sqlite/tables-collapse` | 60-row `people` selected, click Hide tables: the rail snaps 240 to 64px, list fades out | 600ms |
| `sqlite/tables-expand` | same, collapsed in setup, click Show tables: the rail snaps 64 to 240px, list fades in | 600ms |
| `sqlite/sql-pane-open` | CodeMirror soft-mounted and pane closed in setup, click Show SQL editor: section 44 to 240px over the 60-row grid | 700ms |
| `sqlite/sql-pane-close` | pane open in setup, click Hide SQL editor: 240 to 44px | 700ms |
| `sqlite/handoff-to-result` | `SELECT * FROM people` run in setup, returned to Table, click the Result segment; both panes stay mounted | 600ms |
| `sqlite/handoff-to-table` | same with Result showing, click Table | 600ms |
| `sqlite/run-query` | query typed in setup, click Run: the worker answers 60 rows and the result pane mounts while the table pane leaves | 900ms |

The animations the sampler recorded, per case: opacity on the 239x764 sidebar
contents (`m-fade`); height 969x44 and 969x240 (`m-resize-y`); opacity and
translate on both `m-handoff` panes; the seg control's `m-indicator` (group 02)
comes along unclaimed.

## Defects and fixes

### Fixed: every editor state change rebuilt the 60-row grid and result table

`SqliteEditorSession` is one 1900-line component. Toggling the sidebar, the SQL
pane or the Table/Result segment re-rendered it, which re-rendered `SqliteGrid`
(61 `<tr>`, 6 cells each, a per-row delete `Button` and a per-column `Dropdown`)
and `QueryResultTable` (60 rows through the shared `Table`), in the same commit
that starts the transition. On the dev A/B that was a 305-539ms main-thread task
before the animation's first frame; the animation then started 356-657ms late.

Fix:

- `SqliteGrid.jsx` and `QueryResultTable.jsx` are wrapped in `React.memo`.
- `SqliteEditor.jsx` passes the grid five stable callbacks
  (`onRenameColumn`, `onDropColumn`, `onDeleteRow`, `onAddRow`, `onAddColumn`)
  so the memo holds; the other handlers were already `useCallback`.

A props comparator that logged changed keys proved the grid no longer renders at
all across a sidebar toggle (no keys change), and the harness drop is the table
above: `tables-collapse` longest task 305/463ms before, 101/69ms after;
`handoff-to-table` 435/539ms before, 60/231ms after. The remaining commit is the
aside/toolbar and, on the hand-off, the 60-row subtree's style invalidation, not
a rebuild.

### Fixed (small): inherited `pointer-events` toggles on the animating panes

Both hand-off panes and the collapsed table list carried `pointer-events-none`
next to `inert`. `pointer-events` is inherited, so flipping it on the pane
invalidates the style of every row below it on the first frame; `inert` already
makes the hidden pane ignore the pointer (and it is set at the same time), so
the utility was redundant. It is removed from `SqliteDataViewStack.jsx` and
`SqliteEditor.jsx`, with a comment saying why it must not come back.

Harness effect: within noise on the dev server (`handoff-to-table` longest task
59-108ms before, 52-66ms after). The style recalc the change targets read
27.9-31.5ms in the fixed dev runs; the pre-fix production run read 78.3ms at a
different load and tier, so the two are not comparable. It is kept because it is
strictly less work on the first frame and changes no behaviour, not because the
harness can resolve it here.

### Fixed: the sidebar's width glide was layout-bound, so it is now a fade

`m-resize-x` animated `width` 240 to 64px for 250ms. The data pane's width
changed with it, so an `auto`-layout table with 60 rows re-ran column layout
every frame: on the production snapshot, 118ms of layout over 7 passes for
collapse and 109ms over 6 for expand, with 33.3-83.3ms frames. A same-bundle
diagnostic at load 14 showed the table's size is the driver:

| Grid rows | layout over the 250ms glide |
|---|---|
| 60 (`people`) | 91-122ms in 7-13 passes |
| 2 (`notes`) | 16-21ms in 9-15 passes |

So about 90ms of the layout was the 60-row table; the recipe itself is only
`width`. Two cheap CSS hypotheses were measured on the same bundle and neither
helped: `table-layout: fixed` (108ms vs 104ms baseline) and
`content-visibility: auto` + `contain-intrinsic-size: auto 40px` on the rows
(99ms vs 91ms). The width change itself is the cost, not the table algorithm.

Fix, following the brief's "move the motion to transform/opacity": `m-resize-x`
is removed from the aside in `SqliteEditor.jsx`. The width now snaps once, and
the contents keep `m-fade`, so on the way in the list still fades over 150ms
and on the way out the visible sliver fades while the rail narrows. This is the
one visual trade in the group: the rail no longer glides on a desktop (it never
did on a phone; the narrow layout hides the list). The alternatives were to
virtualise the grid (so a width change lays out ~10 rows instead of 60) or to
keep the glide and accept the dropped frames; the integrator or a design owner
can take either if the glide matters more than the frames. The measured result:

| `tables-collapse` / `tables-expand` | layout | missed (worst run) | max frame | longest task |
|---|---|---|---|---|
| dev harness, with the width glide | 6-14 passes / 58-127ms | 7-9 | 83.3-133.3 | 0-81ms |
| dev harness, width glide removed | 1-2 passes / 11.2-12.7ms | 1-2 | 116.7 | 75-108ms |
| prod bundle diagnostic, glide disabled by CSS | 1 pass / 18-23ms (was 10-11 / 100-105ms) | 2-3 | 83.3-149.9 | task time 170-273ms |

The bottom row is the standalone `frames.mjs` diagnostic, so its last column is
the window's total task time, not the longest single task; its frame stats come
from the rAF intervals. The harness rows above come from the suite.

The remaining 85-93ms task in the dev runs is the editor shell re-rendering in
StrictMode plus the machine; one `tables-expand` run in that set passed
outright (p95 16.8, max 50.1, 1 missed frame, no long task). The width layout
itself is gone: 1-2 passes instead of 6-14.

`m-resize-x` is no longer claimed by this group; group 17 measures the same
recipe on the lightbox rail, where the moving surface is not a 60-row table.

Also unfixed, smaller: `setTablesVisible` moves focus in a `requestAnimationFrame`
inside the commit. Profiles put 10-19ms of self time in `focus` there. Moving it
to after the fade (a timeout or `transitionend`, with a fallback for
`prefers-reduced-motion`) would take it out of the first frame.

### Unfixed: running a query commits 60 rows in the frame the hand-off starts

`sqlite/run-query` is the only case whose cost is the content, not the motion:
the worker answers, then `setQuery` + `setPanel` commit `QueryResultTable` (60
rows x 6 cells through the shared `Table`, which also builds its FLIP key list).
Dev server (StrictMode, jsxDEV, so double render): longest task 406-555ms, p95
333-433ms, and 0.7-1.0s of script across the 900ms window. Production snapshot
before the memo fix: 147ms task, 85ms style, 29.8ms layout. The memo fix removes
the grid half of that commit; the result mount remains. Options, not taken:
virtualise the result table, or page it smaller than `GRID_PAGE_SIZE` (100),
since only about 10 rows fit the 460px pane. `QueryResultTable` is the right owner
either way.

### Reported only: the data-view title's `m-fade` never animates

`SqliteEditor.jsx` gives the `Query result` / table-name `<h2>` a `key` and
`className="m-fade ..."`. Changing the key remounts the heading at `opacity: 1`,
and a CSS transition does not run on an element's first style, so the class is
inert: no case recorded an opacity transition on a heading. `m-fade` in this
group is proven by the sidebar contents (239x764, opacity), not by the title.
Either drop the class or swap the title with a recipe that animates a mount.

### Reported only: the result's first arrival pops, by design

`SqliteDataViewStack` keeps both panes mounted for a switch, but before the
first result there is no result pane; when the query returns it mounts with
`opacity-100 translate-x-0`, so it appears at once while the outgoing table
pane fades and slides. The component's own comment calls for a hand-off rather
than a cross-fade, so this is recorded as intended, not as a defect; the
sampler's `m-handoff` entries for `run-query` are the leaving table pane.

## Mount versus animation

- **Whole editor mount** (`sqlite/editor-mount`, no recipe claimed): dev frame
  max 166.6/166.6/133.3ms across the three runs with the worst longest task
  172ms (a later run on a busier machine recorded 299ms); production snapshot
  149ms longest task, 150ms frame. That is the viewer route, the lazy
  `SqliteFileEditor` chunk, the sql.js wasm load and the first table load. It is
  a mount baseline and is expected to fail the 50ms long-task budget; it is not
  an animation and the report does not count it as one.
- **CodeMirror's first mount**: a diagnostic that opens the SQL pane cold
  measured production script 133-182ms, frame max 100-133ms, 2-3 stutters over
  16.7ms. `sqlite/sql-pane-open` deliberately soft-mounts CodeMirror in setup,
  so its row is the recipe alone: longest task 0-71ms, layout 8.2ms, style 7.1ms.
  The mount is the CodeMirror cost (consistent with the 70-130ms other groups
  measured), not the resize.

## Files

- `luna/web/perf/motion/cases/22-sqlite.js` - the eight cases and the SQLite
  seed.
- `luna/web/src/components/files/forms/sqlite/SqliteGrid.jsx` - `memo` export.
- `luna/web/src/components/files/forms/sqlite/QueryResultTable.jsx` - `memo`
  export.
- `luna/web/src/components/files/forms/sqlite/SqliteEditor.jsx` - stable grid
  callbacks, no inherited `pointer-events` toggle on the table list, and the
  sidebar's `m-resize-x` width glide replaced by the contents' `m-fade`.
- `luna/web/src/components/files/forms/sqlite/SqliteDataViewStack.jsx` - no
  inherited `pointer-events` toggle on the hand-off panes.

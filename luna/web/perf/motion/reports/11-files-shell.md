# Group 11 — Files shell and drive menus

Surfaces: the page header's `DriveMenu` (the shared Dropdown in menu mode, with
its `m-indicator` chevron), the New-item menu (`NewItemMenu`), the Protect
("Back up") sheet, file-row hover/press feedback, the full-screen layer the
viewer opens over the shell (`FileViewer` is group 14's file; measured, not
edited), the Files route's own entrance (`App.jsx`), and the folder/route
commit the listing owns (`FilePage`, `DriveFileExplorer`).

Cases: `luna/web/perf/motion/cases/11-files-shell.js` (16 cases).

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=files/ npm run perf:motion
LUNA_MOTION_BASE_URL=http://127.0.0.1:5202 LUNA_MOTION_SOFT=1 \
  LUNA_MOTION_CASES=files/ npm run perf:motion
```

- **Production bundle (primary)** — the shared minified snapshot at
  `http://127.0.0.1:5202`, built at 19:25Z. It predates this group's only
  component change (`FileRow` press) and group 12's FileBrowser fixes, so its
  `files/row-press` row is a gap and its folder-open numbers are the old
  listing's. Every other row is current.
- **Dev server (pessimistic)** — `http://127.0.0.1:5199`, StrictMode +
  unminified + live HMR from other groups' edits.
- **`settle: 2000`** on every Files-page case. The listing warms the text
  editor chunk through `whenIdleAndStill` about a second after it shows; on
  the default 600ms settle that ~100ms parse landed inside the first
  interaction after load and was read as the menu's own task (it is why group
  03's Files cases also settle 2s). With the settle, the menu cases measure
  the menu.
- The machine was shared with the other pass groups throughout: load average
  8-22 on 8 cores. The dev batch below ran at load 11-15; the folder commit was
  re-run during load-22 windows (other groups' browsers at ~100% CPU) and those
  numbers reach 1.2s frames, which is the machine, not the commit. A final dev
  re-run at load 20.5 turned `route-enter` (50ms max, 3 missed) and
  `upload-panel` (83.3 max, 5 missed) red although both pass 0-missed on the
  bundle and were clean at load 11-15; a full 16-case run at load 22-26 turned
  14 of 16 red (2/16 pass, no errors) with `folder-open-big` at 856ms. Treat
  every dev row as an upper bound, and read the bundle table as the pass line.
- `LUNA_MOTION_REPEAT=3` for every case called a defect: `row-press`,
  `new-menu-open`, `properties-open`, `protect-open`, `drive-menu-phone`,
  `new-menu-edge-right`, `drive-menu-open`.

## Results: production bundle (primary)

The clean batch (11/12 pass; the one failure is the stale snapshot missing the
press change). Values are the worst run the harness reported.

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | result |
|---|---|---|---|---|---|---|---|---|---|
| Places menu, open | `files/drive-menu-open` | 16.7 | 16.7 | 16.8 | 0 | 0 | 3 / 0.7ms | 19 / 4.3ms | pass |
| Places menu, close | `files/drive-menu-close` | 16.7 | 16.8 | 16.8 | 0 | 0 | 1 / 0.2ms | 20 / 4.4ms | pass |
| Places menu, phone (left edge) | `files/drive-menu-phone` | 16.7 | 16.7 | 16.8 | 0 | 0 | 3 / 0.9ms | 18 / 5.5ms | pass |
| New menu, open (8 kinds) | `files/new-menu-open` | 16.7 | 16.7 | 16.8 | 0 | 0 | 3 / 2.1ms | 18 / 8.4ms | pass (3/3 runs clean) |
| New menu, phone (right edge clamp) | `files/new-menu-edge-right` | 16.7 | 16.8 | 33.3 | 1 | 0 | 3 / 2.0ms | 17 / 5.8ms | pass |
| Protect sheet, open | `files/protect-open` | 16.7 | 16.8 | 33.3 | 1 | 0 | 4 / 3.0ms | 18 / 6.9ms | pass (1 clean run, 1 at 33.3) |
| Full-screen view, open | `files/viewer-full-open` | 16.7 | 16.7 | 33.4 | 1 | 0 | 6 / 2.1ms | 22 / 14.1ms | pass |
| Full-screen view, close | `files/viewer-full-close` | 16.7 | 16.8 | 16.8 | 0 | 0 | 2 / 0.3ms | 14 / 3.0ms | pass |
| Files route from navbar | `files/route-enter` | 16.7 | 16.7 | 16.8 | 0 | 0 | 7 / 5.3ms | 47 / 16.5ms | pass |
| Properties, open (skeleton) | `files/properties-open` | 16.7 | 16.7 | 33.3 | 1 | 0 | 23 / 9.7ms | 60 / 17.0ms | pass |
| Upload panel, drop box (m-late) | `files/upload-panel` | 16.7 | 16.8 | 16.8 | 0 | 0 | 7 / 2.9ms | 27 / 7.5ms | pass |
| Row press | `files/row-press` | — | — | — | — | — | — | — | **gap: snapshot predates the fix** |

Per-run maxima for the ones that move:

- `new-menu-edge-right` 33.3/1, 16.8/0
- `protect-open` 33.3/1, 16.8/0
- `properties-open` 16.8/0 (clean), 66.7/1 with a 73ms task (load 15+); 33.3/1 in the 05:20 batch
- `viewer-full-open` 33.3/1, 16.7/0
- `route-enter` 16.8/0 (05:20), 33.4/1 then 16.8/0 in a two-run batch

`files/row-press` after the fix, on the dev server, 3 runs: max 16.8 /
16.8 / 16.8, 0 missed, 0 long tasks, 1 layout (0.4ms), 13 style recalcs
(3.7ms). The motion is one `scale` transition on `li` (1201x48) reported as
`m-press-row`.

The bundle table above was taken at load 11-13. Re-running the same 11 cases
on the same bundle at load 19 gave 6/11: `new-menu-open` 50.1 max with a 55ms
task, `new-menu-edge-right` 50.0 with 79ms, `viewer-full-open` 50.1 with 65ms,
`route-enter` 83.4 with 83ms, `properties-open` 116.6 with 108ms - every one of
them 16.8-33.4/0-1 missed at load 11. Two other groups' Playwright browsers were
sustained at 60-80% CPU in that window, and `smoke`-class work elsewhere failed
the same way. That is the machine, not the recipes; it is why the individual
repeats are quoted above and why the clean batch is the pass evidence.

## Results: dev server (pessimistic, load 11-15, settle 2s)

One run each; this is what unminified + StrictMode + a shared machine does to
the same animations. It is not the pass line.

| Animation | Case | p50 | p95 | max | missed | longest task | layout | result |
|---|---|---|---|---|---|---|---|---|
| Places menu, open | `files/drive-menu-open` | 16.7 | 16.7 | 33.2 | 1 | 0 | 3 / 0.9ms | pass |
| Places menu, close | `files/drive-menu-close` | 16.7 | 16.7 | 33.3 | 1 | 0 | 1 / 0.2ms | pass |
| Places menu, phone | `files/drive-menu-phone` | 16.7 | 33.2 | 33.4 | 2 | 0 | 7 / 4.3ms | fail |
| New menu, open | `files/new-menu-open` | 16.7 | 16.8 | 83.3 | 1 | 74ms | 3 / 2.0ms | fail |
| New menu, phone edge | `files/new-menu-edge-right` | 16.7 | 83.3 | 133.3 | 7 | 107ms | 20 / 44ms | fail |
| Protect sheet, open | `files/protect-open` | 16.7 | 50 | 83.4 | 3 | 90ms | 5 / 3.9ms | fail |
| Row press | `files/row-press` | 16.7 | 16.8 | 16.8 | 0 | 0 | 1 / 0.6ms | pass |
| Full-screen view, open | `files/viewer-full-open` | 16.7 | 16.8 | 83.3 | 1 | 98ms | 6 / 1.5ms | fail |
| Full-screen view, close | `files/viewer-full-close` | 16.7 | 16.7 | 16.8 | 0 | 0 | 2 / 0.5ms | pass |
| Files route from navbar | `files/route-enter` | 16.7 | 16.8 | 16.8 | 0 | 0 | 7 / 5.5ms | pass |
| Properties, open | `files/properties-open` | 16.7 | 16.8 | 83.4 | 2 | 100ms | 23 / 8.6ms | fail |
| Upload panel | `files/upload-panel` | 16.7 | 16.8 | 33.4 | 1 | 0 | 6 / 2.2ms | pass |

Repeat findings on dev: `protect-open` failed 3/3 (66-100ms maxima, 2-3
missed, one 101ms task); `properties-open` failed 3/3 (100-156ms tasks);
`new-menu-open` failed 2/3 with 49.9-66.7ms frames; `drive-menu-phone` and
`new-menu-edge-right` pass on the bundle and are noise on dev; the viewer's
full-screen open was clean in one dev batch and 98ms in another. The menu,
row-press, route and upload cases are clean on both tiers once the page has
settled.

## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `files/drive-menu-open` | `files/copy-job` (`/files/d1?path=Photos`, two drives) | click Places; the menu entrance and the chevron roll | 600ms |
| `files/drive-menu-close` | same, opened in setup | Escape | 500ms |
| `files/drive-menu-phone` | same, 360x780 | click Places; asserts the menu sits inside the 8px gutters | 600ms |
| `files/new-menu-open` | `files/upload-ok` Documents | click New (eight create kinds) | 600ms |
| `files/new-menu-edge-right` | same, 360x780 | click New; the 192px menu is wider than its trigger and must be pulled back inside the right edge | 600ms |
| `files/protect-open` | `files/protect-new` Documents (second drive + Connect) | Back up Documents | 900ms |
| `files/row-press` | `files/thousands` (5,000 rows) | pointer down on a file row, held through the window and released after it; setup checks hover underlines instantly with no animation | 400ms |
| `files/viewer-open` | `files/overview` in `Photos/2024/Spain` | click the photo row: the viewer mounts while the list stays put (the shell's part of the hand-off) | 700ms |
| `files/viewer-full-open` | same | open the photo, then Full view (m-layer) | 600ms |
| `files/viewer-full-close` | same, full view open in setup | Escape (m-layer out) | 600ms |
| `files/route-enter` | `dashboard/calm` at `/` | navbar Files (m-page-enter + the drive cards' m-late) | 900ms |
| `files/properties-open` | Documents, stat latency 600ms | Properties for Documents: the sheet mounts on its skeleton, then the details arrive | 1100ms |
| `files/upload-panel` | `files/member-upload-only` | the access check answers; the drop box's upload panel (m-late) appears | 2000ms |
| `files/route-open-drive` | `files/overview` at `/files` | Open on the drive card: the Files route mounts FilePage + explorer + list | 900ms |
| `files/folder-open` | `/files/d1` root (demo tree) | open Documents: path change, 4 rows (m-fade of the old list) | 900ms |
| `files/folder-open-big` | `/files/d1` root (`files/thousands`) | open Big: the same change into the 5,000-file folder | 900ms |

## Defects and fixes

### 1. File rows had no press feedback (fixed)

`FileRow` carried `m-state` only: hover underlines the name and the pointer
changes, but a press did nothing, against the motion contract ("press shrinks
it in place"; full-width rows use 0.97-0.99). Added `m-press-row` on the row's
`li` when the row opens something (`rowOpens`), the same 0.99 a table row
uses. It is transform-only, so it cannot re-lay out the list.

Measured (dev, 3 runs, 5,000-row folder): 16.8 / 16.8 / 16.8ms max, 0 missed,
0 long tasks, 1 layout 0.4ms, 13 style recalcs 3.7ms; one `scale` transition
on the 1201x48 row. The bundle snapshot predates the change, so its
`files/row-press` row cannot pass; that is a stale artifact, not a regression.

### 2. Closed sheets were rebuilt on every folder change (fixed)

`ProtectSheet` and `PropertiesSheet` stay mounted in the Files page for their
whole life (their queries are disabled until opened), but `ModalCard` builds
its children eagerly. Both sheets therefore constructed their entire body -
sections, buttons, toggles and the nested confirm modals - on every render of
the page behind them, including each folder change.

Fix: both files return a bare `<ModalCard open={false} onClose={onClose} />`
when `open` is false, before the body is built (all hooks stay above it). The
exit still plays: the parents clear `open` only after ModalCard has finished
closing. `DriveFileExplorer` also memoizes the Protect sheet element on
`[protectTarget, driveId, closeProtect]`, with `closeProtect` a `useCallback`,
so a listing change does not even run its hooks.

Profile of opening Documents from `/files/d1` (dev, CPU profile around the
click, self time attributed to the nearest app frame):

| Component | before | after |
|---|---|---|
| `ProtectSheet` (closed) | 16.2ms | not rendered (0) |
| `PropertiesSheet` (closed) | 7.4ms | 3.4ms (hooks only, body skipped) |
| `HeaderCard` effect + render | 23.1 + 3.7ms | 6.2ms |

### 3. The page header re-measured itself on every folder change (fixed)

`FilePage` passes `leftContent={<DriveMenu .../>}` and
`rightContent={<FileSearchButton />}`. New elements every render meant
`HeaderCard`'s effect (deps include `leftContent`/`rightContent`) tore down
and re-ran on every path change: a 50ms timer, a `slideToNewLayout()` FLIP that
reads `getBoundingClientRect` and cancels animations, a fresh ResizeObserver,
and `remeasure()` reading `clientWidth`/`scrollWidth` - a forced layout of the
page while the new listing was committing (the 23.1ms above).

Fix in `FilePage`: memoize both header elements. The Places picker's element
depends on the admin's root (`""`) rather than the folder path, so opening a
folder no longer produces a new element; a Member's picker still names the
folder and keeps `path` in its deps. The header effect no longer re-runs on an
Admin's folder change.

### 4. What remains in the folder-open commit (handoff from group 12)

Profile of the same click after the fixes (dev, load 15+):

| Frame | self |
|---|---|
| `FileBrowser` render | 56.8-74.8ms |
| `FileRow` render | 28.6ms (4 rows) |
| `iconImageElement` | 16.9ms |
| `DriveFileExplorer` render | 14.7ms |
| `IconActions` | 10.9ms |
| `Button` / `useSmoothResize.read` | 8.4 / 8.1ms |
| `AnimatedCheckbox` | 8.3ms |
| `HeaderCard` | 6.2ms |
| `PropertiesSheet` (closed) | 3.4ms |
| `ProtectSheet` (closed) | - |

The largest piece is `FileBrowser`'s own render (group 12's file). `FileRow`
is mine but a path change mounts new rows, so `memo` cannot remove their work;
its share is the per-row icon element (`iconImageElement`; the data URL is
cached per icon + colour, the element is not) and the action cluster
(`IconActions` with up to seven buttons per row). Neither is an accidental
re-render.

`DriveFileExplorer` also hands `FileBrowser` fresh values on every render, so
a memo at that boundary would not hold today. The ones I found:

- `setPath` is a plain function redeclared each render (`onPathChange`).
- inline arrows: `onSelectedPathsChange`, `onUploadFiles`, `onInternalMove`,
  `onOpenFile`, `onShare`, `onCopy`, `onMove`, `onRename`, `onDelete`,
  `renderSelectionActions`, `selectionSheetActions`.
- fresh JSX/arrays: `folderActions` (`<NewItemMenu>`), `forbiddenState`,
  `headerExtra`, `breadcrumbActions` (an IIFE).
- `PropertiesSheet`'s `entry` is an object literal while open; its `onClose`
  is an inline arrow from FileBrowser.

The route step (`files/route-open-drive`) mounts the whole FilePage tree; on
the old bundle it is a 119ms task (max 116.7, 1 missed), i.e. the page mount,
not the shell parts above. Opening the 4-file folder on the old bundle is
already clean (33.4ms max, 1 missed, 0 long tasks); the 5,000-file folder is
the listing's virtual-window mount: 203ms task, max 216.6, 9 missed on the old
bundle, matching group 12's 136/152ms - but see fix 5: 133-145ms of that on the
production build is the fake lunad constructing the entries in the page.

Before/after on dev, with the caveat that the machine and group 12's file both
moved between the two moments (load 12 -> 15-22; FileBrowser was edited at
21:19): `files/folder-open` measured 166.8/150.0ms max and a 156ms task
before this group's fixes; `files/folder-open-big` 383.3/316.6ms max and a
371ms task. After the fixes, under the heavier load, the same cases measured
450/435ms and 683/620ms - worse, because the machine was ~40% busier and
`FileBrowser`'s own self time in the profile rose from 40.0ms to 56.8-74.8ms
between the two profiles. No honest task/frame A/B exists for these two
moments, so the profile self-times above are the evidence for what this group
removed (ProtectSheet 16.2 -> 0, PropertiesSheet 7.4 -> 3.4, HeaderCard
26.8 -> 6.2).

### 5. The caller handed FileBrowser a new prop set on every render (fixed)

`DriveFileExplorer` passed `FileBrowser` a new `setPath`, nine inline handlers,
fresh arrays (`breadcrumbActions`), fresh JSX (`folderActions`,
`forbiddenState`, `headerExtra`) and a new `segmentLabel` function on every
render; `openVersions` also changed whenever the backups query returned a new
array. Every re-render of the explorer therefore re-rendered the whole listing -
including behind the viewer and the dialogs.

Fix (all in `DriveFileExplorer`):

- a `current` ref holding this render's latest values; every callback the
  browser receives is a `useCallback([])` that reads it (handlers only run from
  events, so the ref is current);
- `forbiddenState`, `folderActions`, `breadcrumbActions`, `headerExtra`,
  `resolvedSegmentLabel` and `trashHref` are `useMemo`d on what they show;
- `openVersions` reads the backups through a ref, so a query refetch no longer
  invalidates `renderRowActions`/`renderRowSheetActions`;
- `openCreate` and `openEmptyTrash` are `useCallback`;
- `MemoFileBrowser = memo(FileBrowser)` with the default shallow comparison.
  That is honest for what changes on a path change: `path`, the permissions
  derived from it/access, `selectPath`, and the memoized chrome above. Nothing
  else.

Behaviour was checked by script, not assumed: folder row -> `?path=Documents`,
Up -> `/files/d1`, a checkbox -> the "1 selected" bar, an upload through the
hidden input -> a job row, Properties -> opens and closes.

What it buys, instrumented: after the change, opening the viewer or the Protect
sheet produces **zero** `FileBrowser` renders (a temporary render log in the
memo wrapper; before, FileBrowser was 15.6ms self on the viewer open and
16.9ms on the Protect open in dev profiles). The Protect-open profile no
longer contains FileBrowser at all; ProtectSheet itself is 57.7ms in that
window. The viewer over the list is now exactly the viewer: the remaining
renders are `ModalCard`/`useAnimatedHeight` and the page, not the list.

What it does **not** change is the folder-open commit. Two scratch builds from
the same tree (only `DriveFileExplorer` different, served on :5211 and :5212,
load ~22, runs interleaved and then reordered). The "after" build was taken
before the last stability tweak in that file (the backups ref), which only
removes a re-render on non-listing updates and cannot affect this case:

| case | before task | after task | before max / missed | after max / missed |
|---|---|---|---|---|
| `files/folder-open-big` | 152 / 141ms | 153 / 205ms | 166.7 / 5, 150 / 4 | 166.6 / 5, 199.9 / 7 |
| `files/route-open-drive` | 73ms | 95ms | 66.7 / 2 | 100 / 5 |
| `files/viewer-open` | 0 | 0 | 16.8 / 0 | 33.4 / 2 |

Reordering the runs swaps which build looks better; the difference is noise.
The folder-open task is dominated by two things that are not this call site:

1. **The fake lunad builds the listing in the page.** Measured in-page on the
   production build, `GET /api/v1/drives/d1/files?path=Big` - the fake building
   5,000 entries and their policies - takes **133 and 145ms alone** (151-485ms
   on dev). The harness's 141-205ms long task is that handler plus the app's
   mount; a real lunad builds this server-side.
2. **FileBrowser's own listing mount** (group 12's file). App split after the
   change (dev profile, load 22): `FileBrowser` 91.0ms, `FileRow` 63.5,
   `iconImageElement` 52.3, `IconActions` 45.2, `VirtualRowWindow` 30.3,
   `HeaderCard` 28.9, `AnimatedCheckbox` 27.0, `Button` 20.4. The fake's frames
   (`norm` 38.9, `privateBoundary` 35.6, `entryOf` 28.2, `handlers/files` 20.5,
   `byName` 19.2, `dispatch` 17.9) are the rest.

`FileRow`'s share is the rows a path change must mount (memo cannot remove
new rows); its own cost is the per-row icon element and the action cluster.
It is left here, as the brief allowed: the remainder is FileBrowser's commit,
not the caller's prop churn. A harness improvement that would make this number
meaningful is listed under "Not fixed".

**Viewer over the list.** The profile of opening `beach.jpg` over the list
shows no long task; `FileBrowser` re-renders for 15.6ms of ~90ms app time (the
rest is the viewer's ModalCard 15.3ms + `useAnimatedHeight` 7.5ms + FilePage).
The list behind the viewer is not where group 14's 62ms task lives.

## Group 04's Properties hand-off: measured, not a production defect

`files/properties-open` sets the fake's stat latency to 600ms so the skeleton
really paints, then opens Properties from the folder breadcrumb. On the shared
production bundle the harness found **no long task and no missed frames in a
quiet run** (16.8 max, 0 missed), and a production CPU profile of the whole
1100ms window (skeleton + content + the photos-excluded section) shows no task
over 50ms and about 35ms of app JS in total. The sheet body is not the cost: an
open profile search attributes the dev task to the page around it -
`FileBrowser` re-rendering because `propertiesCtx` is its state, `ModalCard`
mounting its portal, and the header/closed sheets that this report fixes. The
dev numbers (100-156ms) are the dev React build and StrictMode re-rendering
that tree twice.

The one over-budget bundle run (66.7ms frame, 73ms task) happened at load 15+;
`useAnimatedHeight` no longer forces a layout on the first bind (group 04's
fix), and the height trace shows the glide starting from the skeleton height.
No change was made in `PropertiesSheet` for the open path; its closed path now
skips the body (fix 2). If the integrator wants more headroom, the two levers
are group 12's `FileBrowser` (move `propertiesCtx` out of it, or memoize the
list/chrome) and the dialog mount itself. Both are outside this group's files;
the profile attributes the dev task to them, not to the sheet body.

## Not fixed

- **`m-fade` has no owned surface.** The only `m-fade` in the shell is
  FileBrowser's "Move into this folder" chip (group 12's file); the recipe is
  proven here by `files/folder-open`, where the old list fades under the new
  one, not by a component this group owns.
- **The 5,000-file folder open and the route mount stay over budget.** For the
  folder open the largest single item is not the UI at all: the in-page fake
  lunad spends 133-145ms on the production build just constructing the 5,000
  entries (`GET /files?path=Big` measured directly), so the harness's 141-205ms
  task is mostly measurement scaffolding. What remains of the app is
  FileBrowser's listing mount (group 12) plus the rows it must mount. For the
  route mount it is the FilePage tree mounting. Suggest the harness pre-builds
  the fake's large listing (or serves a frozen fixture) before this case can
  be read as an app number.
- **First interaction after a listing lands** carries the CodeMirror warm-up.
  `FileBrowser` calls `warmTextEditor()` through `whenIdleAndStill` about a
  second after the listing shows; the lazy chunk's parse is one ~100ms task and
  it lands inside whatever the person does next - opening the Places menu,
  pressing New, opening a file. This is a *start delay* cause, not an animation
  defect: the recipe that follows is clean, but the interaction waits. It is
  why every Files case here uses `settle: 2000`, and it should be in the pass's
  exceptions list for anyone clicking within ~1s of a folder landing. The fix
  belongs to the warm-up (FileBrowser, group 12): start it later, or split it.
- **The shared bundle snapshot is stale** for `FileRow`'s press (built 19:25Z)
  and for group 12's FileBrowser fixes; its folder-open rows describe the old
  listing.
- **Dev-server numbers cannot be compared across the session**: the machine
  ran at load 8-22 (another group's 14-minute run at the peak), and HMR
  invalidations from other groups' edits land in whatever window is sampling
  (one menu profile caught a 87ms `jsxDEV` render 1s after the click that was
  an HMR reload, not the menu).

## Files

- `luna/web/perf/motion/cases/11-files-shell.js` — 16 cases.
- `luna/web/src/components/files/FileRow.jsx` — `m-press-row` on openable rows.
- `luna/web/src/components/files/ProtectSheet.jsx` — closed sheet builds no body.
- `luna/web/src/components/files/PropertiesSheet.jsx` — same, both variants.
- `luna/web/src/components/files/DriveFileExplorer.jsx` — stable browser
  callbacks (latest-values ref), memoized chrome, `memo(FileBrowser)`, memoized
  Protect sheet element.
- `luna/web/src/pages/FilePage.jsx` — stable header elements for `HeaderCard`.

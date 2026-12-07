# Group 28: drives and formatting

`luna/web/src/components/drives/` (`FormatDriveFlow.jsx`, `FormatPreview.jsx`,
`DriveCard.jsx`, `DriveEncryptionSheet.jsx`, `DriveStorageBar.jsx`,
`UnlockPrompt.jsx`, `NewPasswordFields.jsx`) and
`components/files/DriveHealthDetails.jsx`.

Recipes proved here: `m-dialog` + `m-scrim` (the one erase window and the
Encryption sheet), `m-spin` (the erase run's current step), `m-late` (the card's
health section, its storage bar, and the unlock prompt's error line), and
`js:shake` (a wrong drive password).

## What this group does *not* contain

The group table also lists `m-slide` and `m-progress-fill` for this group. Neither
has a surface in these files, and the brief's "a format's progress bar" does not
exist:

- **No progress bar in the erase flow.** lunad's `RunStatus`
  (`crates/lunad/src/drives/format/mod.rs:300`) carries a `phase` and the ordered
  `phases`, no percentage; `FormatDriveFlow` draws the named steps and spins the
  current one. The Look-to-Run body swap is ModalCard's `js:animated-height`
  (group 04's module), which shows up in the results as `js:height` on the dialog.
- **The card's storage bar is composited, not a width animation.** It is
  `FileOpProgress` (`m-progress-scale`, an inline `transform: scaleX`), so a
  format job polling every second never lays the card out.
- **`m-progress-fill` is elsewhere.** It is `LinearProgress`'s determinate fill
  (mailbak storage rows) and the setup sub-step bar
  (`progress/setup-step-fill`, and group 25's setup case). The file-ops dock and
  the drive storage bar use the composited `m-progress-scale` instead
  (`progress/copy-tick`).
- **No `m-slide`** in any of these files (grep: zero). The flow's steps are a
  plain `<ol>`.

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=drives/ LUNA_MOTION_REPEAT=3 npm run perf:motion
```

- Tier: dev server `http://127.0.0.1:5199` (StrictMode, unminified), GPU raster
  through ANGLE (`--use-gl=angle --use-angle=gl`, the harness default; the result
  file records `"raster": "gpu (ANGLE)"`), CPU throttle 1x. Software raster was
  not used.
- The production snapshot at `:5202` has **no fake** (`assets/index-*.js` has no
  `installFake`/`__mock`), so no case can run against it; there is no bundle tier
  for this group.
- Four full campaigns, each worst-of-3 per case, in order: `g28-a` 07:16Z
  (load 5-7), `g28-b` 07:21Z (4.5-10.7), `g28-c` 07:25Z (7.5-4.8, spiking to
  10) and `g28-d` 07:31Z (**4.0-4.2**, the quietest, the one tabled below). The
  machine is shared with the other animation-pass workers: load 5-15 on 8 cores
  through the pass, and earlier runs at 13-15 were unusable. The numbers below
  are `g28-d`; the other campaigns follow to show how much of a verdict is the
  machine.
- Results files: `luna/perf/results/web-motion-2026-12-07T07-31-10-030Z.json`
  (table below), `...07-21-33-512Z.json`, `...07-16-47-856Z.json`,
  `...07-25-53-471Z.json`. (Not `web-motion-latest.json`: it is shared and
  another worker overwrites it.)

## Harness table (`g28-d`, worst of 3, GPU raster, load 4.0-4.2)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Erase window opens on the Look step (3-part preview) | `drives/format-open` | 16.7 | 16.7 | 50.0 | 1 | 0ms | 27 / 13.0ms | 50 / 14.6ms | fail (one run: 2 missed) |
| Erase starts: preview swaps for the named steps, spinner through 2 phase changes | `drives/format-start` | 16.7 | 16.8 | 50.1 | 3 | 0ms | 14 / 4.8ms | 155 / 26.0ms | fail (1 of 3 runs clean) |
| Erase window closes (Escape) | `drives/format-close` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 14 / 3.8ms | 28 / 9.3ms | **pass (3 of 3)** |
| "Show progress" opens the window on a running erase | `drives/format-show-progress` | 16.7 | 16.7 | 33.4 | 1 | 0ms | 22 / 6.8ms | 59 / 12.5ms | fail (one run: 2 missed + 51ms task) |
| Encryption sheet on a plain drive (status sheet exits under it) | `drives/encryption-open` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 6 / 1.6ms | 17 / 6.3ms | **pass (3 of 3)** |
| Encryption sheet on a locked drive (unlock prompt in it) | `drives/encryption-open-locked` | 16.7 | 16.8 | 33.4 | 2 | 0ms | 6 / 2.2ms | 17 / 8.3ms | fail (one run: 2 missed) |
| Wrong password: field shakes, message fades in | `drives/unlock-wrong-password` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 6 / 2.6ms | 24 / 7.1ms | **pass (3 of 3)** |
| Drive health section arrives late (failing drive) | `drives/health-details-arrive` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 2 / 1.2ms | 11 / 2.0ms | **pass (3 of 3)** |
| Storage bar arrives late (62 of 64 GB, 97%) | `drives/storage-bar-arrive` | 16.7 | 16.8 | 50.0 | 1 | 0ms | 3 / 2.3ms | 11 / 2.6ms | **pass (3 of 3)** |

Per-run maxima / missed frames (`g28-d`; the runner reports the worst run by
`max`, the verdict is the union of the three):

- format-open: 50.0/1, 33.4/2, 16.8/0
- format-start: 33.4/2, 16.8/0, 50.1/3
- format-close: 16.7/0, 16.7/0, 16.8/0
- show-progress: 33.4/1, 33.4/1, 33.4/2 (the 2-missed run carried a 51ms task)
- encryption-open: 16.8/0, 16.8/0, 16.8/0
- encryption-open-locked: 16.8/0, 33.3/1, 33.4/2
- unlock-wrong-password: 16.8/0, 16.8/0, 16.8/0
- health-details-arrive: 16.8/0, 16.8/0, 16.8/0
- storage-bar-arrive: 16.7/0, 50.0/1, 16.8/0

## The same cases under load (`g28-b`, `g28-c`)

Same code, 10-15 minutes earlier, worst of 3. `max/missed/long`:

| Case | `g28-d` (load 4) | `g28-b` (load 4.5-10.7) | `g28-c` (load 7.5-10) |
|---|---|---|---|
| `drives/format-open` | 50.0/1/0ms | 49.9/2/50ms | 100.0/6/60ms |
| `drives/format-start` | 50.1/3/0ms | 50.0/4/63ms | 83.3/1/66ms |
| `drives/format-close` | 16.8/0/0ms | 16.8/0/0ms | 66.7/3/0ms |
| `drives/format-show-progress` | 33.4/1/0ms | 33.4/1/0ms | 33.4/1/0ms |
| `drives/encryption-open` | 16.8/0/0ms | 66.7/5/65ms | 33.3/1/0ms |
| `drives/encryption-open-locked` | 33.4/2/0ms | 50.1/1/0ms | 50.0/2/0ms |
| `drives/unlock-wrong-password` | 16.8/0/0ms | 16.8/0/0ms | 16.8/0/0ms |
| `drives/health-details-arrive` | 16.8/0/0ms | 33.4/2/0ms | 83.3/2/92ms |
| `drives/storage-bar-arrive` | 50.0/1/0ms | 16.8/0/0ms | 16.8/0/0ms |

The same cases move between "clean" and "50-100ms frame + 53-92ms task" from one
campaign to the next with no code change (`format-close` is clean in both quiet
campaigns and 66.7/3 in the loaded one; `encryption-open` the reverse). The
layout/style counters stay in the same few-millisecond band in every campaign,
which is the signature of a scheduling stall rather than work in the component.
`g28-a` (load 5-7) had only `drives/health-details-arrive` clean as a verdict;
every other case there had two clean runs and one 33.4-116.8ms run.

## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `drives/format-open` | `format/preview-states` (`/__flow/format`) | Open the "Old two-part disk" on the dev harness page: the erase window opens on the Look step for a 3-part disk (one part with names, two with state lines) | 900ms |
| `drives/format-start` | `format/with-password` (`/__flow/format?device=sdb&password=correct horse 42`) | Erase on a blank stick (no countdown): preview swaps for the named steps; the window covers two 1.5s phase changes and every 1s run poll | 2600ms |
| `drives/format-close` | same, on the Look step | Escape | 500ms |
| `drives/format-show-progress` | `format/refresh-mid-format` (`/files`) | "Show progress" on a drive whose erase is already running | 900ms |
| `drives/encryption-open` | `encryption/sheet-plain` (`/files`) | card status sheet → Encryption (the status sheet exits while the sheet opens) | 900ms |
| `drives/encryption-open-locked` | `encryption/sheet-locked` (`/files`) | same, on a locked drive, so the sheet mounts the unlock prompt and queries the drive's protection state | 900ms |
| `drives/unlock-wrong-password` | `encryption/wrong-password` (`/files`) | submit a wrong password on the locked card | 700ms |
| `drives/health-details-arrive` | `dashboard/drive-unhealthy` (`/files`, failing Drive 1) | the health answer is held 700ms (fake fault) while everything else paints; the section arrives inside the window | 1400ms |
| `drives/storage-bar-arrive` | `dashboard/drive-full` (`/files`, 62 of 64 GB used) | the summary is held 600ms; the storage bar arrives inside the window | 1400ms |

The two "arrive" cases raise the fake's latency for *one route only* by adding a
fault from an init script the moment the app installs the fake
(`window.__lunaFake` setter). A reload cannot carry `setLatency` any more: the
harness now boots with `__nopersist`, so nothing is saved, and a world save would
itself be a 169-326ms task in the window (group 19's report). If another case
needs this, the helper is `slowBoot` in `cases/28-drives.js`.

Formatting is destructive: every case uses the fake, and the flow only ever runs
against `/__flow/format` or the fake's own seeded run. No case starts a real
format job.

`drives/format-start` is the only case that keeps an animation running through
the run's polling and phase changes; group 06's `spinners/spin-erase` measures
the same spinner's 700ms entrance (and reports it 2 of 3 runs clean), which is
why only this case claims `m-spin` here.

## Defects and fixes

### Fixed: `m-spin` on a raw `<svg>` re-styles the page on every frame

`FormatDriveFlow`'s current phase spun the Lucide `<Loader2>` itself
(`<Loader2 className="m-spin">`). A CSS `rotate` animation on an inline SVG is not
composited: Blink recalculates style for the document every frame the spinner
runs, for the whole length of the erase (the fake's run is ~10s; a real one is
minutes). The same page idle shows no such churn.

Fix: rotate a wrapper element and let the SVG sit inside it

```jsx
<span className="m-spin inline-flex shrink-0" aria-hidden="true"><Loader2 size={16} /></span>
```

A/B, same interaction (Erase on a blank stick, then a 3s window while the run
spins, GPU raster, three runs each, CDP `Performance.getMetrics` deltas):

| | style recalcs / 3s | style ms / 3s | task ms / 3s |
|---|---|---|---|
| SVG with `m-spin` | 168, 174, 176 | 109.1, 64.6, 38.1 | 806, 589, 654 |
| span wrapper with `m-spin` | 19, 15, 20 | 3.9, 5.5, 9.8 | 188, 202, 203 |

A 250ms-by-250ms breakdown after the fix shows the remaining churn is the start
commit's height glide (21 recalcs + 15 layouts in the first 250ms), then 2-7
recalcs per 250ms (the run poll), and the phase-change commit is small (no long
task, 3.4ms of `jsxDEV` in a 1.2s profile).

**For the integrator (other groups' files, not edited):** the same pattern
exists at `components/files/mailbak/SyncPill.jsx:53`,
`components/files/mailbak/steps/MicrosoftCode.jsx:115`,
`components/common/CheckStatusIcon.jsx:34` and
`components/photos/PhotosToolbar.jsx:308`. Wrapping the icon in an
`inline-flex` span (or having `Spinner` be the busy glyph) removes a per-frame
style recalc for as long as each spinner runs. Group 06's `spinners/spin-erase`
measures the same erase spinner and reports 47 style recalcs in a 700ms window
(≈1/frame) for the old markup; its pass is fair, but the fix is free.

### Fixed: the collapsed Drive health section built its readings on every arrival

`DriveHealthDetails` built the verdict pill, five `ValueDisplay` + `TermHint`
rows and up to three steps even while the section was closed. On the Files page
the section is closed unless the address targets the drive, so the health answer
paid for a tree nobody could see — and it is a tree inside `grid-template-rows:
0fr`, so it was laid out too.

Fix: build the content on first open (the section already reports
`onOpenChange`), and fade the section in when it arrives (`m-late`).
A/B, same page and fault, back-to-back at load ~15 (worst of 3 each):

| | max frame | missed | longest task | layout |
|---|---|---|---|---|
| content built on arrival (`g28-eager`) | 200.1 | 2 | **183ms** | 3 / **75.2ms** |
| content built on first open (`g28-lazy`) | 66.7 | 2 | **52ms** | 2 / **1.8ms** |

The tighter instrumented probe (metrics around the mount only, two frames after;
no sampler) shows the layout cost directly, 9 runs each:

- eager: layout count 1-3, **44.4-72.2ms** in 2 of 9 runs, 1.1-2.2ms in the rest.
- lazy: layout count 1-3, **0.6-1.4ms in all 9**.

What the user sees when the section is opened is unchanged and cheap: opening it
builds the readings while the grid expands, and the first open held 17ms frames
with one 33.4ms frame, no long task, 16 layouts / 6.8-9.5ms (two runs). The tests
that asserted the readings were in the DOM while the section was closed were
updated to open it first (`src/pages/FilesPage.test.jsx`, "shows
plain-language drive health for an admin" and "shows a failing drive with a
Failing pill and no Ready").

### Fixed: late drive content appeared with no motion

The card's health section and its storage bar arrive with their answers (the card
paints first) and used to pop in. Both now carry `m-late`, the recipe for content
that arrives after the page is visible. Before the change, the two arrival cases
measured nothing: `drives/health-details-arrive` reported `an 0` (`delay -1`), and
`drives/storage-bar-arrive` failed with `claimed recipe(s) did not animate:
m-late`. After: 2 animations each (opacity + translate), and both hold 60fps in
the clean runs (the table above).

## Unfixed

- **The remaining failures are the shared machine, not a recipe.** In the
  quietest campaign (`g28-d`, load 4.0-4.2) the four failing cases are 2-3 frames
  of 33.4-50.1ms with **no long task** in the window (one `format-show-progress`
  run also had a 51ms task); in the loaded campaigns (`g28-b`, `g28-c`) the same
  cases show 50-100ms frames paired with 50-92ms tasks. The instrumented runs
  above show no long task in any of the drive components on a quiet main thread.
  Five of nine cases hold 60fps at load 4; the four others miss one vsync in one
  or two of their three runs over a 900-2600ms window, which is what a shared,
  headless Chromium on a loaded 8-core box does here. A campaign with the machine
  below load 2 would settle the verdict.
- **The Look-to-Run body swap still grows the window with ModalCard's WAAPI
  height glide** (`js:height`, group 04's module): 27 layouts / 10.1ms in the
  900ms open window, 0.4ms per frame, under the budget. Left as is; it is the
  shared dialog's motion, not this group's to change.
- **The erase window has no percentage and no bar** (see above). If one is ever
  added, `m-progress-fill`'s width transition would lay out the dialog every
  frame on a job that polls every second; the composited `m-progress-scale`
  (what the storage bar uses) is the pattern to copy.
- **`DriveCard` itself has no motion of its own** (it is `LayeredCard`, group
  01's press/strip recipes); the drive card's only animated pieces are the ones
  measured here.

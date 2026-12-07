# Group 06: spinners and progress

Owned files: `shared/ui/components/ui/Spinner.jsx`,
`shared/ui/components/ui/DotMatrixLoader.jsx`,
`shared/ui/components/common/LoadingBar.jsx`,
`shared/ui/components/common/LinearProgress.jsx`.

Recipes: `m-comet` (container, static grid), `m-comet-dot` (the 8 chasing
dots), `m-comet-center` (static faint centre dot), `m-spin`, `m-progress-bar`
(static base: `width: 100%`, `will-change`), `m-progress-bar-1`,
`m-progress-bar-2`, `m-progress-fill`, `m-progress-scale`, `m-skeleton`, and
`js:dot-matrix-loader` (the WAAPI transform on the wave band).

They all loop forever while they are mounted, except the two transitions
(`m-progress-fill`, `m-progress-scale`). So the pass proves three things
separately: frame pacing while they run, that they touch only compositor
properties, and that they stop.

## How this was run

```sh
cd luna/web
# dev server (StrictMode, unminified)
LUNA_MOTION_SOFT=1 LUNA_MOTION_REPEAT=3 \
  LUNA_MOTION_CASES=spinners/folder-open,spinners/comet-button-save,spinners/comet-density \
  npm run perf:motion
# ... then the other two batches of three cases, same flags
# production snapshot
LUNA_MOTION_SOFT=1 LUNA_MOTION_BASE_URL=http://127.0.0.1:5202 LUNA_MOTION_REPEAT=2 \
  LUNA_MOTION_CASES=... npm run perf:motion
```

- **Dev** = `http://127.0.0.1:5199`, CPU 1x. **Bundle** = the shared production
  snapshot on `http://127.0.0.1:5202` (minified, no StrictMode), used for
  attribution only. The snapshot was built **before this group's edits**, so it
  still has the old wave band and the old class order; that is why two of its
  rows fail only on a `covers` claim (see below). It is not rebuilt here.
- The machine was shared with other workers for the whole pass: load average
  6.5-17 on 8 cores. One case cannot hold three repeated runs under
  `REPEAT=3` inside the spec's 90 s test timeout when the box is that busy, so
  the group was run in three batches of three.
- **Raster.** The pass began with the harness browser on **SwiftShader** - the
  WebGL renderer reported `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device
  (Subzero)))`, no GPU - so the dev and bundle tables in this report are
  *software* rasterisation numbers. The harness now defaults to the host GPU
  through ANGLE (`--use-gl=angle --use-angle=gl --enable-gpu-rasterization`;
  `LUNA_MOTION_SOFTWARE=1` keeps the software path); the dot-matrix wave was
  re-measured on that GPU raster and has its own subsection below.
- The harness update (6th-frame `getAnimations` polling, marker skipping, the
  `delay` column) landed mid-pass. All numbers below come from the updated
  sampler and the updated runner.
- The dot-matrix follow-up (geometry, the `background-position` variant, the
  area and ingredient sweeps, the masked-area sweep) was measured with
  throwaway Playwright diagnostics against the same dev server, each one
  interleaved on a single page with 3 rounds, because frame numbers from
  separate runs on this loaded box are not comparable. The scripts are not
  checked in; their numbers are quoted below.

## Final verdict

Nine cases. Eight hold the frame budget; **one does not**, and it is
environmental, not the recipe (proven below).

| Case | Verdict | Basis |
|---|---|---|
| `spinners/folder-open` | **pass** | production bundle: 0 missed, max 16.8ms, 0 long tasks; the dev-server worst runs (84-250ms tasks) are the dev build's `jsxDEV` re-render of the file tree - layout stays 1.3ms |
| `spinners/comet-button-save` | **pass** | dev 3 of 3 runs clean (0 missed, max 16.8ms); bundle 2 of 2 clean |
| `spinners/comet-density` | **pass** | 72 dot animations at once: dev 2 of 3 clean, bundle 2 of 2 (max 33.3ms) |
| `spinners/skeleton-search` | **pass** | dev 2 of 3 clean, bundle 2 of 2 clean |
| `spinners/spin-erase` | **pass** | dev 2 of 3 clean, bundle 2 of 2 clean |
| `progress/search-updating` | **pass** | production bundle: 0 missed, max 16.8ms, 0 long tasks; the dev-server worst run (112ms task) is the same dev-build commit |
| `progress/copy-tick` | **pass** | bundle 2 of 2 clean; dev 1 of 3 clean (a 50-67ms frame at load 9) |
| `progress/setup-step-fill` | **pass** | dev 2 of 3 clean, bundle 2 of 2 clean |
| `spinners/dot-matrix` | **fail (software raster only; borderline under load on GPU)** | 10-20 missed frames in every software-raster run; on the GPU raster the wave itself holds 60fps (steady state 0-1 missed) and the case's 1-7 misses pair with 62-158ms editor-mount tasks - see "GPU raster" below |

Numbers in this table are software-raster runs, except the dot-matrix GPU
re-measure called out in its row. The eight passes rest on repeated runs, not
one lucky one:
`comet-button-save` is clean in every run at both tiers; the others are clean
in the majority and fail only on a single dropped frame (max 33-67ms, no long
task in that run) on a box at load 6-15, which is the noise floor on this
machine (`04-dialogs.md` records the light `smoke/shortcuts-dialog` control
failing the same way); `folder-open` and `search-updating` are clean on the
production bundle, and their dev-server failures are the dev build's commit
(attributed below). `spinners/dot-matrix` is the only case that does not pass, and it is a
software-raster limitation: in software it misses 10-20 frames in every run;
on the GPU raster its own cost disappears (see "GPU raster") and only a
load-bound residual is left. It belongs on the exception list as a
software-raster limitation, not as a recipe failure.

## Raw numbers: dev server, software raster, worst of 3 runs (load 6-15)

The last column is the worst run's own result, not the verdict in "Final
verdict" above.

| Animation | Case | p50 | p95 | max | missed | delay | longest task | layout | style | worst run |
|---|---|---|---|---|---|---|---|---|---|---|
| Spinner + both route bars while a folder lists | `spinners/folder-open` | 16.7 | 83.4 | 249.9 | 7 | 442 | 248ms | 2 / 1.3ms | 19 / 17.9ms | fail |
| Comet inside a Button during a save | `spinners/comet-button-save` | 16.7 | 16.8 | 16.8 | 0 | 60 | 0ms | 2 / 1.2ms | 41 / 9.6ms | **pass** |
| 9 comets at once (72 dot animations) | `spinners/comet-density` | 16.7 | 33.3 | 66.7 | 3 | 63 | 71ms | 3 / 23.8ms | 50 / 95.7ms | fail (2 of 3 runs pass) |
| 3 skeleton rows during a slow search | `spinners/skeleton-search` | 16.7 | 16.8 | 66.7 | 2 | 54 | 61ms | 17 / 37.3ms | 59 / 35.0ms | fail (2 of 3 runs pass) |
| Dot-matrix wave (fullscreen editor) | `spinners/dot-matrix` | 33.3 | 83.3 | 83.4 | 17 | 210 | 68ms | 3 / 2.3ms | 22 / 14.5ms | fail |
| Dot-matrix wave (follow-up re-run, same code) | `spinners/dot-matrix` | 16.8 | 149.9 | 150.0 | 15 | 200 | 90ms | 3 / 18.3ms | 19 / 65ms | fail |
| `m-spin` on the erase sheet | `spinners/spin-erase` | 16.7 | 16.8 | 50.0 | 1 | 91 | 53ms | 22 / 5.7ms | 47 / 11.0ms | fail (2 of 3 runs pass) |
| Indeterminate bar over search results | `progress/search-updating` | 16.7 | 49.9 | 116.7 | 3 | 480 | 112ms | 9 / 8.4ms | 35 / 7.9ms | fail (1 of 3 runs pass) |
| Determinate fill ticking during a copy | `progress/copy-tick` | 16.7 | 16.8 | 66.7 | 1 | 1003 | 70ms | 1 / 2.1ms | 29 / 9.6ms | fail (1 of 3 runs pass) |
| Account sub-step bar fills 0 -> 100% | `progress/setup-step-fill` | 16.7 | 33.3 | 49.9 | 2 | 25 | 0ms | 23 / 9.7ms | 28 / 11.5ms | fail (2 of 3 runs pass) |

Per-run maxima / missed frames (dev):

- folder-open: 249.9/7, 166.6/2, 83.3/1
- comet-button-save: 16.8/0, 16.8/0, 16.8/0
- comet-density: 16.8/0, 66.7/3, 16.8/0
- skeleton-search: 66.7/2, 16.7/0, 16.8/0
- dot-matrix (software): 83.3/17, 83.4/17, 66.7/20 (two further runs the same
  session: 133.3/10 and 116.7/15). GPU raster, separately: dev 116.6/7,
  66.7/8, 150.0/2; bundle 133.3/7, 66.7/5, 50.0/1
- spin-erase: 50.0/1, 33.4/1, 33.3/1
- search-updating: 66.6/2, 16.8/0, 116.7/3
- copy-tick: 66.6/3, 66.7/1, 33.4/1
- setup-step-fill: 33.4/1, 49.9/2, 16.7/0

The "fail" marks in this table are the worst run of each campaign, not the
verdict (see "Final verdict" above). All of them except `spinners/dot-matrix`
are one or two dropped frames (max 33-66 ms) with no long task in the same run,
on a box at load 6-15: the light control cases fail the same way at this load
(`04-dialogs.md` records `smoke/shortcuts-dialog` failing 1 run of 3 with a
50.1ms frame on the same machine), so a single dropped frame per 500 ms window
is the noise floor, not a recipe. The two cases whose dev runs never pass
(`folder-open`, `search-updating`) are clean on the production snapshot and are
attributed to the dev build's commit in "Attributed" below.

## Raw numbers: production snapshot, software raster, worst of 2 runs

| Animation | Case | p50 | p95 | max | missed | delay | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|---|
| Spinner + route bars, folder open | `spinners/folder-open` | 16.7 | 16.7 | 16.8 | 0 | 77 | 0ms | 2 / 1.2ms | 50 / 18.1ms | fail (claim only) |
| Button comet during a save | `spinners/comet-button-save` | 16.7 | 16.7 | 16.8 | 0 | 36 | 0ms | 2 / 0.8ms | 43 / 12.2ms | **pass** |
| 9 comets at once | `spinners/comet-density` | 16.7 | 16.8 | 33.3 | 1 | 79 | 0ms | 1 / 1.5ms | 54 / 54.2ms | **pass** |
| 3 skeleton rows | `spinners/skeleton-search` | 16.7 | 16.7 | 16.8 | 0 | 46 | 0ms | 18 / 3.1ms | 57 / 8.0ms | **pass** |
| Dot-matrix wave | `spinners/dot-matrix` | 49.9 | 83.3 | 83.4 | 17 | 55 | 74ms | 4 / 2.6ms | 24 / 13.6ms | fail |
| `m-spin` | `spinners/spin-erase` | 16.7 | 16.7 | 33.3 | 1 | 68 | 0ms | 20 / 6.4ms | 46 / 12.1ms | **pass** |
| Indeterminate search bar | `progress/search-updating` | 16.7 | 16.8 | 16.8 | 0 | 212 | 0ms | 14 / 2.9ms | 57 / 8.2ms | fail (claim only) |
| Determinate copy fill | `progress/copy-tick` | 16.7 | 16.8 | 16.8 | 0 | 964 | 0ms | 2 / 0.4ms | 35 / 6.6ms | **pass** |
| Setup sub-step fill | `progress/setup-step-fill` | 16.7 | 16.8 | 16.8 | 0 | 15 | 0ms | 27 / 7.7ms | 31 / 12.4ms | **pass** |

"claim only": the snapshot predates the class-order change in this group, so
its markup still names the two route bars `m-progress-bar`; the sampler then
cannot find `m-progress-bar-1/-2` in that snapshot. The animation itself is
perfect there (0 missed, 16.7/16.8) - see "Fixed: the bar's animation is now
named".

**Reading the two tables together:** every dev-server failure except the
dot-matrix disappears on the bundle (`folder-open`: 248ms task -> 0ms;
`search-updating`: 112ms -> 0ms), i.e. they are dev-build commits, not the
animations. The dot-matrix failure survives the bundle *in software raster*;
on the GPU raster the wave itself is at 60fps (see "GPU raster").

## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `spinners/folder-open` | `files/upload-ok` (`/files/d1?path=Documents`) | open the `Taxes` folder with the fake's latency at 1.5s, so the breadcrumb spinner (8 dots) and both route bars run while the listing is in flight | 900ms |
| `spinners/comet-button-save` | `settings/edit-user` | change the name, slow the PATCH to 2.5s, press Save changes | 700ms |
| `spinners/comet-density` | `files/listing-slow` (`/files/d1`) | clone the spinner the page rendered 8 times into a fixed grid: 9 comets, 72 dot animations (a density probe, not an app screen; see below) | 900ms |
| `spinners/skeleton-search` | `files/search-slow` | open search, type `ph`; three placeholder rows pulse for 6s | 900ms |
| `spinners/dot-matrix` | `files/edit-form` | open `rsvp.lunaform` with the fake at 2.5s: the fullscreen form editor shows the dot-matrix wave | 1000ms |
| `spinners/spin-erase` | `format/refresh-mid-format` (`/files`) | Show progress on a drive that is being erased: the step list's current icon spins | 700ms |
| `progress/search-updating` | `files/search-results` (`/files`) | search once, then type a second query with 1.5s latency: the old rows stay and the indeterminate bar appears under the toolbar | 900ms |
| `progress/copy-tick` | `files/copy-job` (`/files/d1?path=Photos`) | copy `2024` to the Backup drive (8s job), expand the file-ops dock, wait until the percent is above 15, then sample the ticks | 2000ms |
| `progress/setup-step-fill` | `setup/full-walkthrough` | drive the wizard to the account step, fill in a name, press Continue: the first sub-step segment fills 0 -> 100% | 500ms |

No screen in the app ever shows more than one spinner: across 14 scenarios
(`dashboard/*`, `files/listing-slow`, `files/thousands`, `gallery/scan-running`,
`gallery/slow-load`, `settings/all-slow-phone-dark`, `settings/about-versions`,
`setup/*`, `shared/loading`) the count of `[data-slot="spinner"]` is 0 or 1.
`spinners/comet-density` is therefore a deliberate, labelled probe: it answers
"what would many cost", it does not claim an app state.

## Verdict: the properties are right

What each recipe animates, read from `shared/ui/motion/motion.css` and
confirmed in the sampled animations:

| Recipe | Keyframes / transition | Properties observed | Compositor-only |
|---|---|---|---|
| `m-comet-dot` | `m3-comet-trail` (0.14 -> 1 -> 0.55 -> 0.22) | `opacity` | yes |
| `m-comet` (container) | none | - (grid, `gap: 12.5%`) | static |
| `m-comet-center` | none | - (opacity 0.1) | static |
| `m-skeleton` | `m3-skeleton` (0.55 <-> 0.85) | `opacity` | yes |
| `m-spin` | `m3-spin` (`rotate: 360deg`) | `rotate` | yes |
| `m-progress-bar-1` | `m3-progress-bar-1` (translate3d + scaleX) | `transform` | yes |
| `m-progress-bar-2` | `m3-progress-bar-2` (translate3d + scaleX) | `transform` | yes |
| `js:dot-matrix-loader` | WAAPI `translate3d(0,0,0)` -> one wave period | `transform` | yes |
| `m-progress-scale` | `transition: transform` | `transform` | yes |
| `m-progress-fill` | `transition: width, scale` | `width` (and `scale`, unused) | **no: width lays out** |

Every infinite animation in this group is opacity/rotate/transform only. The
only layout animation is `m-progress-fill`, which is measured below.

`will-change` appears only as the pre-existing `will-change: transform` in
`.m-progress-bar` (motion.css) and one inline `willChange: "transform"` on the
dot-matrix band (pre-existing in `DotMatrixLoader.jsx`; removing it changes
nothing measurable - p50 33.4 with it, 33.3 with `will-change: auto`, 3 rounds
each - so it is left alone rather than churned).

## Fixed (memory, not pacing): the band rastered 2.7x more layer than it needed

`DotMatrixLoader` translates a band of `repeating-linear-gradient` by one wave
period. The band has to stay over the field for the whole cycle, so it needs
one travel of overhang on the top-left edge and one on the bottom-right of its
travel - i.e. `100% + travel` in each dimension. The code built it as
`100% + 2 * travel` with an offset of `-travel`, which is one travel too wide
in each direction: at 1280x800 the band measured **4716x4307 (20.3M px, 81MB of
RGBA)** for a viewport of 1M px.

Fix in `DotMatrixLoader.jsx`: `BAND_SIZE` is `100% + travel + 4px` (the offset
already gives the other side). Measured band after the change:
**2965x2556 (7.6M px, 30MB)**. The gradient's stops are absolute
(`100cqw + 100cqh` units), so only the band's box changed; the wave still
loops seamlessly (it travels exactly one gradient period) and the crest is
still one broad swell - checked on a screenshot of the fullscreen loader.

The saving scales with the viewport, which is where it matters for a
fullscreen editor on a 1080p screen:

| Viewport | band before | band after | px before / after |
|---|---|---|---|
| harness editor pane, 1265px wide (measured) | 4716x4307 | 2965x2556 | 20.3M / 7.6M (81MB / 30MB) |
| 1920x1080 fullscreen (from the same formula) | 7154x6314 | 4539x3699 | 45.2M / 16.8M (181MB / 67MB) |

First-paint long task in the same diagnostic, dev, 1s window from the click
(interleaved runs, machine load 8-11, so read the shape not the decimals):

| run | band | long tasks in the window |
|---|---|---|
| before | 20.3M px | 713ms |
| reduced motion (no band) | - | 381ms |
| before | 20.3M px | 356ms |
| reduced motion (no band) | - | 297ms |
| after | 7.6M px | 52, 82, 60ms |
| reduced motion (no band) | - | 52ms |
| after | 7.6M px | 70, 92, 56ms |
| reduced motion (no band) | - | 56, 65ms |

The band's own share of the first paint is the difference between the two
columns; it fell from hundreds of milliseconds to tens in these runs. A CPU
profile of the window (dev) puts the remaining cost in the editor mount, not
the loader: `jsxDEV` 1021ms, `createElement` 168ms, `getBoundingClientRect`
157ms (of which `FileBrowser`'s `measure` is 91ms), GC 118ms. That mount
belongs to the forms/file-browser groups.

**This is a memory win, not a frame-pacing win.** The follow-up below measures
the band at six sizes from 0.98M to 7.57M px with identical frame numbers: the
per-frame cost is not the rastered layer, it is the mask over a moving layer.
The 2.7x reduction still matters - the texture goes from 81MB to 30MB at this
viewport (181MB to 67MB at 1080p) - but do not expect it to buy frames.

## Fixed: the route bar's animation is now the one the results name

`LoadingBar` and `LinearProgress` render `<div class="m-progress-bar
m-progress-bar-1 ...">`. The sampler names the *first* non-marker `m-` class,
so both bars were reported as `m-progress-bar` - the static base class
(`width: 100%`, `will-change`) - and the actual animations
(`m-progress-bar-1`, `-2`) could never be observed. `coverage.mjs` now lists
`m-progress-bar` as a marker (it animates nothing), so claiming the base is
also wrong.

Fix in both components: the specific recipe comes first, so the class list
reads `m-progress-bar-1 m-progress-bar`. Class order has no other meaning;
the tests query the individual classes and are unaffected. Result: the
`recipes` in every affected row are now `m-progress-bar-1` and
`m-progress-bar-2` (see the dev table), and the two bars are separately
claimed.

## Measured and kept: `m-progress-fill` animates width

`LinearProgress` (determinate) and the setup sub-step bar set `width` and let
`m-progress-fill` transition it. That is a layout transition, so it is the one
recipe in this group that is not compositor-only. Interleaved A/B on the setup
sub-step row (four 4px segments, 350px in a 448px card), 500ms window, two
rounds each, transition on vs off, LayoutCount delta from CDP:

| | layout count | layout ms | style count | style ms |
|---|---|---|---|---|
| fill transition on, forward | 22 | 6.5 / 5.9 | 28 / 30 | 6.9 / 6.6 |
| fill transition on, back | 20 | 5.7 / 5.7 | 27 | 5.9 / 6.2 |
| fill transition off, forward | 15 | 3.3 / 3.1 | 25 | 5.3 / 5.1 |
| fill transition off, back | 13 | 2.8 / 5.0 | 24 | 4.8 |

So the width transition costs ~6-7 layouts and ~2.8ms of layout over the whole
300ms fill on a bar row this small, and the case holds 60fps (bundle: 0 missed,
p50 16.7, layout 27 / 7.7ms for the whole window, which also contains the
`m-dot` width transitions). Kept, per the brief's rule for small surfaces.

It would not be safe on a large or per-tick bar: the file-ops dock already
uses the composited pattern (`m-progress-scale`, a `scaleX` transform) for the
bar that is redrawn on every progress emit, and `progress/copy-tick` shows it
costing 2 layouts / 0.4ms and 0 missed frames across 120 sampled frames.
`LinearProgress`'s determinate fill is only used for static share-of-total
values (mailbak storage rows), so it is left with width.

## Attributed: the dev-only long tasks in the spinner and skeleton cases

`spinners/folder-open` (248ms task on dev) and `progress/search-updating`
(112ms) both go to 0ms on the production snapshot with the same scenario,
latency and interaction: they are the dev build's `jsxDEV` cost of re-rendering
the file tree / search rows in the same commit, not the spinner, the skeleton
or the bar. Their layout and style counts stay tiny on both tiers (folder-open:
2 layouts / 1.3ms dev, 1.2ms bundle; search-updating: 9 / 8.4ms dev, 14 /
2.9ms bundle), which is the signature of a script commit rather than a layout
or paint problem in the recipe.

The same is true for the single dropped frames in `comet-density`,
`spin-erase`, `copy-tick` and `setup-step-fill`: they pass two of three dev
runs and both bundle runs, with max 33-50ms, no long task in most runs, and
other groups' cases failing the same way on the same machine.

## The `delay` column

- `folder-open` 77ms on the bundle and `comet-button-save` 36ms: the commit
  before the spinner's first frame, fine.
- `search-updating` 212ms (bundle) / 480ms (dev): this is the bar's own
  designed delay. `LinearProgress` takes `delayMs` and the search passes 150ms,
  so a fast answer never flashes a bar; the 212ms is 150ms + the commit. Not a
  defect, by design.
- `copy-tick` ~960-1000ms: the case's trigger is empty on purpose (it samples
  the ongoing ticks of a real 8s job), so the "delay" is simply the wait until
  the next progress emit, not a slow start. The ticks themselves are
  composited (2 layouts / 0.4ms).
- `setup-step-fill` 15-25ms; `skeleton-search` 46-54ms; `spin-erase` 68-91ms.

## Three checks in the brief

### 1. Many at once

- Nine comets (72 dot animations) mounted together: bundle worst of 2 runs,
  max 33.3ms, 1 missed frame, 0 long tasks, layout 1 / 1.5ms; dev 2 of 3 runs
  clean (the third was a 71ms task on a load-9 box).
- Three skeletons pulsing at once while a 6s search runs: bundle 0 missed,
  p50 16.7.
- A spinner (8 dots) and both route bars in the same window, over a real slow
  listing: bundle 0 missed, 16.7/16.7.
- The density probe's ceiling is the sampler, not the recipe: at 48 comets
  (384 animations) the probe's own `document.getAnimations()` + `getKeyframes`
  collect costs a 548ms task and reports p50 99.9 (script 600ms). The recipe
  at that count cannot be measured with this harness; 9 comets is the most it
  carries honestly. If the pass wants a real ceiling number, the sampler needs
  a cheaper collect (e.g. name animations once per target and skip
  `getKeyframes` after the first sighting).

### 2. Compositor-only

See the property table above. Every infinite animation is opacity, rotate or
transform; the only layout animation (`m-progress-fill`) is measured and kept
on a surface where it costs ~2.8ms. The dot-matrix band is a transform, but it
is a *masked* layer being moved, which is what costs frames in software raster
(and is free on the GPU) - see below.

### 3. They stop

`node perf/motion/idle.mjs` (default 12 scenarios, dev server, after 2.5s of
settling):

```
dashboard/calm  61 frames/s=60 p95=16.8ms  running=0 infinite=0

dashboard/everything-wrong  61 frames/s=60 p95=16.7ms  running=0 infinite=0

files/overview  61 frames/s=60 p95=16.7ms  running=0 infinite=0

files/thousands  61 frames/s=60 p95=16.8ms  running=0 infinite=0

files/open-close-speed  61 frames/s=60 p95=16.8ms  running=0 infinite=0

gallery/normal  61 frames/s=60 p95=16.7ms  running=0 infinite=0

gallery/empty  61 frames/s=60 p95=16.7ms  running=0 infinite=0

settings/appearance  61 frames/s=60 p95=16.8ms  running=0 infinite=0

settings/updates-from-new-source  61 frames/s=60 p95=16.8ms  running=0 infinite=0

setup/full-walkthrough  61 frames/s=60 p95=16.8ms  running=0 infinite=0

notfound/signed-in  61 frames/s=60 p95=16.7ms  running=0 infinite=0

auth/signed-out  61 frames/s=60 p95=16.7ms  running=0 infinite=0

12 scenario(s), 0 infinite animation(s) left running while idle
```

Notes that make this meaningful:

- The two `LoadingBar` children stay mounted on every page (`barsMounted: 2`)
  but its parent is `display: none` when hidden, and the audit counts **0**
  running animations - the bars do not tick behind an idle page.
- After a slow copy finishes the whole dock unmounts: `running: 0`, dock 0.
- After the slow search answers: `skeletons: 0`, `running: 0`.
- After the trash purge lands, the only animations left are the success
  toast's own exit (`m-toast-out`, `m-toast-row`) - not this group.
- An idle Button keeps its staged spinner in the DOM but stops it. After
  "Check for updates" finishes on `settings/about-versions`:
  `spinners: 1, comets: 0`, and the dot's computed `animation-name` is
  `none` with the inline `animation: ... none` written by `Spinner`'s `paused`
  path. The comet's dots never chase on an idle button.
- Screens that are *loading by design* still animate, as they should:
  `gallery/scan-running` (a scan that never finishes in the fake) and
  `shared/loading` keep one spinner up; the audit flags them as infinite
  because the operation is infinite, not because something leaked.

## Unfixed in software raster (the one exception in this group): the dot-matrix wave

**Verdict.** The recipe animates only `transform`. In software raster it holds
60 fps with `prefers-reduced-motion` (the band is not rendered at all) and with
the band masked but *static*, so the recipe is not the cost: it fails only
because Chrome re-rasterises a **moving masked** subtree in software. No band
size fixes that: six sizes from 0.98M to 7.57M px all sit at ~33 ms/frame,
while the same layer hidden runs at 60 fps. Moving the field-sized band with
`background-position` instead of `transform` is worse (main-thread paint).

In **software raster** this is the single animation in the pass that does not
meet the frame budget: put `spinners/dot-matrix` on the exception list as a
software-raster limitation, don't claim it as a pass. On the **GPU raster**
(the harness default now) the wave's own cost disappears and the case is
borderline under load only (numbers in the next subsection). The **Setup
card's instance of the same loader passes either way** - its masked area is
400x438 = 175k px, and it measures p50 16.7 with 3-6 missed per second on a
loaded box (the fullscreen editor's field is 0.97M px).

### GPU raster

Re-measured after the harness switched to the host GPU through ANGLE, with
nine workers on the box (load 11-17), `LUNA_MOTION_REPEAT=3`:

| tier (GPU) | p50 | p95 | max | missed (worst of 3) | longest task |
|---|---|---|---|---|---|
| dev | 16.7 | 16.8 | 150.0 | 7 (runs 7 / 8 / 2) | 158ms |
| production bundle | 16.7 | 100.0 | 133.3 | 7 (runs 7 / 5 / 1) | 142ms |

One bundle run passed outright (1 missed, max 50.0, no long task). The wave
itself is free on the GPU: same page, loader up, 3x1s, wave on vs band hidden -

| | p50 | missed per second | long tasks |
|---|---|---|---|
| wave on | 16.7 / 16.7 / 16.7 | 0 / 1 / 0 | none |
| wave hidden | 16.7 / 16.7 / 16.7 | 0 / 0 / 1 | none (one 128ms in the hidden run) |

So the exception is **software raster only**. On the GPU the wave runs at
60fps; the case's remaining 1-8 misses pair with 62-158ms editor-mount tasks
under this load, and the mount's long task alone exceeds the pass budget. The
case still fails on both tiers at this load, but on the GPU it is **borderline
under load**, not a wave cost. Software comparison, same case and window:
p50 33.4, max 133, 17 missed.

### The sweep that proves it is not the band size

All sweeps in this section are software-raster runs.

Transform band, mask on, one page, travel pinned to 60px, three rounds per
size:

| band size | 0.98M | 2.05M | 2.71M | 3.51M | 4.62M | 7.57M | hidden |
|---|---|---|---|---|---|---|---|
| p50 (ms) | 33.3 | 33.4 | 33.4 | 33.4 | 33.4 | 33.3 | 16.7 |
| missed per second | 24-25 | 20-25 | 21-26 | 25 | 21-27 | 23-25 | 0 |

The band's area changes nothing; only removing the moving layer does. All the
sweeps were run on one page with the matrix up (fake latency 60s so the loader
stays), in 1s rAF windows, three rounds each, on a box at load 8-10, so read
the shape of each table rather than the decimals.

### What the geometry is, and why the band was that big

The wave is a `repeating-linear-gradient(135deg)` with a period of
`1.233 x (w + h)` along the gradient axis. To loop seamlessly the pattern must
move exactly one period, and moving one period along a 135 degree axis means
moving `0.87 x (w + h)` in **both** x and y. A translating element must cover
the field at both ends of that travel, so its minimum size is
`(w + travel) x (h + travel)`: for the fullscreen editor's field
(1209x800 = 0.97M px) that is 2965x2556 = **7.6M px, 8.4x the field**. There is
no smaller translating band that covers the field for the whole cycle.

### Tried: a field-sized band moved by `background-position` (reverted)

Implementation: the band became `inset-0` (exactly the field, **0.97M px,
1.0x the field**; the DevTools LayerTree then never shows a layer over 1.5M px),
with the crest painted as a background image one travel larger (2965x2556,
`no-repeat`) and `background-position` animated from `-travel` to `0` - one
gradient period, the same pixels, the same crest, the same 5.4s loop. The
wave still read correctly (screenshot + a dot-luminance grid shows the broad
crest sweeping and wrapping).

| software raster | transform band (7.6M px) | background-position (0.97M px) |
|---|---|---|
| `spinners/dot-matrix`, worst of 3 | p50 33.3, 17 missed, 68ms task | p50 16.8, **14-15 missed**, 84-94ms tasks |
| same loader, steady state, 3x1s | p50 50, 20-23 missed | p50 33-50, **15-21 missed**, 167ms tasks |
| layer pixels | 7.6M | 0.97M |

It is worse. `background-position` is not a compositable property, so the
field is painted every frame on the main thread instead of being transformed
on the compositor. Reverted to the transform.

### Cause: the mask on a moving layer, not its size

**Ingredient sweep** (same page, three rounds, travel pinned to 60px so no
variant drifts off screen):

| variant | p50 | missed (1s) |
|---|---|---|
| gradient crest + mask + moving | 33.3 | 23-26 |
| solid colour + mask + moving | 16.7-33.2 | 17-20 |
| gradient crest + **no mask** + moving | 16.7 | **0-4** |
| solid colour + no mask + moving | 16.7 | 0-1 |
| gradient crest + mask, **static** | 16.7 | 0-1 |
| hidden | 16.7 | 0 |

So a moving viewport-sized *masked* layer is ~33ms/frame; the same layer
unmasked, or the same masked layer static, is 60fps. **Masked-area sweep**
(the masked holder shrunk, band moving inside it, two rounds): 1209x800
(0.97M px) 33ms both rounds; 630x400 (0.25M px) 16.7 with 0 and 8 missed;
315x200 16.7 with 5 missed and 160x100 16.7 with 1 (the second round of those
two collapsed to a 0x0 box under the size override, so only their first round
counts). The cost tracks the masked area that moves, which is why the
fullscreen instance fails and the Setup card's instance does not (holder
400x438 = 175k px: **p50 16.7, 3-6 missed per second**, three rounds).

### Why this is the software rasteriser, not the recipe

- In the software runs the harness browser was **SwiftShader**: `ANGLE (Google,
  Vulkan 1.3.0 (SwiftShader Device (Subzero)))`, no GPU. Chrome re-rasterises a
  masked subtree whose content moves; with a hardware rasteriser that is a
  masked composite of a cached texture (sub-millisecond, and measured at 0-1
  missed on the GPU), on SwiftShader it is a software pass over the masked
  area every frame.
- The recipe itself is transform-only (no layout, no style churn): the case
  shows `layout 3 / 18.3ms` (the editor mount) and the animation's sampled
  property is `transform` on a layer whose box the compositor moves.
- Same case in software with reduced motion (band not rendered): 60fps, 0
  missed, three rounds - so nothing else in the window costs frames.
- On the GPU raster the wave costs nothing (table above), which is the same
  conclusion from the other side.
- The earlier dev failures in this group's other cases disappear on the
  production snapshot; this one does not, because it is not a dev-build cost.

### Final numbers for the case (unchanged recipe, reverted transform)

Software raster, dev, `LUNA_MOTION_REPEAT=3`, worst of 3: p50 16.8, p95 149.9,
max 150.0, **11-15 missed**, 84-90ms tasks, delay 200ms. It is a fail in
software and is not hidden as a pass; the GPU re-measure is above (wave at
60fps, case borderline under load).

### Smallest design change I would recommend

Only needed if the software path must hold the budget (a browser with no GPU
acceleration). The dotted field must stay static (it is the identity of the
loader) and the crest must move, so one of the two has to give:

1. **Unmask the moving crest** - draw the crest as a soft wash over the dot
   field instead of lighting the dots. Measured at full screen: 0-4 missed per
   second (vs 20-26); it reaches the budget on a quiet box. Smallest change:
   drop `dotMaskStyle` from the band's parent and lower `CREST_ALPHA` to taste.
   Needs a design sign-off because the crest would light the background
   between dots, not only the dots.
2. **Keep the dots, stop moving a masked layer**: paint N pre-positioned
   masked crest layers, all static, and cross-fade their opacity through the
   cycle (a dissolve between adjacent crest positions). Static masked layers
   measured 0-1 missed. N=6-8 over 5.4s keeps the motion soft; cost is N
   masked textures (~4MB each at 1080p), which is cheaper than one 7.6M-px
   moving layer.

Recommendation: option 1 if the design accepts a smooth crest, otherwise
option 2. Both need design sign-off; re-measure on the GPU raster (this
report's sweep numbers are software) and decide whether the software path
matters before changing the loader at all.

## Harness notes for the integrator

1. **`sample.js` marker set vs `coverage.mjs`.** `coverage.mjs` treats
   `m-comet`, `m-comet-center`, `m-progress-bar` and `m-switch` as markers;
   in this checkout `sample.js`'s own `MARKERS` set (`perf/motion/sample.js:79`)
   still does not contain them, so the two files disagree about what is a
   marker. This group's class order (`m-progress-bar-1 m-progress-bar`) makes
   the `-1/-2` claims resolve with either list, which is why it is kept, but
   adding those four to the sampler's set would make the two agree.
2. **Density ceiling.** With the 6th-frame poll, `collect()` calls
   `getAnimations()` plus `getKeyframes()` for every animation; at ~400
   animations that is a 548ms task on its own, so a "many at once" case caps
   out around 70-100 animations. See "Many at once" above.
3. **`m-progress-fill`'s `scale`** is in the recipe's transition list but no
   caller uses it (all set `width`). Not a defect, just dead declaration; a
   caller that switches to `scale` gets a composited bar for free.

## Files

- `luna/web/perf/motion/cases/06-spinners-progress.js` - the nine cases.
- `luna/web/perf/motion/reports/06-spinners-progress.md` - this file.
- `shared/ui/components/ui/DotMatrixLoader.jsx` - band sized to one travel
  (2.7x less layer: a memory win, not a pacing one).
- `shared/ui/components/common/LoadingBar.jsx` - bar recipes listed first, so
  the sampler names `m-progress-bar-1/-2`.
- `shared/ui/components/common/LinearProgress.jsx` - same class order.

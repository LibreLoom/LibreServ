# Group 32: motion system and global

Owned: `shared/ui/motion/motion.css`, `shared/ui/motion/index.js`,
`usePresence.js`/`useFlip.js` (only when the fix is the module itself),
`luna/web/src/index.css`, the theme provider (`shared/ui/context/ThemeContext.jsx`,
listed as `luna/web/src/context/ThemeContext.jsx` in the group table; the
provider lives in `shared/ui` and Sol uses it too), `luna/web/src/dev/motionAudit.js`,
and the theme-apply call path in `AppearanceCategory.jsx` (group 23 owns the
file). Recipes/JS: `js:theme-transition`, the reduced-motion contract and the
global ambient (idle) behaviour.

Three cases in `perf/motion/cases/32-theme.js`: the Color scheme control in both
directions, and a palette chip (the click group 08 measured as failing).

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_REPEAT=3 LUNA_MOTION_CASES=32/ npm run perf:motion
LUNA_MOTION_SOFTWARE=1 LUNA_MOTION_SOFT=1 LUNA_MOTION_REPEAT=3 LUNA_MOTION_CASES=32/ npm run perf:motion
LUNA_MOTION_SOFT=1 LUNA_MOTION_BASE_URL=http://127.0.0.1:5202 LUNA_MOTION_CASES=32/ npm run perf:motion   # pre-fix snapshot
```

- The machine ran at load average 6.3-21 on 8 cores for the whole session
  (other workers' runs). Every row below names its raster: `gpu (ANGLE)` or
  `software (SwiftShader)`, both at CPU 1x.
- `http://127.0.0.1:5202` is the **pre-fix** bundle snapshot: it is the "before"
  tier for the production shape. It cannot show the fix (it is not rebuilt), so
  every "after" row is the dev server.
- One suspect (the software light-to-dark repeat) was re-run; the repeat is in
  the table.
- Four throwaway probes (not committed, `/tmp/opencode/`) supplied the numbers
  the harness cannot report: per-option A/B on one page
  (`theme-probe.mjs`), a Chrome trace of the remaining task (`theme-trace.mjs`),
  the reduced-motion/first-paint proof (`reduced-probe.mjs`), six back-to-back
  clicks (`click-tasks.mjs`), and the per-part restyle cost
  (`recalc-parts.mjs`).

## The defect: a 1.5s fade of the inherited palette variables

`motion.css` transitioned `--primary`, `--secondary` and `--accent` on `html`
for 1500ms. Those are registered (typed, `inherits: true`) custom properties, so
every frame of the fade invalidated the computed style of every element in the
document; `html[data-theme-transitioning] *` then rewrote each element's
`transition-property` list on top of that.

Measured on the bundle snapshot (5202), 600ms window from the click, gpu:

| Case | p50 | p95 | max | missed | long tasks | RecalcStyle | layout |
|---|---|---|---|---|---|---|---|
| `32/theme-light-to-dark` | 33.3 | 50.1 | 50.1 | 15 | 0 | 543ms / 20 | 0.3ms |
| `32/theme-dark-to-light` | 33.3 | 66.7 | 66.7 | 14 | 57ms | 531ms / 16 | 0.2ms |
| `32/theme-preset-ocean` | 50.0 | 66.7 | 66.7 | 13 | 0 | 546ms / 21 | 9.6ms |

That is only the first 600ms of the 1.5s fade. The full window (dev, software,
1900ms) shows the whole cost: **29-39 missed frames, 1248-1349ms of
RecalcStyle, 81-101ms tasks**, and layout at 0-43ms - it was pure style
recalculation, one restyle of the whole document per frame. Group 08 measured
the same A/B on the bundle with `data-no-theme-transition`: 77-124ms of style,
0-5 missed frames. Their two palette cases
(`08/slide-theme-colors-open`, `08/slide-custom-theme-close`) keep failing for
exactly this reason and are fixed by the change below.

## Options measured, not guessed

One page (Settings -> Appearance), the same click, alternating variants in one
browser session, gpu, 1900ms window. `RecalcStyle` is Chrome's own count.

| Option | missed | frames > 60ms | longest task | RecalcStyle | verdict |
|---|---|---|---|---|---|
| old 1500ms fade + `*` rule | 25-28 | 3-14 | 123-133ms | 1127-1267ms | the defect |
| 1500ms fade, `*` rule removed | 26-29 | 3-14 | 118-133ms | 1218-1254ms | rule is ~9% of it (dev 1193 vs 1310ms), not the cause |
| fade shortened to 350ms, `*` rule removed | 11-12 | 1 | 63-73ms | 359-399ms | 1/4 the work, still a per-frame cascade |
| View Transition crossfade, 250ms | 4-5 | 1 | 81-154ms | 163-211ms | better, not viable (below) |
| one-frame swap, no fade | 1-4 | 0-1 | 0-73ms | 102-211ms | at the floor, but no fade at all |

The `*` rule is not the cost. Removing it was worth 9% of the recalculation,
because the interpolation of the inherited custom properties is what invalidates
the tree; the rule only changed which properties each element also tried to
animate. Shortening the fade divides the same per-frame cost by the number of
frames, so it removes most of the total work but leaves every remaining frame
over budget.

### View Transition crossfade: measured, not viable

The View Transition crossfade proposed for this defect -
`document.startViewTransition(() => applyPalette())` with a 250ms compositor
crossfade - was implemented and measured. With an empty callback a view
transition takes only 11-20ms to capture both snapshots (gpu, four routes), so
the API itself is cheap here. With the theme change
inside the callback it is not:

- gpu: `updateCallback` 42-130ms, `ready` 75-190ms, `finished` 397-532ms;
  **4-5 missed frames, one frame of 133-333ms**, 4-5 tasks of 52-154ms,
  RecalcStyle 163-211ms.
- software: **7-9 missed frames**, 5-7 frames of 83-250ms, 1-2 tasks of
  98-122ms, RecalcStyle 92-157ms (repeated three times; every run failed).

Two things kill it. The swap inside the callback is still a whole-document
restyle, and the browser performs it while capturing the new snapshot, so the
setup itself becomes the long task; and the 250ms crossfade is the old page and
the new page for its whole length, so every animation started by the same click
(a palette chip unfolding its panel) is frozen into the new snapshot and
invisible. It fixes the style cascade and makes the click *worse* than a plain
instant swap, on both rasters. Not shipped.

### The shipped fix: one composited veil, one restyle

`ThemeContext` now swaps the palette in a single frame and fades **one**
full-viewport layer of the old page colour over it:

1. `fadeThemeChange` appends `[data-theme-veil]` (fixed, `inset: 0`,
   `pointer-events: none`, `will-change: opacity`, painted in the old
   `--primary`).
2. The palette is written in one frame, behind the opaque layer - the restyle is
   not visible as a flash.
3. The layer animates `opacity: 1 -> 0` for `--m3-duration-theme` (250ms) on
   `--m3-easing-theme`, both read from `motion.css` once on the first paint and
   kept in a ref, then removes itself.

Nothing animates per element, and no custom property interpolates. The swap is a
single frame (Chrome recomputed both halves of the palette in one pass in the
per-part probe, so splitting it across two frames bought nothing and risked an
intermediate palette on a slow frame). The old page colour comes from the
provider's own record of the applied palette, so the click never asks the
browser for a computed style (that read alone was 12.7ms of the click task
before it was removed, and the two timing tokens are read once on the first
paint).

Two deliberate distinctions:

- **Palette changes are instant.** A chip or a picker changes colours on the page
  it is part of; a fade would freeze the chip's own `m-slide` fold inside it.
  The palette swaps immediately and the fold is the motion the person sees. That
  is also what group 08 measured as clean (77-124ms of style, 0-5 missed).
- **First paint is still.** It takes the `first` path, applies the palette before
  the frame and never creates a veil. `data-no-theme-transition` (first paint,
  and `AppearanceCategory`'s live picker save) still forces an instant swap;
  reduced motion never creates the veil at all.

`shared/ui` is also Sol's theme provider, and Sol's `index.css` still transitions
the palette variables on `html` itself. A veil on top of that would fade twice
and outlast the change, so the provider reads the root's computed transition once
on the first paint (`readFadeTokens().rootFades`) and skips the veil when the app
still fades the variables. Verified both ways on the dev server:

| Root CSS at mount | veil after a scheme click | animations |
|---|---|---|
| Luna (`html` transition removed) | 1 | veil `opacity`, the segmented control's `translate`; `--primary` already the new value |
| Sol's rules re-added to `index.css` | 0 | `--primary`, `--secondary` (its own fade, unchanged) |

`motion.css` lost the `html` transition, the `html[data-no-theme-transition]`
suppressor and the `html[data-theme-transitioning] *` list; the only new rule is
the veil itself. `@property` registrations stay (typed palette values and
initial values), but nothing transitions them now.

## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `32/theme-light-to-dark` | `settings/appearance` | the Color scheme control's Dark | 600ms |
| `32/theme-dark-to-light` | same, setup puts it in dark | the same control's Light | 600ms |
| `32/theme-preset-ocean` | same, setup resets to Default | "Apply Ocean preset" (palette chip) | 600ms |

The OS switching to dark while the app follows the system takes the same code
path (`systemTheme` -> `resolvedTheme` -> the same layout effect and fade). It
has no case on purpose: `page.emulateMedia({ colorScheme })` would persist on the
harness's single shared page and change every later group's scenario, so proving
it would corrupt the other groups' results.

## Harness table: dev server, 1x

Both rasters, every row with the case's 600ms window. `before` rows are the
pre-fix code, one run each (the fade fails them so plainly that repeats would
only add machine noise). `after` rows are the shipped code, one run each at load
11.7-13.0 (gpu) and worst of 3 at load 13 (software); a worst-of-3 of the same
`after` run at load 13.4 is quoted in the text below. The machine spent much of
the session at load 15-28 from other workers' suites, where these cases are
starved (283ms frames, 311ms start delay) and measure only the machine; those
runs are not in the table.

### gpu (ANGLE)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Scheme light -> dark, before | `32/theme-light-to-dark` | 33.3 | 33.4 | 50.0 | 12 | 0ms | 0ms | 498ms | fail |
| Scheme light -> dark, after | same | 16.7 | 33.3 | 50.0 | 3 | 0ms | 0.5ms | 188ms | fail (3 missed, no task) |
| Scheme dark -> light, before | `32/theme-dark-to-light` | 16.7 | 283.4 | 283.4 | 3 | 251ms | 0ms | 329ms | fail |
| Scheme dark -> light, after | same | 16.7 | 16.8 | 50.0 | 1 | 0ms | 0.5ms | 117ms | **pass** |
| Palette chip (Ocean), before | `32/theme-preset-ocean` | 33.4 | 83.4 | 83.4 | 14 | 68ms | 8.8ms | 468ms | fail |
| Palette chip (Ocean), after | same | 16.7 | 33.4 | 50.0 | 2 | 0ms | 21.8ms | 43ms | fail (2 missed, no task) |

Every `after` row has **no long task**; the misses are one to three frames of
33-50ms, which is the click's own commit (below), not the fade. A worst-of-3 of
the same run at load 13.4 put one frame at 66-83ms and one 58ms task on the
dark-to-light case, so on this machine a single run is either clean or one frame
over - the difference between the `before` and `after` rows is the 10-30x
reduction in style work, not a claim that every run passes. The `before`
dark-to-light row was hit hard by the machine (a 283ms frame, a 251ms task); the
two directions are the same code path, and the light-to-dark pair is the cleaner
sample of it.

### software (SwiftShader)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Scheme light -> dark | `32/theme-light-to-dark` | 16.7 | 33.4 | 133.3 | 4 | 143ms | 0.3ms | 161ms | fail (1 of 3 runs carries the 133ms frame) |
| Scheme dark -> light | `32/theme-dark-to-light` | 16.7 | 16.7 | 50.0 | 1 | 0ms | 5.7ms | 129ms | pass (all 3 runs 1 missed / no task) |
| Palette chip (Ocean) | `32/theme-preset-ocean` | 16.7 | 33.2 | 66.7 | 2 | 58ms | 23ms | 60ms | fail (1 of 3 runs) |

The three software runs of `theme-light-to-dark` were 66.7/4 missed,
33.5/1 missed and 133.3/4 missed with the 143ms task; the fix removes the
per-frame work, but one cold frame on a software rasteriser at load 8-13
still occasionally exceeds 60ms. The style column is where the fix shows: 498-546ms
before (in the first 600ms) against 28-161ms after, on both rasters - the style
cost did not depend on the raster, which is the point: it was recalculation, not
painting.

The `before` rows for this raster were measured at the fade's full 1900ms window
(the harness still defaulted to SwiftShader then): **39, 32 and 29 missed
frames, 1310, 1248 and 1349ms of RecalcStyle, tasks of 81, 101 and 100ms** - the
same defect at its whole length.

### What the remaining failure is

Not the animation. A Chrome trace of the after-click names the one remaining
task: `RunTask 73ms` containing `FunctionCall 54.5ms` (React's dev render -
`jsxDEV` alone is 21-26ms of it), `UpdateLayoutTree 24.4ms` and `MajorGC 22.4ms`.
The render is the Appearance page re-rendering itself (the control that changed
reads the theme), not the whole app: `App` does not subscribe to the theme - the
favicon hook is already isolated in its own leaf component
(`App.jsx:89-93`). Six back-to-back clicks on one page show it is the first click
after load and the machine, not this code:

| Click (alternating direction) | handler | tasks | frames > 24ms | max frame |
|---|---|---|---|---|
| 1 | 82-90ms | 70ms | 1 | 83ms |
| 2 | 66ms | 58ms | 2 | 67ms |
| 3-6 | 32-40ms | none | 1 each | 33-50ms |

(With `startTransition` on, clicks 3-6 measured 0 tasks and 0 frames over 24ms
instead - the option below.)

On the production bundle the same click was measured by group 08 with no long
task at all, which bounds the residual to the dev build and slow phones.

A React `startTransition` around `setTheme` was measured as an option: it
removed the 33-50ms frame on the repeat clicks (0 tasks, 0 frames over 24ms) but
moved the fade's start 30-100ms later (`start_delay` 81-183ms against 68-85ms) -
a bad trade for the animation this group owns - so `setTheme` is unchanged.

### Matched A/B at load 20

Two variants, one browser session, the same click, alternating (dev, gpu,
1700ms window): the old fade reproduced by re-injecting its CSS rules, and the
shipped veil. This is the pair that controls for the machine.

| Variant | p50 | p95 | max | missed | frames > 60ms | longest task | RecalcStyle |
|---|---|---|---|---|---|---|---|
| old 1500ms variable fade | 33.3 | 66.7-116.6 | 100-133.4 | 32-39 | 4-9 | 83-105ms | 1242-1323ms |
| shipped veil fade | 16.7 | 16.7-50.0 | 66.6-100 | 1-10 | 1-2 | 51-96ms | 143-297ms |

## Reduced motion: the contract holds

`prefers-reduced-motion: reduce` in the browser context
(`reduced-probe.mjs`, dev, gpu). Every CSS recipe in `motion.css` runs 1ms under
reduce (the existing contract), so transition events still fire but no frame
shows an intermediate state; JS animations are not started at all.

```
first-paint {"dark":true,"body":"rgb(0, 0, 0)","htmlTransition":"0s","a11y":true,"events":9,"running":154,"longest":720,"names":["m3-comet-trail 720ms","m3-page-enter 300ms"]}
theme      {"body":"rgb(0, 0, 0)","dark":true,"veil":0,"htmlTransition":"0s","events":1,"running":4,"longest":1,"names":["translate 1ms"]}
dialog     {"open":{"found":true,"opacity":"1"},"closed":{"found":false,"opacity":null},"events":0,"running":0,"longest":0,"names":[]}
fold       {"open":"true","opacity":"1","height":368,"events":3,"running":3,"longest":1,"names":["rotate 1ms","grid-template-rows 1ms","opacity 1ms"]}
```

(`running` is the number of animation rows collected across the sampled frames,
not simultaneous animations; `longest` is the longest computed duration in ms.)

- **theme**: with reduce, the palette applies (body black, `.dark` set), no
  veil is created, `html` has no transition (`0s`), and the only animation is
  the segmented control's 1ms indicator slide - nothing runs long.
- **dialog** (`m-dialog` + `m-scrim`): zero animations, opens at `opacity: 1`,
  closes by unmounting - nothing is left invisible or stuck.
- **fold** (`m-expand`): 1ms transitions only, and the panel ends `data-open`,
  `opacity: 1`, 368px tall - it is not left collapsed or transparent.
- **first-paint** (normal motion, stored dark palette): the palette is already
  dark when the page is interactive and `html` has no transition. The events
  recorded are not the theme: eight `m3-comet-trail` dots from a loading
  spinner, and one `m3-page-enter` on the route div (`App.jsx:118`) - the
  deep link fades its route in on load, which is that recipe's business, not
  this group's (see "Still unfixed").

## Idle: nothing keeps running

`node perf/motion/idle.mjs --base http://127.0.0.1:5199`:

```
dashboard/calm  61 frames/s=60 p95=16.7ms  running=0 infinite=0
dashboard/everything-wrong  61 frames/s=60 p95=16.7ms  running=0 infinite=0
files/overview  61 frames/s=60 p95=16.7ms  running=0 infinite=0
files/thousands  61 frames/s=60 p95=16.7ms  running=0 infinite=0
files/open-close-speed  61 frames/s=60 p95=16.7ms  running=0 infinite=0
gallery/normal  61 frames/s=60 p95=16.8ms  running=0 infinite=0
gallery/empty  60 frames/s=60 p95=16.8ms  running=0 infinite=0
settings/appearance  61 frames/s=60 p95=16.7ms  running=0 infinite=0
settings/updates-from-new-source  61 frames/s=60 p95=16.8ms  running=0 infinite=0
setup/full-walkthrough  60 frames/s=60 p95=16.8ms  running=0 infinite=0
notfound/signed-in  61 frames/s=60 p95=16.8ms  running=0 infinite=0
auth/signed-out  61 frames/s=60 p95=16.7ms  running=0 infinite=0

12 scenario(s), 0 infinite animation(s) left running while idle
```

The veil removes itself when its animation finishes (and on unmount or when a
newer change replaces it), so a theme change leaves nothing animating either.

## `motionAudit.js`

The `?__motionAudit` surface checker still matches the recipe list: its `RECIPE`
regex covers every entrance and layout recipe in `motion.css`. The classes it
does not match are `m-press`, `m-press-row`, `m-press-card`, `m-state`,
`m-state-slow`, `m-indicator`, `m-switch`, `m-switch-thumb`, `m-chevron`,
`m-spin`, `m-caret`, `m-comet*` and `m-slow-fade` - press/state/decoration
recipes that animate nothing when a surface appears or disappears, which is
correct.

One change was needed for the new animation: the veil is a full-viewport layer,
so it is now in the audit's `IGNORE` list (`[data-theme-veil]`). It is a
childless div, so the audit's "block element with children" test would never
have reported it anyway; the entry makes that explicit. Verified with the audit
running across a light->dark->light change: `rows: []`,
`[motion-audit] no unanimated surface changes found`.

## Fixed elsewhere by this change

Neither file is mine, but they fail for this group's reason and the numbers are
group 08's:

- `08/slide-theme-colors-open` and `08/slide-custom-theme-close` (style
  1259-1346ms, 27-34 missed). A palette chip now swaps instantly, so the case
  measures only its `m-slide` fold - which is the clean 77-124ms of style and
  0-5 missed frames already measured with the fade suppressed.

## Still unfixed, and why

- **The dev-build render in the click task** (the Appearance page re-rendering
  itself, `jsxDEV` 21-26ms): the production bundle already shows no long task for
  the same click (group 08). Nothing in the motion system can remove it; the
  rest of the task is the one restyle and a GC, both inherent to a theme change.
- **`m-page-enter` on first paint** (`App.jsx:118`, group 11 / group 08): a
  deep link (`/settings#appearance` opened directly) plays the 300ms route fade
  on load, against "first paint is still". The probe recorded it as the only
  surface entrance in the first second.
- **`startTransition` for the theme switch** (above): a 30-100ms later fade
  start for one frame saved - an option, not shipped.
- **Sol still runs the old fade** (`sol/server/frontend/src/index.css:129-146`;
  the file is outside this pass). It defines the 1500ms `html` transition, the
  `data-no-theme-transition` suppressor and the `html[data-theme-transitioning] *`
  rule. The provider's `rootFades` guard means Sol keeps exactly today's
  behaviour (no veil on top) until those three rules are deleted from Sol's
  `index.css`; then Sol gets the same one-frame swap and 250ms veil. Sol's
  `ThemeContext.test.jsx` already expects `data-theme-transitioning` to be
  absent, which is now always true.

## Files

- `luna/web/perf/motion/cases/32-theme.js` - the three cases.
- `luna/web/perf/motion/reports/32-theme.md` - this report.
- `shared/ui/context/ThemeContext.jsx` - the veil fade, the one-frame swap, the
  instant palette-change path, `setTheme` unchanged.
- `shared/ui/motion/motion.css` - `--m3-duration-theme: 250ms`, the
  `[data-theme-veil]` layer, the removed `html` variable transition and
  `html[data-theme-transitioning] *` rule.
- `luna/web/src/dev/motionAudit.js` - `[data-theme-veil]` added to `IGNORE`.
- `luna/web/src/index.css` - no change needed: the `@property` registrations stay
  (typed palette values and initial values) even though nothing transitions them.
- `luna/web/src/context/ThemeContext.test.jsx` - the fade test now asserts the
  new contract (no per-element suppressor, no veil left behind).

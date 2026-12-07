# Group 02 — toggles, checkboxes, tables, validation shake

Owned files: `shared/ui/components/common/{Toggle,SegmentedControl,Table}.jsx`,
`shared/ui/components/ui/AnimatedCheckbox.jsx`, `shared/ui/utils/shake.js`.
Recipes: `m-switch`, `m-switch-thumb`, `m-indicator`, `m-tick`, `m-check`;
JS: `js:shake`. Table row reorder runs through `js:flip-list`
(`shared/ui/motion/useFlip.js`, owned by group 09).

Cases: `luna/web/perf/motion/cases/02-toggles-tables.js`, ids under
`controls/`.

```sh
cd luna/web && LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=controls/ npm run perf:motion
```

All numbers are the dev server at `http://127.0.0.1:5199` (StrictMode,
unminified): pessimistic by design. Every case was run with
`LUNA_MOTION_REPEAT=3`, and the failing ones were re-run alone several times.
**Other pass workers were running their suites on the same machine
throughout** (load average 4.5 to 13, 15 to 27 Chromium processes). Frame
pacing here tracks that load, so the tables below separate the best run of each
case from its worst run, and a hitch is called real only when it reproduced in
every run of the case.

## Results

`missed` counts frames over 24 ms (budget: 1); `long` is the longest
main-thread task (budget: 50 ms). Tier 1x.

### Best run of each case (load 5-13)

| Animation | Case | p50 | p95 | max | missed | long | layout | style | Result |
|---|---|---|---|---|---|---|---|---|---|
| Switch handle | `controls/toggle-switch` | 16.7 | 16.8 | 33.4 | 1 | 0 | 1 / 0.4ms | 16 / 2.5ms | pass, no headroom |
| Segmented indicator | `controls/segmented-indicator` | 16.7 | 16.8 | 33.3 | 1 | 0 | 15 / 3.9ms | 19 / 4.5ms | pass, no headroom |
| Checkbox tick | `controls/checkbox-tick` | 16.7 | 50.0 | 66.6 | 2 | 79 | 6 / 5.2ms | 16 / 9.9ms | **fail** (D2) |
| Form choice tick | `controls/form-choice-tick` | 16.7 | 16.8 | 16.8 | 0 | 0 | 0 / 0ms | 11 / 2.3ms | pass, no headroom |
| Table row FLIP | `controls/table-filter-flip` | 16.7 | 33.2 | 33.4 | 3 | 50 | 31 / 21.2ms | 73 / 76.9ms | **fail** (frames, D3) |
| Validation shake | `controls/invalid-submit-shake` | 16.7 | 16.8 | 66.6 | 1 | 64 | 6 / 3.3ms | 40 / 15.0ms | **fail** (D4) |

Runs: `…T04-18-12` (switch), `…T04-19-58` (indicator), `…T04-32-18` (table),
`…T04-27-09` (checkbox, form tick, shake; load 7.5).

### Worst run of each case (load 8-13)

| Case | Worst frame | missed | long tasks seen |
|---|---|---|---|
| `controls/toggle-switch` | 116.7 | 1-2 | 54, 62, 93, 100 ms |
| `controls/segmented-indicator` | 150 | 2-6 | 51, 53, 95, 107, 131 ms |
| `controls/checkbox-tick` | 116.7 | 1-2 | 79, 95, 108, 119 ms |
| `controls/form-choice-tick` | 200 | 2 | 52, 84, 111, 179 ms |
| `controls/table-filter-flip` | 166.7 | 3-12 | 0-125 ms; 364-553 ms of script and 73-117 ms of style in the window |
| `controls/invalid-submit-shake` | 150 | 2 | 69, 109, 146 ms |

The switch, the indicator and the form tick stay at 60 fps on their quietest
runs; they tip over the 50 ms task budget when the machine is loaded, because
the commit that starts them costs 25-56 ms of script in dev (see D1 and D5).

### Production bundle check (1x)

The toggle case was reproduced on the built bundle (`npm run perf:motion:build`
then `npm run perf:motion:serve` at `http://127.0.0.1:5201`, production JS with
the same fake) at 1x: **`controls/toggle-switch` is 16.7 / 16.8 / 16.8 ms with
0 missed frames and 0 long tasks.** The 52-131 ms tasks for the switch in the
tables above are the dev-server (StrictMode, unminified) and loaded-machine
cost, not the switch; the dev numbers stay as measured, this is the same
interaction in the bundle users get.

### Tier CPU 4 (`LUNA_MOTION_CPU=4`)

One run each, load average 4.6-13, so these are not comparable with the 1x
tables (the trigger's own JS is simply 4x slower):

| Case | p50 | p95 | max | missed | long | layout | Result |
|---|---|---|---|---|---|---|---|
| `controls/toggle-switch` | 16.7 | 366.7 | 366.7 | 2 | 338 | 1 / 0.5ms | fail |
| `controls/segmented-indicator` | 16.7 | 33.3 | 150 | 2 | 131 | 15 / 11.8ms | fail |
| `controls/checkbox-tick` | 16.7 | 466.6 | 466.6 | 1 | 436 | 4 / 14.4ms | fail |
| `controls/form-choice-tick` | 16.7 | 283.3 | 283.3 | 1 | 274 | 0 / 0ms | fail |
| `controls/table-filter-flip` | 16.7 | 150 | 216.7 | 7 | 132 | 17 / 32.7ms | fail, and "no animation ran" (sampler gap) |
| `controls/invalid-submit-shake` | 16.7 | 366.6 | 366.6 | 1 | 323 | 6 / 11.8ms | fail |

At CPU 4 no recipe gains a layout pass of its own: the segmented case's 15
layouts (11.8 ms) are the dialog re-laying out its row list — the indicator is
a fixed 101x28 box that only translates — and the switch reports 1 layout /
0.5 ms. The long tasks are the surrounding React commit, scaled 4x.

## What each recipe actually animates

Read from the sampler's recorded animations (property lists, not claims):

| Recipe | Observed | Target |
|---|---|---|
| `m-switch-thumb` | `translate` | `span.m-switch-thumb` 20x20 |
| `m-indicator` | `translate` only | `div.m-indicator` 101x28 |
| `m-check` | `opacity`, `scale` | `svg.m-check` 7x7 |
| `m-tick` | `scale` | the 8px choice dot |
| `js:shake` | `translate` | the question `<section>` 624x180 |
| `js:flip-list` (Table) | `translate` | each `<tr data-flip-key>` 1173x48 |

None of them transition `left`, `width`, `height`, `top` or `margin`. The
segmented indicator keeps a fixed `width: calc((100% - 6px) / N)` and moves by
`translate: N * 100%`, so selecting a different pill cannot re-lay-out the
control.

## Findings

### D1 — flipping a setting is expensive on the dev server (owners: 23/24)

The switch passes on a quiet machine (layout 1/0.4 ms, one `translate`
animation, 41 ms of script in the whole 500 ms window), but under load the
same case tips over: 54 ms, 62 ms, 93 ms and 100 ms tasks, and a 116.7 ms
frame in the worst run. Those tasks are the dev server's (StrictMode,
unminified) React work: the profile of the click (100 µs samples) is
`react_jsx-dev-runtime.jsxDEV` ~26 ms, `createElement` ~14 ms, Motion ~12 ms,
because the whole Appearance category re-renders when `setHapticsEnabled`
publishes on a window event and the category owns the palette chips, the theme
controls and both toggles. The "Show tips on Home" toggle costs the same (52 ms
measured separately). On the built bundle the same click has 0 long tasks (see
the production bundle check above), so this is a dev-environment cost, not the
switch or the shipped flip.

The switch is not the cost: one `translate` transition on a 20x20 handle, one
layout, 2.5 ms of style — and the bundle shows no task at all. If the
dev-server cost is worth removing for the fast edit loop, it belongs in
`settings/categories/AppearanceCategory.jsx` / `SettingsPage.jsx` (memoise the
cards, or keep the tips and haptics preferences in a small subscriber of their
own); it is not a shipped regression.

The segmented indicator behaves the same way: 0 long tasks on its quiet run
(41.6 ms of script for the whole 600 ms window), and 51-131 ms tasks under load
from the filter list re-rendering inside the All backups dialog
(`AllBackupsModal` / the dialog's animated height), not from the 101x28 pill,
which only translates.

### D2 — selecting a file costs 79-119 ms (owner: 12, with 11 for the toolbar)

`controls/checkbox-tick` fails in every run: 79 ms, 86 ms, 95 ms, 108 ms and
119 ms long tasks, frames to 116.7 ms. Animations seen: the tick (`m-check`,
opacity+scale, 150 ms) and the selection toolbar arriving (`m-late`
translate+opacity on the 1149x32 bar, `m-slide` margin/columns/opacity, and a
rolling `m-indicator`). Layout stays at 6/5.2 ms; the task is React work in
FileBrowser's selection commit (profile: `jsxDEV` 39 ms, `useSmoothResize`
reads, GC).

A smaller folder is no better: the same click in `files/look-dark`
(`/files/d1?path=Documents`, 6 rows) measured a 125 ms task and an 81 ms
follow-up, so this is the shell's selection path, not the 5,000 rows. The
150 ms `m-check` itself is compositor-only; the case selects a second row so
it still samples a tick when the first render runs long.

### D3 — the Table FLIP is fine; the filter re-render around it is the risk (owners: 26, 09)

`controls/table-filter-flip` runs the real FLIP path (`<tbody data-flip-key>`
children, `useFlipList` → `child.animate([{ translate }, { translate: "0 0" }])`).
The FLIP itself is `translate` on the rows and it is sampled in every run; what
misses frames is the commit that produces the new order. With three filter
changes: p95 33-67, 3-11 missed frames, 364-553 ms of script and 73-117 ms of
style in the 1 s window, layout 15-36 ms, and long tasks of 0-84 ms depending
on load. A single change, measured as an ad-hoc probe (`insertText` only),
showed no long task at all and the FLIP starting 139 ms in: the recipe is
clean, the deferred re-render of 25 rows is the cost.

Layout is 15-36 ms for three changes: one `getBoundingClientRect()` pass per
change inside `useFlip.js` (group 09) plus the SharedPage render.

Notes:
- No table in the product has a sortable header (checked every `<Table>`
  caller), so a filter narrowing/widening is the only real way to reorder a
  table's rows. The case uses one paste, one backspace and one keystroke: three
  real order changes, the last two 250 ms apart so the window always ends
  inside one of their FLIPs.
- The cost is `SharedPage.jsx`'s deferred render of the table (group 26); the
  row FLIP adds no layout of its own.
- Same control on the Photos page (not a case, ad-hoc probe, `gallery/normal`):
  switching Library to Favorites costs 99-180 ms long tasks in three probe runs
  even with the thumbnails loaded, from the tab unmount/SlidePages, not the
  indicator. `gallery/huge-library` is unmeasurable: the fake serialises 30,000
  photos on interaction (`saveState @ src/dev/fake/persist.js` = 542 ms).

### D4 — invalid submit blocks 64-146 ms (owner: 21)

`controls/invalid-submit-shake` fails in every run: 64 ms, 69 ms, 109 ms and
146 ms long tasks, frames to 150 ms. Animations: the error text arriving
(`m-late` opacity+translate) and the shake (`translate` on `section#q-q1`).
Layout is 5-6 layouts / 3-14 ms, so the form does not re-lay-out per frame; the
task is `validate` + `setErrors` + the `Motion.section` layout projection +
`scrollIntoView({ behavior: "smooth" })` in
`FormResponder.showPageErrors` (group 21). The shake adds no layout of its own.

The reachable fake forms are short (3 and 5 rows, `forms/respond-link` and
`forms/sections-routing`), so "a long form" could only be approximated; the
layout counts show the shake itself is not the thing that would make a long
form expensive.

### D5 — the form choice tick has no headroom (owner: 21)

`controls/form-choice-tick` passes on a quiet machine (0 missed, 0 long, 0
layout) but the click still costs 25-32 ms of script; under load the same case
showed 52, 84, 111 and 179 ms tasks. Nothing in the tick: `scale` on an 8 px
dot. It is the `Motion.button` choice pills re-rendering the form.

## Fixes

### F1 — the shake writes `translate`, not `transform`

`shake.js` keyframes were `transform: translateX(...)`. The shaken element is
usually a `Motion.section` whose layout projection uses `transform`, so the
shake competed for the property Motion owns (`useFlipList` documents this
exact reason for using `translate`).

Before: the sampler recorded `js:transform` on `section#q-q1`, the property
Motion's layout projection uses. After: `js:translate` on `section#q-q1`,
disjoint from Motion's `transform`.

Frame numbers before/after are inside the machine noise (103 ms task before,
64-109 ms after; both above budget because of D4). **This is not a measured
speedup** — it removes a property collision and follows the FLIP hook's
convention. `shake.test.js` does not assert keyframe names, so no test change.

### F2 — `m-check` on the tick `<svg>` (fixed in the harness, not in a component)

My first run of `controls/checkbox-tick` failed with `claimed recipe(s) did not
animate: m-check`: the recipe class was on the tick `<svg>`, and the sampler
read `node.className`, which is an `SVGAnimatedString` for SVG elements, so it
named the parent `span.m-state` instead. The harness fix landed in
`perf/motion/sample.js` while I was measuring (`classNameOf()` reads
`getAttribute("class")`); the case now records `m-check` `opacity` + `scale` on
`svg.m-check` 7x7 with the component unchanged. No component edit was needed
for this group.

## Harness notes for the integrator

1. **`m-switch` declares no transition of its own.** The track only marks the
   parent (`m-switch:active .m-switch-thumb`); the handle is the moving element
   and is proven as `m-switch-thumb`. `m-switch` is now in the coverage marker
   list (with `m-comet`, `m-comet-center` and `m-progress-bar`), so leaving it
   unclaimed is correct.
2. **SVG recipes** needed the sampler to read `getAttribute("class")`
   (`SVGElement.className` is an `SVGAnimatedString`). That is now fixed in
   `perf/motion/sample.js`; the multi-choice tick `<svg>` in `FormResponder`
   (group 21) is visible because of it.
3. **`sample.js` samples `getAnimations()` only at frame 2 and every 48th
   frame.** A 250 ms WAAPI animation that starts after a deferred commit
   (~140 ms in) is usually invisible; that is why the table case ends its
   window while the last FLIP is still running. At CPU 4 the commit lands after
   the window and the case reports "no animation ran" even though a manual
   `document.getAnimations()` probe shows the FLIP. Polling every ~8 frames
   would fix this for every JS-driven animation (FLIP, shake, lightbox, ...).
4. `gallery/huge-library` cannot be used for measurement: the dev fake saves
   the whole 30,000-photo world on interaction (`saveState @
   src/dev/fake/persist.js`, 542 ms of the window).
5. The switch and checkbox cases use `dispatchEvent("click")`; the table case
   uses real keyboard input (`insertText`, Backspace). The segmented control is
   measured inside the All backups dialog so the page behind it is not part of
   the window; its expensive host (the Photos tab switch) is reported above
   instead of being folded into the indicator's case.

## Unfixed

- D1, D2, D3, D4 and D5 all live outside this group's files
  (`AppearanceCategory/SettingsPage`, `FileBrowser`, `SharedPage`, `FormResponder`)
  and the numbers are in their sections.
- The `m-switch` coverage hole and the two `sample.js` gaps are harness
  changes; I did not edit files owned by other groups.
- Dev-server numbers are pessimistic; I could not get a run on an idle machine
  because other pass workers were measuring throughout, so the loaded column
  above is the honest upper bound and the quiet column the lower bound.

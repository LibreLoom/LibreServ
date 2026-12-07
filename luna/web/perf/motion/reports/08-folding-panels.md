# Group 08: folding panels, steps, shared-axis pages

Owned: `shared/ui/components/common/CollapsibleSection.jsx` (m-expand,
m-chevron), `SlideCollapse.jsx` (m-slide), `StepTransition.jsx` (m-axis-x) and
`luna/web/src/components/common/SlidePages.jsx` (js:slide-pages). The recipes
themselves live in `shared/ui/motion/motion.css`, which this group does not own.

Eighteen cases in `perf/motion/cases/08-folding-panels.js`.

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=08/ npm run perf:motion                      # dev, 5199
LUNA_MOTION_SOFT=1 LUNA_MOTION_BASE_URL=http://127.0.0.1:5202 LUNA_MOTION_CASES=08/ npm run perf:motion   # bundle snapshot
```

- **Dev server** `http://127.0.0.1:5199` (StrictMode, unminified) and the
  **bundle snapshot** `http://127.0.0.1:5202` (real minified JS, no StrictMode,
  same fake lunad), both at CPU 1x. Numbers are labelled in every table: dev
  numbers are pessimistic, and for this group they are pessimistic mostly in
  the *content mounts* (jsxDEV), not in the recipes.
- Load average 5.7-10.9 on 8 cores while the pass ran, with other workers'
  browsers drawing at the same time. That is the noise floor: a single missed
  frame is not a finding. Every suspect was repeated (`LUNA_MOTION_REPEAT=3`,
  worst run reported) before it was called real, and the two cases that failed
  in every run of every tier (the palette click's two directions) were
  confirmed with a separate A/B probe, below.
- One supporting run at `LUNA_MOTION_CPU=4` on the bundle for the four layout
  suspects, to see whether the cost scales like main-thread work.

The dev run id is `web-motion-2026-12-07T04-47-53-594Z`, the bundle run
`…T04-49-22-707Z`, the bundle repeats `…T04-50-45-738Z`, the CPU 4x run
`…T04-47-05-590Z`, and a second full dev run after the one code change
`…T04-54-58-171Z` (all in `luna/perf/results/`). The tables below use the 04:47 dev
run; the later one ran at load average 10.0 and was uniformly worse with
identical code paths (`page-enter-photos` 283.3ms vs 150.0, `slide-pages-back`
200.0 vs 133.3, `slide-pages-double` 200.0 vs 233.2), which is the machine, not
the diff. Treat a single row in the tens of milliseconds as noise and the
repeated rows (the palette cases) as signal. A third full dev run (load 8.1)
lost its last two cases to a closed browser target, not to the cases: both were
re-run immediately (`page-enter-settings` 16.8ms / 0 tasks; `page-enter-photos`
300ms / 265ms task, the same Photos mount the table shows).

## Harness table: dev server, 1x, worst of 1

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Fold open, dashboard list | `08/expand-needs-you` | 16.7 | 16.7 | 33.3 | 1 | 0ms | 32 / 10.3ms | 47 / 10.1ms | **pass** |
| Fold closed, dashboard list | `08/fold-needs-you` | 16.7 | 16.8 | 33.4 | 1 | 0ms | 32 / 10.2ms | 46 / 10.4ms | **pass** |
| Fold open, longest settings section (368px) | `08/expand-settings-long` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 34 / 16.2ms | 49 / 13.8ms | **pass** |
| Fold closed, same, pane scrolled | `08/collapse-settings-long` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 34 / 13.0ms | 48 / 10.1ms | **pass** |
| Fold open, settings card (130px) | `08/expand-settings-card` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 26 / 9.4ms | 38 / 9.6ms | **pass** |
| Palette chip + custom panel, open | `08/slide-theme-colors-open` | 33.3 | 50.0 | 83.4 | 33 | 59ms | 15 / 8.3ms | 54 / **1267.3ms** | fail |
| Palette chip + custom panel, close | `08/slide-custom-theme-close` | 16.7 | 50.0 | 66.7 | 25 | 61ms | 17 / 9.0ms | 63 / **1227.6ms** | fail |
| Toolbar button folds away (Files) | `08/slide-files-toolbar-out` | 16.7 | 16.8 | 50.0 | 1 | 52ms | 19 / 8.8ms | 20 / 7.3ms | fail |
| Toolbar button grows in (Files) | `08/slide-files-toolbar-in` | 16.7 | 16.8 | 33.4 | 1 | 0ms | 20 / 9.3ms | 20 / 5.7ms | **pass** |
| Wizard sub-step forward | `08/axis-x-setup-forward` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 20 / 5.1ms | 25 / 6.1ms | **pass** |
| Wizard sub-step back | `08/axis-x-setup-back` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 20 / 4.7ms | 25 / 5.1ms | **pass** |
| Wizard step (system check to account) | `08/axis-x-setup-step` | 16.7 | 16.8 | 66.7 | 1 | 67ms | 21 / 7.2ms | 26 / 10.9ms | fail |
| Wizard step, Continue clicked twice | `08/axis-x-setup-double` | 16.7 | 16.8 | 66.7 | 3 | 70ms | 21 / 17.1ms | 39 / 16.3ms | fail |
| Page Library to Albums | `08/slide-pages-forward` | 16.7 | 33.3 | 83.4 | 3 | 92ms | 20 / 10.2ms | 28 / 15.9ms | fail |
| Page Albums to Library | `08/slide-pages-back` | 16.7 | 33.3 | 133.3 | 4 | 131ms | 24 / 15.5ms | 31 / 17.0ms | fail |
| Two pages 80ms apart | `08/slide-pages-double` | 16.7 | 83.4 | 233.2 | 5 | 195ms | 27 / 21.5ms | 37 / 35.6ms | fail |
| Route change to Settings | `08/page-enter-settings` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 8 / 3.9ms | 49 / 15.0ms | **pass** |
| Route change to Photos | `08/page-enter-photos` | 16.7 | 50.0 | 150.0 | 7 | 135ms | 45 / 39.0ms | 71 / 60.4ms | fail |

## Harness table: bundle snapshot, 1x, worst of 1

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Fold open, dashboard list | `08/expand-needs-you` | 16.7 | 16.8 | 33.4 | 2 | 0ms | 31 / 24.6ms | 45 / 20.8ms | fail (1 of 3: see below) |
| Fold closed, dashboard list | `08/fold-needs-you` | 16.7 | 50.0 | 50.1 | 7 | 0ms | 24 / 40.3ms | 34 / 22.3ms | fail |
| Fold open, longest settings section | `08/expand-settings-long` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 34 / 16.2ms | 48 / 12.5ms | **pass** |
| Fold closed, same, pane scrolled | `08/collapse-settings-long` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 34 / 12.1ms | 48 / 10.8ms | **pass** |
| Fold open, settings card | `08/expand-settings-card` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 26 / 14.2ms | 38 / 13.0ms | **pass** |
| Palette chip + custom panel, open | `08/slide-theme-colors-open` | 33.3 | 50.1 | 66.8 | 34 | 60ms | 16 / 9.3ms | 54 / **1259.2ms** | fail |
| Palette chip + custom panel, close | `08/slide-custom-theme-close` | 16.7 | 33.4 | 50.1 | 27 | 0ms | 23 / 8.8ms | 73 / **1345.8ms** | fail |
| Toolbar button folds away (Files) | `08/slide-files-toolbar-out` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 18 / 8.2ms | 18 / 5.2ms | **pass** |
| Toolbar button grows in (Files) | `08/slide-files-toolbar-in` | 16.7 | 16.7 | 16.7 | 0 | 0ms | 19 / 8.7ms | 20 / 6.0ms | **pass** |
| Wizard sub-step forward | `08/axis-x-setup-forward` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 21 / 5.6ms | 26 / 6.5ms | **pass** |
| Wizard sub-step back | `08/axis-x-setup-back` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 21 / 5.2ms | 26 / 5.4ms | **pass** |
| Wizard step | `08/axis-x-setup-step` | 16.7 | 16.7 | 16.7 | 0 | 0ms | 20 / 5.8ms | 25 / 7.5ms | **pass** |
| Wizard step, Continue clicked twice | `08/axis-x-setup-double` | 16.7 | 33.3 | 116.7 | 5 | 0-75ms | 14-22 / 17.4-19.8ms | 35-44 / 21-31ms | fail (1 of 3 pass) |
| Page Library to Albums | `08/slide-pages-forward` | 16.7 | 16.8 | 66.6 | 1 | 60ms | 21 / 10.1ms | 28 / 18.0ms | fail (1 of 3: 183.4ms / 156ms) |
| Page Albums to Library | `08/slide-pages-back` | 16.7 | 16.7 | 50.0 | 1 | 0ms | 24 / 19.1ms | 32 / 22.6ms | **pass** |
| Two pages 80ms apart | `08/slide-pages-double` | 16.7 | 16.8 | 50.0 | 2 | 51ms | 30 / 20.4ms | 49 / 36.3ms | fail (7 missed / 54ms over 3) |
| Route change to Settings | `08/page-enter-settings` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 8 / 3.4ms | 50 / 15.1ms | **pass** |
| Route change to Photos | `08/page-enter-photos` | 16.7 | 16.7 | 33.3 | 1 | 0ms | 46 / 22.8ms | 88 / 30.6ms | **pass** |

The three bundle repeats, worst run each:

- `08/expand-needs-you`: 33.3 / 1 missed, 50.0 / 7 missed, 50.0 / 1 missed; no
  long task in any run; layout 11.9-24.6ms. **2 of 3 pass.**
- `08/fold-needs-you`: 50.1 / 4 missed, 50.1 / 7 missed, 33.4 / 1 missed; no
  long task in any run; layout 12.1-40.3ms. **1 of 3 pass.**
- `08/slide-pages-forward`: 183.4 / 4 missed with a 156ms task, 66.6 / 1 missed
  with a 60ms task, 33.3 / 1 missed. **0 of 3 pass.**

## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `expand-needs-you` | `dashboard/everything-wrong` | "Show N more": 3 folded rows unfold at once (list 429 to 693px) | 700ms |
| `fold-needs-you` | same, expanded in setup | "Show fewer" | 700ms |
| `expand-settings-long` | `settings/about-versions` | "Open source licenses": 368px, 74 nodes, pane scrolled so it sits mid-viewport | 700ms |
| `collapse-settings-long` | same, opened in setup | the same header | 700ms |
| `expand-settings-card` | same, page at the top | "Updates" in the Advanced card: 130px, everything below re-lays out | 700ms |
| `slide-theme-colors-open` | `settings/appearance` | "Apply Ocean preset": the chip grows a check, the custom-colour panel (2 SlideCollapses, ~260px) unfolds | 1800ms |
| `slide-custom-theme-close` | same, Ocean in setup | "Use the default colors" | 1800ms |
| `slide-files-toolbar-out` | `files/overview` (`/files/d1?path=Documents`) | select a second file, the single-file Download button folds away | 600ms |
| `slide-files-toolbar-in` | same, two selected in setup | deselect one, Download grows in | 600ms |
| `axis-x-setup-forward` | `setup/full-walkthrough` | username sub-step to password sub-step (pure client state) | 500ms |
| `axis-x-setup-back` | same, on the password sub-step | the sub-step's Back button | 500ms |
| `axis-x-setup-step` | same, on the system check | Continue: the account step mounts and slides in | 900ms |
| `axis-x-setup-double` | same, on the system check | Continue, then Continue again 40ms later, while the progress save is in flight (fake latency 300ms) | 1400ms |
| `slide-pages-forward` | `gallery/segment-motion` | Library to Albums (150 photos, 2 albums) | 900ms |
| `slide-pages-back` | same, on Albums | Albums to Library | 900ms |
| `slide-pages-double` | same, on Library | Albums, then Favorites 80ms later | 1200ms |
| `page-enter-settings` | `dashboard/calm` | the Settings nav link | 1200ms |
| `page-enter-photos` | `dashboard/calm` | the Photos nav link | 1200ms |

Panel sizes are measured, not guessed (a throwaway Playwright probe against the
bundle snapshot): Settings About is 2007px of content in a 780px pane, and its
CollapsibleSections are Updates 130px, Device token 142px, Storage details
225px, each check's Details 40px, Open source licenses 368px (74 descendant
nodes). Opening the last one grows the pane's scroll height 2007 to 2375.
Needs you is 429px folded and 693px with all 8 rows out; each row is 13-17 DOM
nodes.

## Verdict: the recipes hold; the mounts and the theme fade do not

### m-expand: measured, and the cost is not layout

Every fold case in this group is clean at 1x on both tiers, including the fold
that happens with the settings pane scrolled to the section. The layout story
the brief asked for is in the rows:

- 24-34 layouts per 700ms window (about 42 frames), 9.4-40.3ms in total at 1x,
  so **0.3-0.9ms per layout on the clean runs and under one layout per frame**
  (the one loaded bundle run of `fold-needs-you` reached 1.7ms a layout). The
  fold never forces a second layout in a frame.
- At `LUNA_MOTION_CPU=4` the same folds show 22-27 layouts and 35-35.3ms of
  layout, i.e. 1.3-1.6ms per layout: the cost scales with the CPU exactly as
  main-thread style and layout do, and there are still no extra layouts.
- The style counters are 34-49 recalcs (9.6-22.3ms), which is the same order as
  the layout: the fold re-styles and re-lays out the panel once per frame and
  nothing else.

The dashboard list is the one fold that does not hold: opening it drops 1-2
frames (33ms) and closing it drops 4-7 (33-50ms), with **no long task at all**
and only 12-40ms of layout across the whole window. That rules out JavaScript
(no task over 50ms) and layout (under 1ms a frame); what is left is the paint
of three `surface-primary` cards being clipped by three separate grid rows at
once, inside the page scroller. Needs you is
group 10's file, so the fix is not mine to make; the recommendation is:

- **Fold the group in one grid row, not three.** `NeedsYou.jsx` puts `m-expand`
  on each `<li>`, so three independent `grid-template-rows` transitions run at
  the same time, each clipping and repainting its own card. One `m-expand`
  wrapper around the folded `<li>`s (the fold is always "row 5 onwards") halves
  the number of clipped boxes per frame and makes the three rows one layout
  instead of three.
- Keep the recipe. There is no way to move everything below a folding panel
  without laying out the flow; `grid-template-rows` is the cheapest technique
  for unknown height, and the measurements show it is not the cost.

`08/expand-settings-card` (a real settings card with rows above and the whole
System checks, Luna and Reset cards below) is the control: 26 layouts, 9.4ms,
no missed frames, both tiers. A 368px section that pushes the rest of a scrolled
page is equally clean (`expand-settings-long`, `collapse-settings-long`).

### m-chevron: free

The chevron rotates in the same click as the fold (its `rotate` transition is
100ms) and appears in every fold row: `m-chevron` was recorded in all three
settings fold cases with no measurable contribution of its own (16.7-16.8ms
frames, 0 long tasks).

### m-slide: clean in a real toolbar; the palette case measures the theme fade

The Files selection toolbar is the honest test (a flex row of Clear, Copy,
Move, Delete, Sharing and Download that re-flows as the Download button's grid
column goes 1fr to 0fr and its margin goes to `-gap`):

| | tier | p50 | p95 | max | longest task | layout |
|---|---|---|---|---|---|---|
| `slide-files-toolbar-in` | dev | 16.7 | 16.8 | 33.4 | 0ms | 20 / 9.3ms |
| `slide-files-toolbar-in` | bundle | 16.7 | 16.7 | 16.7 | 0ms | 19 / 8.7ms |
| `slide-files-toolbar-out` | dev | 16.7 | 16.8 | 50.0 | 52ms | 19 / 8.8ms |
| `slide-files-toolbar-out` | bundle | 16.7 | 16.8 | 16.8 | 0ms | 18 / 8.2ms |

At CPU 4x the `in` case costs 20 layouts / 39ms with no long task and a 33.3ms
max: `margin` plus `grid-template-columns` re-lays out the toolbar row every
frame by design, and the row is small enough that it stays inside a frame. The
dev-only 52ms task in the `out` direction is jsxDEV rebuilding the selection
toolbar when the count changes (RollingNumber's digits, the action menu's
disabled states); it is 0ms in the bundle.

The palette click is the group's one real failure, and it is not the slide.
`settings/appearance` clicking a preset runs two m-slide animations (the chip's
check column, the custom panel's grid rows) *and* the theme fade: `html`
transitions the registered `--primary`, `--secondary` and `--accent` custom
properties for 1500ms, which restyles every element on the page every frame.
The style counter for the 1800ms window is **1259-1346ms of RecalcStyle** - 70%
of the window - with 27-34 missed frames and 60ms tasks, on the bundle as well
as on dev. See "The theme fade" below.

Photos toolbar (group 18's file, not edited): the Select control is a `m-slide`
grid column that folds when the page stops having a timeline, so it runs inside
the segment switch. `08/slide-pages-forward` records it (`m-slide`,
`grid-template-columns` on a 12px box) and the whole switch is covered by that
case's numbers; nothing in the toolbar itself showed a cost of its own.

### m-axis-x: the slide is clean; the step it brings in is the cost

| Case | tier | p50 | p95 | max | longest task | layout |
|---|---|---|---|---|---|---|
| `axis-x-setup-forward` (username to password) | dev | 16.7 | 16.8 | 16.8 | 0ms | 20 / 5.1ms |
| `axis-x-setup-back` (Back to username) | dev | 16.7 | 16.7 | 16.8 | 0ms | 20 / 4.7ms |
| same, both | bundle | 16.7 | 16.7-16.8 | 16.8 | 0ms | 21 / 5.2-5.6ms |
| `axis-x-setup-step` (account step mounts) | dev | 16.7 | 16.8 | 66.7 | 67ms | 21 / 7.2ms |
| same | bundle | 16.7 | 16.7 | 16.7 | 0ms | 20 / 5.8ms |

The recipe is an opacity fade plus a 16px translate (`@keyframes m3-axis-x`);
it adds 5-7 layouts across the whole window, which is the step's own mount.
The one dev failure, `axis-x-setup-step`, is the account form's commit in
StrictMode (67ms task, 0 on the bundle). Backward and forward are symmetric,
and both start animating 14-20ms after the click.

The impatient click is the one case here that does not settle.
`08/axis-x-setup-double` clicks the *same* Continue element twice, 40ms apart,
while the first click's progress save is in flight (the case sets the fake's
latency to 300ms, because the fake answers instantly by default: on a fast fake
the second click lands on the *next* step's button, which is not the impatient
click). What it proves reliably is the guard: `advanceStep`'s `savingRef` drops
the second click, exactly one `m-axis-x` runs, and the account form is still on
its first question - the case asserts that, so it cannot pass while double-
advancing.

The frames are noisy, and the noise is the mount, not the recipe: three bundle
runs gave 116.7ms max / 5 missed with no long task, 50.0 / 1 with none, and
66.6 / 4 with a 75ms task; dev gave 66.7 / 3 with a 70ms task. Layout stays at
14-22 layouts and 17-20ms, i.e. the same account-step commit that
`axis-x-setup-step` measures (66.7ms on dev, 0 on the bundle). With the 300ms
save in front of it, that one commit lands mid-window and takes the frame with
it. A real Next click on a real Luna pays exactly this; there is nothing in
`m-axis-x` to fix - it is 5-7 layouts and no task of its own in every row
above.

`shared/ui/components/common/StepTransition.jsx` (the component this group
owns) has **no reachable animated use on the fake**: `LoginPage` passes a
constant `step="form"` so `direction` stays 0 and the class is never applied,
and its other user is the mailbak wizard, which needs a `.lunamailbak` file
(real lunad only). The setup wizard's slide is the same recipe through
`SetupPage.jsx`'s `OneShotSlide`, which is what the three cases above measure.

### js:slide-pages: the recipe is clean, the incoming page is the cost

`08/slide-pages-forward` (Library to Albums) and `-back` are the same
interaction in both directions. On dev they fail on 92-131ms tasks; on the
bundle the recipe itself is clean and the cost is the page that mounts:

- **Dev, 1x**: forward 83.4ms max / 92ms task; back 133.3ms / 131ms; the two
  changes 80ms apart 233.2ms / 195ms.
- **Bundle, 1x**: back 50ms max / 0ms task, passes; forward 33-66ms with a
  0-60ms task, and once 183.4ms with a 156ms task while three pages were
  mounted at once. `slide-pages-double` over three runs: 50ms / 51ms task,
  7 missed frames, 0-54ms tasks.

`SlidePages` holds both pages in one grid cell, so the switch always pays for
one mount plus one unmount while the old page is still painted: the probe shows
one page of 958 nodes before the switch (the library) and two pages during it.
That is what shared axis means, and it is the right trade. What makes it a
failure is the *content* being mounted: the Favorites/Albums grid is a photo
grid (group 16) rendered in one commit, and on the dev server StrictMode builds
it twice. Everything `SlidePages` does per page change - the two layout effects
that lift the leaving page and set the clip - stays inside the same counters as
the mount: 20-30 layouts over a 900ms window, 10-21ms total.

Two things this group can still recommend, both outside its files:

- The page that leaves keeps painting until its exit finishes. When the
  incoming page is expensive (a grid), the exit's 400ms competes with the
  mount. Group 16 could defer the grid's first paint one frame (render the
  skeleton it already has, then the photos), which is exactly what the
  `gallery/segment-motion-slow` scenario is for.
- `slide-pages-double` is the worst case and it is inherent to a fast
  double-advance: three pages mounted, two exits. It should stay in the suite
  as the early warning; it passes when the grid mount is cheap.

### m-page-enter: opacity only; the Settings route is clean and Photos is its mount

| Case | tier | p50 | p95 | max | longest task | layout | style |
|---|---|---|---|---|---|---|---|
| `page-enter-settings` | dev | 16.7 | 16.8 | 16.8 | 0ms | 8 / 3.9ms | 49 / 15.0ms |
| `page-enter-settings` | bundle | 16.7 | 16.7 | 16.8 | 0ms | 8 / 3.4ms | 50 / 15.1ms |
| `page-enter-photos` | dev | 16.7 | 50.0 | 150.0 | 135ms | 45 / 39.0ms | 71 / 60.4ms |
| `page-enter-photos` | bundle | 16.7 | 16.7 | 33.3 | 0ms | 46 / 22.8ms | 88 / 30.6ms |

`m-page-enter` is an opacity fade with no transform, so it cannot force layout
or a layer: the recipe is 8 layouts (the Settings shell's own first layout) and
no task. The Photos route's dev failure (150ms) and its intermittent bundle
failure (59-64ms task in the first full run, none in the second) are the
Photos page mount - 46 layouts and 23-39ms of layout of its own - which is
group 16's content, not the fade. Measured separately as the brief asks: the
recipe is the 8 layouts / 0ms task, the mount is everything else in that row.

### The theme fade is the real defect in this group's neighbourhood (group 32)

The palette cases fail in both directions on both tiers. To prove the cause I
ran a throwaway A/B against the bundle snapshot: the same click, twice, with
`html[data-no-theme-transition]` set for the second (that attribute is the
app's own switch, `motion.css` line 96, and `AppearanceCategory` uses it to
keep colour-picker drags from fading).

| Palette click, bundle 1x, 1600ms window | p50 | p95 | max | missed | long tasks | RecalcStyle |
|---|---|---|---|---|---|---|
| fade on, round 1 | 33.3 | 83.3 | 83.4 | 35 | 55, 71, 87, 81ms | 1327ms / 48 |
| fade on, round 2 | 33.2 | 50.1 | 133.3 | 29 | 78, 72, 50ms | 1231ms / 62 |
| fade off, round 1 | 16.7 | 16.7 | 16.8 | 0 | none | 77ms / 49 |
| fade off, round 2 | 16.7 | 33.3 | 33.4 | 5 | none | 124ms / 45 |

With the fade suppressed the same m-slide animations are a clean 60fps with
0-5 missed frames and 77-124ms of style; with the fade on, 48-62 recalcs cost
**1.23-1.33 seconds** (21-26ms each) because every frame interpolates three
registered custom properties on the root and restyles the whole document.
Layout does not change (10ms both ways), so it is pure style recalculation.

This is group 32's recipe: `html { transition: --primary, --secondary,
--accent 1500ms }` in `shared/ui/motion/motion.css` plus
`ThemeContext.jsx`'s `data-theme-transitioning`. The 1500ms is documented as
deliberate, so I have not touched it. What I would ask the integrator to
decide:

- **Shorten it to 300-400ms.** The cost is per frame, not per change: 48-62
  recalcs taking 1.23-1.33s is ~21-26ms of recalculation on every frame of the
  fade. At 300ms that is ~7 frames instead of ~30, still long enough to read as
  a fade, and the palette click becomes a usable interaction.
- Or keep 1500ms only when nothing else is animating, and swap in 200ms when a
  control changes the palette from a panel that is itself folding.

Until one of those lands, `08/slide-theme-colors-open` and
`08/slide-custom-theme-close` will keep failing, and every palette change in
the product drops ~30 frames.

## Defects and fixes

### Fixed: the folding panel's clip was a scroll container

`CollapsibleSection` and `SlideCollapse` clipped their content with Tailwind's
`overflow-hidden` (`overflow: hidden`), which overrides the recipe's
`overflow: clip` on `.m-expand > *` (computed style confirmed `overflow:
hidden`). `hidden` makes the panel a scroll container: a second scroller inside
every page's scroller, whose scrollable overflow region Chrome recomputes while
the panel resizes, and which the browser can scroll when focus moves inside it
(a focused input in an `overflow: hidden` box leaves the content permanently
offset inside the fold).

Changed to `overflow-clip` in both files, which is what `motion.css` asks for
and what a grid item needs (a grid item already establishes its own formatting
context, so no margin can collapse out of the clip box).

Harness, before and after, dev 1x, worst of 1:

| Case | before max / missed / layout | after max / missed / layout |
|---|---|---|
| `08/expand-settings-long` | 16.8 / 0 / 34, 16.2ms | 16.8 / 0 / 34, 13.1ms |
| `08/expand-settings-card` | 16.8 / 0 / 26, 9.4ms | 16.8 / 0 / 26, 10.1ms |
| `08/expand-needs-you` | 33.3 / 1 / 32, 10.3ms | 33.3 / 1 / 32, 12.4ms |
| `08/slide-files-toolbar-out` | 50.0 / 1 / 19, 8.8ms | 33.3 / 1 / 19, 9.6ms |
| `08/slide-files-toolbar-in` | 33.4 / 1 / 20, 9.3ms | 33.3 / 1 / 20, 8.8ms |

(`collapse-settings-long` and the theme cases are not in the after-run because
they only re-run what the change does not touch; the fold path is the same one
`expand-settings-long` proves.)

The harness cannot resolve a frame-pacing difference here, and I am not
claiming one: these panels are small enough that `hidden` was already inside a
frame. The fix is the contract (the recipe says clip) plus the two scroll
containers per panel it removes; the table is there to show it costs nothing.

No other file of this group changed. `StepTransition.jsx` and `SlidePages.jsx`
were read line by line and left alone: the profile put every long task in the
content they mount (the page's own JSX, the photo grids), and neither has a
per-frame read/write that a case can attribute to it.

## Still unfixed, and why

- **Dashboard Needs you fold** (group 10, `components/dashboard/NeedsYou.jsx`):
  1-7 frames of 33-50ms with no long task, from three panels being clipped at
  once; recommendation above (one grid row for the group).
- **Pages mounting inside a slide** (group 16's grids): 92-195ms on dev,
  50-156ms on the bundle for the album/favorites grids and the Photos page.
  `SlidePages` cannot defer them, and should not: the page must arrive with the
  slide.
- **The theme fade** (group 32): 1.23-1.33s of style recalculation per palette
  change, 27-35 missed frames, reproduced on the bundle with an A/B that
  removes it.
- **`common/StepTransition.jsx`**: no animated user reachable on the fake
  (constant step in LoginPage, mailbak needs real lunad). Its recipe is proven
  through the setup wizard cases.

## Files

- `luna/web/perf/motion/cases/08-folding-panels.js` - the eighteen cases.
- `luna/web/perf/motion/reports/08-folding-panels.md` - this report.
- `shared/ui/components/common/CollapsibleSection.jsx` - `overflow-clip` on the
  folding panel.
- `shared/ui/components/common/SlideCollapse.jsx` - `overflow-clip` on the
  collapsing item.

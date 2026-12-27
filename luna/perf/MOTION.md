# Luna web animation pass

Every animation in the Luna web UI, measured while it plays. The harness is
`luna/web/perf/motion.spec.js`; the group reports and case files are in
`luna/web/perf/motion/`.

## What "no stutter" means here

A case opens a real scenario against the fake lunad, performs one interaction,
and samples the main thread for the whole animation. It passes only when all of
these hold:

| Check | Budget | Why |
|---|---|---|
| frame interval | no more than 1 frame over 24ms | 60Hz means 16.7ms; 24ms is a missed cadence |
| worst frame | 60ms | one frame that long reads as a hitch |
| longest main-thread task | 50ms | a long task freezes every animation on the page |
| animations observed | at least one, of the recipe the case claims | a case that measured nothing is a gap, not a pass |

Budgets are `luna/web/perf/motion/budgets.json`. Layout and style counts are
recorded for diagnosis but not enforced: a recipe may lay out a small surface
and still hold 60fps. The runner also reports **start delay** (interaction to
the animation's first frame) and **pacing** (frames once the animation has
started), so a slow commit and a stuttering animation are never confused.

## How it measures

- Frame intervals: `requestAnimationFrame` timestamps for the sampled window.
- What animated: `transitionrun` / `animationstart` events (cheap, and they
  name the property), plus `document.getAnimations()` polled every 6th frame
  for Web Animations. The probe never reads a target's box per frame: that
  forced a layout and once made its own frame cost 60ms.
- Blocking work: a `longtask` PerformanceObserver.
- Layout/style cost: `Performance.getMetrics` deltas across the window.

Each result row carries the frame p50/p95/max, missed frames, pacing, start
delay, the longest task, layout and style counts, and every animation seen with
its recipe, properties and target. Results:
`luna/perf/results/web-motion-<run>.json`.

**Machine speed is part of the result.** Each run also times one fixed integer
loop in the page before the first case and after the last (`machine.before` /
`machine.after`). A desktop that is busy turns the same 30 ms task into 100 ms,
so a run under heavy load says so instead of being compared with a quiet one.
The number is only a comparison: figures from runs whose readings differ
several-fold are not comparable, and a run whose reading moves a lot between
`before` and `after` drifted while it ran.

## Screen or main thread: two different questions

The rAF sampler runs on the main thread. When a long task owns that thread its
callbacks stop, so the sampler records a dropped frame whether or not the
screen changed. To check whether that matters, the pass can trace the browser's
own frame-display events instead (`LUNA_MOTION_SCREEN=1`, `perf/motion/screen.js`).
A `performance.mark` just before the trigger puts the click on the trace clock,
which gives two numbers that the rAF series cannot separate:

- **wait** — click to the first changed frame. This is the lag a person sees.
- **pacing** — gaps between displayed frames after that. This is the animation.

On this host, with a compositor-only animation running:

| Measurement | Result |
|---|---|
| 809 ms deliberate main-thread block | **48 frames displayed**, median gap 16.7 ms, max 17.4 ms |
| rAF callbacks in the same block | **0** |

So a blocked main thread does not stop the screen. The same split on real
cases, measured while the host was loaded (wait and gaps in ms):

| Case | wait | screen p95 | missed screen frames | main-thread task |
|---|---|---|---|---|
| `photos18/selection-enter` | 132.6 | 23.7 | **0** | 56 |
| `forms-builder/open-builder` | 72.6 | 17.6 | 2 | 103 |
| `forms-builder/tab-indicator` | 107.6 | 26.4 | 3 | 55 |
| `file-ops/lift-above-selection` | 129.9 | 175.2 | 2 | 54 |
| `search/results-refine` | 62.2 | 451.1 | 4 | 79 |

`selection-enter` never drops a displayed frame: its whole failure is the
132 ms wait before the action bar starts. `results-refine` and the timeline
redraw are different — the screen itself stops changing for 175–450 ms, which
is a real freeze. The harness currently fails all five on the same rule, and
that rule is the main thread's, not the screen's.

## Environment

An 8-core Intel i7-1185G7 with the host's Intel Iris Xe GPU (Chromium 156
through ANGLE), 1280×800, against the fake lunad in the page. The GPU matters:
headless Chromium otherwise falls back to SwiftShader, where a masked moving
layer costs several times what it does on any real device. Both rasters are
available (`LUNA_MOTION_SOFTWARE=1`), and a failure that only shows up in
software is reported as a rasterizer limit, not as a defect.

## Tiers

- **Dev server** (`npm run dev`): StrictMode and unminified React, used for
  iteration. Pessimistic and noisy; groups quote it as a second tier.
- **Production bundle with the fake** (`npm run perf:motion:build` +
  `perf:motion:serve`): the numbers of record. `vite build` always resolves
  `import.meta.env.DEV` to false, which strips the dev-only fake; the perf
  config re-enables it for this build only. It also aliases `agentation`, the
  dev toolbar, to nothing: its route timers measured 88–164 ms per navigation
  and landed inside the page-enter frames. It is never used by `npm run build`
  or a release.
- **CPU throttle** 1× and 4× (CDP).

## Results at 1× (production bundle, GPU)

The reference run, taken on a quiet host **before** the phase-four changes
below: **288 cases across all 32 groups: 265 pass every budget, 15 fail, 8 are
documented skips, 0 errors.**

Every group is fully green except the five below, which carry the 15 failures.

| Group | Cases | Pass | Fail | Skip |
|---|---|---|---|---|
| 03 menus/tooltips | 12 | 12 | 0 | 0 |
| 07 navbar/rail | 9 | 9 | 0 | 0 |
| 08 folding panels | 18 | 18 | 0 | 0 |
| 09 typing/FLIP | 7 | 7 | 0 | 0 |
| 16 photos timeline | 10 | 10 | 0 | 0 |
| 23 settings shell | 8 | 8 | 0 | 0 |
| 24 settings cards | 6 | 6 | 0 | 0 |
| 25 setup | 10 | 10 | 0 | 0 |
| 29 mailbak | 6 | 6 | 0 | 0 |
| 32 theme | 3 | 3 | 0 | 0 |
| controls | 6 | 6 | 0 | 0 |
| dashboard | 10 | 9 | 0 | 1 |
| dialogs | 6 | 6 | 0 | 0 |
| drives | 9 | 9 | 0 | 0 |
| maps | 8 | 8 | 0 | 0 |
| progress | 3 | 3 | 0 | 0 |
| share/auth | 7 | 7 | 0 | 0 |
| smoke | 3 | 3 | 0 | 0 |
| spinners | 6 | 6 | 0 | 0 |
| sqlite | 8 | 8 | 0 | 0 |
| toasts | 7 | 7 | 0 | 0 |
| 18 photos selection | 13 | 12 | 1 | 0 |
| 27 recovery | 9 | 8 | 1 | 0 |
| file browser | 10 | 9 | 0 | 1 |
| file ops | 8 | 7 | 1 | 0 |
| files shell | 16 | 15 | 1 | 0 |
| forms | 18 | 13 | 4 | 1 |
| search | 11 | 10 | 1 | 0 |
| ui primitives | 7 | 6 | 1 | 0 |
| viewer | 12 | 10 | 1 | 1 |
| viewers | 6 | 3 | 1 | 2 |
| canvas | 7 | 2 | 3 | 2 |

### The 15 failures, by cause

Every failure is an interaction whose first commit exceeds the 50 ms task
budget, or one or two 33 ms frames. None is a recipe animating a property it
should not: the pacing p95 is 16.8 ms in all five canvas/editor cases and in
most of the rest.

| Case | Longest task | Cause |
|---|---|---|
| `ui/smooth-resize-mount` | 81ms | the **fake** builds a 5,000-entry listing in-page |
| `files/folder-open-big` | 66ms | same fake listing |
| `canvas/diagram-open` | 2175ms | draw.io's `app.min.js` on Luna's main thread (same-origin iframe) |
| `canvas/mermaid-render` | 329ms | Mermaid's 40-node layout (one-shot, behind the spinner) |
| `canvas/whiteboard-open` | 110ms | Excalidraw's first commit (third-party) |
| `viewers/epub-open` | 169ms | foliate's pagination (159ms of layout) |
| `viewer/switch-file` | 95ms | CodeMirror building the next document |
| `forms-builder/open-builder` | 89ms | the editor's own mount: `SlidePages`, the Yjs document, the first cards |
| `forms-builder/add-question` | 66ms | one card's mount plus renumbering |
| `forms-builder/tab-indicator` | 65ms | the Responses tab's first paint (table now 15 rows, summaries one frame later) |
| `forms-builder/response-summaries` | 0ms | two 33 ms frames as the summary cards paint |
| `search/results-refine` | 57ms | mounting the first rows of a replaced 100-row answer |
| `photos18/selection-enter` | 65ms | the action bar's mount |
| `file-ops/lift-above-selection` | 62ms | the photos timeline redraws its thumbs on a shift-click |
| `27/phrase-replace-question` | 66ms | the signing path; the 84ms key derivation is prewarmed out of the click (start delay 18ms) |

## Results at 4× (sample)

The slow-hardware tier was sampled on 26 cases across groups rather than
repeating the whole suite (every commit cost is already visible at 1×): 16/26
pass. The composited recipes hold 60fps at 4× too — toasts (7/7), menus,
toggles, the setup slide, the dialog close — while the failures are the same
commits, four times heavier: checkbox selection 89ms, invalid submit 58ms,
dialog open 65ms, share sheet 71ms, form expand 59ms, the animated-height glide
101ms, page-enter 52ms.

## Coverage

`node perf/motion/coverage.mjs`:

```
recipes   50/50
js        22/22
cases     288
unreachable recipes (documented):
  m-rise: dashboard greeting: auth gates the page, so the username is never late
```

`perf/motion/properties.mjs` classifies the recipes straight from `motion.css`:
**13 of 50 animate a layout property** (`m-clamp`, `m-clamp-fade`,
`m-collapse-x`, `m-dot`, `m-expand`, `m-expand-margin`, `m-flex-resize`,
`m-position-y`, `m-progress-fill`, `m-resize-x`, `m-resize-y`, `m-slide`,
`m-toast-row`), one paints (`m-toast-ring`), and 36 are compositor-only. The
layout ones are the ones a busy main thread can visibly stutter; each is
measured in its group's report, and where the cost was too high the motion was
moved off layout (see the fix table).

`node perf/motion/idle.mjs`: 12 representative scenarios, 60fps idle after
settling, **0 infinite animations left running**.

## Defects found and fixed

Every row was measured before and after with the harness, on the production
bundle unless the row says otherwise. The per-group reports carry the full
tables, profiles and per-run numbers.

| # | Defect | Where | Before | After |
|---|---|---|---|---|
| 1 | A full-viewport `backdrop-filter` on the dialog, search and menu scrims | `ModalCard.jsx`, `FileSearch.jsx`, `Navbar.jsx` | dialog open: 4 missed frames, worst 166ms | 0 missed, worst 16.8ms |
| 2 | The dialog rebuilt its function child and footer on the first frame of its exit | `ModalCard.jsx` | whole subtree rebuilt on close | body/footer render once |
| 3 | A height glide painted 87% of the way in when its content commit was slow | `useAnimatedHeight.jsx` | first frame at 594px of a 324→635px glide | first frame at 324px |
| 4 | A menu measured itself before its portal existed | `Dropdown.jsx` | 2 frames on the wrong side, then a jump | first frame in place |
| 5 | Action tooltips never opened on hover (wake flag consumed on mount) | `Tooltip.jsx` | no popup | opens after the delay |
| 6 | A toast mounted with three commits; every stack change re-rendered every toast | `Toaster.jsx` | stack change: 2 missed, p95 33.3 | 0 missed, p95 16.8 |
| 7 | The mobile-menu scrim dropped to opacity 0 for one frame on close | `Navbar.jsx` | page flashed through | dim holds, then fades |
| 8 | Every FLIP reorder laid the list out once per row | `useFlip.js` | 16 layouts, 5.8ms per reorder | 6 layouts, 3.3ms |
| 9 | The validation shake wrote `transform`, fighting Motion's projection | `shake.js` | two animations on one property | shake on `translate` |
| 10 | The 1.5s theme fade restyled every element every frame | `ThemeContext.jsx`, `motion.css` | 1.24–1.35s of RecalcStyle, 32–39 missed frames | one 250ms veil: 143–297ms, 1–10 missed |
| 11 | The listing animated its Card height toward the 235,658px virtual spacer | `FileBrowser.jsx` | 235k-pixel height animation | static card with its own clip |
| 12 | A sort change rendered the whole browser twice | `FileBrowser.jsx` | one 150ms frame | `startTransition`, clean |
| 13 | The browser re-rendered behind every viewer/sheet (props rebuilt each render) | `DriveFileExplorer.jsx` | 15.6ms per viewer open | zero browser renders |
| 14 | Rows had no press feedback | `FileRow.jsx` | none | `m-press-row`, 0 missed |
| 15 | Closed Protect/Properties sheets rebuilt their bodies on every folder change | `ProtectSheet.jsx`, `PropertiesSheet.jsx` | 16.2ms per open | 0 |
| 16 | The file header re-measured itself on every path change | `FilePage` header content | HeaderCard 23.1 + 3.7ms | 6.2ms |
| 17 | Every search answer rebuilt every result row | `FileSearch.jsx` | 100-row replacement: 913ms task | 104ms |
| 18 | A URL-opened preview re-entered after closing; the fullscreen layer re-ran per file; closing rebuilt the list under the fade | `FileViewer.jsx`, `FullscreenEditorFrame.jsx` | extra entrance; 216ms layer re-run; 9 missed on close | none; no layer re-run; 0 missed |
| 19 | The file-ops dock wrote a CSS variable on `:root` for every frame of a row height | `FileOpsDock.jsx` | 243/151/235ms style recalc | 31/70/91ms |
| 20 | Photos painted 36 day sections in one commit | `PhotosPage.jsx` | 46 layouts | 24 layouts, slices after paint |
| 21 | The filter sheet mounted Leaflet during its entrance | `PhotosFilterSheet.jsx` | 54–108ms task inside the animation | map mounts 250ms later |
| 22 | The lightbox rebuilt its closed details on every arrow key and built Leaflet on every open | `PhotoLightbox.jsx`, `PhotoInfoPanel.jsx` | 9 missed / 91ms task per arrow | 1 missed / 0 task |
| 23 | An invalid submit re-rendered every question and re-projected the column | `FormResponder.jsx` | 44–90 DOM mutations, 147ms script | 13 mutations, 81ms |
| 24 | Dragging a form question rebuilt every card and reflowed every card | `FormBuilder.jsx` | 154ms reflow, 19% of the gesture in `jsxDEV` | 3ms, 9.2% |
| 25 | Flipping an Appearance setting rebuilt the whole category | `AppearanceCategory.jsx` | 105–118ms task, `jsxDEV` 68.8ms | 0–72ms, `jsxDEV` 2.2ms |
| 26 | Dragging a palette colour restyled the whole document every frame | `AppearanceCategory.jsx` | 700ms of style recalc, 37 layouts | 9–21ms, 1 layout |
| 27 | The phone settings rail unmounted in the same tap that changed category, so its indicator never painted | `SettingsPage.jsx` | indicator never ran | rail stays mounted, indicator animates |
| 28 | The dashboard health menu ran off the bottom of short screens | `SystemHealthPill.jsx` | menu unreachable at 390×560 | flips above, capped |
| 29 | Leaflet rewrote every tile's opacity for 200ms per zoom | `PlacesMap.jsx`, `GeozoneMap.jsx` | 190ms task and 54–82ms style per zoom pair | fade off |
| 30 | The share sheet mounted 30 people + 8 links in one commit | `ShareSheet.jsx` | 50–65ms tasks, missed frames | 5 rows then 2 per painted frame: no long task |
| 31 | The Shared table rebuilt every cell on each filter keystroke | `SharedPage.jsx` | 590ms script, 51–81ms tasks | 338ms, none over 50ms |
| 32 | Every keystroke rebuilt all 24 recovery word boxes | `PhraseWordsInput.jsx` | 51ms task, 1 missed | 0ms, 0 missed |
| 33 | `m-spin` on a raw `<svg>` restyled the page every frame | `FormatDriveFlow`, `SyncPill`, `MicrosoftCode`, `CheckStatusIcon`, `PhotosToolbar` | 168 style recalcs per 3s window (60/s in a micro-benchmark) | rotate a wrapper: 19, 0/s |
| 34 | The drive health section built and laid out folded readings on every arrival | `DriveHealthDetails.jsx` | 183ms task, 75ms layout | 52ms, 1.8ms |
| 35 | The mail reading pane animated a 1000px card's height | `ReadingPane.jsx` | layout every frame for 250ms | `noHeightAnim` |
| 36 | The phone mail list faded in twice on Back | `MailView.jsx` | double entrance | one entrance |
| 37 | The markdown table wrote its own transitions and animated hover | `markdownTables.css`, `MarkdownTableEditor.jsx` | 5 animations, cell repaint | instant colour, one `m-fade` |
| 38 | The 3D model viewer kept a 60fps WebGL loop on a still model | `office/*` | 288ms of task per 3s idle | renders on demand: 103ms |
| 39 | The photos search field jumped 132px in one frame | `PhotosToolbar.jsx` | 749→617 in one frame | 300ms `m-flex-resize` glide |
| 40 | The selection bar rewrote the page clearance on width-only changes | `SelectionActionBar.jsx` | 2 root writes per selection | 0 |
| 41 | The SQLite grid and result table rebuilt on every editor state change; its sidebar width glide relaid 60 rows per frame | `SqliteGrid.jsx`, `QueryResultTable.jsx`, `SqliteEditor.jsx` | 305–539ms tasks; 91–122ms layout | 69–231ms; 11–13ms |
| 42 | The setup preflight built 18 folded rows inside the slide commit, and a sub-step swap stacked a second axis-x | `PreflightStep.jsx`, `SetupPage.jsx` | 3–7 missed, 30–39ms layout | 0–1 missed, 20ms |
| 43 | `m-slow-fade` transitioned `transform` while the class it pairs with uses `translate`, so the 404 moon line's rise snapped | `motion.css` | opacity only | opacity + translate |
| 44 | The phrase check paid 84ms of ML-DSA key derivation inside the click | `cloudPhrase.js`, `RecoveryPhraseCheck.jsx` | 92ms task, 2 missed | 0ms task, 17ms delay |
| 45 | Entering photo select mode rebuilt every thumbnail's image subtree | `PhotoThumb.jsx` | 95ms task | 72ms |
| 46 | The form builder's lazy chunk loaded inside the click | `FileBrowser.jsx`, `editorWarm.js` | 176ms task | 99ms |
| 47 | A replaced 100-row search answer committed every row at once | `FileSearch.jsx` | 84ms task | 59ms |
| 48 | 109 cases measured Playwright's accessibility engine inside their window (40–95ms per `getByRole`) | `perf/motion/cases/*` | attributed to Luna | direct selectors: two cases went 56ms → 0 |

## Limits

- **The 19 start-delay failures above.** Each is a content mount or a
  third-party library; every one has a profile and an option list in its group
  report. Fixing them is virtualisation / deferral work, not motion work.
- **Third-party mounts** are the largest single cost in the app: draw.io
  2.2s, Mermaid 328ms, Excalidraw 113ms, foliate 172ms, CodeMirror 93ms. All
  run on the main thread; none is a Luna recipe.
- **Software rasterization.** The dot-matrix loader's wave is a masked moving
  layer; it holds 60fps on the GPU and not in SwiftShader (20fps; with the mask
  static: 60fps). It is the one animation that does not meet the budget without
  a GPU.
- **Unreachable recipes.** `m-rise` is on the dashboard greeting's username,
  which is always present because auth gates the page. `m-caret` is used by
  `Typewriter`, which nothing mounts. Both animate the same composited
  properties as recipes that are proven. The lightbox zoom (pinch, wheel and
  double-click) is a direct pane transform plus a spring settle, like the
  carousel pan; no case drives a pinch yet.
- **Skipped surfaces**: office editors (need a real lunad with the EuroOffice
  pack), image previews (the fake serves no bytes), the whiteboard's remote
  cursor (needs a second participant), the builder's agree question (no fake
  form has one), the file listing's skeleton (it has none).
- **The fake is part of the measurement.** A 5,000-file folder request builds
  its listing in the page (133–145ms of the measured task); the fake's world
  persistence was disabled for the pass because it wrote megabytes into the
  window.
- **Unit tests were not run**, by the repository's rule that a run happens only
  when the user asks for verification. The static gates
  (`./ci check -r`: format, lint, typecheck, colour and motion scans, PQ
  guardrails) pass: 8/8.

## Reproduce

```sh
cd luna/web
npm run perf:motion:build && npm run perf:motion:serve &
LUNA_MOTION_BASE_URL=http://127.0.0.1:5201 npm run perf:motion
node perf/motion/coverage.mjs
node perf/motion/idle.mjs --base http://127.0.0.1:5201
```

Run one at a time: frame pacing is only comparable when nothing else draws.

## Phase two: the start-delay fixes

The first pass proved the recipes and named the interactions that still start
late. The second round attacked those, and found that some of them were the
harness measuring Playwright rather than Luna.

**The harness was measuring itself.** 109 `.trigger()` functions used
`getByRole`/`getByLabel` inside the measured window, and Playwright computes an
accessible name by walking the page in-page: 40–95ms on a real page, all of it
attributed to the app. The cases that were failing on it now use a direct
CSS/text locator (`input[aria-label=…]`, `[role="radio"]:has-text(…)`,
`li[data-file-path=…] a`), and the trigger cost disappears from the window.

| Defect | Where | Before | After |
|---|---|---|---|
| Phrase check paid 84ms of ML-DSA key derivation inside the click | `cloudPhrase.js`, `RecoveryPhraseCheck.jsx` | 92ms task, 2 missed | 0ms task, 17ms start delay: **pass** |
| The quick and full search answers commit every row at once | `FileSearch.jsx` | 84ms task | 57ms (first slice of rows, still 7ms over) |
| The form builder's chunk loaded inside the click | `FileBrowser.jsx`, `editorWarm.js` | 176ms task | 99–119ms; the residue is Motion's `measureScroll` for the Reorder projection (74ms), inherent to the drag implementation |
| Entering photo select mode rebuilt every thumbnail's image subtree | `PhotoThumb.jsx` | 95ms task | 72ms |
| The responses toolbar's trigger ran the accessibility engine in the window | `20-forms-builder.js` | 88ms task | **pass** (0ms) |
| Selecting/filtering responses did the same | `20-forms-builder.js` | 56ms / 0ms | **pass** (0ms) |

The remaining start-delay costs are now precisely named: eight are the app
mounting content (form builder, responses tab, 100-row search, the photos
action bar, the timeline redraw, the phrase signing path), two are the fake
lunad's own listing, and five are third-party libraries (draw.io, Mermaid,
Excalidraw, CodeMirror, foliate).

## Phase three: structural changes

The pacing approaches had reached their limit; these change how the work is
done rather than when.

- **Photo select mode moved out of the cells' props.** `selectMode` lives in
  `photos/selectModeStore.js` and the thumbnails read it inside their event
  handlers, so entering select mode no longer re-renders a page of cells. What
  remains in the 72–77 ms entry is the action bar's buttons: each newly mounted
  `Button` probes its own width through `useSmoothResize`, which was 21 ms of
  forced layout in the profile.
- **Responses table paginates its paint, and the tab is split.** Fifteen
  answer rows mount with the tab, "Show 15 more" reveals the rest, and the
  per-question summary cards mount one painted frame later. Opening the
  Responses tab went from 117 ms to two smaller commits (about 50 ms and
  30 ms) instead of one. (A timer-based slicing of the same table was tried and
  measured worse — the table's FLIP re-measured on every slice.)
- **The form builder's drag is a pointer gesture now.** Motion's `Reorder`
  mounted drag controls (and a projection node that measured the scroll
  container) on every card: 74 ms of the task that opened the builder.
  `QuestionItem` is a plain animated card, and the list owns a window pointer
  gesture — the card under the finger translates, and the drop position is
  chosen by 30% overlap with the card being passed. Both drag cases pass with
  no long task, and the builder's open went from 130 ms to 100 ms. Removing the
  three remaining `layout` projections (add-button row, settings card, option
  rows) took `measureScroll` from 74 ms to 43 ms; what is left is the editor's
  own mount and SlidePages.
- **The SQL grid's page size was tried at 25 and reverted**: it halved the
  query result's paint but changed how browsing a 60-row table works, and the
  case that opens the table waits for more rows than one page. A 100-row page
  with a smaller result paint is the right next design, not a smaller page.

## Phase four: what the app itself still owned

After third-party libraries were set aside, the remaining failures were all
first commits of the app's own content. Each was profiled before changing it.

- **The photo timeline's day buttons stop pinning their width.** Entering
  select mode mounts one "Select day" button per day on screen; 59 of them
  each ran `useSmoothResize`'s first probe, which was 26 ms of reads and 10 ms
  of layout in one commit. They swap between "Select day" and "Day selected";
  the swap now uses Button's default width spring with an m-fade label
  crossfade. The same probes accounted for the shift-click case in the file
  browser, where the same grid is shown.
- **The Responses tab paints in three steps, not two.** The table's chrome
  (headers and the "Show 15 more" control) paints with the tab, the fifteen
  rows join one painted frame later, and the summary cards one after that.
  The row's "Open" button also stops probing its width (an icon-only button
  cannot change size). Together, the tab's opening commit is no longer the
  table plus the page's style recalculation.
- **Warm-ups wait for a real pause.** `whenIdleAndStill` treated only scrolling
  as activity, so a click on a form row during the folder's settling left the
  CodeMirror warm-up (module evaluation and its theme, about 25 ms in the
  profile) inside the viewer's opening animation. Taps and keystrokes now
  restart the quiet period like a scroll does.
- **Question cards stop re-rendering for a sibling's change.** `QuestionItem`
  is memoized on what the card draws, like `QuestionCard` already was, so
  adding a question no longer re-renders every card's animated wrapper. The
  remaining cost of `add-question` is the new card's own mount.

### These changes could not be validated on this host

The phase-four pass ran while the desktop was busy (load average 4-13 on
8 cores; Steam, two browser windows and the editor itself). Every part read
33-38 ms on the fixed loop. That is the only calibration on record — the
reference run predates it — so the slowdown is inferred from the untouched
cases below, not from a ratio.

The split suite (three parts, merged with `perf/motion/combine.mjs`) covered
all 288 cases: **212 pass, 66 fail, 8 skip, 2 error**. That number is not a
regression of these changes, and the run itself shows why: **53 cases that
this round did not touch** failed, and twelve of them were clean at 0 ms in
the reference run — `08/slide-pages-forward` (86 ms), `08/slide-pages-back`,
`08/expand-needs-you`, `09/flip-shared-widen` (52 ms), `09/rolling-select-fast`,
`spinners/comet-density` (135 ms), `toasts/stack-exit`, `photos18/toolbar-fold-out`
(130 ms), `photos/timeline-collapse-day`, `viewer/open-text-list` (117 ms),
`lightbox/video` (91 ms) and `maps/places-open` (58 ms). A pair of runs of the
photos cases with and without the day-button change moved the numbers by more
than the control case moved between the two runs, so no before/after is quoted
from it.

What the pass does establish is coverage: every one of the 288 cases ran on
the current build and produced a result with its animation recipe. The count
of cases meeting every budget has to be re-measured on a quiet host; the
candidates are the fifteen from the reference run, all of which still fail
here, plus whatever the load added.

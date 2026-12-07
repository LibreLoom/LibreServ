# Group 20: forms builder and responses

`luna/web/src/components/files/forms/`:

- `FormBuilder.jsx` — the `.lunaform` editor. Motion's `Reorder` list (drag
  controls, layout projection, add/remove of a card), the type menu's plus, the
  inline settings panels, autosave.
- `FormResponses.jsx` — the Responses tab: per-question summaries, the toolbar,
  the server-paged table, row selection, filtered search.
- `ResponseSummaries.jsx` — the rating/number/matrix/ranking summary bodies.
- `ResponsesToolbar.jsx` — search, filters, date range, selection bar.
- `FormResponseBadge.jsx` — the "N responses" pill on a file row.

Recipes: `js:form-reorder`, `js:form-responses`, `m-indicator`, `m-late`,
`m-late-down`, `m-press`. `m-fade` is in this group's recipe list but no file
here uses it (the toolbar's clear button and the badge wear `m-late`), so it is
not claimed.

There is no tab indicator in `ResponsesToolbar` — the only tab pill is the
Questions/Responses `SegmentedControl` in `FormBuilder`'s header, which is what
`forms-builder/tab-indicator` measures.

## How this was run

```sh
cd luna/web
# primary tier: a minified bundle with the fake still in it, no StrictMode and
# no agentation toolbar (vite.perf.config.js aliases it to a no-op)
npx vite build --config vite.perf.config.js --outDir /tmp/opencode/dist-g20b
npx vite preview --config vite.perf.config.js --outDir /tmp/opencode/dist-g20b --port 5204
LUNA_MOTION_SOFT=1 LUNA_MOTION_BASE_URL=http://127.0.0.1:5204 \
  LUNA_MOTION_REPEAT=3 LUNA_MOTION_CASES=forms-builder/ npm run perf:motion

# dev server tier (StrictMode, unminified, agentation's feedback toolbar)
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=forms-builder/ npm run perf:motion
```

- **Tier: production-style bundle (`/tmp/opencode/dist-g20b`, port 5204),
  raster GPU (ANGLE), CPU 1x**, viewport 1280x800. `LUNA_MOTION_SOFTWARE` was
  not set. The bundle is built from the post-fix tree (`vite.perf.config.js`
  keeps `import.meta.env.DEV` true only for the fake; agentation is aliased to
  `perf/motion/noop-agentation.jsx`, so the dev toolbar is absent).
- The table below is run `web-motion-2026-12-07T06-46-27-972Z` (load average
  13-14) except the two drag rows: those are
  `web-motion-2026-12-07T07-09-36-762Z` (same bundle, REPEAT=3, load 14) after
  the pass gained `allowNoAnimation`. A second full run, `...T07-01-47-205Z`,
  repeated every case at load 17 and was 30-100% slower on the content commits;
  it is cited where it changes a conclusion. Each row is the worst of three
  runs.
- The dev-server tier could not be run end to end with the final code: two full
  attempts died with `Execution context was destroyed` when another worker's
  save triggered a Vite reload mid-case. The dev numbers quoted under each fix
  are from complete earlier runs (run ids in the text) and are labelled with
  the code state they measured.
- The previous bundle snapshot on 5202 (and the first post-fix build on 5203,
  which predates only the last `FormResponses` change) are **earlier code**; the
  numbers they contribute are labelled with the code state that produced them.
- The fake scenario form has two questions and no answers. Every case seeds the
  world through `window.__lunaFake` (the same control group 04 uses for latency)
  with a **14-question, 60-answer form** and reloads, so the builder holds the
  long list the pass is meant to stress. Two of the 14 cards are sections; the
  second is where the "drag out of its group" case works.

## Harness table (bundle, 3 runs, worst-of-3, load ~14)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Open a `.form` from the files list (14 cards mount) | `forms-builder/open-builder` | 16.7 | 33.3 | 300.0 | 4 | 285ms | 36 / 53.4ms | 76 / 82.6ms | fail |
| Drag a question to reorder | `forms-builder/question-drag` | 16.7 | 33.4 | 66.7 | 4 | 67ms | 5 / 5.7ms | 113 / 34.6ms | fail\* |
| Drag a question out of its section | `forms-builder/question-drag-out` | 16.7 | 16.8 | 33.4 | 1 | 0ms | 5 / 3.3ms | 128 / 38.0ms | fail\* |
| Move a question with the arrow button | `forms-builder/move-question` | 16.7 | 16.8 | 66.6 | 2 | 68ms | 7 / 6.3ms | 35 / 10.4ms | fail |
| Add a question (card + panels arrive) | `forms-builder/add-question` | 16.7 | 16.8 | 133.3 | 1 | 124ms | 12 / 9.6ms | 45 / 23.3ms | fail |
| Remove an unanswered question | `forms-builder/remove-question` | 16.7 | 33.3 | 66.6 | 4 | 68ms | 7 / 7.6ms | 49 / 19.2ms | fail |
| Tab pill slides to Responses | `forms-builder/tab-indicator` | 16.7 | 249.9 | 249.9 | 5 | 199ms | 5 / 63.7ms | 21 / 84.8ms | fail |
| Responses page + summary cards arrive | `forms-builder/response-summaries` | 16.7 | 16.8 | 183.3 | 3 | 136ms | 7 / 57.2ms | 55 / 97.4ms | fail |
| Select all 60 rows | `forms-builder/select-responses` | 16.7 | 16.8 | 66.7 | 2 | 51ms | 4 / 11.1ms | 14 / 28.4ms | fail |
| Add a filter and apply it | `forms-builder/filter-responses` | 16.7 | 16.8 | 49.9 | 2 | 50ms | 21 / 26.4ms | 24 / 25.6ms | fail |
| Response badge arrives in a listing | `forms-builder/response-badge` | 16.7 | 16.8 | 50.0 | 1 | 54ms | 14 / 4.9ms | 49 / 11.0ms | fail |

## Before and after at a glance

| Fix | Where measured | Before | After |
|---|---|---|---|
| Card memo (drag swap) | dev, CPU profile of the gesture | `jsxDEV` 19.0% of samples | 9.2% |
| Card memo (drag swap) | dev, harness worst max | 1516.6ms | 550.1ms |
| `contain: layout paint` | dev, interleaved A/B layout | 154ms | 3ms |
| `scaleX` bars | browser micro-benchmark, 60 bars | 22-23 layouts / 23-34ms | 2 layouts / 2-4ms |
| `scaleX` bars | bundle, responses mount layout count | 24 | 7 |
| Summary card memo | bundle, `filter-responses` task | 272ms | 50ms |
| No `m-late` inside a draggable card | dev, `transitionrun` on a swap | opacity+translate restart | none |

\* Both drags declare `allowNoAnimation: true`: Motion writes the drag
transform and the layout projection from JS, so `document.getAnimations()` is
legitimately empty for the whole gesture. The runner records the rows as
`js_driven: true` and still enforces frame pacing and long tasks (the old "no
animation ran" failure is gone). `question-drag` had 1 of 3 runs clean at
16.8ms (the other two 33.3 and 66.7ms with a 67ms task); `question-drag-out`
held 33.4ms with no long task in all three and passed two of three. In the
earlier whole-suite run (`...T06-46Z`) both held 16.8ms in two runs of three,
the third starved (333.3ms and 83.4ms).

Per-run maxima / missed frames (`a`, `b`, `c` = the three runs). All rows are
from `...T06-46Z` except the two drags, which were re-run with the flag at
`...T07-09Z`:

- open-builder: 300/4, 166.7/1, 200/2
- question-drag (07:09): 66.7/4, **16.8/0**, 33.3/2; the 06:46 run was 333.3/9, 16.8/0, 16.8/0
- question-drag-out (07:09): 33.3/1, 33.4/1, 33.4/2; the 06:46 run was 16.8/0, 33.3/2, 33.4/3
- move-question: 66.6/2, 66.6/3, 33.4/2
- add-question: 100/1, 133.3/1, 100/2
- remove-question: 66.6/4, 49.9/1, 50.1/1 (two of three runs pass)
- tab-indicator: 249.9/5, 183.3/2, 216.6/4
- response-summaries: 116.6/2, 183.3/3, 166.7/2
- select-responses: 66.7/2, 66.6/1, 66.7/1
- filter-responses: 33.4/2, 33.3/2, 49.9/2
- response-badge: 16.8/0, 50/1, 33.3/1

## The machine

Load average was 13-14 for the table and 17 for the repeat run. Under that
load, one drag run of three stalled for 333ms while the other two held
16.8ms; `question-drag-out` held 16.8-33.4ms in every run. The drag re-run with
the flag (load 14) kept the same shape: 16.8-66.7ms with one 67ms task. The
engine of the remaining failures is a **single content commit** (a card mount,
a table mount, a summary mount), not the recipes: `layout` is 2-15ms on the
drag/add/remove cases and 50-83ms only where a whole page mounts. The same
cases one load-unit lower (06:46 vs 07:01) differ by up to 2x on those
commits, so the loaded column is an upper bound.

Four cases are within one frame of the line and only fail the worst-of-three
aggregation: `filter-responses` (2 missed, max 33-50ms, task 50ms in all three
runs), `response-badge` (1-2 missed, max 16.8-50ms; one run passes),
`remove-question` (two of three runs pass) and `select-responses` (1-2 missed,
51-60ms task). `move-question` (2-3 missed, 62-68ms task) is one frame behind
them.

## What the cases exercise

| Case | Scenario / start | Interaction | Window |
|---|---|---|---|
| `open-builder` | `files/overview` at `/files/d1`, a seeded `.lunaform` at the drive root | click the row; the viewer frame, the loading screen and 14 cards mount | 1400ms |
| `question-drag` | `files/edit-form` at `/files/d1?path=Viewers`, seeded form | mouse down on the grip of card 8, 16 moves x 380px down, up; asserts the order changed | 1100ms |
| `question-drag-out` | same | 16 moves x 360px up, across the "The weekend" section card; asserts the order changed | 1100ms |
| `move-question` | same | press "Move this question down" (real pointer down/up, so `:active` runs) | 800ms |
| `add-question` | same, scrolled to the end | pick "Short answer" in the type menu opened in setup | 900ms |
| `remove-question` | same, at the unanswered card | click "Remove this question" (no answers, so no confirm dialog) | 800ms |
| `tab-indicator` | same, on the Responses tab once, then back | click the Responses tab (query warm) | 600ms |
| `response-summaries` | same, fake latency 600ms | click the Responses tab (first visit: spinner, then the page) | 2000ms |
| `select-responses` | same, Responses open | "Select all answers on this page" (60 ticks + selection bar) | 900ms |
| `filter-responses` | same, Responses open | Add filter, pick the meal question, type "Roast", wait for the debounce and the filtered table | 1900ms |
| `response-badge` | `files/overview` at `/files/d1`, a seeded `Viewers/` folder with 40 answers | open the folder; rows paint, the count answers later, the pill fades in | 1200ms |

## Defects and fixes

### Fixed: every one of the fourteen cards was rebuilt on every drag swap

`onReorder` sets `dragOrder`, which re-derives `orderedIds` and `numbering`, so
every card was re-rendered on each swap; `QuestionCard` also received
`count={questions.length}` and `inputTotal` — both change when a question is
added or removed, which rebuilt every card for an edit that touched one.

- `QuestionCard` is now `memo` with a data-only comparator (the handlers are
  recreated every render and close over the card's position; the card's
  displayed data is compared instead, including the lists by item identity).
- `inputTotal` moved to `QuestionTotalContext`, read by a small `QuestionNumber`
  chip, and `count` became `isLast`, so adding a question no longer changes a
  prop every card reads.

Before/after, CPU profile of the same drag gesture on the dev server:

| | `jsxDEV` self | `createElement` self | gesture wall time |
|---|---|---|---|
| before | 19.0% | 5.8% | 5,739ms |
| after | 9.2% | 2.9% | 4,337ms |

Dev harness (load 25-26), worst of one run: `forms/question-drag` **max
1516.6ms, 2 missed, layout 6/44.9ms, style 86/282.6ms, script 6,453ms** before
the memo, **max 550.1ms, 4 missed, style 86ms** after it. On the bundle the
re-render was already cheap enough that the drag's frame pacing did not move
(pre-fix 50.0/2 missed; post-fix 16.8-333.3 across the six runs, two clean in
each three); the memo is a dev-tier and scale-with-form-length fix, not a
bundle win on this machine.

### Fixed: a moved card's settings panels faded in again mid-drag

The two panels inside every card (type options, settings) wore `m-late`. Moving
a card in the DOM restarts `@starting-style`, and React *moves* every card whose
position changes when the list reorders — so the card under the finger (and the
ones it swaps with) replayed the opacity 0 -> 1 + 4px fade on each swap. A
`transitionrun` trace on the dragged card showed `opacity` and `translate`
starting mid-gesture with the node's own expando tag intact (same node, moved).

The panels are part of the card's first paint, not late content; the card
already arrives with `CARD_ENTER` (opacity + scale). Removed `m-late` from both
panels. The card's entrance is unchanged (one fade/scale), the reorder no longer
re-fades anything, and the builder's mount no longer fires up to 28 one-shot
panel transitions. `m-late` is still proven on the filter row and the badge.

### Fixed: a reorder re-laid-out the insides of all fourteen cards

With 14 WYSIWYG cards the page is ~12,000px tall, and moving one card made
Chrome re-layout every card's contents. Each card is now
`contain: layout paint`, so a move costs the list's block flow instead.

Interleaved A/B on the dev server (same drag, alternating in one session):

| round | layout count / time, plain | layout count / time, contained |
|---|---|---|
| 1 | 7 / 154ms | 4 / 3ms |
| 2 | 5 / 33ms | 4 / 2ms |
| 3 | 4 / 4ms | 4 / 3ms |

Harness, bundle: `question-drag` layout **4.2ms** (pre-fix code, 5202) vs
**3.7-4.8ms** in two of the three post-fix runs (14.9ms in the loaded one) —
the win is the worst case above (154ms -> 3ms), which a loaded machine hits.

### Fixed: the summary bars animated `width`

Both bar renderers (`BarRows` in `FormResponses.jsx`, `RatingSummary` in
`ResponseSummaries.jsx`) grew with `animate={{ width: "42%" }}`, a layout
property, in a 300ms Motion tween — 45 bars at once on the seeded form.

They now animate `scaleX` from 0 on an `origin-left`, full-width bar. Same
300ms and easing, composited instead of laid out. Controlled micro-benchmark in
the same browser (60 bars, 300ms, `LayoutCount`/`LayoutDuration` from CDP):

| | layouts | layout time |
|---|---|---|
| `width` | 22, 22, 23 | 23, 34, 31ms |
| `scaleX` | 2, 2, 2 | 2, 3, 4ms |

Harness, bundle: the responses-page mount's layout count fell from **24** (5202,
width bars) to **7** (5204, scaleX), and the tab switch's from **18** to **5**.
The animated property no longer appears in Chrome's layout list at all.

### Fixed: the Responses page rebuilt all twelve summary cards on every keystroke and tick

`FormResponses` rendered the summary cards inline, so typing in the search box,
editing a filter, or ticking a row rebuilt 12 cards (~700 elements) before the
table even re-rendered. `ResponsesTable` was also memoized but received a fresh
`toggleSelected` function each render, which defeated the memo.

The cards are now a memoized `ResponseSummaryCards` (props: questions, summary,
the summary map, loading) and `toggleSelected` is a `useCallback`. Bundle,
`filter-responses`: longest task **272ms, layout 15/81.8ms** (5203, before) ->
**50ms, layout 21/26.4ms** (5204, after). `select-responses` moved from
87ms (5202) to 51-92ms in the quiet runs (190ms in the loaded repeat).

## Findings, not fixed

### The cold Responses page does not run its `m-late` entrance

On the first visit the tab shows the spinner, then the page replaces it already
at opacity 1: a probe (bundle, latency 700ms) recorded **no `transitionrun` for
the page's `m-late`** and `opacity: 1.00` on the first frame it exists. The same
element on a warm tab switch does animate (`transitionrun` for `translate` and
`opacity`, opacity 0.00 -> 0.47 -> 0.78 -> 1.00 over 150ms), which is what
`forms-builder/tab-indicator` samples. Something in that commit flushes style
before the first paint (consuming `@starting-style`); nothing in the five files
of this group reads layout in an effect (`SlidePages`' `useLayoutEffect` and the
shared `Table` are the nearest candidates). I did not find it in the time
available, so `forms-builder/response-summaries` claims only
`js:form-responses`; the page pops in on a cold open today.

### The remaining failures are single content commits, in my files but large

- **`open-builder`**: 14 cards mount in one commit (bundle: 158-536ms task, 33-36
  layouts; dev: a 858ms start delay and a 248ms task). The builder renders
  every card's full settings (type options, general options, logic, width,
  routing) because it is WYSIWYG. Making this pass means virtualising the list
  or mounting a card's settings when it nears the viewport — a product change,
  not a recipe, so it is left with the numbers. A dev profile of the same kind
  of commit (adding one question) attributes about half of it to React element
  creation and 19% to the dev-only `agentation` feedback toolbar (absent from
  the bundle).
- **`tab-indicator` / `response-summaries`**: the Responses page mounts 12
  summary cards **and** a 60-row, 14-column table in one commit (bundle:
  99-321ms task, 49-64ms layout). Splitting the summaries into a transition
  would still leave the table's ~90ms (`select-responses` re-renders 60 rows in
  51-92ms), so the pass would need table virtualisation or paging below 100
  rows. Not attempted here.
- **`select-responses`**: 60 `AnimatedCheckbox` ticks and the selection bar in
  one commit (51-190ms). The table re-renders every row because `selected` is a
  new `Set`; a per-row subscription would fix it, but that is a `Table`
  (shared/ui) change.
- **`move-question` / `remove-question`**: the commit renumbers every card below
  the moved one (number, page, `earlier` lists), so those cards legitimately
  rebuild (62-256ms). The numbers must change; only virtualisation helps.
- **`filter-responses`**: 50-89ms for the filtered table commit; it is under the
  50ms line in the quiet run (50ms) and above it when the machine is loaded.

### The drag's per-swap reflow

Each swap reorders DOM children, which re-lays-out the container (4-6 layouts,
3-15ms per drag with the containment fix). Motion's own projection is *not* the
cost the brief suspected: a CPU profile of the whole gesture puts
`measure`/`getBoundingClientRect` at 0.5% and `autoScrollIfNeeded` +
`isScrollableElement` at 4.2% of samples; React element creation and the
dev runtime dominate. The drag's own frames are clean in most runs (two of
three at load 13-14); the starved run is the machine, not the projection.

### The drag is JS-driven, and the cases say so

`document.getAnimations()` is empty for the whole drag (Motion writes the drag
transform and the layout projection from JS); only the card's release creates a
paused internal animation. Both drag cases therefore declare
`allowNoAnimation: true`: the runner records them as `js_driven: true` and keeps
enforcing frame pacing and long tasks instead of failing on the animation probe.
`covers: ["js:form-reorder"]` is still the honest claim (it is that file's
animation), and each case asserts after the gesture that the order actually
changed, so a refactor that stops reordering fails loudly rather than passing on
an idle window. `forms-builder/move-question` proves the same projection and
commit through a path the sampler can see (the button's `m-press` scale).

## Files

- `luna/web/perf/motion/cases/20-forms-builder.js` — the eleven cases
  (`forms-builder/` prefix; group 21 owns `forms/`).
- `luna/web/src/components/files/forms/FormBuilder.jsx` — memoized
  `QuestionCard`, `QuestionTotalContext` + `QuestionNumber`, `isLast`,
  `contain: layout paint`, the two panels' `m-late` removed.
- `luna/web/src/components/files/forms/FormResponses.jsx` — memoized
  `ResponseSummaryCards`, `useCallback` toggle, `scaleX` bars.
- `luna/web/src/components/files/forms/ResponseSummaries.jsx` — `scaleX` bars.

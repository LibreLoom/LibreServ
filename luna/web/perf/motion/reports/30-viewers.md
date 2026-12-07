# Group 30: document viewers

Owned files: `luna/web/src/components/files/viewers/*` (`EpubReader.jsx`,
`PdfAudioViewers.jsx`, `bytesLoader.jsx`, `ModelViewer.jsx`, the archive/comic,
font, document-meta and ebook wrappers), `office/*`, `MarkdownTableEditor.jsx`,
`markdownTables.css`. Recipes: `m-progress-scale`, `m-fade`, `m-late`; JS:
`js:epub-page-turn`.

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=viewers/ LUNA_MOTION_REPEAT=3 npm run perf:motion
LUNA_MOTION_SOFT=1 LUNA_MOTION_BASE_URL=http://127.0.0.1:5202 \
  LUNA_MOTION_CASES=viewers/epub LUNA_MOTION_REPEAT=2 npm run perf:motion
```

- Target: the dev server at `http://127.0.0.1:5199` (StrictMode, unminified),
  CPU 1x, unless a row says otherwise. Supporting rows use the reference
  production bundle at `http://127.0.0.1:5202` (built before this group's
  edits).
- **Raster:** host GPU through ANGLE (`--use-gl=angle --use-angle=gl`,
  `--enable-gpu-rasterization`). `LUNA_MOTION_SOFTWARE` was not set, so nothing
  here is SwiftShader; every result file records `"raster": "gpu (ANGLE)"`.
- The machine was shared with other workers for the whole pass (load average
  11-17 on 8 cores). Runs: `g30-a` (before this group's changes), `g30-b`
  (after the trigger fix), `g30-open1`/`g30-open2` (the reader's open, repeats),
  `g30-final` to `g30-final5` (all fixes, repeats), `g30-check` (the finished
  tree, repeats of the three passing cases), `g30-prod` (the reference bundle).
  Result files: `luna/perf/results/web-motion-g30-*.json`.
- Every table row is the worst of the listed runs; the per-run spread is under
  "Per-run spread". Under this load a single 33-50ms frame and a 50-130ms task
  appear at random in cases whose animation does not change between runs (for
  example `markdown-table-reveal` was 3/3 clean in `g30-final3` and picked up a
  131ms task in `g30-final2` and `g30-final4`), so a contended run is named
  rather than hidden.

## What the fake can and cannot serve

Group 14's finding holds: the fake patches `fetch`/XHR and answers
`/api/v1/drives/:id/files/content` with the bytes it makes up. Files whose bytes
are real text (`notes.txt`, `readme.md`, `table.csv`) are fully reachable. The
binary files are not:

- `Viewers/novel.epub` is 4096 zero bytes, so `openEpub` throws and the reader
  shows its damaged-book state. That state is measured (`viewers/epub-damaged`).
- There is **no readable `.epub` in any `files/` scenario**: `book.epub` (the
  demo drive) and `novel.epub` (`viewerSamples`) are both `sample: "bin"` ids in
  `dev/fake/fsmodel.js`, and the content handler turns those into
  `new Uint8Array(Math.min(size, 4096))` (zeros). So the page turn cannot be
  reached from the seed.
- `report.docx` and `sheet.xlsx` need the EuroOffice pack and
  `/api/v1/office/session`, which the fake does not answer.

## How the page turn was reached

The group's only JS animation is foliate-js's 300ms page turn, and it is worth
measuring: the paginator's `animate()` loop writes `container.scrollLeft` every
frame on a container holding a paginated iframe, so it is a per-frame layout +
paint of a live document, not a compositor transform.

`viewers/epub-page-turn` (and the two cases that open a book in `setup`)
therefore build a real EPUB **in the case file** - a stored/deflated zip with a
`container.xml`, an OPF, a 3-chapter NAV and three 40-paragraph chapters, about
3KB - and install a `window.fetch` wrapper in `setup` that answers the one
`/files/content?path=...novel.epub` request with those bytes (after 250ms, so
the loading state is a state and not one frame). Nothing else is patched: the
paginator, the iframe, the sanitizer and the app's own open path all run for
real. Only the book's bytes are a fixture, and the case says so. The free
evidence that it is a real book: the title bar reads "Fixture book / Luna", the
contents drawer lists One/Two/Three, and each Next press moves the reading
progress (3%, 4%, 5%, 7%, ... across eight presses).

## Harness table (dev server, worst of 3, GPU raster)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | verdict |
|---|---|---|---|---|---|---|---|---|---|
| Reader loading overlay fades in (`m-late`), then the book paginates | `viewers/epub-open` | 16.7 | 100.0 | 133.3 | 15 | 124ms | 51 / 79.5ms | 83 / 46.6ms | fail (first pagination) |
| Damaged-book error text fades in (`m-late`) | `viewers/epub-damaged` | 16.7 | 33.4 | 50.1 | 4 | 57ms | 25 / 14.0ms | 46 / 25.6ms | fail (dialog + reader mount) |
| Page turn (300ms rAF scroll) + progress bar (`m-progress-scale`) | `viewers/epub-page-turn` | 16.7 | 16.7 | 16.7 | 0 | 0ms | 1 / 0.5ms | 9 / 1.9ms | **pass** |
| Contents drawer (`m-late`) | `viewers/epub-contents` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 4 / 2.9ms | 15 / 6.9ms | **pass** |
| Markdown table add strips (`m-fade`) | `viewers/markdown-table-reveal` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 1 / 0.5ms | 10 / 3.6ms | **pass** (3/3) |
| Office document | `viewers/office-open` | skip | | | | | | | skip (real lunad + EuroOffice pack) |

Same cases on the reference production bundle (`g30-prod`, worst of 2):

| Case | p50 | p95 | max | missed | longest task | layout | verdict |
|---|---|---|---|---|---|---|---|
| `viewers/epub-open` | 16.7 | 50.0 | 349.9 | 9 | 342ms | 52 / 337.2ms | fail (first pagination) |
| `viewers/epub-damaged` | 16.7 | 16.8 | 83.3 | 5 | 67ms | 25 / 13.9ms | fail (dialog + reader mount) |
| `viewers/epub-page-turn` | 16.7 | 16.7 | 33.4 | 1 | 0ms | 1 / 0.5ms | **pass** (2/2) |
| `viewers/epub-contents` | 16.7 | 16.8 | 16.8 | 0 | 0ms | **pass** (2/2) |

Per-run spread (`max`/`missed` per run, in order):

- `epub-open`, dev: 133.3/15, 50.1/7, 50.0/1. Production: 349.9/9, 266.6/3.
- `epub-damaged`, dev: 50.0/4, 33.4/2, 50.1/3. Production: 66.7/5, 83.3/2.
- `epub-page-turn`: `g30-b` 16.7/0; `g30-final` 16.8/0, 16.8/0, 116.7/1
  (contended); `g30-final5` 83.3/1 (contended, 95ms task); production 33.4/1,
  16.8/0; `g30-check` (the finished tree, repeats of the three passing cases)
  16.8/0, 16.8/0, 16.8/0.
- `epub-contents`: `g30-b` 16.8/0; `g30-final` 16.8/0, 16.8/0, 33.3/1;
  `g30-final5` 33.3/1 (pass); production 16.8/0, 16.8/0; `g30-check` 16.8/0,
  16.8/0, 16.8/0.
- `markdown-table-reveal`: `g30-final3` 16.8/0, 16.8/0, 16.8/0; `g30-check`
  16.8/0, 16.8/0, 16.8/0; `g30-final5` 50/2 with a 50ms task (contended);
  before the fix (`g30-a`) 33.4/2.

The three passing rows are clean in every run that was not contending with
another worker's browser; the contended values are 33-83ms frames with a
50-95ms task and 9-17 layouts, which is what the machine looks like, not what
these transitions do (they are opacity and scaleX on 288x408 and 24x4 boxes and
measure 0-1 layouts of their own).

## What each case exercises

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `viewers/epub-open` | `files/view-epub` seeded, parked at `/files/d1?path=Viewers`; the case serves the fixture book | click `novel.epub` in the list: the preview dialog, then "Opening book..." (`m-late`), then "Preparing pages" (`m-late`), then the paginated book | 1600ms |
| `viewers/epub-damaged` | same, no fixture: the fake's 4096 zero bytes | click `novel.epub`: the reader's error overlay fades in (`m-late`) over the chrome | 900ms |
| `viewers/epub-page-turn` | fixture book open (setup waits for the paginator) | the footer "Next page" button; the trigger asserts `aria-valuenow` changed, so a no-op turn fails the case | 900ms |
| `viewers/epub-contents` | fixture book open | "Table of contents"; asserts three rows rendered | 600ms |
| `viewers/markdown-table-reveal` | `files/view-markdown` (`readme.md`, which has a 2x1 pipe table), table widget mounted | pointer over the table: the add-column and add-row strips appear; asserts computed opacity 1 | 500ms |
| `viewers/office-open` | `files/edit-office` | skipped: see above | - |

## Defects and fixes

### Fixed: a trigger that ran Playwright's ARIA engine inside the measured window

The first version of these cases clicked with
`page.getByRole("button", { name: "Next page" })`. `getByRole` computes the
accessible name of every element in the document in-page, and on this surface
that engine walks the reader, the book's iframe and the file list:

- `g30-a`, `viewers/epub-page-turn`: 95ms task, 100ms worst frame, 4 missed,
  `start_delay` 496ms, layout 1/0.5ms and style 9/2.2ms. A 95ms task with half a
  millisecond of layout is not the page turn; it is the locator.
- A one-off CPU profile of the same click showed `computeAccessibleName`,
  `getTextAlternativeInternal`, `queryAll`, `isElementHiddenForAria` and a
  1183ms first frame - Playwright's selector engine, not app code.
- After switching the triggers to CSS selectors
  (`button[aria-label="Next page"]`, `button[aria-label="Table of contents"]`):
  16.7 / 16.7 / 16.7ms, 0 missed, **0ms longest task**, 1 layout / 0.5ms
  (`g30-b`), reproduced on the production bundle (33.4ms max, 1 missed, 0
  tasks, 2/2 runs).

`viewers/epub-contents` was the same: 67ms task before, 0ms after. Any case in
this pass whose trigger uses `getByRole` is measuring the accessibility tree;
the CSS selector is the fix, and it is the cheaper form of the rule the brief
already states ("do not let Playwright's actionability wait into the measured
window").

### Fixed: `markdownTables.css` wrote its own motion vocabulary and animated hover

`markdownTables.css` is a `.css` file inside `src`, so `scan:motion` does read
it - but it only rejects a raw `transition:` that does not mention an `--m3-*`
token, and this file's transitions all did. The result was three motions the
motion contract does not allow:

- `.md-table-cell { transition: background-color ... }` - a cell's colour
  transitioned over 100ms on hover and on entering the editing state. Hover and
  state colour changes must be instant (`.m-state` is literally
  `transition: none`), and hovering across a table repainted every cell of each
  row it crossed for 100ms.
- `.md-table-add` transitioned `opacity`, `transform` (`scale(0.96)` to
  `scale(1)`), `background-color` and `border-color`. A hover must not move or
  resize an element, and the reveal deserves a recipe, not a local animation.

Fix: cell colour changes are instant (the transition is gone); the strips'
reveal is the `m-fade` recipe, added in `MarkdownTableEditor.jsx` alongside the
existing class; the scale and the remaining colour transitions are gone (the
strip's press still scales in place with `:active { scale: 0.94 }`; it cannot
also carry `m-press`, because `m-fade` and `m-press` are two `transition`
declarations on one element and the later one wins). The now-unnecessary
`prefers-reduced-motion` block - the one thing the scan had to be told to
ignore - is deleted; `m-fade` is already made instant by `motion.css`.

Before/after, `viewers/markdown-table-reveal` (dev, worst of 3):

| | p50 | p95 | max | missed | longest task | layout | style | animations in the window |
|---|---|---|---|---|---|---|---|---|
| before | 16.7 | 33.4 | 33.4 | 2 | 0ms | 0 / 0ms | 9 / 4.3ms | `background-color` on a cell, `opacity` + `transform` on both strips (5) |
| after | 16.7 | 16.8 | 16.8 | 0 | 0ms | 1 / 0.5ms | 10 / 3.6ms | `opacity` (`m-fade`) on both strips (2) |

The numbers are small because the widget is small; what changed is that a hover
no longer paints a table cell and the strips no longer animate a transform. The
runner also proved the change the honest way: while the panel still carried
`m-fade` without `@starting-style` (see "unfixed" below) it failed the case with
`claimed recipe(s) did not animate: m-fade` rather than passing.

### Fixed: the 3D model viewer kept a 60fps WebGL loop running on a still model

`ModelViewer` finished its setup with
`renderer.setAnimationLoop(() => { controls.update(); renderer.render(scene, camera); })`
and never stopped it: an infinite animation that is not transform/opacity, that
never pauses when nothing is loading, and that re-rasterises a 65vh canvas 60
times a second for a model nobody is touching. It also means a model left open
in a dialog behind another surface keeps drawing.

Measured with a probe (a 4-triangle binary STL mounted through the app's own
URL + a fetch shim, since no scenario has a model file; a wrapper on
`drawElements`/`drawArrays` counts frames):

| | draws in 2s idle | main-thread task in 3s idle | script in 3s idle |
|---|---|---|---|
| before | 120 (60fps) | 288ms | 75ms |
| after | **0** | 103ms (probe + CDP overhead) | 26ms |

Fix in `ModelViewer.jsx`: render on demand. `OrbitControls` dispatches `change`
while it is moving (including while its damping decays, because `update()` runs
inside the frame), so a `change` listener queues one `requestAnimationFrame`
that calls `controls.update()` and `renderer.render()`; the chain stops as soon
as the view settles. `resize()` and the first mount queue a frame too, and
`dispose()` cancels the queued frame and removes the listener. After the fix a
drag still draws (43 draws across a drag) and stops again: 0 draws in the next
2s once the damping has settled.

This is not a harness case: a WebGL render loop is not a CSS animation or a Web
Animation, so `document.getAnimations()` cannot see it and a case would fail
`no animation ran`. It is also unreachable on the fake (no model file, and
4096 zero bytes do not parse into a mesh).

## Unfixed, with numbers

### The reader's first pagination is one long task

`viewers/epub-open`: 124ms task, 133.3ms worst frame, 15 missed, **51 layouts /
79.5ms of layout**, 83 style recalcs / 46.6ms (dev worst of 3; the best of the
three runs was 50.0ms max, 1 missed, so it is load-sensitive). On the reference
bundle it is worse in one run: 52 layouts / **337ms** of layout, a 342ms task,
349.9ms frame.

The `m-late` fade is observed in every run (`start_delay` 97-535ms) and is not
the cost: the long task starts on the same commit that mounts the reader, and
group 14 measured the identical shape for CodeMirror. The work is foliate-js's
first pagination - the paginator binary-searches page boundaries by measuring
text rects, forcing a layout at each step
(`node_modules/foliate-js/paginator.js`), then `flow="paginated"` and
`setStyles` each render again. It happens behind the reader's own "Preparing
pages" overlay, so a person sees a spinner rather than a document stuttering,
but it is over the 50ms budget and it chops the fade's tail in the worst runs.

Two things I tried and rejected:

- An idle prefetch of `import("foliate-js/view.js")` from module scope, the
  `editorWarm.js` trick. It did not move the layout count or the task
  (`g30-open1` 48 layouts / 77.5ms before, `g30-open2` 52 / 129.5ms after), so
  the cost is the pagination and not the module, and an unproven background
  import is not worth shipping. Reverted.
- Starting `view.open(book)` one frame after mount so the fade paints first.
  It does not remove the long task, and it makes every open ~150ms slower. A
  real fix belongs in foliate (paginate incrementally, or reuse the measured
  page width per section) or in a worker; it is not in this group's files.

### The damaged-book state pays for the dialog and the reader mount

`viewers/epub-damaged`: 57ms task (dev), 67ms on the production bundle, 25-30
layouts / 14ms, 83.3ms worst frame. The reader throws inside `openEpub` almost
at once, so this is not the parse: it is the preview dialog's body mounting
(the same cost group 14 attributes to its `open-pdf-list` row) plus the reader's
first render. Nothing in `EpubReader` runs long here. It is left as measured so
the number is on the record; the fade itself is clean.

### The table has no row or column motion, and every cell re-renders

Adding or deleting a row or column in `MarkdownTableEditor` animates nothing: the
controller rewrites the CodeMirror document, the widget updates, and React
re-renders the whole table in one commit. Per the motion contract ("anything
that grows, shrinks, appears or disappears uses `m-expand`, `m-slide`,
`m-resize-x/y` or `useFlipList`; nothing snaps") that is a gap, and the commit
is not cheap either. Probe, a 2-column table grown to 21 rows, then one
add-row: an 80-100ms long task, a 200ms frame, and 50ms of `jsxDEV` for 24
`Cell`s in one pass (dev build; 197ms task on the 22-row table). Every `Cell`
re-renders on every edit because `Cell` is not memoized; only its inner
`InlineMarkdown` is (by text), which is why the cost is element creation rather
than Markdown parsing.

Not changed here: `m-expand` on a `<tr>` is a different table (a grid-row
animation needs a wrapper per row, and the `<table>` layout does not clip), and
the re-render belongs with the controller (`markdownTables.js`), which is not
this group's file. The harness cannot score it either - no animation runs, so
`no animation ran` would be the result. Flagged for the markdown editor's owner.

### A note on `m-fade` and freshly mounted elements

While fixing the table I tried the contents drawer's panel on `m-fade` (the
panel and its click-catcher both carried `m-late`, so the 4px travel happened
twice, 8px in total). `m-fade` is a transition only: unlike `m-late` it has no
`@starting-style`, so a panel that mounts with it does not fade at all. The
runner caught it (`claimed recipe(s) did not animate: m-fade`) and the change is
reverted. Anyone reaching for an opacity-only entrance on a newly mounted
element wants `m-late` (or a new recipe with `@starting-style` in `motion.css`,
which is group 32's file).

## Skips

- `viewers/office-open` - `office/*` needs a real lunad with the EuroOffice
  pack: the host boots DocsAPI and `x2t.wasm` in an iframe over
  `/api/v1/office/session`, which the fake does not answer. Statically the files
  have no motion of their own (`EuroOfficeHost` mounts a placeholder div and
  swaps in the pack's iframe; `OfficeIssueCard` and `OfficeEditor` animate
  nothing; the loading screen is group 14's). The risk there is mount cost, not
  an animation: a synchronous DocsAPI bootstrap plus a ~1MB wasm converter in an
  iframe, on the frame the office overlay appears.

## Static audit of the rest of the group's files

| File | Motion | Verdict |
|---|---|---|
| `EpubReader.jsx` | `m-late` on the loading overlay, the error overlay and the contents drawer (and its panel); `m-progress-scale` on the progress fill; foliate's page turn (`js:epub-page-turn`) | measured above; the fill's `transform: scaleX()` is set inline and the transition is the recipe's |
| `PdfAudioViewers.jsx` | `m-late` on "Opening PDF...", the error and the PDF iframe | the iframe's `m-late` is on the same element group 14 measures (`viewer/open-pdf-list`); the audit/audio players mount a static card and an `<audio>` |
| `bytesLoader.jsx` | `m-late` on the loading and error lines | the same fade the EPUB cases observe |
| `EbookFontViewers.jsx` | none (a `FontFace` load, then static sample text) | nothing to pace |
| `ArchiveComicViewers.jsx` | none; comic pages swap through blob URLs (`m-late` only on the loader text) | nothing to pace; the page swap is a new `<img>` decode, which is not an animation |
| `DocumentMetaViewers.jsx` | none; notebook/CSV/calendar pagers re-mount on `key` | the page swap snaps, which is the same contract gap as the table's rows, but the pages are read-only previews |
| `ModelViewer.jsx` | a three.js WebGL render loop | **fixed** (see above) |
| `office/*` | none of their own | skip, above |
| `MarkdownTableEditor.jsx` + `markdownTables.css` | cell hover/state colour, strip reveal, strip press | **fixed** (see above) |

## Files

- `luna/web/perf/motion/cases/30-viewers.js` - the six cases (one skipped) and
  the EPUB fixture builder.
- `luna/web/perf/motion/reports/30-viewers.md` - this report.
- `luna/web/src/components/files/markdownTables.css` - instant cell colour,
  no local transitions, no reduced-motion block.
- `luna/web/src/components/files/MarkdownTableEditor.jsx` - `m-fade` on the add
  strips.
- `luna/web/src/components/files/viewers/ModelViewer.jsx` - render on demand.

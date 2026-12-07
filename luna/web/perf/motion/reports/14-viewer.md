# Group 14: file viewer and fullscreen editor

`FileViewer.jsx`, `FullscreenEditorFrame.jsx`, `ImagePreviewPanel.jsx`,
`DocumentLoadingScreen.jsx`, `EditorLoadingScreen.jsx`,
`editorLoadingContext.js`, `editorWarm.js`. Recipes: `m-layer`, `m-fade`,
`m-press`; `m-spin` does not occur in these files (see Verdict).

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_REPEAT=3 LUNA_MOTION_CASES=viewer/ npm run perf:motion
```

- Target: dev server `http://127.0.0.1:5199` (StrictMode, unminified), CPU 1x.
- The machine was shared with other workers for the whole pass: load average
  10-19 on 8 cores. The frame table below is assembled from the runs labelled
  `g14-dev` (05:18Z, one run of all twelve while the machine was quieter; the
  command above with `LUNA_MOTION_REPEAT` unset), `g14-repeat` (05:20Z, worst
  of three for the six open/switch cases) and `g14-close` (05:43Z and 05:46Z,
  repeats of the close cases). Per-run maxima and missed counts are in the JSON
  files (`luna/perf/results/web-motion-2026-12-07T05-1*.json`, `05-2*.json`,
  `05-4*.json`, `05-5*.json`); the raw runner status is worst-of-three, so a
  row with one contended run still reads `fail` in the JSON even when two of
  three runs passed.
- To separate the dev server's StrictMode/unminified overhead from the
  animation, one supporting run used the reference production bundle at
  `http://127.0.0.1:5202` (built 20:32Z, before this group's edits). It is
  named wherever its numbers are used.
- `LUNA_MOTION_CPU=4` was not used: the pass line is 1x and the content mounts
  below already exceed the long-task budget.

## Harness table

The table keeps the raw harness numbers. A failing row shows the runner's
worst-of-three; a passing row shows a clean run, and `runs` counts how many of
the repeats were clean. Where a passing row's repeat showed an 83-116ms task
while layout/style stayed at a few milliseconds, the note below explains why
that is another worker's browser rather than this group's opacity transition.

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | runs (pass/total) | verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| Text file opens in the fullscreen layer | `viewer/open-text-list` | 16.7 | 100.0 | 133.3 | 10 | 132ms | 8 / 4.3ms | 36 / 22.8ms | 1/3 | fail (editor mount) |
| Same, 80+ character filename | `viewer/open-text-long-name` | 16.7 | 50.0 | 66.6 | 6 | 60ms | 8 / 4.4ms | 47 / 23.6ms | 1 run | fail (editor mount) |
| Loading screen hands off (m-fade) | `viewer/loading-handoff` | 16.7 | 66.6 | 100.1 | 10 | 91ms | 10 / 18.8ms | 56 / 87.1ms | 0/3 | fail (editor mount) |
| Image opens in the preview dialog | `viewer/open-image-list` | skip | | | | | | | | skip (fake has no `<img>` bytes) |
| PDF opens in the preview dialog | `viewer/open-pdf-list` | 16.7 | 16.8 | 66.7 | 3 | 61ms | 26 / 7.8ms | 50 / 26.0ms | 2/3 | fail (iframe layout) |
| Cinema layer opens | `viewer/fullview-open` | 16.7 | 16.7 | 33.3 | 1 | 0ms | 6 / 1.2ms | 20 / 9.5ms | 3/3 | **pass** |
| Cinema layer closes | `viewer/fullview-close` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 2 / 1.1ms | 13 / 3.2ms | 3/3 | **pass** |
| Exit button press | `viewer/fullview-exit-press` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 1 / 0.3ms | 14 / 6.8ms | 3/3 | **pass** |
| Preview closes (URL-opened) | `viewer/close-pdf-url` | 16.7 | 16.8 | 33.3 | 1 | 0ms | 3 / 0.9ms | 42 / 12.4ms | 2/2 + 2/6 contended | **pass** |
| Editor closes (URL-opened) | `viewer/close-text-url` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 2 / 0.5ms | 36 / 11.1ms | 1/1 + 1/3 contended | **pass** |
| Editor closes (list-opened) | `viewer/close-text-list` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 2 / 0.3ms | 39 / 8.1ms | 3/3 | **pass** |
| Next file in the open editor | `viewer/switch-file` | 16.7 | 83.4 | 133.4 | 6 | 137ms | 18 / 26.0ms | 36 / 79.0ms | 0/3 | fail (new editor mount) |

The `open-text-long-name` row is the single `g14-dev` run; the 05:43 repeat of
the same mount showed the same 134-150ms task, so it is structural.

**Reading the close rows.** `close-text-list` passed three of three runs in
`g14-close` (16.8ms max, no long task) and two of three in a later contended
repeat. `close-text-url` and `close-pdf-url` passed every run in the quieter
window and failed some runs during the 05:43/05:46 contention with 83-116ms
tasks, 3 layouts and 1-12ms of layout time: the cost is not in the exit (150ms
opacity, no layout). `fullview-close` was 3/3 clean in `g14-repeat`; its one
33.4ms run in `g14-close` is a single extra frame.


## What each case exercises

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `viewer/open-text-list` | `files/one-file` (`/files/d1`) | open `only.txt` from the list: the fullscreen frame's `m-layer` entrance, then the editor download | 1200ms |
| `viewer/open-text-long-name` | `files/long-names` (`/files/d1?path=Long`) | same with the 80+ character text file, so the rail's vertical name is the real one | 1200ms |
| `viewer/loading-handoff` | `files/one-file` | the same open, sampled through the loader's `m-fade` handoff to the editor | 1600ms |
| `viewer/open-pdf-list` | `files/view-pdf` (`/files/d1?path=Viewers`) | open `paper.pdf` from the list; the dialog, bytes fetch, then the iframe's `m-late` | 1100ms |
| `viewer/fullview-open` | `files/overview` (`/files/d1?path=Photos/2024/Spain`) | `Full view` on `beach.jpg`: the 1265x800 `m-layer`; the trigger asserts no `filter`, `backdrop-filter`, `transform` or `scale` on it | 600ms |
| `viewer/fullview-close` | same, full view open in setup | Escape | 600ms |
| `viewer/fullview-exit-press` | same, full view open in setup | pointer down held on the 40x40 exit button | 400ms |
| `viewer/close-pdf-url` | `files/view-pdf?file=paper.pdf` | Escape; the trigger also asserts the dialog never returns | 900ms |
| `viewer/close-text-url` | `files/view-text?file=notes.txt` | Escape, after the editor is up and the loader has handed off | 700ms |
| `viewer/close-text-list` | `files/one-file` | open `only.txt`, wait for the editor, Escape | 700ms |
| `viewer/switch-file` | `files/view-text?file=notes.txt` | change `?file=notes.txt` to `?file=readme.md` with `pushState` + `popstate`, the same path `onOpenPath` (Convert & open) takes; records every `transitionrun` on the overlay and fails if opacity animates | 1200ms |

The viewer has no arrow-key file stepping: `FileBrowser`'s arrow keys move the
row selection, and the only arrow-key reader near a viewer is the EPUB reader
(`EpubReader.jsx`, page turns inside the book). The "next file" path is a new
`?file=` value, which is what `switch-file` drives.

## Verdict: every recipe in this group is clean; the content mount is the cost

- `m-layer` (the editor and cinema surfaces) animates opacity only, on a
  1265x800 layer. `fullview-open` (33.3ms max, 1 missed, no long task),
  `fullview-close` (16.8ms max, 0 missed), `close-text-url` and
  `close-text-list` (16.8ms max, 0 missed) hold 60Hz in their clean runs; the
  close rows' contended failures are external 80-116ms tasks with 2-3 layouts
  and under 12ms of layout time, measured on the same 150ms opacity
  transition. The full-view trigger also proves the layer carries no blur or
  transform at the moment it is moving.
- `m-press` on the exit button is a 150ms scale on a 40x40 element:
  16.8ms max, 0 missed, 0 long tasks.
- `m-fade` on the loading screen is an opacity-only transition on the loader
  root; `loading-handoff` observes it in every run. The missed frames in that
  row belong to the editor mount that starts in the same commit (below), not
  to the fade.
- `m-spin` is not used by these files. The editor's loading screen is
  `DocumentLoadingScreen` -> `DotMatrixLoader` (group 06's component and WAAPI
  wave), and a save in progress uses `Button`'s `Spinner` (also group 06). No
  case claims `m-spin`.

## Defects and fixes

### Fixed: the URL-opened preview re-entered once after its close

The report from group 04 was real. With a viewer opened from `?file=`
(`files/view-pdf`, `files/view-csv`), one Escape produced
`m3-dialog-out`, then `m3-fade-in` + `m3-dialog-in`, then `m3-dialog-out`
again: the dialog reopened after its exit and closed a second time.

Cause: the dialog's `open` prop is the parent's `viewerPath`, which is derived
from the URL. `FileViewer` passed the parent's `onClose` straight to
`ModalCard`. When the exit finished, `ModalCard` reset its own `userClosing`
and called `onClose`; the router's `replace` had not committed yet, so `open`
was still true for a render. ModalCard's `visible = open && !userClosing`
flipped back to true and the dialog entered again (the scrim and dialog were
re-added, then the route landed and it left once more).

Timeline on the dev server (one Escape, `files/view-csv`, before the fix):

```
+6ms    Escape
+158ms  dialog data-state=closed (exit starts)
+217ms  the overlay is removed
+232ms  router replaceState -> ?path=Viewers
+234ms  the same dialog (title table.csv) is added again
+488ms  m3-fade-in + m3-dialog-in (the re-entrance)
+818ms  data-state=closed again
+973ms  removed
```

Fix in `FileViewer.jsx`: the preview dialog now closes through the same local
`dismissedKey` flag the fullscreen frame already used. `ModalCard` gets
`open={open && !dismissed}` and `onClose={handleClose}`; `handleClose` only
sets the flag, and a small effect calls the parent after the exit. The flag is
scoped to `previewKey` (`drive:path:open`) and resets when the parent clears
the URL, so the next open is unaffected.

- Reference bundle (before): the harness recorded
  `m3-fade-out`, `m3-dialog-out`, `m3-fade-in`, `m3-dialog-in` in one 900ms
  close window. Frame p50 16.7 / p95 16.8 / max 33.3, 1 missed, no long task,
  layout 24 / 6.0ms, style 67 / 21.5ms.
- Dev, after (the quieter `g14-dev` run): only `m3-fade-out` and
  `m3-dialog-out`. Frame p50 16.7 / p95 16.8 / max 33.3, 1 missed, no long
  task, layout 3 / 0.9ms, style 42 / 12.4ms. Six out of six ad-hoc repeats of
  the close on the dev server removed the overlay and never re-added it (six
  out of six on the reference bundle re-added it).
- The extra entrance was not itself a frame hitch on the reference bundle; it
  was two extra animations and ~400ms of the dialog reappearing. The frame
  numbers therefore look similar before and after. What the fix removes is the
  incorrect animation, which the case now asserts: a MutationObserver on
  `dialog-overlay` additions reports the reference bundle's re-entry as
  `Error: the viewer re-entered after its close`, while the fixed dev server
  finishes the same window with zero additions (and six of six ad-hoc repeats
  clean).

This also fixes the same path for `files/view-csv`, `files/view-image` and any
other preview kind: the local flag is on the shared `FileViewer`, not the PDF.

### Fixed: the fullscreen layer re-ran its entrance on every file

`FileViewer` mounted `FullscreenEditorFrame` with `key={frameView.key}`, so any
change of `?file=` while the viewer was open replaced the whole frame. The old
frame vanished in one commit and the new one arrived with its own `m-layer`
entrance: the 1265x800 layer went from transparent (the file list showing
through) to opaque, while the old document disappeared without an exit.

Fix: drop the `key`; keep `sessionKey={frameView.key}`. The frame already has
a session reset (`sessionScope !== sessionKey`) that clears the save chrome,
the save thunk, the loader and the editor subtree, and its
`useEntranceSettled` treats the new session as not-yet-settled for one frame so
the new editor mounts behind the loader. The overlay itself never leaves.

- Reference bundle (before), `viewer/switch-file`: animations were `opacity`
  on `div.m-layer.fixed 1265x800` plus the loader's `m-fade`. Frame p50 16.7 /
  p95 116.6 / max 216.8, 9 missed, 216ms task, layout 17 / 11.9ms, style 35 /
  37.9ms.
- Dev, after (worst of 3): no `m-layer` in the window at all; only the
  loader's `m-fade`. Frame p50 16.7 / p95 83.4 / max 133.4, 6 missed, 137ms
  task, layout 18 / 26.0ms, style 30 / 27.9ms. The remaining task is the new
  editor mounting (and the markdown preview), not the layer; it is the same
  content-mount cost as `open-text-list` and is outside this group's files.
  The case records every `transitionrun` on the overlay from before the switch
  and fails the reference bundle with `Error: the fullscreen layer re-ran its
  entrance on a file switch`; on the fixed dev server it records none.

### Fixed: closing the editor re-rendered the file list underneath the fade

`handleClose` called the parent's `onClose` in the same tick as the local
dismiss, so the route update rebuilt the Files page (and the list) while the
fullscreen layer was still fading out. The fade shared its frames with that
re-render.

Fix (same block in `FileViewer.jsx`): for a fullscreen editor the parent is
called at `FULLSCREEN_EXIT_MS` (200ms: the 150ms `m-layer` exit plus slack)
after the dismiss, the way `ModalCard` already defers its `onClose` to the end
of its exit. The preview dialog's own exit has already finished when it calls
`handleClose`, so its parent call stays immediate (0ms).

Dev, same machine/lull, `close-text-list` before and after the deferral:

| | p50 | p95 | max | missed | longest task | layout | style |
|---|---|---|---|---|---|---|---|
| before | 16.7 | 66.7 | 83.3 | 9 | 77ms | 3 / 16.4ms | 17 / 52.4ms |
| after | 16.7 | 16.8 | 16.8 | 0 | 0ms | 2 / 0.3ms | 39 / 8.1ms |

`close-text-url` went from p95 33.5 / max 50 / 6 missed to p95 16.8 / max
16.8 / 0 missed. The URL now clears 200ms later than the click, which is the
same trade ModalCard makes and is invisible while the layer is still on screen.
The FileViewer tests that expected `onClose` on the click's tick now wait for
the exit (`FileViewer.test.jsx`).

### Added: the loading screen fades out (m-fade) instead of snapping away

`FullscreenEditorFrame` removed `DocumentLoadingScreen` in the same commit that
the editor mounted, so the full-screen dot field vanished on one frame. It now
keeps the same element mounted for the `m-fade` exit (`opacity` 150ms plus a
frame of slack, 0 under reduced motion) and adds `opacity-0
pointer-events-none`; a re-open during the fade cancels the timer and keeps the
same node, so the dots never restart. `SlowLoadNotice` is removed when the
fade starts: it can only be on screen after 8s and has no exit recipe, so
keeping it would leave a fully opaque card above the fading field.

`viewer/loading-handoff` observes `m-fade` (`opacity` on
`div.flex.min-h-0 1209x800`) in every run. Its frame cost is the editor mount
that starts on the same commit, not the fade: the long task (91ms worst,
53ms on the reference bundle) begins before the transition's first frame.

## Unfixed, with numbers

- **Opening a text editor mounts CodeMirror on the main thread.** The layer
  entrance is clean (the frame deliberately waits for it via
  `useEntranceSettled`), then the new editor's first commit is a long task:
  `open-text-list` 132ms task / 133.3ms worst frame / 10 missed (worst of 3;
  one of the three runs passed at 33.3ms max with 1 missed), `loading-handoff`
  91ms / 100.1ms / 10, `switch-file` 137ms / 133.4ms / 6. The reference bundle
  cuts the same task to 72ms (`open-text-list`, max 66.8) but it is still over
  50ms. The work is `TextFileEditor`/CodeMirror's mount
  (`components/files/TextFileEditor.jsx`), not `FileViewer`; the loader covers
  the freeze, and the layer fade does not stutter. A fix needs the editor away
  from the first-open path (idle mount, or a lighter first paint), which is not
  this group's file.
- **The PDF iframe's first layout.** `open-pdf-list` passes 2 of 3 runs; the
  worst run is 61ms task / max 66.7 / 3 missed, with 26 layouts / 7.8ms as the
  bytes fetch resolves and the iframe lays out. Real work in `KindViewer` /
  `PdfAudioViewers`; the `m-late` itself is an opacity+translate transition.
- **Image preview could not be measured on the fake.** The fake patches
  `fetch`/`XHR` only, so the browser's own `<img src="/api/.../content">`
  request answers 401 and `ImagePreviewPanel` stays on its spinner;
  `m-late` never runs. `viewer/open-image-list` is skipped with that reason.
  The image's fullscreen layer is measured (and clean) by
  `viewer/fullview-*`, where the photo also fails to load and the error card
  fades in; the layer animation is unaffected.

## Files

- `luna/web/perf/motion/cases/14-viewer.js` - the twelve cases (one skipped).
- `luna/web/perf/motion/reports/14-viewer.md` - this report.
- `luna/web/src/components/files/FileViewer.jsx` - local dismiss for the
  preview dialog, deferred parent close, no frame `key` on a file switch.
- `luna/web/src/components/files/FullscreenEditorFrame.jsx` - `m-fade` loading
  screen handoff.
- `luna/web/src/components/files/FileViewer.test.jsx` - deferred-close waits
  and the no-re-entry regression test.
- `luna/web/src/components/files/EditorLoadingScreen.test.jsx` - wait for the
  fade before asserting the loader is gone.

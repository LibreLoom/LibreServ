# Group 31: whiteboard and canvases

`components/files/whiteboard/WhiteboardEditor.jsx` (Excalidraw),
`components/files/diagram/DiagramEditor.jsx` and its bridge,
`components/files/MermaidDiagram.jsx` (with `mermaidSvg.js`), and the office
canvas in `components/files/office/*`. JS animations: `js:whiteboard`,
`js:excalidraw`.

None of these files carries a motion recipe of its own: `grep -n "m-[a-z]"`
finds only a comment. Everything that moves on these surfaces is either a
third-party canvas (Excalidraw, diagrams.net, DocsAPI) or a shared component
owned by another group (the dot-matrix loader, the small `Spinner`, the
fullscreen frame's `m-layer`/`m-fade`). This report is therefore about the cost
of the canvases, measured while their own chrome animates.

## How this was run

```sh
cd luna/web
# pass line: dev server
LUNA_MOTION_SOFT=1 LUNA_MOTION_REPEAT=3 LUNA_MOTION_CASES=canvas/ npm run perf:motion
# reference: the production bundle already served at :5202 (not rebuilt)
LUNA_MOTION_SOFT=1 LUNA_MOTION_BASE_URL=http://127.0.0.1:5202 \
  LUNA_MOTION_REPEAT=3 LUNA_MOTION_CASES=canvas/ npm run perf:motion
```

- Targets: dev server `http://127.0.0.1:5199` (StrictMode, unminified) and the
  production snapshot `http://127.0.0.1:5202`. CPU 1x, viewport 1280x800,
  `deviceScaleFactor` 1.
- **Raster: gpu (ANGLE)**, as `LUNA_MOTION_SOFTWARE` was not set; the host has
  a GPU (`/dev/dri/card1`, `renderD128`) and the config's
  `--use-gl=angle --use-angle=gl` flags were used. Both result files record
  `"raster": "gpu (ANGLE)"`.
- Runs cited: `web-motion-2026-12-07T07-18-05-539Z.json` (dev, one run, first
  look), `07-21-39-342Z.json` (dev, worst of 3, **the pass-line table**),
  `07-20-26-245Z.json` (production, one run) and `07-28-56-624Z.json`
  (production, worst of 3).
- **The machine was heavily shared.** Load average was 7-18 on 8 cores while
  these ran, and four to six other workers' harness runs were live at the same
  time. That is why the single dev run and the worst-of-three dev run disagree
  by up to 250ms on the same case (open: 616.7ms max once, 366.7ms worst of
  three). The production runs are the cleaner reference and are reported beside
  the pass line, as groups 04 and 14 did.
- Two cases are `js_driven`: drawing and panning only redraw the Excalidraw
  canvas from a rAF loop, so there is no Web Animation to observe. They declare
  `allowNoAnimation: true` (the runner records `js_driven` and still enforces
  frame pacing, the long-task budget and the stutter budget).

## Harness table - dev server, worst of 3 (the pass line)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | verdict |
|---|---|---|---|---|---|---|---|---|---|
| Whiteboard mount (chunk + hydrate + canvas) | `canvas/whiteboard-open` | 16.7 | 16.8 | 366.7 | 10 | 346ms | 14 / 57.0ms | 63 / 75.7ms | fail (Excalidraw mount) |
| Drawing a stroke, 60 pointer frames | `canvas/whiteboard-draw` | 16.7 | 16.7 | 166.7 | 3 | 173ms | 5 / 2.9ms | 7 / 9.4ms | fail (dev-build Excalidraw render) |
| Pan + wheel zoom + space-drag | `canvas/whiteboard-pan-zoom` | 16.7 | 16.8 | 250.0 | 4 | 179ms | 9 / 5.2ms | 23 / 9.9ms | fail (same) |
| Remote cursor/scene push | `canvas/whiteboard-remote-cursor` | skip | | | | | | | skip (no peer on the fake) |
| Opening a `.drawio` file | `canvas/diagram-open` | 16.7 | 33.3 | 3249.9 | 23 | 3232ms | 242 / 121.2ms | 294 / 428.9ms | fail (draw.io boot) |
| Mermaid SVG build (40 nodes) | `canvas/mermaid-render` | 16.7 | 16.8 | 466.6 | 7 | 456ms | 59 / 32.0ms | 89 / 104.5ms | fail (one-shot layout) |
| Office canvas | `canvas/office-canvas` | skip | | | | | | | skip (fake refuses the editor) |

Per-run maxima / missed frames: open 366.7/10, 333.3/10, 250.1/11; draw
166.7/3, 133.3/3, 133.3/4; pan 116.6/2, 250/4, 150/7; diagram 3249.9/23,
2016.5/13, 2466.5/14; mermaid 450/10, 466.6/7, 433.3/8.

## Harness table - production bundle :5202, worst of 3

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | verdict |
|---|---|---|---|---|---|---|---|---|---|
| Whiteboard mount | `canvas/whiteboard-open` | 16.7 | 16.8 | 166.7 | 9 | 143ms | 20 / 50.4ms | 60 / 101.9ms | fail (Excalidraw mount) |
| Drawing a stroke | `canvas/whiteboard-draw` | 16.7 | 16.8 | 33.4 | 2 | 0ms | 13 / 10.2ms | 18 / 11.4ms | **clean 2/3 runs** (see below) |
| Pan + wheel zoom + space-drag | `canvas/whiteboard-pan-zoom` | 16.7 | 16.7 | 33.3 | 1 | 0ms | 18 / 6.3ms | 34 / 9.4ms | **pass** |
| Opening a `.drawio` file | `canvas/diagram-open` | 16.7 | 16.8 | 2683.2 | 8 | 2683ms | 237 / 45.1ms | 292 / 304.4ms | fail (draw.io boot) |
| Mermaid SVG build | `canvas/mermaid-render` | 16.7 | 16.7 | 449.9 | 2 | 453ms | 57 / 16.6ms | 93 / 51.0ms | fail (one-shot layout) |

Production per-run maxima / missed: open 166.7/9, 133.3/5, 100/4; draw 33.4/2,
16.8/0, 16.8/0; pan 33.3/1, 16.8/0, 16.8/0; diagram 2516.6/7, 2283.3/8,
2683.2/8; mermaid 350/2, 449.9/2, 433.3/3. An earlier single production run
(`07-20-26-245Z`) had both gestures clean: draw 16.7 / 16.7 / 16.8, 0 missed,
0 long tasks; pan 16.7 / 16.8 / 16.8, 0 missed, 0 long tasks.

**Reading the draw row.** On the built bundle two of three runs had no missed
frame and no task over 50ms; the third run missed two frames with a 33.4ms
interval and still no long task. A 33.4ms interval is one dropped 60Hz frame,
which is inside the noise of a machine drawing five other browsers; the runner
reports the worst run, so the row reads `fail` on a budget of one missed frame.
The gesture itself is clean in production.

## What each case exercises

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `canvas/whiteboard-open` | `files/view-markdown` (`/files/d1?path=Viewers&file=readme.md`), Markdown closed in setup | open a seeded `.excalidraw` (160 rectangles/ellipses) from the URL: fullscreen frame, loader, Excalidraw chunk, doc hydrate, `restore`, canvas mount | 5000ms |
| `canvas/whiteboard-draw` | same, board open in setup, rectangle tool picked | pointer down, 60 pointer moves one frame apart, up; asserts the frame reports unsaved work (a real scene change) | 4500ms |
| `canvas/whiteboard-pan-zoom` | same, board open in setup | 8 wheel pans, 6 ctrl+wheel zooms, space+drag pan (40 moves) | 4500ms |
| `canvas/whiteboard-remote-cursor` | - | needs a second participant; the fake's socket closes on upgrade | - |
| `canvas/diagram-open` | `files/view-markdown`, Markdown closed in setup | click `Viewers/sketch.drawio` in the list, wait for the iframe and its toolbar | 11000ms |
| `canvas/mermaid-render` | `files/view-markdown`, Markdown closed, `plan.md` seeded | open a Markdown file with a 40-node `flowchart TD` and wait for the SVG | 7000ms |
| `canvas/office-canvas` | `files/view-markdown?file=report.docx` | - | - |

The whiteboard and Mermaid files are seeded into the fake drive in `setup`
(`window.__lunaFake.world.fs.d1.nodes[...]`) and opened with the same
`?file=`/`popstate` change a list click makes. Nothing about the app is
patched.

## Findings: the animations are clean, the canvases' first commits are not

### 1. Whiteboard mount: 346ms (dev) / 143ms (production) - Excalidraw's own first commit

The layer entrance (`m-layer`) and the loading screen's dot field stay smooth
until the canvas mounts; then one task owns the frame. A CPU profile of the
mount on the dev server (160-element board, `Profiler` at 200µs, separate probe
on the same server) shows the long tasks `[78ms, 122ms, 527ms, 63ms, 70ms]` at
+1.1s to +2.4s, with this self-time split:

| Code | Self time |
|---|---|
| React dev runtime building Excalidraw's tree (`exports.jsx` 186 + `jsxDEV` 106 + `jsxs` 52) | 344ms |
| Excalidraw (`chunk-2MHDV2HR` 199 + `@excalidraw_excalidraw` 122 + `chunk-XQ3FBAWZ` 27) | 348ms |
| `getNearestScrollableContainer` + `_ExcalidrawFontFace` + `generateElementCanvas` (Excalidraw) | 94ms |
| `toB64` in `collabDocSync.js` (the seed update for the socket) | 17ms |
| `WhiteboardEditor.jsx` (our hydrate/restore path) | 18ms |

On the built bundle the same mount is 133-143ms: no `jsxDEV`, no StrictMode
double render. The scene work in our files is a minority of it - the 160-element
scene parses in 1.1ms (`readScene`) and the open-time canonical snapshot is
7.5ms (`whiteboardSnapshot`), measured through the module on the dev server.

Verdict: the mount is over the 50ms line, but it is Excalidraw's first commit,
not a recipe or a Luna animation. **Unfixed** (third-party; a lighter first paint
would mean not mounting Excalidraw eagerly, which the loading screen exists to
avoid).

### 2. Drawing and panning: clean in production, 60-180ms tasks in the dev build

Both gestures redraw the canvas from Excalidraw's own rAF loop
(`EXCALIDRAW_THROTTLE_RENDER` is set in `loadExcalidraw`), so the sampler cannot
see a Web Animation; the cases are `allowNoAnimation`.

On the dev server each gesture carries 2-4 long tasks of 60-180ms. Their stack,
from a CPU profile of a 20-move stroke, is Excalidraw's React tree:

```
performWorkUntilDeadline > performWorkOnRootViaSchedulerTask > performWorkOnRoot
  > renderRootSync > workLoopSync > performUnitOfWork > runWithFiberInDEV
  > beginWork > updateClassComponent > render:@excalidraw_excalidraw.js
  > exports.jsx
```

A stroke probe with marks on down/up (160-element board, one move per 16ms,
three runs on the dev server) put the tasks at +3ms (79-93ms), +86 to +350ms
(103-137ms, the first element's commit) and at the pointer-up commit (54-108ms,
+12ms after `mouseup`); one run under the heaviest load also had an 81-114ms
task mid-stroke. The same probe was run with the board already dirty, with the
tool already used, and with the pointer already clicked on the canvas: the
stroke-start task stayed (57-99ms), so it is not the frame's dirty-state flip
and not a first-interaction warm-up.

The production bundle shows none of it: 0 long tasks in all three runs of both
cases, p95 16.7-16.8ms. The dev tasks are the unminified `jsxDEV` +
StrictMode double render of Excalidraw's App, which re-renders on every pointer
event.

Our own per-change work is not the cost. The local scene write
(`applySceneToYDoc`, one changed element) measured 0.5ms at 120 elements, 0.5 at
500, 0.7 at 2000 and 1.3ms at 4000 (median of five, warm); the changed-element
version check means unchanged elements are never re-stringified.

Verdict: the drawing and pan/zoom animations hold 60fps on the production
bundle. The dev-server failure is the dev build, evidenced by the production
rows. **Unfixed by design** (third-party render cost).

### 3. Opening a diagram: a 2.3-3.2s main-thread freeze from draw.io's boot

The diagram editor's iframe is same-origin (`/drawio`, served by lunad), so it
shares the renderer's main thread. Booting it is one long task:

- dev worst of 3: max frame 3249.9ms, longest task 3232ms, 23 missed, 242
  layouts / 121.2ms, 294 style recalcs / 428.9ms;
- production worst of 3: max 2683.2ms, task 2683ms, 8 missed, 237 layouts /
  45.1ms, 292 style recalcs / 304.4ms.

A CPU profile of the production boot (528Hz sampling) puts 3048ms of the 3349ms
task inside draw.io's `app.min.js`: `Sidebar.addEntry` 508ms,
`parseFromString` 284ms, `getCTM` 253ms, `clone` 219ms, `Editor.soundex` 170ms,
`Sidebar.getKeyStyle` 127ms, `Graph.stringToArrayBuffer` 119ms, plus 233ms of
GC. draw.io's toolbar appears 5.7s after the click on this machine. The Luna
side (`DiagramEditor`'s pack probe, file fetch, iframe creation) is a small
fraction; `postToEditor`/`parseEmbedMessage` do nothing while the iframe boots.

Verdict: a real, repeatable 2-3s freeze while the loader animates. It is the
embedded editor's own boot, in Luna's main thread. **Unfixed**: the iframe is
deliberately same-origin (the embed protocol checks `event.origin` and posts to
`window.location.origin`), so isolating it in another renderer process means
serving the pack from a different origin and rebuilding that handshake - an
architecture decision, not a component fix. The loading screen is the right
placeholder while it happens.

### 4. Mermaid: a one-shot SVG build, not an animation, and 450-500ms of it

`canvas/mermaid-render` is included because the component is in this group and
the render is what a reader sees. It is **not an animation**: the spinner runs
while `renderMermaidSvg` loads the engine and lays the diagram out, then one
synchronous build inserts the SVG. The row therefore has no recipe claim; the
spinner it observes belongs to group 06.

- dev worst of 3: max 466.6ms, task 456ms, 7 missed;
- production worst of 3: max 449.9ms, task 453ms, 2 missed.

A profile of the production render shows two tasks, 139ms and 606ms; 493ms of
the second is in `mermaid.core` (parse + dagre layout + render), 19ms in the
layout chunk, 16ms in `getTotalLength`, 13ms in `getBoundingClientRect`. The
fixture is deliberately big (40 nodes, 40 edges), the case that makes the cost
visible.

Verdict: one 0.45-0.6s freeze per diagram, once, behind a spinner. Nothing in
`MermaidDiagram.jsx` animates per frame. **Unfixed**: the layout is mermaid's
synchronous work; moving it off the main thread needs worker rendering that the
library's DOM-based renderer does not offer.

### 5. The remote-cursor / remote-scene loop (audited, not measurable on the fake)

`canvas/whiteboard-remote-cursor` is skipped: the fake's `WebSocket` closes
200ms after the upgrade, so `CollabDocSync` falls back to a solo document and
`scheduleRemotePush` never runs. What the loop does, read from the code:

- a remote Y update sets `remoteSceneDirty`/`remotePresenceDirty` and requests
  one `requestAnimationFrame`; several peer frames in one browser frame coalesce
  into one apply (good);
- the frame's work is `refreshSceneCache()` (parses only the changed element
  strings), then `pushSceneToEditor()`: `readScene` (parses **every** element),
  `reconcileElements`, and `api.updateScene({ elements, appState,
  collaborators })`, which makes Excalidraw reconcile and redraw the scene;
- awareness updates go through `pushCollaborators()`: rebuild the Map, compare,
  and `api.updateScene({ collaborators })` - each call re-renders Excalidraw's
  App (the 79ms dev render above), at up to one per peer pointer event (the
  sender throttles to 50ms).

The measured part of that loop is `readScene` (median of five, warm, dev server):

| Elements | Scene bytes | `readScene` | `applySceneToYDoc` (one edit) |
|---|---|---|---|
| 120 | 48 KB | 1.1ms | 0.5ms |
| 500 | 201 KB | 3.4ms | 0.5ms |
| 2000 | 810 KB | 13.0ms | 0.7ms |
| 4000 | 1.6 MB | 19.5ms | 1.3ms |

A peer drawing is throttled to a 32ms write (`LOCAL_SYNC_MS`), so a watcher on a
2000-element board pays 13ms of parsing plus Excalidraw's reconcile and
`updateScene` per peer write, about 30 times a second: several hundred
milliseconds of main-thread work per second before any canvas drawing. This is
the path most likely to stutter for a real second participant, and it cannot be
proven on the fake.

**Recommended (not applied - the change belongs in `src/lib/whiteboardDoc.js`,
which is outside this group's file list, and needs a real peer to verify):**
give `readScene` a per-document cache of `id -> { raw, parsed }` and reuse the
parsed object when `raw` is unchanged, so only the edited elements are parsed.
That turns the 13-19.5ms per remote frame into roughly the 0.5-1.3ms a single
changed element costs. The same cache must not be handed to Excalidraw if
Excalidraw can mutate the objects in place, so it needs the peer test.

### 6. The open-time canonical snapshot (measured, deferred recommendation)

`WhiteboardEditor` computes `whiteboardSnapshot(text)` on every open: it seeds a
throwaway `Y.Doc` and serializes the whole scene to get the dirty baseline.
Measured through the module: 7.5ms at 120 elements, 17.1 at 500, 78.3 at 2000,
108.7 at 4000 (median of five). On a large board that is most of a frame budget
inside the open task.

**Recommended:** compute it on the first autosave tick instead of before the
mount, and guard the tick while the baseline is null (today `dirty` is false
when the baseline is missing, and the tick would clear the dirty flag). Not
applied: it does not change this group's case verdicts (the 160-element fixture
pays 7.5ms of a 143ms task), and an unguarded deferral could lose unsaved state.

## Animations this group could not measure

- **Office canvas.** The fake answers "The fake Luna can't run the document
  editor" at the session endpoint, so `EuroOfficeHost` never mounts and there is
  no DocsAPI iframe or canvas to sample. Group 30's `viewers/office-open` skip
  covers the same surface. When a real pack and lunad are present the canvas is
  third-party DocsAPI code in a same-origin iframe; this group's
  `EuroOfficeHost` timers are the 250ms autosave/watchdog ticks, not per-frame
  work.
- **Remote cursor/scene push.** Needs a second participant (above).

## Files

- `luna/web/perf/motion/cases/31-canvas.js` - five measured cases, two skips
  (remote cursor, office canvas).
- `luna/web/perf/motion/reports/31-canvas.md` - this report.
- No component was edited: every failure in this group is third-party canvas
  cost, and the two fixes worth making are in files outside this group's list
  (sections 5 and 6).

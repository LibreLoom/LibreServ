# Group 17: photo lightbox

`luna/web/src/components/photos/PhotoLightbox.jsx`, `LightboxMedia.jsx`,
`PhotoInfoPanel.jsx`: the full-screen layer (`m-layer`), the thumbnail-to-photo
grow (`js:lightbox-media-grow`), the details panel (`m-resize-x` +
`m-panel-in`), the media failure notice (`m-late`), and the carousel's
transform path (a direct `translateX` write, no CSS recipe).

**There is no zoom in this lightbox.** `js:lightbox-zoom` is listed under group
17 in `coverage.json` and in the group table, but nothing in this checkout
implements pinch, wheel or double-click zoom: there is no `onWheel`, no
`onDoubleClick`, no pointer-pinch handler on the stage, and no `scale` on the
media element after it settles (see "The transforms" below). The reference
production bundle (`luna-ref`, served on :5202) was built from the same code
and its `PhotoLightbox-*.js` chunk has no such handler either. So this report
cannot compare a zoom on the GPU raster against software: the only
raster-sensitive paths that exist are the grow (a `scale` on the `<img>`) and
the pan (a `translateX` on the track), and both are measured below on both
rasters. `js:lightbox-zoom` is deliberately **not** claimed by any case, so
`node perf/motion/coverage.mjs` will report it as uncovered until someone
either implements the gesture or removes the manifest row.

`m-fade` is also not in these three files (the group table lists it for 17);
the only fade in the lightbox is the thumbnail cross-fade inside `PhotoThumb`,
which group 16 owns.

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_REPEAT=3 LUNA_MOTION_CASES=lightbox/ npm run perf:motion
LUNA_MOTION_BASE_URL=http://127.0.0.1:5202 LUNA_MOTION_CASES=lightbox/ npm run perf:motion
LUNA_MOTION_BASE_URL=http://127.0.0.1:5202 LUNA_MOTION_SOFTWARE=1 LUNA_MOTION_CASES=lightbox/open-first,lightbox/swipe-pan,lightbox/next-arrow,lightbox/info-open npm run perf:motion
```

| Run | Target | Raster | CPU | Repeats | When |
|---|---|---|---|---|---|
| `g17-base2` | dev :5199 | gpu (ANGLE) | 1x | 1 | before this group's edits |
| `g17-fix1` | dev :5199 | gpu (ANGLE) | 1x | 1 | after the map/panel fixes |
| `g17-try2`, `g17-try3` | dev :5199 | gpu (ANGLE) | 1x | 1 | per-fix A/B |
| `g17-final` | dev :5199 | gpu (ANGLE) | 1x | 3 | table below, 21:31Z |
| `g17-recheck` | dev :5199 | gpu (ANGLE) | 1x | 3 | table below, 21:33Z |
| `g17-final3` | dev :5199 | gpu (ANGLE) | 1x | 3 | 21:47Z, load 17.5: every case fails, see below |
| `g17-ref-group` | reference build :5202 | gpu (ANGLE) | 1x | 1 | pre-fix bundle |
| `g17-ref-sw` | reference build :5202 | software (SwiftShader) | 1x | 1 | raster comparison |

- Raster: `gpu (ANGLE)` means the harness's default, the host GPU through
  ANGLE; this machine reports `ANGLE (Intel, Mesa Intel(R) Iris(R) Xe Graphics
  (TGL GT2), OpenGL 4.6)` from `WEBGL_debug_renderer_info`. `software
  (SwiftShader)` is `LUNA_MOTION_SOFTWARE=1`.
- The machine was shared with other workers throughout. Load average was 6.5-8.5
  for `g17-final`/`g17-recheck`, and one other headless Chrome sat at 80-100%
  of a core for part of the time. A third repeat-3 run (`g17-final3`, 21:47Z)
  happened while another worker built a perf bundle and a desktop browser was
  open: load 17.5, and **every** case failed, including `close-escape`
  (16.7/200/200, 4 missed, 197ms task, 146.1ms of layout for a single opacity
  fade) and `broken-image` (550ms frame, 525ms task). Those numbers are the
  machine, not the lightbox. The production run below is the tie-breaker when
  dev looks bad.
- The reference build on :5202 was built at 20:32Z, before this group's edits.
  It is therefore a *before* for the production numbers, not an after. It is
  built with the fake lunad still in it, so the same scenarios run.
- No case claimed a recipe that did not animate; the runner's
  "claimed recipe(s) did not animate" failure never appears below.
- One small follow-up landed after the dev table: while closed, the panel now
  hands the memoized body the photo *and list* it last showed (instead of
  nothing), so the map keeps its markers across a close/reopen. `g17-verify`
  re-ran the four panel/nav cases on the final code: no page errors, no
  missing-recipe failures, `next-arrow` still at 0 long tasks (33.4ms max, 3
  missed under load 15.7). `g17-final3` then ran all nine on the final code
  without an error, only under load 17.5.

## Harness table: dev server, worst of 3 runs

Primary rows are `g17-final`; `next-arrow`, `info-close` and
`next-arrow-details` are taken from `g17-recheck`, which re-ran them
(`g17-final`'s `next-arrow` hit a dev-server reload, recorded as an error by the
case's own guard). `info-open` keeps `g17-final`'s numbers; its `g17-recheck`
worst run was 100.0ms max with 3 missed frames.

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Lightbox open (m-layer + grow) | `lightbox/open-first` | 16.7 | 33.4 | 150.0 | 3 | 138ms | 13 / 41.5ms | 40 / 79.1ms | fail |
| Lightbox close (m-layer exit) | `lightbox/close-escape` | 16.7 | 16.8 | 50.1 | 1 | 0ms | 1 / 3.1ms | 13 / 14.2ms | **pass** |
| Arrow next: no layer re-animation, next grow | `lightbox/next-arrow` | 16.7 | 16.7 | 33.3 | 1 | 0ms | 7 / 1.9ms | 62 / 13.1ms | **pass** |
| Touch pan + settle | `lightbox/swipe-pan` | 16.7 | 16.8 | 33.4 | 1 | 0ms | 7 / 1.9ms | 68 / 13.1ms | **pass** |
| Details panel opens (m-resize-x + m-panel-in) | `lightbox/info-open` | 16.7 | 33.3 | 66.6 | 2 | 78ms | 18 / 16.2ms | 31 / 10.5ms | fail |
| Details panel closes | `lightbox/info-close` | 16.7 | 33.3 | 66.7 | 2 | 0ms | 13 / 4.2ms | 14 / 4.4ms | fail |
| Arrow next with details open | `lightbox/next-arrow-details` | 16.7 | 16.8 | 50.0 | 1 | 0ms | 7 / 2.8ms | 59 / 11.9ms | fail* |
| Video (fake has no file: error notice) | `lightbox/video` | 16.7 | 33.3 | 150.0 | 4 | 144ms | 16 / 38.8ms | 42 / 84.9ms | fail |
| Broken image (bytes 404: error notice) | `lightbox/broken-image` | 16.7 | 16.8 | 100.0 | 1 | 99ms | 14 / 10.1ms | 40 / 41.3ms | fail |

The three open-family rows (`open-first`, `video`, `broken-image`) were measured
before the thumbnail scroll was moved from the trigger into `setup`; the extra
200ms was idle sampling, so their frame numbers stand, but the harness
`start_delay` for those runs is 200ms too high. The real start delay - the
content commit before the layer's first painted frame - is in the open trace
below: 133-177ms on the dev server and 59ms on the reference build, click to
`layer inserted`. A re-run of the three after the change (load 19) was not
usable (open 366.7ms max, 343ms task), so the table keeps the earlier rows.

\* `next-arrow-details` reports the worst run by `max`, which is the one that
has 1 missed frame; two of its three runs missed 2 and 3 frames (33.4ms each)
with no long task.

Per-run maxima / missed frames (each entry is one run of that case):

- open-first: 133.3/2, 150.0/3, 99.9/1 (final); 166.7/3 before the fixes
  (base2); 133.3/2 after the map fix, alone (fix1).
- close-escape: 50.0/1, 50.1/1, 50.0/1 (final); 66.7/2 in `g17-try1`.
- next-arrow: 16.8/0, 16.8/0, 33.3/1 (recheck). Before the fixes (try1):
  83.4/9 with a 91ms task.
- swipe-pan: 16.8/0, 16.8/0, 33.4/1 (final).
- info-open: 66.6/2, 66.6/3, 49.9/2 (final); 66.7/2, 33.3/2, 100.0/3
  (recheck). It fails in every run.
- info-close: 33.3/1, 66.7/2, 33.3/1 (recheck); 49.9/1, 116.7/4, 49.9/1
  (final, under load) - one run in three shows the 66.7ms frame.
- next-arrow-details: 33.4/2, 50.0/1, 33.4/3 (recheck); 33.3/1, 50.0/5,
  66.6/2 (final); 33.3/1 alone after the canvas fix (try3).
- video: 150.0/4, 149.9/1, 133.4/1 (final).
- broken-image: 83.3/1, 100.0/1, 83.4/1 (final).

## Reference production bundle (gpu, one run)

The same cases against the pre-fix build. StrictMode and the unminified dev
build are gone; the fake world is the same.

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Open | `lightbox/open-first` | 16.7 | 33.3 | 50.0 | 3 | 53ms | 13 / 18.5ms | 47 / 35.5ms | fail |
| Close | `lightbox/close-escape` | 16.7 | 16.7 | 50.0 | 1 | 0ms | 2 / 3.0ms | 13 / 18.6ms | pass |
| Arrow next | `lightbox/next-arrow` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 8 / 3.2ms | 63 / 13.3ms | pass |
| Pan | `lightbox/swipe-pan` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 7 / 2.1ms | 69 / 11.6ms | pass |
| Details opens | `lightbox/info-open` | 16.7 | 16.7 | 50.1 | 1 | 0ms | 14 / 4.9ms | 14 / 9.9ms | pass |
| Details closes | `lightbox/info-close` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 17 / 4.7ms | 17 / 4.7ms | pass |
| Arrow next, details open | `lightbox/next-arrow-details` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 8 / 2.9ms | 60 / 11.6ms | pass |
| Video notice | `lightbox/video` | 16.7 | 16.7 | 49.9 | 1 | 53ms | 15 / 18.5ms | 42 / 49.9ms | fail |
| Broken image notice | `lightbox/broken-image` | 16.7 | 16.8 | 33.4 | 1 | 0ms | 16 / 7.0ms | 47 / 31.7ms | pass |

This is the important control: on the built bundle only the **open** (and the
video case, which is the same open) fails, on one 53ms task and 3 missed frames,
not on any recipe. The dev numbers above are dominated by StrictMode's double
render and the unminified React dev build, which the profiles bear out.

## Software raster, same reference bundle

| Case | p50 | p95 | max | missed | longest task | layout | pass |
|---|---|---|---|---|---|---|---|
| `lightbox/open-first` | 16.7 | 33.4 | 66.7 | 3 | 59ms | 13 / 15.7ms | fail |
| `lightbox/next-arrow` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 7 / 2.5ms | pass |
| `lightbox/swipe-pan` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 7 / 2.1ms | pass |
| `lightbox/info-open` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 16 / 5.0ms | pass |
| `lightbox/next-arrow-details` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 7 / 2.3ms | pass |

There is no raster cliff on this machine. The pan and the grow are identical on
the GPU and in software (16.8ms max, zero missed frames). The open is a *worse*
frame in software (66.7 vs 50.0) but its 59ms long task is JavaScript, and it
fails on the same content commit, not on rasterisation. So the lightbox's
transform/opacity paths are fine in software too, and nothing here can be
excused as "only the rasterizer".

## What each case exercises

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `lightbox/open-first` | `gallery/normal`, 60 photos | Click the first grid photo | 1000ms |
| `lightbox/close-escape` | same, opened in setup | Escape (the lightbox's own handler) | 500ms |
| `lightbox/next-arrow` | same, opened in setup | ArrowRight once; the case records every `transitionrun` that hits the layer and throws if the layer remounts, re-animates or leaves `data-state="open"` | 1300ms |
| `lightbox/swipe-pan` | same, opened in setup, CDP touch emulation on | A 12-step horizontal touch drag across the stage, then release (440px, lands on the next photo) | 1300ms |
| `lightbox/info-open` | same, opened in setup | Click `Photo details` (CSS attribute selector; no role resolution) | 700ms |
| `lightbox/info-close` | same, panel opened in setup | Click `Close details` | 600ms |
| `lightbox/next-arrow-details` | same, panel (and map) open | ArrowRight | 1300ms |
| `lightbox/video` | `gallery/videos` | Open the first video; the fake has no file, so this is the player's error path | 1000ms |
| `lightbox/broken-image` | `gallery/broken-thumbs` | Open a photo whose thumbnail and bytes both 404 | 1000ms |

The lightbox is opened by clicking a thumbnail with a plain `click`, scrolled
into view in setup, so Playwright's actionability check is outside the window.

## The transforms, checked

- **The layer is opacity only.** After the entrance, the dialog
  (`div.m-layer.fixed`, 1265x800) reports `transform: none`, `opacity: 1`,
  `filter: none`, `backdrop-filter: none`, `will-change: auto`. The `m-layer`
  class is an opacity transition and nothing else; the exit sets
  `data-state="closed"` and the one sampled animation is `m-layer | opacity`. Nothing above the stage carries a
  transform, a filter or a shadow (the design bans shadows; the details card
  uses a ring).
- **The grow scales the media element.** The `transform` transition fires on
  `img.absolute.inset-0` (the fitted photo), from ~0.5 to 1 over
  `--m3-duration-long1` (450ms), with a 200ms opacity cross-fade on the
  thumbnail. It is transform/opacity only; no container around it animates.
- **The panel is the shared recipes.** `m-resize-x` animates the aside's
  `width` (300ms) and `m-panel-in` the card's `translate`/`scale` (300ms) +
  `opacity` (150ms), all sampled with their real property names.
- **The pan is a direct transform write.** `onTouchMove` writes
  `translateX(...)` to the track and a critically-damped spring writes it per
  frame; React never renders during the drag. The sampler cannot see the pan
  itself (it is not an `Animation`); the unnamed `transform` transition it
  records in that window is the next photo's grow.

## Defects and fixes

### Fixed: the details body was rebuilt behind the closed panel on every next/prev

The closed details panel is clipped to `width: 0` but stays mounted, and
`PhotoInfoBody` received the new `photo` object and the new `photos` array on
every navigation. It re-rendered the preview, four sections, the spec chips and
the file list - and with them a cascade of `InlinePill`, `SpecChip`, `Section`
and `Button` elements - for a panel nobody could see.

CPU profile of one ArrowRight (self time, dev server):

```
72.3ms  jsxDEV
41.3ms  createElement
 6.9ms  ReactElement
 3.9ms  commitMutationEffectsOnFiber
 2.4ms  useShortcut
```

and the same profile aggregated by owner: `PhotoLightbox` 42.7ms, `Button`
17.7ms, `PhotoInfoBody` 11.5ms, `PhotoInfoPanel` 5.6ms, `InlinePill` 5.4ms,
`SpecChip` 4.1ms, `Section` 3.2ms, `PhotosPage` 6.8ms.

Fix: `PhotoInfoBody` is now `memo`ized; while the panel is closed,
`PhotoInfoPanel` hands it the photo and list it last *showed* (refreshed in the
same render that opens the panel), and `PhotoLightbox` passes stable
`onClose`/`onSelectPhoto` callbacks (`useCallback` over refs) instead of inline
arrows. The panel is clipped anyway, so the stale content is invisible; the
moment it opens it shows the current photo.

Harness, dev server, `lightbox/next-arrow`:

| | p50 | p95 | max | missed | longest task | layout | style |
|---|---|---|---|---|---|---|---|
| before (`g17-try1`, 1 run) | 16.7 | 50.0 | 83.4 | 9 | 91ms | 7 / 3.2ms | 51 / 11.8ms |
| after (`g17-recheck`, worst of 3) | 16.7 | 16.7 | 33.3 | 1 | 0ms | 7 / 1.9ms | 62 / 13.1ms |

Two of the three after runs were 16.8ms max with **zero** missed frames. The
production build passed this case before the fix too (16.8ms max), so the win
is in the wasted work on slower hardware and in dev; it is what makes the
`next-arrow-details` case cheap as well.

### Fixed: the Leaflet map was built on every lightbox open, and on the panel glide

`PhotoInfoPanel` renders its body all the time (the aside is only clipped), and
that body mounts a live `react-leaflet` map whenever the photo has coordinates.
So opening *any* photo with GPS (the first photo in `gallery/normal`) built a
Leaflet map in a zero-width box: a 55ms task, a 50ms frame at +435ms after the
click, and tile requests to openstreetmap.org, all before the user had asked
for details. In the reference bundle the details chunk is 6.8KB plus a
153.5KB `leaflet-*.js` chunk, both fetched on open.

Trace of the open, dev server, before (rAF frame intervals, and DOM marks):

```
clicked @3  layer inserted @138  leaflet inserted @435
frames: 161(152) 171(0) 188(33) 248(17) ... 442(17) 445(50) 453(17) ...
longtasks: [-3:+157] [384:+55]
```

The 50ms frame at 445 and the 55ms task are the map. After:

```
clicked @3  layer inserted @133  (no leaflet)
frames: 133(118) 143(17) ... 252(17) 265(50) 272(17) ... 17ms for the rest
```

No map is built until details are opened, so the open no longer pays Leaflet's
init, its layout or its tiles. The 50ms frame at +265 that remains is the
details panel body's own chunk resolving and mounting (the panel still renders
with the lightbox); that is the open's content cost listed under "unfixed".
The layout total for the open dropped from 20.4ms (`g17-base2`, 17 layouts) to
12.4ms (`g17-fix1`, 14 layouts) in the same kind of run.

Fix: `PhotoInfoPanel` mounts the map `MAP_MOUNT_DELAY_MS` (320ms) after the
panel opens - after the 300ms width glide - and keeps it mounted afterwards
(so a reopen is instant). While it waits, a same-size placeholder box holds the
"Where" section open, so nothing jumps. The map's own first build is still a
long task on dev (StrictMode double-mounts it: 67-109ms); see the unfixed list.

### Fixed: 20 SVG circle markers were re-styled on every arrow press

With details open, each next-photo re-renders `PhotoLocationMap` and
react-leaflet updates every `CircleMarker` (SVG path style and position).
`lightbox/next-arrow-details` showed a 50ms task and 2 missed frames.

Fix: `MapContainer` now uses `preferCanvas`, so the twenty circles are one
canvas layer and a re-render is a redraw. Harness (dev, 1 run each):
before `g17-try2` 33.4 max / 2 missed / 50ms task; after `g17-try3` 33.3 max /
1 missed / **0ms** task. The production build passed before; this makes the
same path cheaper on slower devices.

### Fixed: the open forced a layout it did not need

The stage-resize layout effect called `resize()` on mount, which read
`track.clientWidth` in the same task that committed the whole lightbox: 7.3ms
of self time in the profile of the open. The `ResizeObserver` delivers the same
box right after layout, and on mount the track is already at its resting
transform, so the immediate call only forced a layout.

Fix: the immediate `resize()` is only called when `ResizeObserver` does not
exist; otherwise the observer's first delivery does the (idempotent) work.

## Unfixed, with numbers and attribution

### The open is one big content commit, and it still fails

`lightbox/open-first` (and the video and broken-image cases, which are the same
open with different media) is the group's one persistent fail: 127-160ms tasks
on the dev server, 53ms on the reference build. The recipe is not the problem -
the fade starts at a clean 17ms cadence once it starts, and the `m-layer`
transition is opacity-only. The commit is:

| Cost (dev, self time) | What |
|---|---|
| ~100ms | garbage collection (StrictMode double render of the new subtree) |
| 45ms | `focus()` from `shared/ui/hooks/useDialogFocus.js`: it sets `inert` on `#root` (the whole 60-photo grid) and focuses the Close button |
| 27ms + 3ms | `useSmoothResize.read/measure` (the photos toolbar re-measuring because `PhotosPage` re-rendered) |
| ~36ms | the lightbox's own JSX (`jsxDEV` 18.4, `createElement` 10.5, `ReactElement` 7.3) |
| ~12ms | the details panel body mount |

The page behind re-renders because `lightbox` is state in `PhotosPage`
(`setLightbox` on open, `history.back()`/`setLightbox(null)` on close), so the
whole grid and the toolbar are rebuilt for a surface that is behind an opaque
layer. That is group 16's file. Two things would fix the case, both outside
these three files:

1. Hold the open/close in a smaller component (or a context the grid does not
   subscribe to), so opening the lightbox does not re-render `PhotosPage` and
   its timeline.
2. Have `useDialogFocus` inert only the page container instead of `#root`, or
   set `inert` before the commit rather than in an effect that then focuses.

On the reference build the open's long task is 53ms and its missed frames are
3; both are marginal, and the map/panel work this group removed from the open
(above) is not in that build's number.

### The map's first mount is still a long task (details panel)

After the fix the map is built 320ms after details open, once: dev
67-109ms (StrictMode initialises Leaflet twice), and it is the whole remaining
failure of `lightbox/info-open` (2-3 missed frames and a 67-109ms task in every
run). The panel glide itself is clean: frames are 17ms until the map mounts,
layout for the 700ms window is 12-19 layouts / 5-20.8ms (about 0.3ms per frame
for the width transition), and the production build passed the case with 1
missed frame and no long task when the map was already mounted.

Options for the integrator, none of which I could take without changing what
the panel shows:

- mount the map from `requestIdleCallback` after the glide (it then never
  competes with a scroll, but still costs its task);
- show a static map image (or no map) until the user interacts with the
  section, and load Leaflet on demand;
- accept a slower first details open: the map is content the user asked for.

### Details close: one run in three shows a 66.7ms frame, no long task

`lightbox/info-close` passes in production (16.8ms max, 0 missed) and in two of
three dev runs (33.3ms, 1 missed); one loaded run showed 66.7ms and 2 missed
frames with 4.2ms of layout and 4.4ms of style for the whole window. That is a
paint/compositor frame while the 360px panel gives its width back to the stage
and the fitted photo is re-rasterised at a new size, not a script or layout
cost. The brief's remedy for a width transition is to move it to
`transform`/`opacity`, which here would mean the panel overlays the photo
instead of pushing it - a design change, not a fix.

### Observed, not fixed: the mini map does not follow the photo

`MapContainer`\'s `center` is an initial value in react-leaflet; a next-photo
with details open re-renders the markers but never recentres the map, so after
browsing the panel can show the location of an earlier photo. It is a
correctness issue in `PhotoInfoPanel.jsx`, not a frame cost, and fixing it means
a small `useMap()` child that calls `map.setView([lat, lon], zoom, { animate:
false })` on change (animation would put a Leaflet pan on the next/prev path).
Left out of this pass on purpose; noted so it is not lost.

### No zoom to measure

As stated at the top: the lightbox has no zoom/pan-on-zoom, so `js:lightbox-zoom`
is unimplemented and unclaimed. The pan that does exist (swipe between photos)
is clean on both rasters: 16.8ms max, 0 missed frames, 0 long tasks on the
reference build, GPU and software alike, and 0-1 missed frames on the dev
server. If a zoom is added later, the path to keep is the one this file already
uses for the track and the grow: a `transform` on the media element (never the
layer, which has no filter or shadow), written from a pointer handler or a
`transition`/WAAPI - and it should be measured at 4x CPU and on software, since
a scaled full-screen photo is the app's biggest raster surface.

## Harness notes

- **Role locators inside a trigger are expensive here.** My first probe used
  `getByRole("button", { name: "Photo details" })`; on a page with a 60-photo
  timeline that produced 318ms long tasks from accessible-name computation
  (`isElementHiddenForAria`, `getTextAlternativeInternal`,
  `computeAccessibleNameComposite`, `queryAll`). The cases use
  `locator('[aria-label="Photo details"]')` instead. Other case files that use
  `getByRole` in a trigger on a large page may be measuring Playwright.
- **Inline transitions arrive unnamed.** The grow is an inline `transition` on
  the `<img>`, so `sample.js` records it as `transform` / `opacity` with an
  empty recipe, and `js:lightbox-media-grow` can never appear in the sampled
  animations. The runner only enforces `m-` claims, so `covers` is honest, but
  the results row does not name the grow; the proof is the `transform`
  transition on `img.absolute.inset-0` (450ms) in every open row.
- **The fake's media cannot test decode cost.** Gallery photos are tiny inline
  SVG data URLs, so the grow measures the transform, never a 50-megapixel
  decode; `gallery/extreme-sizes` only changes metadata. The video cases have
  no real file, so they measure the error notice, not a playing video. The
  brief's "large photo" and "video decodes" are not reachable on the fake and
  would need real lunad media.
- The dev server reloaded mid-case twice during the pass (other workers saving
  files). `lightbox/next-arrow` records that as an explicit error ("the page
  reloaded (dev-server HMR) inside the measured window") rather than a false
  pass.

## Files

- `luna/web/perf/motion/cases/17-lightbox.js` - the nine cases.
- `luna/web/src/components/photos/PhotoLightbox.jsx` - stable panel callbacks,
  no forced layout on mount.
- `luna/web/src/components/photos/PhotoInfoPanel.jsx` - deferred map mount with
  a same-size placeholder, canvas map markers, memoized body frozen while the
  panel is closed.

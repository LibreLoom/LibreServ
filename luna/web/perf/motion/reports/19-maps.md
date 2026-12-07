# Group 19: maps

`luna/web/src/components/photos/PlacesMap.jsx`, `GeozoneMap.jsx`,
`MapAreaDraw.jsx`, `MapAreaFields.jsx`: `js:places-map` (Leaflet zoom/pan,
clustering, the Places tab and the photo info panel's mini map) and
`js:map-area-draw` (drawing a geozone rectangle with the mouse).

The map is a Leaflet 1.9.4 surface with a real OpenStreetMap raster tile layer
over the network, so these cases carry real tile decode and paint. Every number
below is GPU raster through ANGLE (the harness default; `LUNA_MOTION_SOFTWARE`
was not used). CPU throttle 1x.

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=maps/ LUNA_MOTION_REPEAT=3 npm run perf:motion
```

- Dev server `http://127.0.0.1:5199` (StrictMode, unminified), and the existing
  production preview at `http://127.0.0.1:5202` (built before this group's edit;
  it is the "before" tier for the fix below).
- Seven full harness runs: `g19-a` (single run per case, 05:55Z, before the fix),
  `g19-b` (worst of 3, before, 06:09Z), `g19-c` (worst of 3, after, 06:25Z),
  `g19-d` (single run, after, 06:35Z), `g19-e` (worst of 3, after, 06:37Z),
  `g19-f` (worst of 3, after, 07:11Z) and `g19-g` (worst of 3, after, 07:16Z, in
  the quietest window). `g19-f` was the first run with `maps/places-pan-drag`
  scored through `allowNoAnimation`. The machine was shared with several other
  workers' browsers the whole time; load average was **6-28 on 8 cores**
  (`g19-c` ran at 28, `g19-b` at 19-22, `g19-d`/`g19-e`/`g19-f` at 13-17,
  `g19-g` at 6-10). That is well above the noise floor the other reports
  describe: the load alone decides most of the verdicts, which is why the same
  cases pass in `g19-g` and fail in `g19-c`.
- Because load alone decides the harness verdict here, this report also carries
  a single-run instrumented measurement per case (frames, every frame over 24ms,
  every long task, and every `sessionStorage` write, all stamped relative to the
  trigger), on both tiers. That is the evidence for what the map actually costs.

### A note on the numbers that are not the app

With `gallery/places-many` the fake lunad's world is 4,000 photos and it
persists **5,195,840 characters** to `sessionStorage` 300ms after the last
request (`boot.js` `keepWorld` subscribes to every request and re-arms the
timer). One save costs **169-326ms** (a measured 200-206ms write inside a
250-300ms task in three separate runs on both tiers). The photos page polls
`/api/v1/photos/status` every 8 seconds when idle, and the Places query runs when
the tab opens, so on that scenario a save lands inside most 1.4-2.4s windows. It
is a dev-fake artifact, not the app: the profile of the open interaction on the
production bundle attributes 266.9ms to `setItem` and 120.9ms to the boot
`exportState`/`stringify` on top of the map's own work.

The harness also shares one output file: `web-motion-latest.json` is rewritten by
whichever worker finishes last (I read another group's run out of it once). Use
the timestamped run file, not `latest.json`.

## Harness table

Dev server `:5199`, worst of 3 runs, after the fix (`g19-g`, 07:16Z), load
average 6-10 (the quietest window of the pass). GPU raster through ANGLE, CPU 1x.

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Places tab open (chunk + Leaflet init + fitBounds + first tiles) | `maps/places-open` | 16.7 | 33.3 | 116.7 | 8 | 119ms | 40 / 69.1ms | 83 / 75.7ms | fail |
| Wheel zoom, two steps | `maps/places-zoom-wheel` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 13 / 3.7ms | 76 / 25.4ms | **pass** |
| Button zoom, + then - | `maps/places-zoom-buttons` | 16.7 | 16.8 | 50.0 | 2 | 0ms | 18 / 13.1ms | 84 / 84.0ms | fail |
| Pan drag (JS-driven, `allowNoAnimation`) | `maps/places-pan-drag` | 16.7 | 16.8 | 66.7 | 1 | 0ms | 5 / 12.5ms | 63 / 70.8ms | fail (one frame) |
| Cluster expand (dblclick, popup + `setView`) | `maps/cluster-expand` | 16.7 | 16.8 | 83.4 | 2 | 59ms | 31 / 16.8ms | 74 / 50.1ms | fail |
| Draw a custom area (pencil + drag) | `maps/draw-area` | 16.7 | 16.8 | 50.0 | 1 | 50ms | 62 / 12.1ms | 66 / 13.3ms | fail |
| Draw a geozone in the filter sheet | `maps/geozone-draw` | 16.7 | 16.7 | 183.3 | 2 | 165ms | 24 / 5.0ms | 42 / 13.3ms | fail |
| Photo info mini map, wheel zoom | `maps/info-map-zoom` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 10 / 4.4ms | 67 / 33.3ms | **pass** |

Per-run maxima / missed frames (`g19-g`'s three runs):

- places-open 116.7/8, 83.4/4, 100.1/8
- zoom-wheel 16.8/0, 16.8/0, 16.8/0 (all pass)
- zoom-buttons 16.8/**0** (**pass**), 50.0/2, 33.3/2
- pan-drag 16.8/**0** (**pass**), 66.7/1, 16.8/**0** (**pass**)
- cluster-expand 83.4/2, 66.6/1, 66.7/1
- draw-area 50.0/1 (**pass**), 33.4/1 (**pass**), 33.4/2
- geozone-draw 183.3/2, 66.8/2, 83.4/2
- info-map-zoom 16.8/0, 16.8/0, 16.8/0 (all pass)

The two zoom paths and the info mini map are clean here: the wheel zoom and the
mini map held 16.8ms in every run, and the button zoom lost one run to two 33-50ms
frames. The pan passed its first and third runs and lost the middle one to a
single 66.7ms frame with no long task (over the 60ms stutter line, which is why
the worst-of-three rule reports a fail); in `g19-f` (load 13) all three pan runs
passed. What is repeatable is the Places tab's mount (76-119ms task and 83-117ms
frames every run), the cluster expand (one 66-83ms frame every run), and the
filter sheet's geozone draw (one 67-183ms frame and an 81-165ms task every run).

### Under load

The same command at load 28 (`g19-c`) turns every row red, the map included (the
pan was not yet scorable when that run was taken, so it has no row there):

| Case | max | missed | longest task |
|---|---|---|---|
| `maps/places-open` | 383.4 | 12 | 306ms |
| `maps/places-zoom-wheel` | 116.8 | 11 | 55ms |
| `maps/places-zoom-buttons` | 116.6 | 17 | 62ms |
| `maps/cluster-expand` | 199.9 | 9 | 137ms |
| `maps/draw-area` | 150.0 | 14 | 148ms |
| `maps/geozone-draw` | 266.6 | 6 | 234ms |
| `maps/info-map-zoom` | 200.0 | 12 | 90ms |

That run is the machine, not the map: the same builds measure 16.8ms maxima in
`g19-f`'s clean runs. It is in the report because the harness's pass line cannot
tell the two apart.

## What the map itself costs (instrumented, one run per case)

A throwaway Playwright script (same interactions as the cases, not checked in)
recorded every rAF interval, every long task and every `sessionStorage` write
relative to the trigger. This is the table to read when the harness verdict above
disagrees with itself.

| Case | Tier | frames | p50 | max | frames over 24ms | long task(s) | in-window save |
|---|---|---|---|---|---|---|---|
| places-open | dev | 38 (starved) | 17 | 450 | 15 | 437, 107, 64, 269, 71, 74, 177, 87 | 200ms |
| places-open | prod | 71 | 17 | 300 | 9 | 159, 74, 90, 299, 60 | 206ms |
| zoom-wheel | dev | 102 | 17 | 100 | 15 | 51 | none |
| zoom-wheel | prod | 101 | 17 | 50 | 8 | none | none |
| zoom-buttons | dev | 103 | 17 | 33 | 3 | none | none |
| zoom-buttons | prod | 106 | 17 | 17 | 0 | none | none |
| cluster-expand | dev | 89 | 17 | 133 | 5 | 82, 60 | none |
| cluster-expand | prod | 95 | 17 | 67 | 1 | none | none |
| draw-area | dev | 160 | 17 | 17 | 0 | none | none |
| draw-area | prod | 166 | 17 | 33 | 1 | none | none |
| pan-drag | dev | 99-107 | 17 | 33 | 0-2 | none | none |
| info-map-zoom | dev | 108 | 17 | 17 | 0 | none | none |
| info-map-zoom | prod | 108 | 17 | 17 | 0 | none | none |

The 38-frame dev `places-open` run is the machine at load 23 starving the
sampler itself (21fps); its long-task list is the page still working.

### What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `maps/places-open` | `gallery/places-many`, `/photos` | click the Places segment | 1800ms |
| `maps/places-zoom-wheel` | `gallery/places-many`, `/photos#places` | two wheel ticks over the map centre, 320ms apart | 1400ms |
| `maps/places-zoom-buttons` | same | `+` then `-` on the Leaflet control | 1400ms |
| `maps/places-pan-drag` | same | real `page.mouse` drag across the tiles | 1400ms |
| `maps/cluster-expand` | same | real double-click on a numbered cluster | 1600ms |
| `maps/draw-area` | same | pencil, then an 18-step `page.mouse` drag box | 2200ms |
| `maps/geozone-draw` | `gallery/normal`, `/photos` | Filters, scroll to "Where", an 18-step drag box | 2400ms |
| `maps/info-map-zoom` | `gallery/normal`, `/photos` | open a photo, its details, wheel zoom the mini map twice | 1400ms |

### Verdict per animation

- **Zoom (wheel and buttons).** Leaflet's zoom is a 250ms `transform` transition
  on `.leaflet-tile-container`, the `.leaflet-proxy` and the marker SVG pane
  (`svg.leaflet-zoom-animated 1436x578`), plus the permanent cluster-count
  tooltips. Production: `zoom-buttons` was a clean 17ms max over 106 frames with
  no long task, `zoom-wheel` had eight 33-50ms frames and no long task (new
  raster tiles at the next level). The only per-frame work on this path was the
  tile fade (fixed below). `zoomAnimation` is worth keeping: it is the
  interaction itself, it produced no long task, and the per-frame cost that did
  show up was the fade, not the scaled tile container.
- **`markerZoomAnimation`** only applies to DOM `L.Marker` icons; this map uses
  `CircleMarker` (SVG, scaled with the pane) and has no DOM markers, so the
  option never runs here. Left at its default.
- **`fadeAnimation`** ran a per-frame opacity loop on every loading tile; see the
  fix. Turning it off removed 500-700 opacity writes and 54-82ms of style
  recalculation per two-step zoom, with no visible cost on a raster base map.
- **Cluster expand.** One dblclick opens the place popup (Leaflet's popup fade
  plus `m-late` on the card) and starts one animated `setView` to the
  expansion zoom; the cluster list is rebuilt at `zoomend`. Production: one 67ms
  frame, no long task. Dev: two tasks of 82ms and 60ms (React dev building the
  popup and the new marker list) and a 133ms frame.
- **Draw a custom area.** `MapAreaDraw` writes the pointer position into React
  state on a rAF; each commit rewrites the Rectangle's SVG `d`. One forced
  layout per pointer frame comes from `map.mouseEventToLatLng` →
  `getBoundingClientRect` on the container (18 layouts over the drag), and the
  pill's `useSmoothResize` width glide adds one more while it runs. The drag
  itself is clean: 0 frames over 24ms across 160 dev frames and 166 production
  frames, no long task. Releasing the pointer is the borderline moment: it
  commits the drawn state (the pill swaps content, the box is kept as `value`,
  the width glide restarts) and that costs 56-96ms in the dev build. It is
  intermittent (one of three standalone rounds; one to three of the harness
  runs) and produced no long task on the production bundle, so it is React dev
  work plus the pill, not the rectangle.
- **Draw a geozone (filter sheet).** The same gesture inside `GeozoneMap` at the
  bottom of the filter sheet. Drawing is cheap (24 layouts / 4.5ms in `g19-d`),
  but releasing the pointer costs one 116-166ms frame in every `g19-e` run and
  two of the three `g19-f` runs, because the box is applied to the sheet's draft
  filters and the whole `PhotosFilterSheet` re-renders: a pointerup profile
  attributes 67.8ms of self time to `jsxDEV` (React's dev build rebuilding the
  sheet) and 4.6ms to `GeozoneMap` itself, and the m-indicator (the segmented
  control flipping to "Pan map") is the only thing the sampler sees. That is
  group 16's file, not this one.
- **Photo info mini map.** A canvas-backed Leaflet map (`preferCanvas`) inside
  the detail panel; wheel zoom was 17ms max on both tiers. The panel already
  defers the map mount by 320ms so its init misses the width glide
  (`PhotoInfoPanel.jsx`, group 17's file).
- **Pan.** Direct manipulation: Leaflet writes a translate on the map pane per
  pointer frame, and the release inertia is a `PosAnimation` rAF loop. There is
  no Web Animation to sample, so the case declares `allowNoAnimation: true` and
  the harness marks the row `js_driven`; pacing is still enforced. It is the
  cheapest animation in this group: `g19-f` passed all three runs, `g19-g`
  passed two and lost one to a single 66.7ms frame, and the hand measurement
  below matches.

## Defect and fix: the tile fade

**Cause.** `TileLayer`'s `fadeAnimation` (Leaflet's default) fades every tile in:
`GridLayer._tileReady` calls `setOpacity(tile.el, 0)` and schedules
`_updateOpacity`, which rewrites `style.opacity` on every loading tile once per
frame for 200ms. On a 1200x515 map a zoom level is 15-30 tiles, so a two-step
zoom runs a JS rAF loop over hundreds of style writes on large raster layers.

**Fix.** `fadeAnimation={false}` on the `TileLayer` in `PlacesMap.jsx` and
`GeozoneMap.jsx`, with a comment saying why. Tiles paint at full opacity as they
arrive. Measured with a runtime toggle of `options.fadeAnimation` and
`_fadeAnimated` on the production preview (two interleaved pairs, one zoom in
and one zoom out each, MutationObserver on the map pane subtree plus
`Performance.getMetrics`):

| | style writes | of which opacity | style recalcs | style time | task time |
|---|---|---|---|---|---|
| fade on, pair 1 | 789 | 714 | 56 | 104ms | 367ms |
| fade off, pair 1 | 22 | 0 | 28 | 50ms | 179ms |
| fade on, pair 2 | 588 | 513 | 52 | 119ms | 365ms |
| fade off, pair 2 | 22 | 0 | 21 | 37ms | 169ms |

A trace of the same zoom pair agrees on the rAF loop: `FireAnimationFrame` 20
events / 83.7ms with the fade and 7 events / 115.1ms without it, and
`UpdateLayoutTree` 49 / 91.0ms down to 44 / 77.6ms. So the change removes about
190ms of main-thread task time and 54-82ms of style recalculation per zoom pair.

**Honest limit.** The harness cannot isolate the fix from the load: `g19-b`
(before the fix) and `g19-d` (after) never ran on the same machine state, and in
`g19-d` both zoom cases pass at 16.8ms max with the fade gone while `g19-a`
(before) had the wheel zoom at two missed frames and a 50ms max. I do not claim
that pass for the fix. What the interleaved A/B above shows is the structural
cost the change removes: about 190ms of main-thread task time and 54-82ms of
style recalculation per two-step zoom, which is headroom for the phones and
tablets the map is used from, where every fade frame is also a raster of a full
tile.

## Unfixed and attributed

### `maps/places-open` is a genuinely heavy mount

Opening the Places tab builds Leaflet, requests and decodes a screenful of
tiles, runs the first animated `fitBounds` and mounts the clusters, while the
Photos page slides. On the production bundle the open costs three tasks of
159ms, 74ms and 90ms plus a 60ms one after the persist, and the CPU profile
attributes the map's share to `getSize` (44.7ms of forced layout during init),
leaflet's anonymous init (44.1ms), `appendChild` of the tile elements (37.2ms),
`bindTooltip` for the eight permanent cluster tooltips (17.2ms) and
`_updateLevels` (15.9ms); `SlidePages`' `readY` (31.9ms) is the page transition's
own scroll measurement, group 08's file. The 299ms task is the fake's save (its
206ms `setItem` sits inside it); the dev run's 437 and 450ms tasks are the same
save plus the dev build's extra work.

Nothing in `PlacesMap` can avoid Leaflet's init cost. The one lever would be to
mount the map a frame or two after the segment change (the filter sheet already
delays its map by 250ms and the info panel by 320ms), but the map *is* the
Places page, so the page would show an empty card for the delay. I left it
alone rather than trade a visible empty state for a shorter task.

### The pan is JS-driven, and now scored

A pan has no animation object at all: Leaflet's `Draggable` writes the map pane's
`transform` on every pointer frame, and even the release inertia
(`Map.Drag._onDragEnd` → `map.panBy({animate:true})`) is a `PosAnimation` rAF
loop, not a CSS transition or Web Animation, so `document.getAnimations()` stays
empty. The case therefore sets `allowNoAnimation: true` (the harness records it
as `js_driven` and still enforces frame pacing, long tasks and page errors).

Harness, `g19-g` (load 6-10, worst of 3): 16.7 / 16.8 / 66.7ms, 1 missed frame,
no long task, 5 layouts / 12.5ms; two of the three runs were clean (16.8ms max,
0 missed) and the third had a single 66.7ms frame, which is over the 60ms
stutter line, so the worst-of-three rule records a fail. In `g19-f` (load 13) all
three runs passed (33.3/1, 16.8/0, 50.1/1), and a standalone repeat of the same
gesture measured 99-107 frames with no long task in all three rounds. The row
shows `delay -1` and `an 0`, which is correct for a `js_driven` case: there is no
animation start to measure, so the whole window is paced.

The hand measurement that motivated the change, on the dev server with 24
synthetic moves (`page.mouse` down, 24 `move`s, up): 85 frames, p50 16.7ms,
p95 16.7ms, max 16.8ms, **0 missed**, no long task, 4 layouts / 1.3ms.

### Harness gaps found

- The first gap this group hit is fixed: a JS-driven interaction with no
  CSS/WAAPI animation (this pan; the whiteboard and canvas groups will hit the
  same wall) is now a scored case through `allowNoAnimation: true`, and the row
  carries `js_driven: true`. `maps/places-pan-drag` is its first user here.
- `recipeOf` names an animation by the target's `m-*` class, so every Leaflet
  transition is recorded with `recipe: ""` and `js:places-map` never appears in
  a result row. The runner only validates `m-` claims, so the `js:` claims work,
  but the recorded recipes under-report what ran (same as group 04's note).
- `web-motion-latest.json` is a single shared file; with 32 groups running at
  once it is whichever run finished last. Each worker should read its own
  timestamped file.

## Scenarios and reachability

- `gallery/places-many` (`/photos#places`, 4,000 photos) is the only fake
  scenario with more than a couple of distinct places: eight places whose
  clusters split as you zoom, which is what `cluster-expand` needs. The 5.2MB
  fake world is the price (see above).
- `gallery/normal` groups into **two** places (Paris and Tokyo) because the fake
  rounds coordinates to one decimal, so it proves the map, zoom and draw but not
  clustering; `maps/geozone-draw` and `maps/info-map-zoom` use it to stay off
  the fake's save.
- `gallery/odd-exif` in the fake has odd dates, cameras and sizes but **no bad
  coordinates**; `PlacesMap`'s `Number.isFinite` filter never gets a case. It is
  not worth a case on its own (the filter is one `Array.filter`), so I did not
  add one rather than claim an animation I cannot see.
- `gallery/huge-library` (30,000 photos) was not used: the fake would stringify
  a world of roughly 40MB on every lull, which measures the fake far more than
  the map.
- `gallery/places-fails` is `realLunadOnly` in the scenario table (the error
  state depends on the daemon) and has no animation.

## Files

- `luna/web/perf/motion/cases/19-maps.js` - eight cases, all scored (the pan is
  `allowNoAnimation`, not skipped).
- `luna/web/src/components/photos/PlacesMap.jsx` - `fadeAnimation={false}`.
- `luna/web/src/components/photos/GeozoneMap.jsx` - `fadeAnimation={false}`.
- `MapAreaDraw.jsx` and `MapAreaFields.jsx` are measured but unchanged.

Recommended for the integrator, outside this group: add `fadeAnimation={false}`
to the `TileLayer` in `PhotoInfoPanel.jsx` (group 17's file) so the info panel's
mini map stops running the same per-frame opacity loop; and consider a smaller
fake world for the places scenarios, or skipping `keepWorld` above a size
threshold, so this scenario stops costing every group 200-300ms per window.

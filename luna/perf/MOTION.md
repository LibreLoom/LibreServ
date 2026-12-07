# Luna web animation pass

Every animation in the Luna web UI, measured while it plays, on a machine
emulating a slow one. The harness is `luna/web/perf/motion.spec.js`; the group
plan and per-group evidence are in `luna/web/perf/motion/`.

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
and still hold 60fps.

## How it measures

- Frame intervals: `requestAnimationFrame` timestamps for the sampled window.
- What animated: `transitionrun` / `animationstart` events (cheap, and they
  name the property), plus three `document.getAnimations()` samples for Web
  Animations. The probe deliberately does not call `getAnimations()` per frame:
  inside a large dialog that alone cost 60ms a frame and faked a 12fps page.
- Blocking work: a `longtask` PerformanceObserver.
- Layout/style cost: `Performance.getMetrics` deltas across the window.

Each result row carries the frame p50/p95/max, missed frames, the longest task,
layout and style counts, and every animation seen with its recipe, properties
and target size. Results: `luna/perf/results/web-motion-*.json`.

## Environment

Measured on an 8-core Intel i7-1185G7 with the host's Intel Iris Xe GPU
(Chromium 156 through ANGLE), 1280×800, against the fake lunad in the page.
The GPU matters: headless Chromium otherwise falls back to SwiftShader, where
a masked moving layer costs several times what it does on any real device. Both
rasters are available (`LUNA_MOTION_SOFTWARE=1`), and a failure that only shows
up in software is reported as a rasterizer limit, not as a defect.

The reference device for Luna is much slower than this machine, so the pass
also runs at 4× CPU throttle (CDP), which is the slow-hardware tier.

## Tiers

- **Dev server** (`npm run dev`): StrictMode and unminified React, used for
  iteration. Pessimistic and noisy under load.
- **Production bundle with the fake** (`npm run perf:motion:build` +
  `perf:motion:serve`): the numbers of record. `vite build` always resolves
  `import.meta.env.DEV` to false, which strips the dev-only fake; the perf
  config re-enables it for this build only. It also aliases `agentation`, the
  dev toolbar, to nothing: its route timers measured 88–164 ms per navigation
  and landed inside the page-enter frames. It is never used by `npm run build`
  or a release.
- **CPU throttle** 1x and 4x (CDP). 4x is the slow-hardware tier.

## Reproduce

```sh
cd luna/web
npm run perf:motion:build && npm run perf:motion:serve &
LUNA_MOTION_BASE_URL=http://127.0.0.1:5201 LUNA_MOTION_REPEAT=3 npm run perf:motion
node perf/motion/coverage.mjs
node perf/motion/idle.mjs --base http://127.0.0.1:5201
```

Run one at a time: frame pacing is only comparable when nothing else draws.

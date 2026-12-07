# Group 05 — Toasts

Owned files: `shared/ui/components/common/Toaster.jsx`, `shared/ui/context/ToastContext.jsx`.
Recipes: `m-toast`, `m-toast-row`, `m-toast-ring`, `m-clamp`.
Cases: `luna/web/perf/motion/cases/05-toasts.js`.

All numbers are frame pacing from the harness. Two tiers were measured:

- **Production bundle** — the shared minified snapshot at
  `http://127.0.0.1:5202` (no StrictMode, no jsxDEV), `LUNA_MOTION_REPEAT=2`.
  This is the tier that says whether the animation itself holds 60fps.
- **Dev server** — `http://127.0.0.1:5199` (StrictMode, unminified), the same
  cases, `LUNA_MOTION_REPEAT=1` unless noted. These are the pessimistic numbers
  asked for; they also carry every other group's browser on the same 8-core
  machine (load average 4-14 during the pass).

## Cases

| Case | Scenario and interaction | Proves |
|---|---|---|
| `toasts/enter` | Settings -> About, Updates section opened, flip Update channel Stable -> Beta: the save's success toast arrives | `m-toast` entrance |
| `toasts/ring` | The same flip, sampled for 3600ms: the ring's full 3s run, the exit and the 420ms removal | `m-toast-ring` from start to finish |
| `toasts/stack-exit` | Four toasts in the corner, dismiss the **top** one: the three rows below fold up | `m-toast-row` height fold + `m-toast` exit, with a full stack to move |
| `toasts/exit-arrive` | Three toasts, dismiss one and raise another in the same window | `m-toast-row` and `m-toast` together, the pair a person actually sees |
| `toasts/at-rest` | Four toasts sitting still for 500ms, nothing pressed | the rings' steady cost with no interaction in the window |
| `toasts/clamp-expand` | Photos, five photos selected, Favorite fails partway (the fake's own 70-character message), click the toast to open it | `m-clamp` (38.4px -> 57.75px max-height) on a three-line message |
| `toasts/swipe-dismiss` | One toast, drag it 140px right with the mouse and let go | the gesture's transform/opacity snap-out plus the row fold |

The clamp case uses the fake's own failure text for
`gallery/bulk-favorite-fails-partway` ("Luna couldn't finish that. Some photos
were changed before it stopped."). At the toast's 380px cap it wraps to three
lines, which is what makes the clamp run at all: two lines is the trimmed state.

## Results: production bundle (primary)

Two runs each; the harness reports the worst.

| Animation | Case | p50 | p95 | max | missed | pace p95 | pace missed | start delay | longest task | layout | style | Result |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| entrance | `toasts/enter` | 16.7 | 16.8 | 16.8 | 0 | 16.7 | 0 | 71ms | 0 | 2 / 0.9ms | 34 / 24.4ms | pass |
| time ring, 3.6s | `toasts/ring` | 16.7 | 16.7 | 16.8 | 0 | 16.7 | 0 | 52ms | 0 | 19 / 4.7ms | 197 / 28.9ms | pass |
| stack fold | `toasts/stack-exit` | 16.7 | 16.8 | 16.8 | 0 | 16.8 | 0 | 38ms | 0 | 17 / 4.2ms | 44 / 7.9ms | pass |
| exit + arrival | `toasts/exit-arrive` | 16.7 | 16.8 | 16.8 | 0 | 16.8 | 0 | 32ms | 0 | 18 / 4.9ms | 45 / 10.6ms | pass |
| ring at rest (x4) | `toasts/at-rest` | 16.7 | 16.7 | 16.8 | 0 | 16.7 | 0 | — | 0 | 0 / 0ms | 32 / 7.9ms | pass |
| clamp open | `toasts/clamp-expand` | 16.7 | 16.8 | 16.8 | 0 | 16.8 | 0 | 30ms | 0 | 17 / 5.2ms | 18 / 3.5ms | pass |
| swipe out | `toasts/swipe-dismiss` | 16.7 | 16.8 | 16.8 | 0 | 16.7 | 0 | 246ms | 0 | 20 / 5.0ms | 39 / 9.9ms | pass |

Every frame in every run is one 60Hz interval. No case has a task over 50ms.
(The single exception was `toasts/ring` in one busy batch run, noted below.)

## Results: dev server (pessimistic)

One run each, in two batches, load average 6-10.

| Animation | Case | p50 | p95 | max | missed | pace p95 | pace missed | start delay | longest task | layout | style | Result |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| entrance | `toasts/enter` | 16.7 | 16.8 | 33.4 | 1 | 16.8 | 1 | 81ms | 0 | 2 / 0.8ms | 33 / 10.4ms | pass |
| time ring, 3.6s | `toasts/ring` | 16.7 | 16.8 | 50.0 | 3 | 16.8 | 3 | 129ms | 53 | 20 / 5.2ms | 194 / 29.3ms | fail |
| stack fold | `toasts/stack-exit` | 16.7 | 16.8 | 16.8 | 0 | 16.8 | 0 | 38ms | 0 | 17 / 4.8ms | 43 / 8.9ms | pass |
| exit + arrival | `toasts/exit-arrive` | 16.7 | 33.4 | 49.9 | 3 | 33.4 | 3 | 67ms | 56 | 18 / 4.9ms | 43 / 11.7ms | fail |
| ring at rest (x4) | `toasts/at-rest` | 16.7 | 16.7 | 16.8 | 0 | 16.7 | 0 | — | 0 | 0 / 0ms | 32 / 9.0ms | pass |
| clamp open | `toasts/clamp-expand` | 16.7 | 16.7 | 16.8 | 0 | 16.7 | 0 | 31ms | 0 | 16 / 5.5ms | 17 / 3.4ms | pass |
| swipe out | `toasts/swipe-dismiss` | 16.7 | 16.7 | 16.8 | 0 | 16.7 | 0 | 268ms | 0 | 19 / 4.1ms | 36 / 9.1ms | pass |

`toasts/ring` is the wide window (212-217 frames), so it catches whatever else
the machine does: dev missed 3 in the batch run at 3400ms, 3 / 3 / 1 in a
three-repeat batch, and 3 again at 3600ms — always with `p95` at 16.8. On the
bundle it is 0 missed in its four solo runs; one batch run while the machine was
busy caught 6, with `p95` still 16.8 and no long task. Its script time in the
same 3.6s window is 194.2ms on dev and 78.4ms on the bundle, and the toaster's
own share is the 194 style recalcs / 29.3ms (0.14ms a frame, the ring). Every
window that catches a stray spike shows up as an isolated 33-66ms frame on top of
a 16.7ms median, which is why the bundle is the tier the pass line should read.

## Fixes

### 1. A toast mounted with three React commits; now one

`Toast` kept two pieces of state read only to make later renders correct:
`fullHeight` (measured once in a layout effect) and `entered` (a timer that drops
the entrance animation if the timeline stalls). Every toast therefore committed
three times — mount, measurement re-render before paint, and another ~280ms
later, while the entrance was still on screen.

- `fullHeight` is now a ref; it is only read when the toast opens, never in a
  render it would have to trigger.
- The entrance guard writes `data-entered` straight to the node; it is a CSS
  switch (`m-toast[data-entered="true"]`), not render state.

### 2. Every stack change re-rendered every toast

`Toaster` maps the list on each add and dismiss, so a plain `Toast` re-rendered
all four toasts (and their effects) in the frame where the exiting row starts
folding. The toast objects keep their identity and the three callbacks are
stable, so `Toast` is `memo`'d now: one toast changing re-renders one toast.

Dev, single runs, before -> after (both windows measured with the other groups
running on the same machine):

| Case | before | after |
|---|---|---|
| `toasts/stack-exit` | missed 2, p95 33.3, max 33.3 | missed 0, p95 16.8, max 16.8 |
| `toasts/exit-arrive` | missed 2, p95 33.3, max 33.4 | missed 1, p95 16.7, max 33.3 (a quiet 3x batch) |

`toasts/exit-arrive` is the noisiest case in the group; its dev runs after the
change were 1/0/1 missed in one three-repeat batch and 3 in the batch above with
a 56ms task, while the bundle never misses.

### 3. A resting toast no longer owns a compositing layer

The drag style always wrote `transform: translate3d(0, 0, 0)`, so every toast was
promoted to its own compositing layer for its whole life — a layer created on
mount for an element that does not move until grabbed. The transform is now
written only while a gesture owns the toast (the entrance recipe moves it with
the independent `translate` property, so nothing changes visually).

Measured with CDP `LayerTree` on one toast at rest, same page, same moment:

| | layers | painted layer area |
|---|---|---|
| with the rest transform | 12 | 5,258,512 px |
| without it | 11 | 5,242,944 px |

One 278x56 layer (15,568 px) removed. `toasts/swipe-dismiss` still passes at
16.8ms max after the change (dev and bundle); the layer is created when the drag
starts instead of when the toast mounts.

### 4. The row fold is a layout animation, and it is cheap enough

`m-toast-row` transitions `grid-template-rows` and `margin-bottom` (the CSS
lives in `motion.css`, group 32), so every frame of a fold relayouts the stack.
Measured with four toasts and three rows closing up: 17 layouts / 4.2-4.8ms over
the whole 700ms window — about 0.25ms a frame. The stack is small and fixed to
the corner, so there is nothing here worth moving to `transform`.

### 5. The time ring costs about 0.2ms a frame and stops with the toast

`toasts/at-rest` is a 500ms window with four toasts and nothing else moving:
30 frames, 0 missed, **0 layouts**, 32 style recalcs / 9.0ms on dev (7.9ms on
the bundle) — one recalc a frame, the four `stroke-dashoffset` animations.

It is not infinite and does not outlive its toast. Probing one 3s toast: at 150ms
the ring is `running` at `currentTime 183ms` with `duration 3000`; 3.6s later the
toaster is gone (`toaster: false`) and `document.getAnimations()` is empty. The
`toasts/ring` case samples that whole life and sees `m3-toast-ring` start and
finish inside the window.

## Attribution

The harness now names every animation in my group correctly, including the SVG
ring (`recipeOf()` reads `getAttribute("class")` on SVG, and skips marker
classes):

```
m3-toast-ring   ['strokeDashoffset'] -> m-toast-ring   circle.m-toast-ring.stroke-success 24x24
m3-toast-in     ['translate','opacity'] -> m-toast     div.pointer-events-auto.relative 278x56
grid-template-rows ['grid-template-rows'] -> m-toast-row div.m-toast-row 278x56
max-height      ['maxHeight'] -> m-clamp               div.m-clamp.min-w-0 238x38
rotate          ['rotate'] -> m-chevron                svg.lucide.lucide-chevron-down 14x14
```

One attribution changed with the marker skip: the toast's expand chevron used to
be reported as `m-state` (it carries `m-chevron m-state`) and is now `m-chevron`.
No case claims `m-chevron`; `m-clamp` is the one that matters there.

`m-toast-ring` is claimed by `toasts/ring`, so `coverage.mjs` no longer lists it
as uncovered.

## Not fixed

- **Stray frames on a busy machine, on both tiers.** `toasts/ring` (3.6s) and
  `toasts/exit-arrive` catch isolated 33-66ms frames while `p95` stays at 16.8.
  On the bundle every case is 0 missed except one `toasts/ring` batch run (6
  missed, `p95` 16.8, no long task) taken while another group's browser was
  starting. The dev server misses more often because jsxDEV/StrictMode makes
  every frame heavier; nothing in the toaster differs between the tiers.
  `toasts/enter`'s start delay (81ms dev, 71ms bundle) is the save round trip,
  not the animation.
- **The photos action bar in the clamp window.** `toasts/clamp-expand` also
  records `js:transform+opacity` on a 950x48 `div.pointer-events-auto.flex` —
  the selection action bar (group 18), not the toast. It is in the window
  because the toast is raised from that bar; it costs nothing measurable
  (0 missed on both tiers).

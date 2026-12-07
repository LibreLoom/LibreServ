# Group 03 — Menus and tooltips

Surfaces: the shared `Dropdown` (portal menu + rotating chevron) and
`Tooltip.jsx` (`InfoHint`, `TermHint`, action `Tooltip`, `TooltipTargets`).
Recipes: `m-menu`, `m-chevron`, `m-tooltip`. `m-origin` is a variable, exercised
through the edge cases.

Everything below was measured on the dev server (`http://127.0.0.1:5199`,
StrictMode, unminified) at the default 1x CPU, one case at a time, while other
groups were running their own browsers. Dev-server numbers are pessimistic and
the concurrent load shows up as an occasional dropped frame with no long task
and tiny layout; a case that looked suspect was re-run alone three times
(`LUNA_MOTION_REPEAT=3`) before it was called a defect.

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=03/ npm run perf:motion
```

## Results

Run `web-motion-03-final-2.json` (12 cases, 11 pass), the first full run after
the `sample.js` fix. `frames` are rAF intervals in ms over the sampled window,
`long` is the longest main-thread task, `layout` is Chrome's
`LayoutCount / LayoutDuration`. The earlier full runs (before the two component
fixes and after them) sit within a frame of these numbers; the outliers are
noted after the table.

| # | Animation | Case | p50 | p95 | max | missed | long | layout | Verdict |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Menu open (+ chevron roll) | `03/menu-open` | 16.7 | 16.7 | 16.8 | 0 | 0 | 4 / 1.3ms | pass (3/3 alone) |
| 2 | Menu close (+ chevron roll) | `03/menu-close` | 16.7 | 16.7 | 16.7 | 0 | 0 | 1 / 0.3ms | pass (3/3 alone) |
| 3 | Menu select (same value) | `03/menu-select` | 16.7 | 16.8 | 16.8 | 0 | 0 | 2 / 0.5ms | pass (3/3 alone) |
| 4 | Menu select that re-sorts the folder | `03/menu-select-sort` | 16.7 | 16.8 | 50.0 | 2 | **65** | 17 / 8.4ms | **fail** (3/3: 55, 52, 62ms long task) |
| 5 | Chevron roll only | `03/chevron` | 16.7 | 16.7 | 16.7 | 0 | 0 | 4 / 1.7ms | pass (3/3 alone: 16.7/16.8/33.3, recipe `m-chevron`) |
| 6 | Menu open near the bottom edge (flip above, origin `bottom center`) | `03/menu-edge-open` | 16.7 | 16.8 | 16.8 | 0 | 0 | 4 / 1.8ms | pass (3/3 alone, origin asserted in the case) |
| 7 | Menu close near the bottom edge | `03/menu-edge-close` | 16.7 | 16.8 | 16.8 | 0 | 0 | 2 / 0.4ms | pass (3/3 alone) |
| 8 | Heavy menu (header + segmented control + status row) open | `03/menu-heavy-open` | 16.7 | 16.8 | 33.3 | 1 | 0 | 5 / 3.2ms | pass (3/3 alone) |
| 9 | Tooltip open (TermHint, real mouse move, 180ms delay) | `03/tooltip-open` | 16.7 | 16.8 | 16.8 | 0 | 0 | 2 / 0.3ms | pass |
| 10 | Tooltip close (pointerleave + 120ms grace) | `03/tooltip-close` | 16.7 | 16.7 | 16.7 | 0 | 0 | 1 / 0.1ms | pass |
| 11 | Tooltip inside the scrolled Settings pane | `03/tooltip-in-scroller` | 16.7 | 16.7 | 16.7 | 0 | 0 | 2 / 0.7ms | pass |
| 12 | Action Tooltip (lazy controller, 400ms group delay) | `03/tooltip-action` | 16.7 | 16.7 | 16.8 | 0 | 0 | 2 / 0.3ms | pass |

Runs 03-full-1/2/3/5/6 each show one or two otherwise clean cases taking a
33-50ms frame with no long task and 1-8ms of layout, and one 03-full-5 run of
`03/menu-heavy-open` with a 67ms task that did not come back in three repeats
alone; that is the machine (other workers' browsers), not the surface.
`03/menu-open` was the one case that failed its first run on every cold suite:
the Files page does a 75ms task of its own ~880ms after load (module warm-up;
long tasks after that are absent). Its cases now use `settle: 2000`, so that
work is outside the window; 3/3 clean afterwards.

## Defects found

### 1. A menu near the viewport edge painted on the wrong side for a frame (fixed)

`Dropdown` measured its position in the layout effect of the **open** commit,
but `usePresence` mounts the portal in the **next** commit. At that first
measurement `listRef.current` is null, so the list has no height: `desiredHeight`
is 0, `flip` is false, `room` is whatever is below the trigger, and
`--m-origin` is `top center`. The real measurement then waited for the
`ResizeObserver`'s first callback -> `requestAnimationFrame` -> `updatePosition`,
which lands a frame or two later. Corrected state arrived **after**
`m3-menu-in` had already started, so the menu grew from the wrong edge and
jumped across the trigger.

Reproduced with a 1280x330 window (trigger at y 282, no room below) and
`LUNA_MOTION_CPU=4`, sampling the menu's rect every frame from the click:

Before (frames 1-4):
```
top 316  bottom 318  origin "65px 0px"    --m-origin: top center    list h 2px
top 316  bottom 318  origin "65px 0px"    --m-origin: top center    list h 2px
top  57  bottom 277  origin "65px 224px"  --m-origin: bottom center  list h 224px
top  55  bottom 278  ...
```
After:
```
top  61  bottom 274  origin "65px 224px"  --m-origin: bottom center  full height
top  61  bottom 274  ...
top  57  bottom 277  ...
```
The 61 -> 54 difference is the entrance keyframe (scale 0.95, translate -4px),
not a jump.

Fix in `shared/ui/components/common/Dropdown.jsx`:

- the positioning `useLayoutEffect` now runs in the commit that mounts the
  portal (`menuPresent`), so `updatePosition` sees the real list height and
  `room`; layout effects run before paint, so the correction is never seen;
- the listener/observer effect also depends on `menuPresent`, so the
  `ResizeObserver` actually observes the list (before this it was created while
  `listRef.current` was still null, and never attached).

At 1x the race happened to resolve before the first paint (`animationstart`
already reported `bottom center`), which is why the case passed; the 4x trace is
what exposed it. Frame pacing is unchanged by the fix (it replaces two or three
measurements per open with one): before, `03/menu-edge-open` at 1x measured
p50 16.7 / max 16.8, layout 4 / 1.8ms; after, p50 16.7 / max 16.8, layout
4 / 1.8ms, 0 missed both times.

### 2. Action tooltips never opened on hover in development (fixed)

`Tooltip` mounts its controller lazily on the first hover and replays the
wake-up through `wakeRef`, then cleared that ref. React StrictMode simulates an
unmount/remount for a newly mounted component: the controller's cleanup ran
`clearTimers()` (killing the 400ms delayed-open timer) and the second mount
replayed `wakeRef` — now `null` — so nothing re-armed. Keyboard focus still
worked (it calls `showNow` directly), which is why this survived. Sequence
recorded in dev:

```
spanEnter live=false -> ctrlMount -> replay wake=pointer -> ctrlEnter ->
scheduleShow armed=true delay=400 -> clearTimers -> ctrlUnmount -> ctrlMount ->
replay wake=null      (no popup)
```

Production builds do not double-invoke effects, so this was a dev-only
functional bug, but it made the whole action-Tooltip hover path unmeasurable and
it is one re-render away from happening for real.

Fix in `shared/ui/components/ui/Tooltip.jsx`: the trigger (not the controller)
clears the wake, and the replay no longer consumes it. Same change in
`TooltipTargets`. Hover now opens the token action labels; `03/tooltip-action`
covers it (16.7/16.7/16.8, layout 2 / 0.3ms). The existing guards are untouched:
leave/blur/stray still clear the wake, so a pointer that leaves during the delay
still aborts the open.

### 3. Harness: SVG targets were attributed to their parent (fixed upstream)

`perf/motion/sample.js` read `className` only when it was a string, so every
`<svg class="... m-chevron">` fell through to the nearest HTML ancestor and the
chevron roll was reported as `m-state | rotate`; `m-indicator` on the Drive/New
menus and the icon spinners were unprovable for the same reason. The sampler now
reads `el.getAttribute("class")` for non-string `className` in both
`describeTarget` and `recipeOf`. Re-run alone (`web-motion-03-chevron-fixed.json`,
`03/chevron`, 3 runs):

```
m-chevron | rotate     | svg.lucide.lucide-chevron-down 14x14
m-menu    | m3-menu-in | div.m-menu.z-[100] 128x220
```

p50 16.7, p95 16.8, max 33.3, 1 missed frame, no long task, layout 3 / 1.4ms.
The `m-chevron` claim stays.

## Unfixed / not mine to fix

### `03/menu-select-sort` — the file list re-render, not the menu

Picking a different sort costs a 50-68ms main-thread task every time (3/3
repeats: 55, 52, 62ms; range across runs 50-68ms, frame max 50.0, 1-2 missed).
Controls that isolate it to `Dropdown`'s owner:

| Interaction | Script | Long task |
|---|---|---|
| `03/menu-select` (menu closes, same sort — nothing else re-renders) | 30ms | none |
| `03/menu-select-sort` (different sort) | 130ms | 62ms |
| Role Dropdown in Edit user (local state only) | 29-46ms | none |
| Same sort change in `files/thousands` (5,000 files) | 296ms | 142ms |

So `handleSelect` -> `onChange` -> `changeSort` -> the `FileBrowser` commit is the
cost, and it grows with the folder. The menu's own work (close, chevron, focus)
is the 30ms figure. **Owner: group 12, `FileBrowser.jsx` `changeSort`** (state
at line ~906): a different sort costs 130ms of script / 62ms task on the
two-file Documents folder and **296ms of script / a 142ms task in the
5,000-file `files/thousands` folder**. The fix there is to make the re-sort
non-urgent (`startTransition` around `setSortKey`, or render the list from the
deferred value in a transition that can yield) rather than in the Dropdown. I
did not edit it.

For group 01's `useSmoothResize`: the trigger's label swap does run its 250ms
width transition inside this window, and it accounts for the 17 layout passes /
8.4ms; the 57-65ms task is script (the list commit), not layout, so the hook is
not the cause and needs no change here.

## What the surfaces actually do (measured, no defect)

- **Edge flip.** At 1280x330 the menu's `--m-origin` is `bottom center`, it is
  drawn above the trigger (bottom 277 ≤ trigger top 282), and the case asserts
  both. At 1280x800 the same trigger gives `top center` below it.
- **Close lifetime.** Menu: click -> `data-state="closed"` at ~27ms -> opacity 0
  at ~127ms (100ms `m3-menu-out` + a frame) -> portal removed at 154ms
  (100ms exit + 40ms `usePresence` slack). Nothing stays mounted longer than
  the recipe needs, and it is `inert` while leaving.
- **Tooltip lifetime.** Pointer leave -> 120ms leave grace -> 100ms fade -> node
  removed at 272ms. The fade is opacity-only; no transform, filter or
  backdrop blur.
- **Tooltip in a scrolled container.** With the Settings pane scrolled 60px the
  hint sits at y 95; the popup is placed below it (above would not fit), gap
  8px, inside the viewport. `position: fixed` is recomputed from the trigger's
  rect on the scroll rAF, so no stale placement.
- **Heavy menu.** The Photos "More options" menu mounts 59 nodes (header,
  `SegmentedControl` + indicator, status row, 3 items) in one commit;
  16.7/16.7/33.4 in three repeats alone, layout 5 / 2.6ms.
- **No huge option lists are reachable on the fake.** The widest are the
  Photos camera facets (4 bodies) and the form variable pickers; the menu's cost
  is in the commit that opens it, not in the option count.
- **`TooltipTargets` (SQLite grid) is not reachable on the fake** — no scenario
  opens a SQLite file — so its hover plumbing is unmeasured. It shares
  `TooltipController` and the `m-tooltip` fade with the cases above; only the
  single host-level listener differs. Left out rather than faked.

## Files changed

- `shared/ui/components/common/Dropdown.jsx` — measure after the portal mounts;
  observe the menu list.
- `shared/ui/components/ui/Tooltip.jsx` — the trigger owns the wake; the
  controller replays it on every mount.
- `luna/web/perf/motion/cases/03-menus-tooltips.js` — 12 cases.
- `luna/web/perf/motion/reports/03-menus-tooltips.md` — this report.

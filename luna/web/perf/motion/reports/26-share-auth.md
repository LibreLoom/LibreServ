# Group 26: sign-in, 404 and the share pages

Owned files: `luna/web/src/pages/{LoginPage,NotFoundPage,PublicSharePage,SharedPage}.jsx`,
`luna/web/src/components/share/*`. Recipes: `m-clamp-fade`, `m-slow-fade`,
`m-late`, `m-dialog`; JS: the sharing sheet's roster mount and the Shared
page's filtered table.

Cases: `luna/web/perf/motion/cases/26-share-auth.js`, ids under `auth/`,
`notfound/`, `share/`, `shared/`, `public/`.

```sh
cd luna/web && LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=auth/,notfound/,share/,shared/,public/ npm run perf:motion
```

## How this was run

- **Tier: dev server** `http://127.0.0.1:5199` (React StrictMode, unminified),
  CPU 1x, viewport 1280x800 — the pass line. Where a fix had to be judged on
  what ships, the case was also run against a **production bundle** (see
  "Production, before and after").
- **Raster: host GPU through ANGLE** (`--use-gl=angle --use-angle=gl
  --enable-gpu-rasterization`, the config default; the result files record
  `"raster": "gpu (ANGLE)"`). No software run was needed: nothing here is a
  large masked or composited layer, and no case showed a paint-bound stall
  (layout and style stay in single-digit ms where the frames are clean).
- The machine was shared with up to **seven other animation-pass runs** at once
  (load average 14-21 on 8 cores; `ps` showed 7 concurrent `playwright test`
  processes at 22:58 and again at 23:20). The table below is one whole-group run
  at load average 2.9 (23:56Z), every case `LUNA_MOTION_REPEAT=3`, worst run
  reported. The same cases measured much worse under that earlier load: the
  sheet open went from 0 long tasks at load 2.9 to 53ms at load 8 and 87ms at
  load 20. Every before/after claim is either **interleaved** (same machine,
  minutes apart, alternated) or **repeated**, and the spread is given.

## The animations

| Case | Scenario | What it measures | Window |
|---|---|---|---|
| `auth/sign-in-error` | `auth/signed-out` (`/`) | wrong password: `#login-error` expands from `max-h-0` to `max-h-96` with `m-clamp-fade` | 700ms |
| `auth/sign-in-pending` | `auth/signed-out`, fake latency 2500ms | the pending state a submit puts the form in. No recipe claimed: this is the "does it rebuild the page under the spinner" probe | 900ms |
| `notfound/moon-line` | `notfound/phone` (`/nope`, dark) | the 2.4s moon-phase sweep, then the line fading in with `m-slow-fade` (600ms) | 1400ms, opening at +1.9s |
| `share/sheet-open` | `share/many-people` (`/shared`) | Manage on a folder shared with 30 people and 8 links: `m-dialog` entrance while the roster mounts | 900ms |
| `share/sheet-close` | same, opened in `setup` | Escape: `m-dialog` exit over the fully mounted roster | 600ms |
| `shared/filter-render` | `shared/many` (`/shared`) | three real filter changes; the rows that stay run the table FLIP (`js:flip-list`) while the filter re-renders | 1000ms |
| `public/password-open` | `public/password` (`/s/tokpw`) | the lock card gives way to the file list, which arrives with `m-late` | 900ms |

The 404 case uses the short-path scenario on purpose: the deep 404
(`notfound/signed-in`) also mounts its "Find a file" card, whose search answers
~700ms in and put a 220ms render inside the window. That card is not this
group's animation.

## Harness table (dev server, final code, worst of 3 runs, 1280x800, GPU/ANGLE)

`missed` counts frames over 24ms (budget 1); `long` is the longest main-thread
task (budget 50ms). Run `g26-final`, load average 2.9.

| Animation | Case | p50 | p95 | max | missed | long | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Sign-in error clamp | `auth/sign-in-error` | 16.7 | 16.7 | 16.8 | 0 | 0 | 19 / 6.1ms | 25 / 7.0ms | **pass** |
| Sign-in pending | `auth/sign-in-pending` | 16.7 | 16.8 | 16.8 | 0 | 0 | 1 / 0.4ms | 53 / 11.1ms | **pass** |
| 404 moon line (`m-slow-fade`) | `notfound/moon-line` | 16.7 | 16.7 | 16.8 | 0 | 0 | 24 / 4.8ms | 61 / 5.6ms | **pass** |
| Share sheet open (30 people) | `share/sheet-open` | 16.7 | 16.8 | 33.4 | 2 | 0 | 67 / 28.2ms | 70 / 34.7ms | **fail** (frames only) |
| Share sheet close | `share/sheet-close` | 16.7 | 16.8 | 16.8 | 0 | 0 | 2 / 0.2ms | 12 / 13.1ms | **pass** |
| Shared filter + row FLIP | `shared/filter-render` | 16.7 | 16.8 | 16.8 | 0 | 0 | 12 / 10.1ms | 50 / 61.9ms | **pass** |
| Public link opens (`m-late`) | `public/password-open` | 16.7 | 16.8 | 100.0 | 2 | 108ms | 9 / 4.2ms | 16 / 15.4ms | **fail** |

All three runs of each case are in the result file
(`luna/perf/results/web-motion-g26-final.json`). The two failures are
repeatable in every run:

- `share/sheet-open` — 33.4ms max and 2 missed frames in all three runs, with
  **no long task**. Two frames of the roster fill-in land one vsync late out of
  ~52. Under the load this machine carried earlier the same code measured 4
  missed frames / a 53ms task (load 8) and 13 / 87ms (load 20); a six-row batch
  was 7 missed even at load 8, and a one-row batch was worse still (5 missed,
  65ms, 90 layouts) because each extra commit restarts the dialog's height
  glide.
- `public/password-open` — 108 / 69 / 70ms tasks and 100 / 66.7 / 66.6ms frames.
  Not this group's files; see "Unfixed".

Recipes observed, from the sampler (not from the `covers` claims):

| Case | Recorded |
|---|---|
| `auth/sign-in-error` | `m-clamp-fade` (`max-height`, then `opacity` on the 416px alert box), `m-fade`, `m-comet-dot` |
| `auth/sign-in-pending` | `m-fade` on the button label, `m-comet-dot` (the button spinner) — nothing else re-animates |
| `notfound/moon-line` | `m-slow-fade` **opacity only** on the 280x16 line (see F3) |
| `share/sheet-open` | `m-scrim` (`m3-fade-in`), `m-dialog` (`m3-dialog-in`, opacity + scale), `m-comet-dot` (the loading spinner), then `js:height` on the dialog as the content arrives |
| `share/sheet-close` | `m-scrim` (`m3-fade-out`), `m-dialog` (`m3-dialog-out`) |
| `shared/filter-render` | `js:translate` on each 1173x48 `<tr>` — the FLIP, labelled `m-press-row` by the sampler because that is the row's class (same harness gap group 04 reported) |
| `public/password-open` | `m-late` (opacity + translate, 1201px wide) and `m-late-down` (1149x38 toolbar) |

## Production, before and after

The pass line is the dev server, but the sheet case is a content-commit
problem, so it had to be judged on what ships. `http://127.0.0.1:5202` is the
shared production snapshot built before this group's change (it must not be
rebuilt); for "after" I built the same perf bundle from this checkout into a
separate output directory and served it on a separate port, so the shared
snapshot was untouched (both removed afterwards).

`share/sheet-open`, bundled and minified, 1280x800, three runs each:

| | p50 | p95 | max | missed | longest task | layout | style | script |
|---|---|---|---|---|---|---|---|---|
| before (:5202) | 16.7 | 16.7-16.8 | 33.4 / 50.0 / 66.6 | 1 | **50 / 56 / 65ms** | 23 / 14-17ms | 29 / 19-27ms | 55-62ms |
| after (own build) | 16.7 | 16.7 | 16.8 / 16.7 / 16.8 | **0** | **0 / 0 / 0ms** | 74 / 28ms | 79 / 35-36ms | 96-98ms |

Before, every run sat on or over the 50ms task budget (2 of 3 failed it);
after, no run has a long task and no frame is missed. Total layout and style
work rose (one commit became 18 small ones) while the frames got clean — the
trade this fix makes.

`shared/filter-render`, bundle, interleaved (:5202 before, :5204 after,
before/after/before/after):

| | p50 | p95 | max | missed | long | layout |
|---|---|---|---|---|---|---|
| before | 16.7 | 16.7 | 16.8 | 0 | 0 | 31 / 15.1-17.3ms |
| after | 16.7 | 16.8 | 16.8 | 0 | 0 | 12 / 9.2-10.0ms |

The bundle was already clean here; the fix removes 19 of 31 layouts and ~40% of
layout time. The dev server is where that cost used to show (F2).

## Defects and fixes

### F1 — the sharing sheet mounted 30 people and 8 links in one commit (fixed)

Owner: this group, `components/share/ShareSheet.jsx`. Reported by group 04
(`dialogs/tall-share-sheet`): 354-380ms on the dev server and 126ms in the
bundle for the commit that mounts the roster, with the profile in
`jsxDEV`/`createElement`. The dialog's own entrance was never the problem; the
content commit lands on the entrance's first frame.

The fix:

- `useProgressiveRows(total)` mounts the first 5 rows (people first, then
  links) with the entrance, then the rest **2 rows per painted frame**. At the
  harness viewport the sheet is already at its `max-height` cap with those 5
  rows in place, so the fill-in happens below the fold and nothing visible
  moves. Two rows is the slice that measured best: six rows per frame (my first
  attempt) missed 7 frames at load 8, and one row per frame was worse still
  (5 missed, a 65ms task, 90 layouts) because every extra commit restarts the
  dialog's height glide.
- `MemberRow` and `LinkRow` are `memo` components with primitive props and
  handlers held in refs. Without this, every reveal re-rendered all the rows
  already on screen: measured, a 4-row batch cost more than the first 5 rows
  together, and the single-commit 278ms became seven 60-115ms commits. With the
  memo the counter showed exactly one render per row and none for the rest.

Same interaction, measured in-page with a `PerformanceObserver` before the
harness run: one **278ms** task before. After, on the quiet run, the whole
900ms window has **no task over 50ms** (the harness records `long: 0`) and two
frames land one vsync late; under the earlier load the same code showed 53ms
(load 8) and 87ms (load 20) batches. Production: see the table above
(50-65ms → no long task at all).

Trade-off, stated because it is real: on a window taller than ~800px the
content is not capped, so the sheet opens with the first five rows and glides
to its full height through `js:animated-height` (the dialog's own
content-arrival glide) instead of appearing complete. Mounting everything
instead costs the 278ms freeze; on the harness viewport, and any laptop at or
under 800px tall, the cap is reached by the first five rows and there is no
growth at all.


### F2 — the Shared page rebuilt every remaining row on each filter change (fixed)

Owner: this group, `pages/SharedPage.jsx`. Reported by group 02
(`controls/table-filter-flip`): 364-553ms of script and 73-117ms of style in
the window, long tasks to 125ms, 3-12 missed frames; the FLIP itself was clean.

Every keystroke rebuilt the columns and every cell body of every row — icon,
access pill, two action buttons — whether or not the row was still in the
filtered set.

The fix: key the Manage tab's rows once per data change; `useMemo` the filter
and the column definitions; make each cell body a `memo` component
(`WithMeItem`, `AccessCell`, `WithMeActions`, `ManageItem`, `ManageShared`), so
a row that survives the filter rebuilds only its `<tr>`/`<td>` wrappers.
Temporary render counters confirmed the shape: typing `Folder 1` (25 rows to
11) rendered **0** cell bodies; widening back rendered exactly the 14 rows that
returned.

Interleaved A/B on the loaded dev machine, same probe and the case's exact
trigger, 1s window:

| | script | longest tasks | max frame | missed | layout |
|---|---|---|---|---|---|
| before | 590ms | 81, 68, 63, 51ms | 150ms | 6 | 90ms |
| after | 338ms | none over 50ms | 33.4ms | 5 | 13ms |
| before | 484ms | 72, 69, 58, 55ms | 83.3ms | 10 | 43ms |
| after | 408ms | none over 50ms | 100ms | 4 | 16ms |

Layout per window fell from 43-90ms to 13-16ms, and the 50-81ms tasks are gone.
The harness case then measured **max 16.8ms, 0 missed, 0 long tasks** in every
run (worst of three), where group 02 measured 3-12 missed frames on the same
scenario. What is left is the mount/unmount work of the rows that genuinely
enter or leave the filter — the widening step still mounts 14 rows in one
commit.

### F3 — reported, not fixed: `m-slow-fade` never animates the rise it ships

`shared/ui/motion/motion.css` (group 32) — I did not edit another group's CSS.
The 404's "Tonight's moon" line is

```jsx
"m-slow-fade", settled ? "translate-y-0 opacity-100" : "translate-y-1 opacity-0"
```

and the recipe transitions `opacity` and `transform`. Tailwind 4 emits
`translate-y-1` as the **`translate`** property (`translate: 0px 4px`), which
`transform` does not cover: the measured computed style at rest is
`translate: 0px 4px`, `transform: none`, and the sampler records exactly one
transition on settle, `m-slow-fade` `opacity`. So the 600ms fade runs and the
4px rise snaps in a single frame. Either add `translate` to the recipe's
transition list or drop the rise; it is not a frame-pacing defect (the fade is
composited and the case passes), but the case proves the recipe does less than
it says.

### Not a defect: the moon sweep's per-frame state update

`useSettlingMoon` calls `setPhase` from `requestAnimationFrame` for 2.4s,
re-rendering the hero's 3-element SVG every frame. Suspicious on paper, clean
in the trace: p50 16.7, p95 16.7, max 16.8 across the sweep and the settle, no
long task, style 61 recalcs / 5.6ms, and the fade starts at +1.98s (measured),
inside the case's window. No change made.

### Not a defect: the sign-in pending state

The submit's pending state costs one render of the sign-in page: layout 1 /
0.4ms, style 53 / 11.1ms, no long task, max frame 16.8, and the only things
that animate are the button spinner and the label fade. The page is not
rebuilt by anything else. My first version of the case used a 700ms latency,
which put the dashboard mount (and its ~95ms task) inside the window; with
2500ms the case measures the pending state alone, and it is clean.

## Unfixed

- **`public/password-open` (69-108ms task, 2 missed frames, frames to 100ms).**
  Not my files: the `m-late` wrapper fades correctly, but the commit that
  mounts the guest file list lands inside it. Layout is 9 / 4.2-8.7ms and style
  13-16 / 15-22ms against 164-235ms of script — so it is the JS of the shared
  file explorer's mount (`DriveFileExplorer` / `FileBrowser`, groups 11 and
  12), not the fade. Those groups' own reveal hook (`js:file-browser-reveal`)
  is the place to split that mount.
- **`share/sheet-open` still fails on the dev server**, on frames only: 2 missed
  frames (33.4ms max) with no long task at load 2.9; 53ms at load 8 and 87ms at
  load 20. The 278-380ms freeze is gone and the bundled app has no long task at
  all, but StrictMode doubles every mount render and jsxDEV costs ~0.15ms per
  element, so the fill-in batches are still dear in dev. Removing the last two
  late frames would need the roster virtualised inside a scroller the sheet
  does not own (it is `ModalCard`'s), which is a bigger change than this pass.
- On windows taller than ~800px the sheet's fill-in is visible as a height
  glide (F1's trade-off).
- `m-slow-fade`'s rise (F3).

## Files

- `luna/web/perf/motion/cases/26-share-auth.js` — the seven cases.
- `luna/web/perf/motion/reports/26-share-auth.md` — this report.
- `luna/web/src/components/share/ShareSheet.jsx` — progressive roster, memoized
  rows, stable row handlers, memoized member options.
- `luna/web/src/pages/SharedPage.jsx` — keyed rows, memoized filter and
  columns, memoized cell bodies.

No unit test needed changing: the sheet's DOM (labels, roles, `data-slot`s) and
the table's cells are identical, and the existing tests use `findBy*`/`waitFor`,
which wait past the few frames the roster takes to fill. The suite was not run
(per the brief).

# Group 10: Dashboard

Surfaces: `pages/DashboardPage.jsx` (the greeting name's `m-rise`, the late
content gate), `components/dashboard/NeedsYou.jsx` (the folded rows,
`m-expand`), `components/dashboard/DevicesCard.jsx` (the dismiss fold,
`m-expand-margin`), `components/common/SystemHealthPill.jsx` (its portal menu,
`m-menu` + `m-chevron`) and `components/common/CheckStatusIcon.jsx` (`m-spin`
on a pending check).

## How this was run

```sh
cd luna/web
LUNA_MOTION_BASE_URL=<server> LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=dashboard/ \
  LUNA_MOTION_REPEAT=3 npm run perf:motion
```

- **Raster: GPU (ANGLE).** This machine's Intel Iris Xe through
  `--use-gl=angle --use-angle=gl --enable-gpu-rasterization`; the run JSON says
  `raster: gpu (ANGLE)`. Early numbers in this report were taken before the
  harness moved off SwiftShader and are marked as such.
- CPU 1x for the table; `LUNA_MOTION_CPU=4` where a slow-machine comparison
  changed the story (reported below).
- The dev server (`:5199`, StrictMode, unminified) for iteration, and a
  production build of the shipped tree (`vite build --config vite.perf.config.js`,
  served on `:5208`) for the numbers of record. The one code difference between
  the `:5207` and `:5208` builds is the DashboardPage body class described under
  Unfixed.
- The machine was shared with several other groups' suites for the whole
  window: load average 6-28 on 8 cores, 8-14 Playwright processes. Every
  failure below is reported with its per-run numbers and the 50-210ms main
  thread task that comes with it; each case also has clean runs. The budget is
  strict enough that one contended run fails it, which is why the harness's
  worst-of-three verdict and the per-run values disagree here.

## Cases

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `dashboard/needs-you-expand` | `dashboard/everything-wrong` | "Show 3 more" on the scrolled dashboard | 800ms |
| `dashboard/needs-you-collapse` | same, expanded in setup | "Show fewer" | 800ms |
| `dashboard/devices-dismiss` | same | "Not now" on the Luna apps card | 700ms |
| `dashboard/health-menu-open` | `dashboard/system-check-failed` | the health pill | 600ms |
| `dashboard/health-menu-close` | same, opened in setup | the health pill again | 500ms |
| `dashboard/health-menu-edge` | same, 390x844 | the health pill (horizontal clamp) | 600ms |
| `dashboard/health-menu-flip` | same, 390x560 | the health pill (no room below: flips above) | 600ms |
| `dashboard/late-content` | `dashboard/recents-many`, from `/files` | Home; the reads take 900ms | 2400ms |
| `dashboard/check-spin` | `setup/preflight-slow` | the steady pending checks | 700ms |
| `dashboard/greeting-rise` | — | **skipped**, see below | — |

Everything expensive is reached: eight Needs you rows (five shown, three
folded), three drives, the twelve-item Recents list behind a slow read, and the
three-issue health menu.

## Harness table (production build, GPU raster, 1x, worst of three runs)

Numbers of record: `web-motion-g10-*.json`, `web-motion-f2-*.json`,
`web-motion-f4-*.json`, `web-motion-f6-*.json` — production builds of this
tree. The fold rows are from the build served on `:5207`; it differs from
`:5208` only in the DashboardPage body class that was tried and reverted, which
the fold never touches.

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | verdict |
|---|---|---|---|---|---|---|---|---|---|
| `m-expand` un-folds three rows | `dashboard/needs-you-expand` | 16.7 | 16.7 | 16.8 | 0 | 0 | 33 / 12.6ms | 51 / 13.5ms | **pass** |
| `m-expand` folds them back | `dashboard/needs-you-collapse` | 16.7 | 16.8 | 16.8 | 0 | 0 | 32 / 11.4ms | 49 / 10.6ms | **pass** |
| `m-expand-margin` dismiss | `dashboard/devices-dismiss` | 16.7 | 83.4 | 100.0 | 4 | 97ms | 8 / 6.5ms | 9 / 2.3ms | fail (2/3 clean, run 3 contended) |
| `m-menu` + `m-chevron` open | `dashboard/health-menu-open` | 16.7 | 50.1 | 66.6 | 1 | 66ms | 2 / 2.3ms | 12 / 8.9ms | fail (2/3 clean) |
| `m-menu` + `m-chevron` close | `dashboard/health-menu-close` | 16.7 | 33.4 | 33.4 | 2 | 0 | 2 / 11.2ms | 10 / 22.5ms | fail (one clean run) |
| `m-menu` pinned at the left edge (390x844) | `dashboard/health-menu-edge` | 16.7 | 16.8 | 33.3 | 1 | 0 | 2 / 2.5ms | 13 / 7.8ms | **pass** |
| `m-menu` flipped above the pill (390x560) | `dashboard/health-menu-flip` | 16.7 | 16.8 | 33.3 | 1 | 0 | 2 / 2.7ms | 13 / 11.9ms | **pass** + all placement assertions |
| `m-late` late content | `dashboard/late-content` | 16.7 | 33.3 | 116.7 | 8 | 77ms | 20 / 33.7ms | 65 / 54.4ms | **fail** (one window was 16.8 / 1; see Unfixed) |
| `m-spin` pending check discs | `dashboard/check-spin` | 16.7 | 16.7 | 16.8 | 0 | 0 | 0 / 0ms | 44 / 11.1ms | **pass** |

The per-run values behind the rows that fail only under load (every one of them
also has 16.7-16.8ms runs with 0 missed frames):

- `devices-dismiss`: 16.8/0, 16.8/0, 100/4 — the failing run carries a 97ms
  task. On the earlier build: 16.8/0, 16.8/0, 100.1/10 with 109ms.
- `health-menu-open`: 49.9/2, 16.8/0, 66.6/1 (66ms task); an earlier repeat gave
  150/3 with a 142ms task.
- `health-menu-close`: 16.8/0, 33.4/2 with no long task in either; an earlier
  repeat under load gave 49.9/1, 33.4/2, 116.7/3 with an 87ms task.
- `health-menu-edge`: 16.8/0 and 33.3/1 (pass); contention repeats gave up to
  116.6/7 with a 102ms task.
- `health-menu-flip`: 16.7/0, 16.8/0, 33.3/1. A later run failed the frame
  budget with a 106ms external task; the placement assertions still passed.
- `late-content`: the row is the worst repeat window (99.9/3, 50.1/2,
  116.7/8 with a 77ms task). The best window on the same build was 16.8/0,
  33.4/1, 16.8/0 (27 layouts / 17.4ms, 76 style recalcs / 35.2ms, no task);
  another was 66.6/8, 33.3/1, 66.7/1 with no long task at all. This case is at
  the budget's edge (below).
- `check-spin`: 16.8/0, 16.8/0, 16.8/0 in the table's run; a later repeat had
  49.9/5 and 33.4/1 — with 0 layouts and 0 long tasks, on the same six
  transform-only spinners.
- the two fold rows are from their clean window (three runs each). A repeat at
  load average 26 gave 83.4/5, 66.7/10, 50/2 for expand and 16.8/0, 33.3/1,
  33.3/3 for collapse, with a 65ms task in the expand run.

The layout column is Chrome's own `LayoutCount / LayoutDuration` for the whole
window: 20-33 layouts at 0.3-0.9ms each for the folds and 0-2 for the menu.
Every animation in this group is composited or a cheap small-surface resize.


## The Needs-you fold: group 08's paint hypothesis, measured on the GPU

Group 08 measured `m-expand` before the harness moved off SwiftShader and saw
4-7 frames at 33-50ms with no long task, and attributed it to painting three
simultaneously clipped row cards. Its recommendation was one grid row for the
group instead of one `m-expand` per `<li>`.

On the GPU raster the fold does not stutter, and the single group makes no
difference. Two production builds from the same tree, one per structure, at
1x, three runs each, three rounds interleaved:

| Structure | Runs | Runs 16.8ms / 0 missed | Runs with 1-3 missed | Longest task | Layout |
|---|---|---|---|---|---|
| one `m-expand` per folded row (shipped) | 18 | 16 | 2 (1 and 2 frames) | 0 | 32-33 / 11-21ms |
| one `m-expand` for the whole group | 18 | 17 | 1 (3 frames) | 0 | 32-33 / 9-21ms |

(Full per-run numbers: `web-motion-g10r{1,2,3}-{multi,single}-{expand,collapse}.json`.
Every run of both structures held 16.8ms except three: 1 and 2 missed frames on
the shipped structure, 3 on the single-group one, with no long task in any of
them. That is the machine's noise floor, not the fold.)

- Layout is not the cost and never was: 32-33 layouts over the 300ms resize,
  0.3-0.9ms each, on both structures.
- Paint is not the cost on the GPU: the three clips composite in the same
  frame budget as one; both structures hold 16.7ms with zero long tasks.
  The hitch group 08 saw was the software rasterizer (a masked/clipped layer
  costs far more on SwiftShader), which is why the harness now defaults to
  ANGLE.
- Kept the shipped one-per-row structure: it is one list (no split into two
  lists for the screen reader), the rows keep their own `aria-hidden`/`inert`,
  and the variant showed no measurable gain.

What did come out of the fold work is the row memoization: `Show N more`
re-rendered all eight rows' trees although only the three folded rows change
`data-open`. It is now a memoized row. On the dev build, before the harness
moved to the GPU (the long task is unminified/double-rendered JS, not raster),
the toggle's task was 51-54ms; after it, 0 in the repeat runs. On the production
build both are clean, so this is a dev-build and large-list guard rather than a
visible win.

## Defects and fixes

### Fixed: the health menu ran off the bottom of a short screen

`SystemHealthPill` clamped its portal horizontally but always opened it below
the pill. Measured before (production build): at 390x560 the menu's box was
`top 362, bottom 651` against a 560px viewport; at 844x390 (phone landscape)
`top 266, bottom 555` against 390. The last check and the "Open system checks
in Settings" link were off-screen and unreachable.

Fix in `SystemHealthPill.jsx`: `updatePosition` now computes the room below and
above (in the visual viewport), flips above when there is more room there, sets
`--m-origin: bottom center` so the `m-menu` entrance grows from the trigger's
own edge, and caps the menu's height to the chosen side (`maxHeight`), turning
the menu into a scroller when neither side has room. The layout effect still
runs before paint, so the first frame of the entrance starts in the right
place, the same fix `Dropdown` needed (group 03).

After, same measurements: 390x560 -> `top 39, bottom 328` (above the pill at
332), 844x390 -> `top 8, bottom 232` with a 224px cap, 360x480 -> `top 39,
bottom 328`. 390x844 was already fine (474px below) and is unchanged.

`dashboard/health-menu-flip` asserts all of it: room below is less than the
menu, the origin is `bottom center`, the menu's bottom is at or above the
pill's top, and it is fully on screen. It passes on the GPU raster when no
other worker is hammering the machine (3/3 at 16.8ms before the final
selector fix; see the table for the contended runs).

### Fixed: the health cases were opening the hidden measuring copy of the pill (1280 only)

The header renders its right-hand chrome twice: the real slot and a hidden
`header-card-probe` copy measured by `HeaderCard`'s fit-or-split. The first cut
of these cases located the pill by "inside the viewport", which picked the
hidden copy at 1280 wide (at 859,23) and opened a menu positioned from a box
nobody can see. At 390 the hidden copy is off-screen, so the phone cases
already used the real pill. The helper now takes the first pill that is not
inside `header-card-probe`, and polls for the header's post-resize split before
measuring the phone layout. This changed the open/close numbers (they now run
from the real pill at 1096,48), not the recipe.

### Reported only: "the update pill spinning during an apply" does not exist

The brief asked for the update pill spinning while an update applies. There is
no such state in this tree:

- `SoftwareUpdatePill` renders a `Link` with a static `Download` glyph and
  `m-press`; it returns `null` while the update check is loading and on error.
- The only spinner in the apply flow is the `Spinner` (comet, group 06) in
  `settings/categories/SystemUpdatesCard.jsx` ("Installing the update..."), on
  the Settings page, not the dashboard header.
- `dashboard/update-applying` (lunad down for 8s from load) cannot show the
  dashboard at all: `AuthProvider` never gets `/auth/me`, keeps `loading` false
  and no user, so `RequireAuth` shows the sign-in form. Probe of the scenario
  after 2.5s and 9s: sign-in text, no header, no running animations.

`m-spin` is proven instead where this group's own component uses it:
`CheckStatusIcon` with `status="pending"` (the setup pre-flight's six discs;
`dashboard/check-spin`). It is transform-only, 0 layouts, and 44 style recalcs
over 700ms; GPU run 3/3 at 16.8ms (and the same 16.8ms in the dev tier).

### Unreachable: the greeting's `m-rise`

`m-rise` is only used by the dashboard greeting's username span. That span is
`m-rise` + `opacity-100 translate-y-0` when `user?.username` exists, and
`opacity-0 translate-y-1` when it does not. `RequireAuth` renders nothing while
`/auth/me` is in flight, so the page first mounts with the user already
resolved: the span renders at its final value, and a CSS transition never runs
on an element that is inserted with the transition's end state.

Proof (browser trace of `dashboard/calm`, 3s): no `transitionrun`,
`transitionstart` or `transitionend` on the span; `getAnimations()` on it is
empty; the DOM shows `class="m-rise opacity-100 translate-y-0"`,
`opacity: 1`, `translate: 0px`. No user action can change that, because a
session change unmounts the dashboard (RequireAuth swaps in the sign-in form)
rather than updating the name in place.

So `dashboard/greeting-rise` is `skip`, with that reason, rather than a case
that measures nothing. The recommendation for the integrator: either retire
`m-rise` (it has no reachable user in this tree; the first paint should be
still anyway), or, if the name is meant to arrive after the page, make it real
late content (`m-late` gated on the same `waited` state the rest of the page
uses) so the surface map's "User identity resolves" row describes something
that happens. I did not change the markup: removing a transition that never
runs is a design decision outside this group's recipes, and leaving it is
harmless.

## Unfixed

- **`dashboard/late-content` is at the budget's edge.** The dashboard mounts
  its whole body (eight Needs you rows, the Luna apps card, the 12-item Recents
  list, the drives column) in one commit when a slow first read resolves, while
  the body's `m-late` fade starts. On a quiet machine, 1 of 3 runs was clean
  (16.8ms, 0 missed) and the other two were 2 and 6 missed frames; every failed
  run carries a 77-135ms main-thread task that the animation cannot produce
  (the clean window does the same work with no task). Across five repeat windows
  on the shipped build: one fully at budget (16.8/0, 33.4/1, 16.8/0), and four
  with a run at 5-9 missed frames, two of them with no long task at all. Profile
  of the reveal on
  the production build (CPU 4x): React's mount plus a full style recalc of the
  new subtree; `Button`'s label measurement (`useSmoothResize.read`/`measure`,
  group 01's `Button.jsx`) is a visible part of it, the rest is the sheer
  number of new nodes.
  - Tried and rejected: mounting the below-the-fold half (backups, Recents,
    Drives) one frame later. It cut the dev-build task (135 -> 79ms) but not
    the production frame count (4x: 14/8/15 missed before, 12/15/13 after), so
    it bought complexity and a two-step reveal for nothing. Reverted.
  - Tried and rejected: splitting the body fade into per-section fades
    (dropping `m-late` from the page wrapper, adding it to the Recents card and
    the Drives heading). Two builds of the same tree, alternated: body fade
    2/3 and 0/3 clean in two windows; per-section 0/3 and 3/3. Inside the noise,
    and the body-level `m-late` is what the surface ledger names ("settled
    dashboard content arrives after the first reveal"), so the shipped markup
    stands.
  - What would fix it belongs to the content, not the fade: defer or virtualise
    the Recents list (12 rows is already the maximum; the card is cheap) or
    stop `Button` from measuring its label on mount for buttons that are not
    resizing. The latter is group 01's file.
- **The health pill's menu is 289px tall at 1280px wide** and capped by the
  viewport on short screens; that cap is what the flip fix uses. A shorter
  menu (or an inner scroller above the Settings link) would avoid scrolling on
  landscape phones, but no case fails from it.

## Files

- `luna/web/perf/motion/cases/10-dashboard.js` — the ten cases (one skipped).
- `luna/web/src/components/common/SystemHealthPill.jsx` — vertical flip,
  origin, height cap.
- `luna/web/src/components/dashboard/NeedsYou.jsx` — memoized row (no markup
  change).

`node perf/motion/coverage.mjs` now lists `m-rise` as uncovered, because this
group's only user of it cannot be reached (above). Four other recipes
(`m-clamp-fade`, `m-dot`, `m-flex-resize`, `m-slow-fade`) are uncovered by other
groups; the integrator has to decide whether to retire `m-rise` or make it a
real late arrival.

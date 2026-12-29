# Group 07: navbar and settings rail

`shared/ui/components/ui/Navbar.jsx` (the desktop user menu, the phone menu
button with its three morphing bars, the menu sheet and its scrim) and
`shared/ui/components/settings/{SettingsSidebar,SettingsUserCard}.jsx` (the
category rail's active chevron on `m-indicator`).

Recipes: `m-sheet`, `m-scrim`, `m-morph`, `m-indicator`. The rail's `useFlipList`
use is group 09's recipe and was not edited.

## How this was run

```sh
cd luna/web
# the pass line: the dev server, two runs per case, worst run reported
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=07/ LUNA_MOTION_REPEAT=2 npm run perf:motion
# every case again, three runs where a row needs a stability check
# attribution: the production snapshot, one run per case
LUNA_MOTION_SOFT=1 LUNA_MOTION_BASE_URL=http://127.0.0.1:5202 LUNA_MOTION_CASES=07/ npm run perf:motion
```

- **Dev server** `http://127.0.0.1:5199` (StrictMode, unminified), CPU 1x, load
  average 6.3-8.4 on 8 cores with another headless Chromium at ~100% CPU for the
  whole session. Runs: `g07-dev-final-a`, `g07-dev-b`, `g07-dev-c` (per-chunk
  because one test has a 90s budget).
- **Production snapshot** `http://127.0.0.1:5202` (minified, no StrictMode, same
  fake lunad), runs `g07-prod-final` and `g07-prod-railphone3` (three runs).
  **The snapshot was built before the one fix below** - its bundle still carries
  the pre-fix scrim (`p?"opacity-100":"opacity-0 pointer-events-none"`). The fix
  changes no keyframe, duration or layout, only which frame shows the dim, so
  the pacing numbers below stand for both; the post-fix pacing comes from the
  dev close case and the scrim trace in that section.
- The phone cases set `390x800` with `setViewportSize`; the desktop cases
  `1280x800`. `07/menu-*` measure over `files/thousands` (`/files/d1?path=Big`):
  5,000 files in a 240,500px document, the longest page the fake has.

## Harness table - dev server, worst of 2 runs (the pass line)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Sheet + scrim + hamburger, open | `07/menu-open` | 16.7 | 16.8 | 33.4 | 2 | 0 | 10 / 3.6ms | 32 / 9.6ms | fail |
| Sheet + scrim + hamburger, close | `07/menu-close` | 16.7 | 16.8 | 33.4 | 1 | 0 | 2 / 0.6ms | 24 / 9.0ms | **pass** |
| Scrim tap closes the menu | `07/menu-scrim-close` | 16.7 | 16.7 | 16.8 | 0 | 0 | 2 / 0.3ms | 24 / 7.7ms | **pass** |
| Menu destination (Files) | `07/menu-destination` | 16.7 | 16.8 | 66.7 | 3 | 0 | 9 / 9.8ms | 53 / 22.2ms | fail |
| Phone rail: category opens | `07/rail-phone-category` | 16.7 | 16.8 | 49.9 | 2 | 0 | 13 / 7.5ms | 52 / 19.8ms | fail |
| User menu, open | `07/user-menu-open` | 16.7 | 16.8 | 16.8 | 0 | 0 | 2 / 0.8ms | 12 / 8.8ms | **pass** |
| User menu, hover | `07/user-menu-hover` | 16.7 | 16.7 | 16.8 | 0 | 0 | 2 / 0.6ms | 11 / 5.5ms | **pass** |
| User menu, close | `07/user-menu-close` | 16.7 | 16.7 | 33.4 | 1 | 50ms | 2 / 0.4ms | 10 / 4.5ms | **pass** |
| Rail chevron glides | `07/rail-indicator` | 16.7 | 16.8 | 50.1 | 1 | 52ms | 8 / 3.6ms | 37 / 13.8ms | fail |

Per-run maxima / missed frames (the two runs of each row):

- menu-open 33.4/2, 33.3/1
- menu-close 33.4/1, 16.7/0
- menu-scrim-close 16.8/0, 16.8/0
- menu-destination 66.7/3, 49.9/2
- rail-phone-category 33.4/3, 49.9/2
- user-menu-open 16.8/0, 16.8/0
- user-menu-hover 16.8/0, 16.8/0
- user-menu-close 33.4/1, 16.7/0 (the 50ms task is in the 33.4 run)
- rail-indicator 49.9/1 with the 52ms task, 50.1/1 without

**Reading the fails:** every one is a single 33-67ms frame with **no long task**
(layout 0.3-9.8ms, style 7.7-22.2ms), i.e. the frame was late, not blocked; the
52ms task in `07/rail-indicator` is the category content mounting and is gone on
the bundle. The misses move between runs of the same case, p95 stays at 16.7-16.8
in every row, and the same cases are spotless on the production snapshot. This is
the shared machine, not the recipes. `07/menu-destination` also paints the Files
page behind the exiting sheet (see "not fixed").

## Harness table - production snapshot, one run (three for the rail phone case)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Sheet + scrim + hamburger, open | `07/menu-open` | 16.7 | 16.7 | 16.8 | 0 | 0 | 9 / 3.1ms | 29 / 8.8ms | **pass** |
| Sheet + scrim + hamburger, close | `07/menu-close` | 16.7 | 16.7 | 16.8 | 0 | 0 | 2 / 0.4ms | 23 / 8.1ms | **pass** |
| Scrim tap closes the menu | `07/menu-scrim-close` | 16.7 | 16.7 | 16.8 | 0 | 0 | 2 / 0.6ms | 26 / 10.6ms | **pass** |
| Menu destination (Files) | `07/menu-destination` | 16.7 | 16.7 | 33.3 | 1 | 0 | 9 / 31.8ms | 52 / 30.7ms | **pass** |
| Phone rail: category opens | `07/rail-phone-category` | 16.7 | 16.8 | 16.8 | 0 | 0 | 13 / 7.8ms | 52 / 21.6ms | **pass** |
| User menu, open | `07/user-menu-open` | 16.7 | 16.7 | 16.8 | 0 | 0 | 2 / 2.9ms | 13 / 10.0ms | **pass** |
| User menu, hover | `07/user-menu-hover` | 16.7 | 16.8 | 16.8 | 0 | 0 | 2 / 2.0ms | 11 / 7.5ms | **pass** |
| User menu, close | `07/user-menu-close` | 16.7 | 16.8 | 16.8 | 0 | 0 | 2 / 0.7ms | 10 / 5.7ms | **pass** |
| Rail chevron glides | `07/rail-indicator` | 16.7 | 16.7 | 16.7 | 0 | 0 | 8 / 4.1ms | 39 / 12.9ms | **pass** |

The rail phone case had one bad single run before this (`max 66.7, missed 3,
layout 13/28.0ms`); three back-to-back runs of the same case were
`16.7/16.7/16.8`, `16.8/16.8/16.8`, `16.7/16.7/16.8`, all 0 missed, 13 layouts /
7.8ms. It is the category's staged data arrival (the window also runs `m-late`
and the two progress bars), not the rail.

Start delay (trigger to the first animation frame) is 16-47ms on the bundle for
the menu open/close and 28-82ms on dev. The difference is the dev build's commit
plus the scroll lock's layout; it is not frame pacing and nothing in the recipe
controls it. The `07/user-menu-hover` delay (146-155ms) is Playwright's
six-step mouse move.

## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `07/menu-open` | `files/thousands`, 390x800 | tap the menu button: sheet in, scrim in, three bars fold to an X | 700ms |
| `07/menu-close` | same, opened in setup | tap the menu button again | 700ms |
| `07/menu-scrim-close` | same, opened in setup | tap the scrim | 700ms |
| `07/menu-destination` | same, opened in setup | tap Files in the sheet: exit + route mount | 1100ms |
| `07/rail-phone-category` | `settings/connect-off` (`/settings`), 390x800 | tap Security: the rail is replaced by the category | 900ms |
| `07/user-menu-open` | `dashboard/calm`, 1280x800 | tap the avatar (the touch path) | 500ms |
| `07/user-menu-hover` | same | move the mouse onto the avatar (the mouse path) | 500ms |
| `07/user-menu-close` | same, opened in setup | tap the avatar again | 500ms |
| `07/rail-indicator` | `settings/security-account` (`/settings#security`) | tap Devices in the rail: old chevron back, new one out | 600ms |

## Verdict: the four recipes are composited and paced

`m-sheet` animates `transform`/`opacity` on the 320x269 dialog; `m-scrim` is a
single fixed 375x800 opacity fade; `m-morph` moves three 24x3 bars and one
0.5px name offset; `m-indicator` translates a 16x16 chevron. Across the nine
cases the whole window shows 2-13 layouts and 10-52 style recalcs on the
bundle, and no case has a main-thread task over 50ms there. Nothing here
animates layout, width, height or a filter.

## Defect fixed: the scrim dropped to 0 for one frame at the start of the close

The scrim's opacity class was keyed to the *intent* (`isMobileMenuOpen`) while
`data-state` comes from `usePresence`, which flips one commit later (its state
updates in an effect). On close, the commit that sets `isMobileMenuOpen = false`
renders `opacity-0` on the scrim while `data-state` is still `"open"`; the
finished `m3-fade-in` no longer applies, so the class wins and the scrim is
invisible for one frame. The next commit starts `m3-fade-out`, whose `both` fill
begins at opacity 1, so the dim pops back and only then fades. The page behind
flashes into view for that frame - on the 5,000-file page the frame was 41ms.

Trace of the scrim's computed opacity and `data-state`, one read per frame, on
`files/thousands` at 390x800, before the fix:

```
before-click   open   1.00
microtask      open   0.00   <- the commit that sets the closed intent
frame0         open   0.00   <- the frame that paints
frame1         closed 1.00   <- m3-fade-out starts from 1
frame3         closed 0.97
frame4         closed 0.89
...                   0.00 at +150ms, unmounted by +320ms
```

After the fix the same trace:

```
before-click   open   1.00
microtask      open   1.00
frame0         open   1.00
frame1         closed 1.00
frame3         closed 0.97
frame4         closed 0.89
```

Fix in `Navbar.jsx`: the scrim's `opacity-100`/`opacity-0` follows
`mobileMenu.state` (the same value the recipe reads) instead of
`isMobileMenuOpen`; `pointer-events-none` still follows the intent, so a tap
during the exit does not land on the scrim. Opening is unchanged: the element
mounts with `data-state="open"` and `m3-fade-in`'s `backwards` fill covers the
first frame (0.00 at 32 and 45ms, 0.41 at 47ms, 1.00 at 211ms - the 200ms
decelerate curve plus the trigger's commit delay).

Pacing is unchanged by this (it moves no keyframe): `07/menu-close` on dev after
the fix is 16.7 / 16.8 / 33.4ms, 1 missed, 0 long tasks (runs 33.4/1 and
16.7/0); `07/menu-scrim-close` 16.7 / 16.7 / 16.8, 0 missed.

Regression test added in `Navbar.test.jsx` ("keeps the scrim's dim through the
closing commit"): after the scrim is tapped, its `data-state` is `closed` and its
class still carries `opacity-100` and `pointer-events-none`. Written but **not
run** - this pass does not run unit suites; it is listed for the integrator.

## Scrim check (the note in the brief): it still dims, and the fade is smooth

With the backdrop blur removed, the live scrim on the bundle/dev is:

```
background  oklab(0 0 0 / 0.6)   (bg-secondary/60: always the inverse of the
                                  page colour, so it dims in both themes)
backdrop    none
rect        375x800 of a 390x800 viewport
z           999 (sheet 2000, menu button 1001)
```

The fade is opacity-only and is smooth in both directions: open 0.00 -> 1.00
over ~180ms of sampled frames with no repeated value (0.41, 0.58, 0.69, 0.78,
0.84, 0.89, 0.93, 0.96, 0.98, 0.99, 1.00); close 1.00 -> 0.00 over ~150ms
(0.97, 0.89, 0.80, 0.69, 0.57, 0.44, 0.30, 0.15, 0.00) and gone from the DOM by
~320ms after the tap.
Both layers are gone from the DOM after the exit (`scrims: 0, dialogs: 0`).

## Not fixed, and why

- **The settings rail's indicator cannot animate on a phone.** On the phone the
  rail *is* the page (`SettingsPage`, group 23): `onCategoryChange` sets
  `showMobileContent`, so the tap unmounts the rail and mounts the category in
  the same commit. The chevron's `translate` transition is never painted - the
  probe's `transitionrun` capture after a phone tap records the arriving
  page's animations and none from the chevron. `07/rail-indicator` proves
  `m-indicator` on the desktop rail (two chevrons, 16x16, 240ms spring); the
  phone path is `07/rail-phone-category`, which measures what a phone user
  actually sees: the category arriving (`m-page-enter`) plus its lazy content.
  Making the indicator visible on the phone would mean keeping the rail mounted
  behind a sheet or animating the category out - a product decision in
  `SettingsPage.jsx`, not a change I can make from this group's files.
- **`07/menu-destination`'s frame is the destination page.** The sheet exit
  (250ms) overlaps the Files page mounting behind it; on the bundle that commit
  costs 9 layouts / 31.8ms in one frame and 1 missed frame, and the window's
  other animations are the page's (`m-late`, both progress bars). The dev runs
  peak at 66.7ms with no long task (paint). Group 11/12 own that mount.
- **A 240,500px height glide runs inside `07/menu-open`'s window.** The sample
  records `js:height | m-page-enter | div.overflow-hidden 311x240500` - the
  Files list's `useAnimatedHeight` glide on the 5,000-row page, starting while
  the menu opens. It is `FileBrowser`/`useAnimatedHeight` (groups 12 and 4), not
  the menu; it is part of why the open row shows 9-10 layouts. Report only.
- **Dev-only long tasks.** The first runs of `07/rail-indicator` (109ms on the
  Devices category), `07/menu-destination` (88ms) and `07/user-menu-open` (54ms)
  did not reproduce and are 0ms on the bundle: jsxDEV/StrictMode building the
  mounted subtree, as the triage note says.
- **The scrim stops 15px short of a narrow desktop window.** `html` carries
  `scrollbar-gutter: stable` (`luna/web/src/index.css`, group 32), so the
  fixed-position containing block is 375px wide in a 390px window and the right
  strip shows the undimmed page background. Phones have no classic scrollbar, so
  this only shows when the phone layout is used in a narrow desktop window.
  Group 32's file; not edited.
- **Uncovered in this group:** the menu button's drag and park. The button
  carries `m-indicator` for its scale, uses inline `left`/`top` only while
  dragging, then parks at the nearest corner via CSS edge classes
  (`top`/`bottom`, `left`/`right` with safe-area insets) and glides there on the
  compositor with a `translate` WAAPI animation (`M3_TIME.direct`,
  `M3_EASING.spatialFast`). That glide has no motion case in this group. Legacy
  `{ x, y }` positions in localStorage migrate to the nearest corner. Also the
  user name's `m-morph` (`Navbar.jsx`, the `opacity-100 translate-y-0` /
  `opacity-0 translate-y-1` pair) only changes when the signed-in user becomes
  null, which navigates away; it cannot be reached in a measured window.
  `SettingsUserCard.jsx` has no animation of its own: its hover chevron is an
  instant `opacity-0`/`group-hover:opacity-100` swap on `m-state`, which is the
  motion contract's "hover never transitions" rule, so there is nothing to
  measure on it.

## Files

- `luna/web/perf/motion/cases/07-navbar-rail.js` - the nine cases.
- `shared/ui/components/ui/Navbar.jsx` - the scrim's opacity now follows the
  presence state; `pointer-events` still follows the intent.
- `shared/ui/components/ui/Navbar.test.jsx` - the regression test (unrun).

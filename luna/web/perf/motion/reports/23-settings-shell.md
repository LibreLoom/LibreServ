# Group 23: the settings shell and Appearance

`luna/web/src/pages/SettingsPage.jsx` (the desktop two-column shell, the phone
rail/page swap, the search that replaces the category),
`components/settings/SettingsContent.jsx` (a category change),
`components/settings/useSettingsSearch.jsx` (the filter), and
`categories/{AppearanceCategory,StorageBreakdown,AccessCategory}.jsx`.

Recipes: `m-page-enter`, `m-late`, `m-fade`, `m-indicator` (the rail on a
phone); JS: `js:appearance-preview` (a live colour drag, a JS-driven preview with no
Web Animation - see "D2 - a colour drag..." below).
`m-resize-x` and `m-handoff` have **no instance** in this group's files (they
are the SQLite editor's, group 22) - see "Recipe claims that are deliberately
duplicated or absent".

Cases: `luna/web/perf/motion/cases/23-settings-shell.js`, ids under `23/`.

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=23/ LUNA_MOTION_REPEAT=3 npm run perf:motion
# against a built bundle of this checkout (the pass line):
npx vite build --config vite.perf.config.js --outDir /tmp/opencode/g23-dist2 --emptyOutDir
npx vite preview --outDir /tmp/opencode/g23-dist2 --port 5314 --strictPort
LUNA_MOTION_SOFT=1 LUNA_MOTION_BASE_URL=http://127.0.0.1:5314 LUNA_MOTION_CASES=23/ LUNA_MOTION_REPEAT=3 npm run perf:motion
```

## How this was run

- **Fresh production build** of this checkout, 07:25Z, `vite.perf.config.js`
  (`--mode` keeps the fake for `?__mock`), served at
  `http://127.0.0.1:5314`: minified, no StrictMode, **CPU 1x, host GPU through
  ANGLE** (`"raster": "gpu (ANGLE)"`), three runs per case, worst run reported
  by the runner (`web-motion-2026-12-07T07-37-47`, load 4-8 on 8 cores). This
  is the pass line below.
- **Dev server** `http://127.0.0.1:5199` (StrictMode, unminified), same raster
  and CPU, three runs per case (`web-motion-2026-12-07T07-39-38`, load 5-8). It
  is the pessimistic tier
  and the one whose leftover work is worth removing.
- **Pre-fix production snapshot** `http://127.0.0.1:5202` (`/tmp/opencode/luna-ref`,
  built 20:32Z, before this group's fixes) as the "before" tier for the shipped
  shape. It is **stale**: it cannot show any of the fixes below.
- The harness now appends `&__nopersist=1`, so the fake no longer serialises
  its world during a window (`perf/motion/measure.js`); the cleanup row below
  is measured with that in place.
- Probes the harness cannot report, in `/tmp/opencode/g23/` (throwaway):
  `drag-ab3.mjs` (the colour drag alone, alternating two builds),
  `drag-ab.mjs` (pre-fix bundle vs dev), `drag-store.mjs` (the commit's timing),
  `profile-search.mjs` / `profile-about.mjs` (Chrome CPU profiles),
  `storage-probe.mjs` (the old button's transitions), `chips.mjs`,
  `functional.mjs` (the phone rail and the drag), `fakecheck.mjs`.

### What changed after the first report

The first report ran the drag case as a 1100ms window that included the palette
commit. The reviewer re-ran the group on a busy machine and saw three problems;
all three are now resolved or explained:

1. `23/rail-phone-category` and `23/storage-cleanup` reported **"claimed recipe
   did not animate"**. That is exactly what the **pre-fix** snapshot does (see
   the 5202 table: `m-indicator` and `m-fade` never ran there). On a fresh build
   of this checkout both animate on every run. The cases now install a
   `transitionrun` recorder on the exact target and print the live DOM state
   when nothing starts, so the next such row says *why* instead of only *that*.
2. `23/palette-drag` dropped 10 frames. The window included the commit (one
   whole-document restyle, the palette chip's fold, and the Colours card's
   `js:height` glide). The case now measures **the drag itself**, which is the
   interaction it names and which has no Web Animation to sample
   (`allowNoAnimation`, row marked `js_driven`), and the swatch no longer costs
   a React render per picked frame.
3. Same tier, same three cases, three runs each: see the tables.

## Harness table - fresh production build (pass line), worst of 3 runs

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Settings route opens | `23/settings-enter` | 16.7 | 16.8 | 16.8 | 0 | 0 | 8 / 11ms | 16.4ms | **pass** |
| Appearance -> About | `23/category-change-about` | 16.7 | 16.7 | 33.4 | 1 | 0 | 15 / 9.1ms | 18.3ms | **pass** |
| Phone rail opens Security | `23/rail-phone-category` | 16.7 | 16.7 | 16.8 | 0 | 0 | 11 / 3.8ms | 12.8ms | **pass** |
| Storage cleanup label fades | `23/storage-cleanup` | 16.7 | 16.7 | 16.8 | 0 | 0 | 7 / 3.1ms | 15.3ms | **pass** |
| Search filters as you type | `23/search-filter` | 16.7 | 16.7 | 16.8 | 0 | 0 | 25 / 7.7ms | 4.6ms | **pass** |
| Vibration toggle | `23/appearance-haptics-toggle` | 16.7 | 16.7 | 16.8 | 0 | 0 | 1 / 0.3ms | 2.4ms | **pass** |
| Tips toggle | `23/appearance-tips-toggle` | 16.7 | 16.8 | 16.8 | 0 | 0 | 1 / 0.3ms | 2.2ms | **pass** |
| Palette colour drag | `23/palette-drag` | 16.7 | 16.8 | 16.8 | 0 | 0 | 0 / 0ms | 4.6ms | **pass** (js_driven) |

Per-run maxima / missed frames (three runs each):

- settings-enter: 16.8/0, 16.8/0, 16.8/0
- category-change-about: 33.4/1, 16.8/0, 33.3/1
- rail-phone-category: 16.8/0, 16.8/0, 16.8/0
- storage-cleanup: 16.7/0, 16.8/0, 16.8/0
- search-filter: 16.8/0, 16.8/0, 16.8/0
- appearance-haptics-toggle: 16.8/0, 16.8/0, 16.8/0
- appearance-tips-toggle: 16.7/0, 16.7/0, 16.8/0
- palette-drag: 16.8/0, 16.7/0, 16.8/0

`23/palette-drag` records **0ms of layout and 4.6ms of style** over the whole
500ms drag: the page is not restyled while the picker moves.

## Harness table - dev server, after the fixes, worst of 3 runs

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Settings route opens | `23/settings-enter` | 16.7 | 16.8 | 33.3 | 1 | 0 | 8 / 11.1ms | 16.3ms | **pass** |
| Appearance -> About | `23/category-change-about` | 16.7 | 16.7 | 150 | 1 | 151ms | 15 / 10.1ms | 18.9ms | fail (About mount) |
| Phone rail opens Security | `23/rail-phone-category` | 16.7 | 16.7 | 50 | 1 | 54ms | 11 / 4.2ms | 12.3ms | fail (dev render) |
| Storage cleanup label fades | `23/storage-cleanup` | 16.7 | 16.7 | 16.8 | 0 | 0 | 7 / 3.5ms | 13.6ms | **pass** |
| Search filters as you type | `23/search-filter` | 16.7 | 16.8 | 16.8 | 0 | 0 | 25 / 8.1ms | 4.7ms | **pass** |
| Vibration toggle | `23/appearance-haptics-toggle` | 16.7 | 16.8 | 16.8 | 0 | 0 | 1 / 0.4ms | 2.5ms | **pass** |
| Tips toggle | `23/appearance-tips-toggle` | 16.7 | 16.8 | 16.8 | 0 | 0 | 1 / 0.5ms | 2.4ms | **pass** |
| Palette colour drag | `23/palette-drag` | 16.7 | 16.7 | 16.8 | 0 | 0 | 0 / 0ms | 4.8ms | **pass** |

- category-change-about: 150/1, 116.6/1, 133.3/1 (tasks 151/120/134ms)
- rail-phone-category: 50/1, 49.9/1, 50/1 (task 54ms in all three)
- settings-enter: 33.3/1, 16.8/0, 33.2/1

The two dev failures are the About category's cards and the Security
category's cached list rendering in the dev build (see "Unfixed").

## Harness table - pre-fix bundle, before the fixes (2 runs each)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Settings route opens | `23/settings-enter` | 16.7 | 16.8 | 16.8 | 0 | 0 | 8 / 13ms | 18.6ms | **pass** |
| Appearance -> About | `23/category-change-about` | 16.7 | 16.8 | 99.9 | 1 | 94ms | 15 / 14.3ms | 34ms | fail (one task) |
| Phone rail opens Security | `23/rail-phone-category` | 16.7 | 16.8 | 16.8 | 0 | 0 | 12 / 9.4ms | 18.6ms | fail: **`m-indicator` did not animate** |
| Storage cleanup label fades | `23/storage-cleanup` | 16.7 | 16.8 | 16.8 | 0 | 0 | 35 / 32.5ms | 14.6ms | fail: **`m-fade` did not animate** |
| Search filters as you type | `23/search-filter` | 16.7 | 16.8 | 50 | 2 | 0 | 22 / 18.3ms | 6.4ms | fail (one 50ms frame) |
| Vibration toggle | `23/appearance-haptics-toggle` | 16.7 | 33.3 | 33.4 | 2 | 0 | 1 / 0.4ms | 4.6ms | fail (frames) |
| Tips toggle | `23/appearance-tips-toggle` | 16.7 | 16.8 | 33.3 | 1 | 0 | 1 / 0.5ms | 3.5ms | **pass** |
| Palette colour drag (1100ms window, incl. commit) | `23/palette-drag` | 33.3 | 66.7 | 150.1 | 17 | 124ms | 13 / 15.8ms | **700.1ms** | fail (D2) |

## What each case exercises, and what actually animated

| Case | Scenario | Interaction | Window | Observed |
|---|---|---|---|---|
| `23/settings-enter` | `dashboard/calm` | tap Settings in the nav | 1200ms | `m-page-enter` opacity on `div.m-page-enter 1265x800` |
| `23/category-change-about` | `settings/appearance` | tap About; About visited once in setup so the chunk is warm | 1200ms | `m-page-enter` opacity on the content `div 785x2520`; `m-late` opacity+translate on the checks list (`785x1186`), a badge (`105x28`) and the storage breakdown (`617x217`) |
| `23/rail-phone-category` | `settings/search`, 390x800 | tap Security in the phone rail, after a warm visit to Security and Appearance | 900ms | `m-page-enter` opacity on the category layer `375x800`; `m-indicator` translate on the rail's `svg 16x16`; `m-late` on a Security pill |
| `23/storage-cleanup` | `settings/about-versions` | Free up space, with the fake's own 600ms latency | 900ms | `m-fade` opacity on the Button label `78x16` and on the spinner layer |
| `23/search-filter` | `settings/search` | type `pass`; index built in setup | 900ms | `m-late` opacity+translate on `ul.m-late 785x312` |
| `23/appearance-haptics-toggle` | `settings/appearance` | tap the Vibration switch | 600ms | `m-switch-thumb` translate on `span 20x20` |
| `23/appearance-tips-toggle` | `settings/appearance` | tap the Show tips switch | 600ms | `m-switch-thumb` translate on `span 20x20` |
| `23/palette-drag` | `settings/appearance` | a 500ms stream of `input` events on the Background colour swatch (one per frame) | 600ms | nothing in `document.getAnimations()` - a JS-driven preview; the case declares `allowNoAnimation` and the row says `js_driven` |

Nothing animates `width`, `height`, `top`, `left` or `margin` of an animated
surface: `m-page-enter`, `m-late`, `m-fade` and `m-indicator` are opacity and
translate.

## The two "did not animate" rows: verified with `transitionrun`

Both cases now arm a capture listener for `transitionrun` on the exact target in
`setup`, and after the click wait (inside the window) for it; when it never
comes they print the live DOM state to the run output. The harness still owns
the pass/fail via `covers`, so a missing animation is a failed row, not a
thrown step that aborts the rest of the suite.

- `23/rail-phone-category` watches `[data-slot="settings-sidebar"] svg.m-indicator`.
  On the **pre-fix** bundle it prints:
  `the phone rail's chevron: transitionrun never fired ...; {"phone":true,"rows":[],"listInert":false,"categoryLayer":2}`
  - `rows: []`: the rail is **gone** from the DOM after the tap, which is the
  old `SettingsPage` replacing the list with the category in the same commit.
  On the fresh build there is no warning and the sampler records
  `m-indicator translate` on the chevron (a DOM probe mid-transition reads it at
  2.9-4.2px of its 4px move). The fix is in `SettingsPage.jsx` (below).
- `23/storage-cleanup` watches `[data-slot="storage-breakdown"] button span.m-fade`
  (not the button: the old button transitions its *width* when the label text
  changes, which is not the fade). On the pre-fix bundle a direct probe
  (`storage-probe.mjs`) shows the old click: the label text changes
  `Free up space` -> `Clearing...`, the button starts **two `width`
  transitions, and no `opacity` transition on the label at all**. On the fresh
  build the sampler records `m-fade opacity` on the label `78x16` and on the
  spinner layer, and the case passes.

The pre-fix bundle's max 16.8ms / 0 missed rows are simply *nothing happening*:
a tap with no motion costs nothing.

## D1 - flipping an Appearance setting rebuilt the whole category (fixed)

Group 02 measured this: the switch is one `translate` on a 20x20 handle, yet a
flip cost 52-118ms tasks on the dev server. Profile of the click before the
fix (Chrome CPU profile, self time): `jsxDEV` **68.8ms**, `createElement`
**19.0ms** for the Vibration toggle; `jsxDEV` **42.1ms** for the tips toggle.

Cause: `AppearanceCategory` itself subscribed to both preference stores
(`useHapticsEnabled()`, `useTipState()`), so flipping either one re-rendered
the category - and the category owned the 8 palette chips, the theme
`SegmentedControl`, the colours card and the custom-colour panel.

Fix (`AppearanceCategory.jsx`): the category is now four small subscribers -
`ThemeCard`, `ColorsCard`, `HapticsCard`, `TipsCard` - and the category itself
subscribes to nothing. A haptics flip re-renders `HapticsCard` (and its
`Toggle`); a tips flip re-renders `TipsCard`. The palette chips are memoized
(`PaletteChip` + stable dot arrays + stable apply/reset callbacks), so a
palette change rebuilds only the chip whose selection changed.

Profile after the fix: `jsxDEV` **2.2ms** (Vibration) and **14.9ms** (tips),
`HapticsCard` 1.3ms self. On the fresh bundle both toggles are 16.7/16.8/16.8ms
with 0 missed frames and 0 long tasks (3 of 3 runs each); the dev server is the
same. The pre-fix bundle had no long task either (the dev render is the cost),
but the fix removes it on any machine.

## D2 - a colour drag recoloured the page every frame (fixed)

`useLiveColorSave` applied the palette once per animation frame while the
native colour picker's `input` stream ran. Each `setColors` re-rendered every
theme consumer and rewrote `--primary`/`--secondary`/`--accent` on `html`, so
**every frame restyled the whole document**. Measured with the drag alone
(probe, alternating, same machine, gpu):

| Tier | p50 | p95 | max | frames in 600ms | style recalc |
|---|---|---|---|---|---|
| before: 5202 bundle, pre-fix | 133.4-183.4ms | 183.3-266.7 | 250 | 4-7 | **624-754ms** (13 recalcs, ~50ms each) |
| after step 1: dev, per-frame React preview, debounced commit | 16.7-33.4ms | 33.4-116.6 | 116.6 | 11-30 | **8.9-20.7ms** |
| after step 2: production build, uncontrolled swatch | 16.7-16.8ms | 16.7-16.8 | 16.8 | 36 | **17-26ms, 1 layout** |

That is 4-7 frames per drag before (a frozen page), then a 60Hz drag, then a
drag that does no React render and no layout at all. The harness sees the same
shape (`23/palette-drag`, pre-fix bundle, the old 1100ms window): p50 33.3, p95
66.7, 17-18 missed frames, a 85-124ms task and **700.1ms of style
recalculation**.

Fix (`AppearanceCategory.jsx`):

- **The swatch is uncontrolled while the picker moves.** A controlled colour
  input has its value restored by React after every change, so keeping it live
  cost a React render per frame; the native control paints the colour the
  picker is on by itself. An effect only writes the value back when the palette
  changes from elsewhere. A/B on two production builds of this checkout, before
  and after the swatch change, the drag alone: per drag **37-38 layouts /
  17-21ms -> 1 layout / 0.6-0.9ms**;
  `23/palette-drag` now measures 0ms of layout over the whole drag.
- **The palette is committed when the drag pauses**: `useLivePalette` debounces
  `setColors` by 150ms and flushes on the picker's close (blur) and on unmount.
  One whole-document restyle at the end of the gesture instead of one per
  frame.
- `data-no-theme-transition` is no longer written: after group 32's change a
  palette change never fades (only a scheme change does), so the attribute had
  nothing left to suppress.

**What the commit costs, reported separately** (not in the case, because it is
a single style change, not an animation, and it is the palette chip's own fold
plus the Colours card's resize). Measured on the current build with
`commit-probe.mjs` (drag 500ms, then close the picker; 3 rounds): the 400ms
after the commit is 16.7 / 16.7-16.8 / 16.8ms with **0 missed frames**, and the
whole drag+commit costs **18-19 layouts / 9-10ms** and 20-27ms of style
recalculation. The layout is the chip's check collapsing (group 08's
`m-slide`) rewrapping the chip row and the Colours card gliding to its new
height (`js:height`): one commit per gesture, on a control that belongs to
group 08's fold case.

## Fixed: the phone rail unmounted in the same tap, so its chevron never animated

Group 07 found this and left it to this file: on a phone the rail *is* the
page, and `selectCategory` set `showMobileContent`, so the same commit
unmounted the rail (with the chevron's 240ms `translate` transition on it) and
mounted the category. The chevron was never painted.

Measured proof on the pre-fix bundle (`23/rail-phone-category`): the recorded
`transitionrun` never fires and the diagnostic shows the rail is gone
(`rows: []`). After the fix, on the fresh build, the same case records
`m-indicator` `translate` on the rail's `svg 16x16` (three runs of three) plus
`m-page-enter` on the category layer.

Fix (`SettingsPage.jsx`, phone branch): the category list is now its own
scroller that stays mounted; an opened category is a full-height opaque layer
above it with `m-page-enter`, and the list is `inert` while it is covered. The
category fades in over the rail, so the chevron's glide is visible for the
first frames and the tap has both motions. `Back` unmounts only the layer -
the list (and its scroll position) is never rebuilt - and focus/AT users only
see one surface because the covered layer is inert.

The case warms Security and Appearance in setup, so the window measures the tap
and not the lazy chunk's download: on the bundle it is 16.7/16.7/16.8ms with 0
missed frames and 0 long tasks.

## Fixed: the storage cleanup had no loading state to fade

`StorageBreakdown`'s "Free up space" swapped its own label to "Clearing..." and
disabled itself, so the button changed width (two layout-producing `width`
transitions) and nothing faded. It now uses the shared `Button` `loading` prop
(a spinner over the label, the label fading in place, the width staying put),
which is the design system's loading pattern and gives `m-fade` `opacity` on
the label `78x16` and the spinner layer. The case watches the label span, and
on the fresh build it passes all three runs. No test asserts the removed
"Clearing..." text.

## Recipe claims that are deliberately duplicated or absent

- `23/settings-enter` measures the same route change as group 08's
  `08/page-enter-settings`; the brief assigns the Settings entrance to this
  group as well, so it is kept and the numbers are comparable.
- `m-indicator` on the phone (`23/rail-phone-category`) is the proof of the
  rail fix; group 07 owns the desktop rail's chevron case, which still passes.
- **`m-resize-x` and `m-handoff` do not occur in this group's files.** The only
  uses in the product are the SQLite editor's side panel and data-view stack
  (`components/files/forms/sqlite/{SqliteEditor,SqliteDataViewStack}.jsx`,
  group 22); claiming them from a settings case would be a false claim and the
  runner would fail it. `m-fade` is proven above.

## Unfixed, and why

- **Appearance -> About is the one case that still fails on the dev server**
  (150/116/133ms frames, a 120-151ms task, every run) and it is the About cards
  rendering (group 24): profile of the warm swap is `jsxDEV` 102ms +
  `createElement` 80ms + react-dom 57ms, with `SettingsPage` 18.5ms self,
  `SystemChecksCard` 5.8ms, `SettingsContent` 0.6ms. On the fresh bundle it is
  one 33.4ms frame in two of three runs (0 long tasks) and passes. Deferring the
  category render with `startTransition` would still leave the task on the main
  thread, so it is not shipped.
- **The phone rail's warmed Security render is a 54ms dev task** (0 on the
  bundle): the cached token list and profile card render in one commit in the
  dev build. The rail and the fade themselves are clean (0 long tasks on the
  bundle, 0ms layout change).
- **Typing in the settings search still re-renders the page per keystroke.**
  The rail's element is memoized (`useMemo` in `SettingsPage`), which cut the
  typing profile from `createElement` 46.8ms to 6.7ms and `jsxDEV` 54.7 to
  31.9ms over four keystrokes (dev); the case passes 0 missed on both tiers.
  Moving the query state into the search panel would remove the rest; not done
  here because the page needs `searching` for its layout and the pending-hit
  highlight.
- **The dev server is shared** with the rest of the pass in this worktree: HMR
  style updates from other groups' edits arrive inside some windows. The bundle
  rows are the clean comparison, and the pre-fix `5202` snapshot is the only
  "before" tier available (it cannot be rebuilt).

## Files

- `luna/web/perf/motion/cases/23-settings-shell.js` - the eight cases, with the
  `transitionrun` recorders and the drag-only window.
- `luna/web/perf/motion/reports/23-settings-shell.md` - this report.
- `luna/web/src/components/settings/categories/AppearanceCategory.jsx` - four
  subscriber cards, memoized palette chips, an uncontrolled live swatch, a
  debounced palette commit.
- `luna/web/src/pages/SettingsPage.jsx` - the phone rail stays mounted under an
  opened category (inert), its own scroller; the rail element is memoized
  against search keystrokes.
- `luna/web/src/components/settings/categories/StorageBreakdown.jsx` - the
  cleanup button uses `loading`.
- No unit test was changed or run (the pass does not run suites). The existing
  `AppearanceCategory.test.jsx` and `StorageBreakdown.test.jsx` assertions were
  checked by reading: they query the pre-click accessible names and the palette
  values, both unchanged. `useSettingsSearch.jsx` and `AccessCategory.jsx` were
  measured but needed no change.
- Group 32 owns `ThemeContext`/`motion.css`; no file of theirs was edited. The
  only interaction is that this group stopped writing
  `data-no-theme-transition` during a palette drag (group 32's palette changes
  never fade, so nothing depended on it).

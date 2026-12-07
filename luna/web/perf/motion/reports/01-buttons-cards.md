# Group 01 — Buttons, cards, pills

Cases: `perf/motion/cases/01-buttons-cards.js`.

**Tiers.** The table below is the **dev server** (`http://127.0.0.1:5199`,
1280x800, StrictMode + unminified), 1x CPU, the default pass line, worst of
three runs (`LUNA_MOTION_REPEAT=3`). Rows marked *bundle* were re-measured
against the shared production snapshot at `http://127.0.0.1:5202` (minified,
no StrictMode, same fake lunad), worst of two runs, because a dev-server task
is usually the JSX dev runtime rather than the animation. `missed` counts
frames over 24ms; `long` is the longest main-thread task in the window.

Raw: `luna/perf/results/web-motion-2026-12-07T04-51-10-268Z.json` (dev) and
`web-motion-2026-12-07T04-55-45-826Z.json` (bundle).

## Final table (dev server)

| Animation | Case | p50 | p95 | max | missed | long | layout | an | Result |
|---|---|---|---|---|---|---|---|---|---|
| `m-press` (Button) | `ui/button-press` | 16.7 | 16.7 | 33.3 | 1 | 0 | 1 / 0.5ms | 1 | pass |
| `m-press-card` (CardButton) | `ui/card-button-press` | 16.7 | 16.7 | 16.8 | 0 | 0 | 1 / 0.2ms | 1 | pass |
| `m-late` (InlineError) | `ui/inline-error-late` | 16.7 | 50.1 | 83.3 | 3 | 73 | 5 / 2.9ms | 4 | **fail (dev only)** |
| `m-fade` (Button spinner crossfade) | `ui/button-loading-fade` | 16.7 | 16.8 | 16.8 | 0 | 0 | 5 / 1.8ms | 6 | pass |
| `js:header-card-strip` | `ui/header-card-strip` | 16.7 | 16.7 | 16.8 | 0 | 0 | 2 / 0.7ms | 1 | pass |
| `js:smooth-resize` (mount 144 buttons) | `ui/smooth-resize-mount` | 16.7 | 83.3 | 366.6 | 6 | 373 | 17 / 10.8ms | 4 | **fail** |
| `js:smooth-resize` (Copy -> Copied) | `ui/smooth-resize-copy` | 16.7 | 16.7 | 16.8 | 0 | 0 | 17 / 7.0ms | 1 | pass |

Bundle, same cases:

| Case | Tier | p50 | p95 | max | missed | long | layout | Result |
|---|---|---|---|---|---|---|---|---|
| `ui/inline-error-late` | bundle | 16.7 | 16.8 | 16.8 | 0 | 0 | 5 / 1.5ms | pass |
| `ui/smooth-resize-mount` | bundle | 16.7 | 50.0 | 116.7 | 6 | 114 | 20 / 16.9ms | **fail** |

**Dev overhead, not a defect:** `ui/inline-error-late` fails on the dev server
(83.3ms frame, 73ms task) and is clean on the bundle (16.8ms max, 0 missed, 0
long tasks). Same interaction, same animations; the dev figure is the React
JSX dev runtime re-rendering the dialog.

What each case actually moved (from the harness's animation list):

- `ui/button-press` — `scale` transition on `button.m-state.m-press 102x32`.
- `ui/card-button-press` — `scale` on `button.flex.items-center 296x40` (a
  Settings sidebar card).
- `ui/inline-error-late` — `translate` + `opacity` on `p.m-late` (728x20).
- `ui/button-loading-fade` — three `opacity` runs on the label and spinner
  spans, plus the spinner's `m3-comet-trail` while it is visible.
- `ui/header-card-strip` — `js:transform` on `h1.font-mono.text-2xl 1135x32`,
  a 300ms `el.animate()` translate of 96px.
- `ui/smooth-resize-copy` — `width` on `button.m-state.m-press 62x40` (the
  "Copied" label's wider box, 250ms).
- `ui/smooth-resize-mount` — the listing reveal (`opacity` on the 240,000px
  list), two `m-progress-bar` transforms and the listing card's height glide;
  the probe batch itself shows up as layout only.

## Defects

### 1. The `m-state` marker hid every press recipe (reported; fixed in the harness)

`sample.js` named an animation after the **first** `m-*` class on the target,
and `Button`/`CardButton` carry the marker first (`"m-state m-press ..."`). So
every press in the app was reported as `m-state`, `coverage.mjs` (which already
treats `m-state` as a marker) could never be satisfied, and `covers:
["m-press"]` failed even though the scale transition was running:

```
FAIL ui/button-press       ... an 0  ['no animation ran (peak 0)',
                                      'claimed recipe(s) did not animate: m-press']
FAIL ui/card-button-press  ... an 1  ['claimed recipe(s) did not animate: m-press-card']
   anim: scale ['scale'] m-state | button.flex.items-center 296x40
```

I reported it (the fix belonged in the probe, not in five components), and
`recipeOf()` now skips markers (`m-state`, `m-state-slow`, `m-origin`,
`m-axis-from`, `m-comet-i`). Re-measured with the fixed probe and the class
strings exactly as they ship (`m-state m-press`):

```
ok ui/button-press       p50 16.7 p95 16.7 max 33.3 missed 1  an 1  long 0
   anim: scale m-press | button.m-state.m-press 102x32
ok ui/card-button-press  p50 16.7 p95 16.7 max 16.8 missed 0  an 1  long 0
   anim: scale m-press-card | button.flex.items-center 296x40
```

Numbers are unchanged from the run before the fix (p50 16.7, p95 16.7/16.8,
max 16.8) — only the attribution changed. No component change was needed, and
none was kept: `Button.jsx`, `CardButton.jsx`, `ClickableCard.jsx`,
`Callout.jsx` and `LayeredPill.jsx` are untouched by this pass.

This also unblocks `m-press-row` for groups 02, 11 and 29, whose targets
(`Table.jsx`, `Dropdown.jsx`, `SegmentedControl.jsx`, `Toaster.jsx`,
`Mailbak ListRow`) all put `m-state` first.

### 2. The file listing's Card animates its height toward the virtual spacer (unfixed; group 12)

`FileBrowser.jsx:2218` wraps the whole folder listing in
`<Card padding={false} className={listClassName}>`, so `Card`'s default
`useAnimatedHeight` measures the virtual list and plays a 300ms `height` Web
Animation toward it. Opening a 5,000-file folder animates the card toward
235,658px — a layout property on the largest surface in the app:

```
anim: js:height ['height'] m-page-enter | div.overflow-hidden.rounded-large-element 1201x235658
```

(seen in `ui/smooth-resize-mount`, run `2026-12-07T03-54-13`; later runs caught
the same animation at its starting box, 1201x130). Layout over the whole
window is small (17 counts / 10.8ms on dev, 20 / 16.9ms on the bundle), so this
is not what stalls the case — but it is exactly the shape the brief asks us to
remove: a height transition on a viewport-sized surface whose target is a
virtual spacer. The fix belongs in group 12's file:

```diff
       <Card
         padding={false}
+        noHeightAnim
         className={listClassName}
```

`Card` already supports it and `HeaderCard` already uses it. The listing keeps
its `m-late`/`m-layer` fade, which is composited.

### 3. Opening a 5,000-file folder costs ~110ms of main thread (unfixed; group 12)

`ui/smooth-resize-mount` is the one red row, on dev **and** on the bundle:

```
dev     p50 16.7 p95 83.3 max 366.6 missed 6 long 373  layout 17 / 10.8ms  script 764ms
bundle  p50 16.7 p95 50.0 max 116.7 missed 6 long 114  layout 20 / 16.9ms  script 232ms
```

The dev number is mostly the JSX dev runtime (a CPU profile puts 26% of samples
in `react_jsx-dev-runtime.jsxDEV`); the bundle still costs 90-114ms per run, so
part of it is real. It is the **folder**, not the buttons:

| Interaction | tier | buttons mounted | longest task |
|---|---|---|---|
| open `Big` (5,000 files) | dev | 144 | 365-430ms |
| open `Documents` (4 files) | dev | 36 | 263ms |
| open `Big` (5,000 files) | bundle | 144 | 110-128ms |
| open `Documents` (4 files) | bundle | 36 | **none** |

On the bundle a normal folder opens with no long task at all, while the
5,000-file folder costs 110-128ms and renders the same 24 virtual rows. So the
cost scales with the entry count in the listing pipeline, not with the 144
buttons and not with the resize probes: layout over the same window is 20
counts / 16.9ms, and a per-button probe would have added ~150 layouts. Handing
the number to group 12 with the case id; `ui/smooth-resize-mount` stays red
until the listing is cheaper.

The hook itself is sound, and the case proves it:

- The first probe of 144 buttons is queued and flushed in four passes
  (`read/hide/measure/apply`), so it costs two layouts for any number of
  buttons — 20 layout counts for the whole route change including the reveal.
- A first probe only pins the width the element already has, so nothing
  animates on mount ("first paint is still" holds).
- The content swap transitions 62 -> 68px in 250ms with 17 layout counts and
  no long task (`ui/smooth-resize-copy`, clean on both tiers).

## Case fixes (my case file, not the app)

- **`ui/header-card-strip` measured nothing at first** (`no animation ran
  (peak 0)`). The 300ms `el.animate()` slide emits no DOM events, and the
  sampler only walks `getAnimations()` on its second frame and on the closing
  frame; a 300ms animation that starts at t=0 is over by the close. The
  trigger now waits 700ms into a 900ms window so the closing sample lands
  mid-slide, and the case asserts `#dashboard-title` has a running animation
  after the click, so a future refactor that stops sliding fails loudly instead
  of passing on the dropdown's own menu animation.
- **`ui/inline-error-late` started inside the dialog's entrance.** Opening the
  Edit person dialog in `setup` left `m3-dialog-in`, `m3-fade-in` (scrim) and
  the dialog's own spinner playing inside the measured window — every dev run
  failed with 2, 2, 3 missed frames. (An earlier version used the New-folder
  dialog on the Files page and failed harder still: 3 missed frames, max
  183.3ms, a 108ms task.) `setup` now waits 500ms for the entrance to land;
  `ui/button-loading-fade` shares that setup and went from 2,2,2 missed to
  0,0,0.
- **A 250ms lead-in before each measured click** (`ui/inline-error-late`,
  `ui/button-loading-fade`, `ui/smooth-resize-copy`): Playwright's
  `dispatchEvent` round trip otherwise lands on the same frame the sampler
  starts. It mostly removed the boundary frame: `ui/inline-error-late` measured
  1,1,1 missed in a quiet window and 2,0,1,1,1 over five runs while other
  workers were measuring. Its one dev failure in the final table (83.3ms,
  73ms task) is the dev JSX runtime — the same case is clean on the bundle.
- **Presses release off the target** so the click does not also run the
  control's action, and the target is scrolled to the **middle** of the
  viewport: the fake's "Fake Luna" badge is a `fixed` element in the
  bottom-left corner with a max z-index, and it swallowed the pointer for
  `ui/button-press` (the animation never ran at all). Any other group's press
  or drag case that touches the bottom-left 300x40px will hit the same thing.
- **`ui/smooth-resize-copy` grants the clipboard permission** in `setup`
  instead of stubbing the API: headless Chromium denies
  `navigator.clipboard.writeText`, so without the grant the app takes its error
  path (label stays "Copy", an `m-late` line appears) and no width transition
  ever runs. With the grant, the app's real success path flips the label and
  animates the width.
- **`ui/button-loading-fade` holds the request** with
  `window.__lunaFake.setLatency(700)` so the label-to-spinner crossfade is
  visible for 700ms instead of one frame. Selecting `Sam` in the fake's Users
  list keeps the dialog open when the save is refused, so the crossfade back is
  measured too.

## Checked and left alone

- **`HeaderCard`'s slide is cancelled by any re-render during it.** The effect
  that drives `slideToNewLayout` re-runs whenever the page re-renders (the side
  slots are new element objects each time), and its first act is
  `el.getAnimations().forEach(a => a.cancel())`; it then measures, finds the
  title already at its target, and leaves it there. On the Dashboard (queries
  poll in the background) a render inside the 300ms slide would snap the title
  to its final place instead of finishing the glide. It needs a re-render
  inside a 300ms window to show, so no case can prove it reliably, and the fix
  (measure the visible rect before cancelling, restart over the remaining
  distance) doubles the layout reads in a component every page header uses —
  left for a later pass rather than guessed at here. `ui/header-card-strip`
  measures the slide itself: 0 long tasks, 2 layouts.
- **`Card`, `Callout`, `InlineError`, `CopyableValue`** all use the one
  `m-late` recipe (opacity + translate); it is proven by
  `ui/inline-error-late`. `Card late` and `Callout` do not run it on first
  paint, so a case per component would measure the same two properties on a
  smaller element.
- **`Callout`'s dismiss button and `LayeredPill`'s action button** carry the
  same `m-press` proven by `ui/button-press`; `Callout`'s error shake is
  `js:shake` (group 02).
- **`TextLink`** has `m-state` only: hover colour is instant by decision, so
  there is nothing to sample.
- **`LayeredPill`'s trailing segment** animates `grid-template-columns` with
  `m-slide`, but every caller in the app passes a label (`ProtectSheet`,
  `TipPill`, `DriveStatusPill`), so the collapse never plays. If it ever does,
  it is group 08's recipe.
- **`ClickableCard`** uses `m-press-card`, proven through `CardButton`; it is
  only rendered by `LorePage`.
- **`Button`'s `smoothResize` is on by default** and pins a px width on every
  button. That is what makes the Copy swap smooth, and the probe cost is
  batched; no change.

## Handover

| Where | Change |
|---|---|
| `FileBrowser.jsx:2218` | add `noHeightAnim` to the listing `Card` |
| group 12 | opening a 5,000-file folder costs 110-128ms on the bundle (a 4-file folder: none); `ui/smooth-resize-mount` is the repro |
| harness scenarios / badge | the fake "Fake Luna" badge overlaps the bottom-left 300x40px of every page and steals real pointer presses |
| harness | a short (`300ms`) Web Animation is invisible to a window shorter than ~1.4s unless it is still running at the closing `getAnimations()` sample; cases covering `js:` ids should delay the trigger into the window |

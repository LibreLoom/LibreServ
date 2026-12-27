# Motion in the Luna web UI

Status: motion is live. The still pass, the shared system, the primitives, the shells, the surface sweep, the motion scan and the runtime audit are in. The remaining work is the reduced-motion pass and the idle-animation check on a real build.

Motion explains a change. It never decorates an arrival. Every animation in the
Luna web UI comes from the shared vocabulary in
`shared/ui/motion/motion.css`, except the JS-driven paths that keep their own
spring or loop beside the code that samples it (the Motion-library surfaces,
`PhotoLightbox.jsx`'s flight spring, `favoriteFlight.js`'s rAF jump loop and
`ThumbRingArc.jsx`'s 1200ms loading-ring breath). No Luna component defines a
one-off keyframe.

The goal is **Material 3 Expressive**, and the recipes follow its two spring
families instead of the legacy easing set:

- spatial springs drive movement, size, scale, rotation, grid tracks and corner
  changes; their converted curves overshoot slightly and settle;
- effects springs drive colour and opacity; they never overshoot;
- press uses Expressive's squish: shrink in place. We skip the separate
  pressed colour layer and keep hover colour instant (see below).

M3 Expressive specifies motion as physics (damping ratio and stiffness). The
values in `motion.css` are Material's published web conversions of the six
Expressive springs, each paired with the settle duration Material publishes
for it: spatial fast 350ms, default 500ms, slow 650ms; effects fast 150ms,
default 200ms, slow 300ms. The legacy standard and emphasized curves remain
only where the motion is not a spring: determinate and indeterminate progress,
the shared theme-fade fallback for apps without a palette spring, and slow
decorations.

`shared/ui/motion/index.js` mirrors the same six springs as physics in
`M3_SPRING` (damping ratio, stiffness and settle time). Button width changes
(`useSmoothResize`), measured card/modal heights (`useAnimatedHeight`) and
collapsible panels (`useSpringExpand`) run those springs directly through the
Web Animations API, sampled by `shared/ui/motion/spring.js`, so an interrupted
resize keeps its velocity. Growing card heights and opening collapsible panels
use the underdamped default spatial spring; shrinking/closing uses the
critically damped `collapse` spring so nothing bounces past its resting edge.
Button widths use the matching critically damped `resize` variant so an
overshoot never shoves the surrounding row.

### Where this system differs from Expressive

These are deliberate, not oversights:

- Hover and press carry no colour layer; hover answers instantly, by the
  design rule that hover never animates.
- Corners do not morph on press; the squish is a pure scale.
- A CSS transition cannot carry velocity through an interruption: a retargeted
  transition restarts from its current value. The resize paths that can be
  interrupted mid-flight (button width via `useSmoothResize`, measured height
  via `useAnimatedHeight`, collapsible panels via `useSpringExpand`) therefore
  use a sampled Web Animation spring rather than a CSS curve; a retarget
  continues from the size and velocity currently on screen. Ordinary button
  widths use the default spatial stiffness critically damped
  (`M3_SPRING.resize`, 500ms) so an overshoot never shoves the surrounding
  row; a palette chip asks for the underdamped fast spatial spring
  (`M3_SPRING.spatialFast`, 350ms) so its pill and neighbours bounce. Growing
  card/modal heights and opening collapsible panels use the underdamped
  default spatial spring (`M3_SPRING.spatialDefault`, 500ms, about 1.5%
  overshoot) so expansion has the Expressive bounce; shrinking heights and
  closing panels use the critically damped `M3_SPRING.collapse` spring (500ms)
  with no rebound, so a section never bounces past its closed edge. CSS
  `m-expand` grid folds clamp at max-content too, which is why card panels use
  the measured spring hook. CSS collapse recipes switch geometry to the
  non-overshooting `--m3-easing-collapse` curve when closed (`data-open="false"`
  or `data-state="closed"`), while expansion keeps the spatial default
  conversion. CSS `m-resize-*` transitions still use the spatial default
  conversion. The photo lightbox expands the clicked thumbnail into the fitted
  photo on its own damped spring when it opens, and returns it to the thumbnail
  when it closes; paging and zoom settle use the default spatial spring with
  the release velocity carried in and are pinned at the target, and the full
  photo grows from the thumbnail footprint with `m-media-grow` (videos open in
  `VideoPlayer` without zoom or pinch). The photo
  tracks the finger while dragging and pinching; the filename follows the same
  live carousel progress at low amplitude (a 12px slide and crossfade), so it
  stays readable at low frame rates.
- Progress bars keep the legacy curves; they are data, not springs. The
  shared theme-fade default keeps 250ms legacy easing; Luna overrides it to
  the effects-slow spring over its slow 1.5s palette melt, so the colour
  change follows the motion system without turning into a snap.
- `m-press-photo`'s hold-deepening is a house extension; Expressive has a fixed
  press give.
- Press ratios (5% button, 3% card, 1% row) are ours; Expressive leaves the
  squish amount to each component.

## The two categories

**Animate**

| Change | Recipe |
| --- | --- |
| Dialog, menu, tooltip, toast, sheet, drawer opening or closing | `m-dialog`, `m-menu`, `m-tooltip`, `m-toast`, `m-sheet`, with `data-state` |
| Route, tab, settings category, wizard step | `m-page-enter` or `m-axis-x` |
| Expand or collapse, insert or remove, reorder, filter results | `useSpringExpand`, `m-expand`, `m-late`, `useFlipList` |
| Late content: async cards, results, notices, errors, save status | `m-late` |
| Toggle, segmented control, checkbox, progress, spinner | `m-indicator`, `m-switch-thumb`, `m-check`, `m-progress-fill` |
| Drag, swipe, reorder | direct manipulation spring in CSS, or a Web Animation (the photo lightbox tracks the finger and springs on release) |
| Press | `m-press`, `m-press-row`, `m-press-card`, `m-press-photo` (Expressive pressed give) |
| Hover, focus, selection colour | `m-state` |

**Never**

- First paint of anything already on screen: header, cards, rows, grids, route
  shells, page titles.
- Staggered entrances on load.
- Ambient or infinite motion: pulse, ping, comets, blinking, floating. A busy
  indicator is the only exception, and only while it is busy.
- Hover geometry: no translate, scale or lift on hover.
- Hover colour transitions: hover answers instantly. `m-state` carries no
  transition, and `m-press` animates only `scale`, so a control that also
  changes colour on hover still answers the hover at once.
- `transition-all`, permanent `will-change`, or a raw `ms` value outside the
  motion module.
- Anything longer than the spring's settle (650ms slow spatial, 300ms slow
  effects), except deliberate decoration (greetings, the setup loader) and the
  1.5s theme fade.
- Entrances replayed on revalidation, or motion that delays input.

## Tokens

`motion.css` defines the six Expressive spring conversions, their paired settle
durations, semantic aliases and the legacy curves kept for non-spring motion.
Components use the semantic durations; the spring tokens name the family.

| Token | Value | Use |
| --- | --- | --- |
| `--m3-spring-spatial-fast` | `cubic-bezier(0.42, 1.67, 0.21, 0.9)` | small movement: press, switch, indicator, menu, toast, morph |
| `--m3-spring-spatial-default` | `cubic-bezier(0.38, 1.21, 0.22, 1)` | most movement: dialogs, sheets, resizes, panels, pages |
| `--m3-spring-spatial-slow` | `cubic-bezier(0.39, 1.29, 0.35, 0.98)` | full-screen and large containers |
| `--m3-spring-effects-fast` | `cubic-bezier(0.31, 0.94, 0.34, 1)` | small fades: tooltip, tick, check, menu fade |
| `--m3-spring-effects-default` | `cubic-bezier(0.34, 0.8, 0.34, 1)` | most opacity: dialog, sheet, late content, image load |
| `--m3-spring-effects-slow` | `cubic-bezier(0.34, 0.88, 0.34, 1)` | full-screen fades: pages, shared axis |
| `--m3-easing-collapse` | `cubic-bezier(0.05, 0.7, 0.1, 1)` | closing/collapsing geometry: `m-expand`, `m-expand-margin`, `m-slide`, `m-collapse-x`, `m-clamp`, `m-toast-row` |
| `--m3-duration-spatial-fast` | 350ms | paired with spatial fast |
| `--m3-duration-spatial-default` | 500ms | paired with spatial default |
| `--m3-duration-spatial-slow` | 650ms | paired with spatial slow |
| `--m3-duration-effects-fast` | 150ms | paired with effects fast |
| `--m3-duration-effects-default` | 200ms | paired with effects default |
| `--m3-duration-effects-slow` | 300ms | paired with effects slow |
| `--m3-duration-state` | effects fast | tooltip, non-spring state markers |
| `--m3-duration-press` | spatial fast | press give and release |
| `--m3-duration-feedback` | effects default | late content fades |
| `--m3-duration-surface-enter` | spatial default | large surfaces entering |
| `--m3-duration-surface-exit` | spatial default | the same surfaces leaving |
| `--m3-duration-dialog` / `-sheet` | spatial default | dialog and sheet movement |
| `--m3-duration-menu` / `-toast` | spatial fast | menu and toast movement |
| `--m3-duration-tooltip` | effects fast | tooltip fade |
| `--m3-duration-resize` | spatial default | expand, collapse, side panels, toast rows |
| `--m3-duration-page` | spatial default | route, tab, wizard step |
| `--m3-duration-large` | spatial slow | a full-screen or large container transform |
| `--m3-duration-direct` | spatial fast | direct manipulation that is not a switch |
| `--m3-duration-switch` | spatial fast | switch, segmented indicator, and the page they switch |
| `--m3-easing-standard` / `-decelerate` / `-accelerate` | legacy M3 curves | progress, decorations |
| `--m3-easing-emphasized-decelerate` / `-accelerate` | legacy M3 curves | JS fallbacks only |
| `--m3-easing-theme` | `cubic-bezier(0.215, 0.61, 0.355, 1)` shared; Luna resolves to `--m3-spring-effects-slow` | the root palette fade's easing |
| `--m3-duration-theme` | 250ms shared; Luna keeps its 1.5s slow palette melt | Luna's root palette fade |

The JS constants in `shared/ui/motion/index.js` mirror these for the places
that time an unmount or a Web Animation; the JS-driven paths above keep their
own constants beside their code. `M3_SPRING` stores the matching
damping ratio and stiffness (plus the critically damped `resize` variant used
for button width changes and `collapse` for closing geometry), and `spring.js`
evaluates them into keyframes and interruption snapshots. `M3_CURVE.collapse`
mirrors `--m3-easing-collapse`. Keep them in step.

## Recipes

- `m-state`, `m-state-slow`: colour only.
- `m-press`, `m-press-row`, `m-press-card`: the Expressive pressed give, a
  spatial spring that shrinks in place and squishes. A button gives 5%, a card
  3%, a full-width row 1%.
- `m-press-photo`: a house extension of the Expressive press for a large tile.
  It keeps shrinking as it is held, so the depth is the length of the hold,
  capped at 90%; the release springs back.
- `m-indicator`, `m-indicator-fit`, `m-segment-item`, `m-switch-thumb`:
  direct manipulation. `m-indicator` slides a fixed share of a segmented
  control's track; `m-indicator-fit` moves and resizes the same pill when the
  segments are as wide as their labels. While the hand is on a segmented
  control, the pill behind the selection swells 6% (`m-segment` with
  `m-segment-item`); the labels stay still so the text never moves under the
  pointer. A switch handle grows 18% while held. Fast spatial settles both
  back when they are let go. The switch track and handle colours and the
  segment label colours fade over the same 350ms the movement takes, on fast
  effects so nothing overshoots.
- `m-late`: content that arrives after the page is visible. Never first paint.
- `m-late-down`: the same, for a bar that drops in from above.
- `m-expand`, `m-chevron`: a grid row between 0fr and 1fr, plus a rotating
  chevron. The child needs `overflow: clip`. Expansion uses the default spatial
  spring (`m-chevron` uses fast spatial); `data-open="false"` switches the
  grid row and chevron rotation to `--m3-easing-collapse` so closing does not
  overshoot. Grid folds clamp at max-content too.
- `useSpringExpand`: measured-height disclosure for card panels
  (`CollapsibleSection`, Needs you rows) and PhotoTimeline day sections. It
  owns the clip's pixel height:
  opening runs the underdamped default spatial spring (slight overshoot), and
  closing or shrinking runs the critically damped collapse spring with no
  rebound.
- `useSmoothResize`, `useAnimatedHeight`: content-sized buttons run the
  critically damped resize spring by default, or a caller-chosen spring
  (palette chips use fast spatial for the bounce); measured card/modal
  heights run the underdamped default spatial spring while growing and the
  critically damped collapse spring while shrinking. An interruption retargets
  from the current size and velocity on those physics.
- `m-slide`, `m-collapse-x`, `m-expand-margin`, `m-clamp`, `m-toast-row`:
  one-axis folds and collapsible edges. Expansion uses the spatial default
  spring and effects fade; the closed state switches geometry to
  `--m3-easing-collapse`, so a section never bounces past its resting edge.
- `m-dialog`, `m-scrim`, `m-sheet`, `m-menu`, `m-tooltip`, `m-toast`,
  `m-toast-row`: surfaces. They read `data-state="open|closed"` and are kept
  mounted through the exit by `usePresence`.
- `m-page-enter`, `m-axis-x`: route and segment changes. Gate them on a
  change, never the initial mount.
- The root `html` transition: in Luna (`luna/web/src/index.css`) picking a
  preset or custom colours, or switching light/dark, interpolates the
  registered `--primary`, `--secondary` and `--accent` variables over the slow
  1.5s palette melt with the effects-slow spring as its easing
  (`--m3-easing-theme` resolves to `--m3-spring-effects-slow`), so the whole
  page fades directly to the new palette without a solid-color flash.
  `data-no-theme-transition` holds the first paint still, and reduced motion
  makes it instant. The palette dots carry literal hex, so they morph on the
  same timing and spring via `[data-palette-dot]` in Luna's CSS.
- `SlidePages`: a multiselector's pages, and only those. It slides the old page
  out and the new one in on the same fast spatial spring and 350ms the control
  uses, so the page and the pill move with one physics; the pages stay fully
  opaque. Its `bleed` matches the host's horizontal padding so rounded content
  travels through the gutter and clips at the host edge, never mid-gutter;
  slides inside a split pane or clipped scroll column pass `0px`. A page opened
  from a sidebar or a list uses a fade, not this slide.
- `m-progress-fill`, `m-progress-bar-1`, `m-progress-bar-2`: determinate and
  indeterminate progress, on the legacy curves because progress is data and
  must not overshoot.
- `m-comet`, `m-comet-dot`: the seven-dot Luna spinner. Pause it when idle.
- `m-skeleton`: a loading placeholder, only while loading.
- `m-thumb-ring`: the lightbox thumbnail's loading ring. The host fades on
  effects-default (opacity only); `ThumbRingArc` drives the arc on rAF with a
  1200ms M3 Expressive breath (16% to 54% of the perimeter, fixed stroke,
  recoil with a spring-kicked rotation surge), because M3E has no
  perimeter-spinner keyframes. The path and stroke stay fixed so the inner edge
  stays flush with the thumbnail. Reduced motion leaves the static 24% arc.
- `m-check`: a tick arriving. A palette chip's check uses it while
  `useSmoothResize` runs the chip's check-room width on the fast spatial
  spring, so the chip and its neighbours shift with a live overshoot.
- `m-favorite` (`FavoriteHeart` with `useFavoriteVerification`): the
  backend-verified favorite heart. `motion.css` holds the layout shell and
  the slow spinner's spatial-fast/effects-fast entrance; `favoriteFlight.js`
  drives the flight on requestAnimationFrame from real M3E spatial springs in
  the 650ms slow-spatial window (house damping 0.64 out, 0.58 home, from the
  Expressive 0.6-0.8 spatial family). Four pose control points (rest, medium
  lift, large jump, expanded tilt at 1.98x) sit on a Catmull-Rom spline; the
  jump spring overshoots the hold while a slow multi-period hover (float,
  sway, tilt, scale breath) fades in, so the heart keeps hanging in continuous
  motion and never parks still. Spring velocity adds vertical stretch and
  horizontal give while it moves fast. `data-phase` is `rest`, `saving` /
  `removing` (waiting for the backend), `saved` / `removed` (confirmed) or
  `save-rejected` / `remove-rejected`; `data-jump` is `none`, `out` or
  `back`, and `data-loading` marks the slow spinner. A result arriving before
  `FAVORITE_SLOW_MS` (1000ms) starts the return from the live progress and
  velocity, reversing the same spline without a seam. A request still pending
  at 1000ms sends the heart back to its seat on the return spring (landing
  squash and rebound included) and shows the shared comet `Spinner` beside it
  until the backend answers. A new request mid-return resumes outward from the
  live return progress. Unfavoriting never runs the flight: the filled heart
  layer fades out on the effects-default spring, revealing the outline heart
  underneath (rejection fades it back in), and the same 1000ms slow timer arms
  the spinner beside the stationary heart. Translations stay inside the
  shared action pill, so the heart keeps its currentColor contrast. Instant
  motion skips the flight, leaving the spinner to appear at the slow
  threshold. The hook takes any `onToggle(next)` returning a Promise and stays
  pending until it settles.

## Presence and list motion

`usePresence(open, { exit })` returns `present` and `state`. Render the surface
while `present`, set `data-state={state}`, and pass the same exit time the CSS
recipe uses. The hook owns the unmount timer, the reopen-during-exit case and
the instant path for reduced motion.

`useFlipList(containerRef, revision)` animates a list whose order changed. Give
each direct child a stable `data-flip-key`; pass any value that changes with
the list as `revision`. First render only records positions, so first paint
stays still. Insertions and removals still need `m-late` and `usePresence`.

## Adding motion

1. Find the change, not the arrival. Ask what the person did or what data
   arrived. If there is no change, there is no animation.
2. Pick the recipe by job, not by look. A dialog is `m-dialog`; it is not a
   custom fade.
3. Put `data-state` on the surface and use `usePresence` for the lifetime.
4. If the surface is already on screen when the page opens, do nothing.
5. If the element grows or shrinks, use `m-expand` or the measured height hook,
   never a max-height guess.
6. If the list reorders, add `data-flip-key` and call `useFlipList`.
7. Run `npm run scan:motion` (once the scan lands) and `npm run scan:colors`.
8. A component that owns motion gets a render test: open and closed states,
   reduced motion, and the exit unmount.

## Rebuild order

1. Still pass: delete the legacy CSS, WAAPI and Motion timings. Done.
2. Foundation: tokens, recipes, `usePresence`, `useFlipList`. Done.
3. Shared primitives: Dialog, Menu, Toast, Tooltip, Toggle, Segmented,
   Collapsible, Table, Button, Spinner, Progress, Navbar. Done.
4. Shells: route transition and settings category changes. Done.
5. Surfaces: setup, dashboard, files, photos and lightbox, file search, SQLite,
   forms and file operations. Mostly done; the scan and the reduced-motion
   pass will catch the rest.
6. Enforcement: `scan:motion`, reduced-motion pass, idle-animation performance
   check. The scan is live and runs in the CI static checks; the reduced-motion
   and idle checks still need a real build.

## Verification

- `npm run scan:motion` rejects a legacy transition, an unknown `m-*` recipe,
  and a motion module that lost the instant-hover rule or the shared switch
  spring. It runs in the CI static checks as `luna-web-motion`.
- Open a dev page with `?__motionAudit` to watch for surface-sized elements
  that appear or disappear without a recipe. The report is
  `window.__motionAudit.report()` and is also logged. It starts after first
  paint, ignores busy placeholders, and treats a `SlidePages` cell as one
  animated surface.
- Every component that owns motion has a render test for open, closed,
  reduced motion and the exit unmount.

## Where the Motion library is still used

CSS and Web Animations carry the system. Three surfaces need real layout and
gesture choreography, and Motion is the browser-side tool for them:

- `SlidePages` (the Photos and Shared page shared-axis slide);
- the file-operations dock and its rows (height, reorder, status swaps);
- the form builder and responder (drag reorder, question layout, stage swaps).

Those use the same M3 curves and durations through their own constants. Any
other surface adds CSS recipes, not a new Motion call.

# Motion in the Luna web UI

Status: motion is live. The still pass, the shared system, the primitives, the shells, the surface sweep, the motion scan and the runtime audit are in. The remaining work is the reduced-motion pass and the idle-animation check on a real build.

Motion explains a change. It never decorates an arrival. Every animation in the
Luna web UI comes from the shared vocabulary in
`shared/ui/motion/motion.css`, never from a one-off keyframe or a raw duration
in a component.

The goal is **Material 3 Expressive**, not the base M3 motion specification.
Expressive keeps the standard and emphasized curves and adds spring-derived
spatial and effects curves plus the pressed and direct-manipulation behaviours
that base M3 does not have. We take the Expressive scheme whole:

- surfaces, pages and controls use the standard and emphasized curves;
- springs drive everything Expressive gives a spring: a switch, a segmented
  indicator, a drag or a swipe, and the give of a control under a press;
- press uses Expressive's squish: shrink in place. We skip the separate
  pressed colour layer and keep hover colour instant (see below).

M3 Expressive specifies motion as physics (damping ratio and stiffness). The
values in `motion.css` are Material's published web conversions of those
springs, so the movement follows the Expressive scheme without a JavaScript
spring. Where Expressive leaves a ratio or a duration open, the house rule
below fills it.

House durations stay quick: 100-200ms for effects and surfaces, 250-300ms for
resizes and page changes, 240ms when a page follows its selector on the switch
spring, 400ms only for a large container transform. Nothing that does a job
runs longer than 400ms.

### Where this system differs from Expressive

These are deliberate, not oversights. Expressive provides spatial and effects
springs, and its spatial springs overshoot; this system stays closed:

- Spatial motion on surfaces, pages and expansions uses the standard and
  emphasized curves instead of the spatial springs, so it does not overshoot,
  and the 400ms cap rules out default spatial (500ms) and slow spatial (650ms).
  `m-morph` is the one recipe on `--m3-easing-expressive-fast-spatial`.
- Press is a pure scale on the effects spring: no overshoot and no shape morph.
  Expressive pairs the press give with a corner-radius morph.
- The switch, the segmented indicator and `SlidePages` use the house switch
  spring (`0.34, 1.56, 0.64, 1`) at a fixed 240ms, not fast spatial at 350ms.
- Hover and press carry no colour layer; hover answers instantly, by decision.
- Every transition is a CSS curve, so an interrupted motion restarts from its
  current value instead of carrying velocity. The lightbox drag is the one
  real spring, with house constants.

## The two categories

**Animate**

| Change | Recipe |
| --- | --- |
| Dialog, menu, tooltip, toast, sheet, drawer opening or closing | `m-dialog`, `m-menu`, `m-tooltip`, `m-toast`, `m-sheet`, with `data-state` |
| Route, tab, settings category, wizard step | `m-page-enter` or `m-axis-x` |
| Expand or collapse, insert or remove, reorder, filter results | `m-expand`, `m-late`, `useFlipList` |
| Late content: async cards, results, notices, errors, save status | `m-late` |
| Toggle, segmented control, checkbox, progress, spinner | `m-indicator`, `m-switch-thumb`, `m-check`, `m-progress-fill` |
| Drag, swipe, reorder, lightbox paging | direct manipulation spring in CSS, or a Web Animation |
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
- More than 400ms except deliberate decoration (greetings, the setup loader),
  the 1.5s theme fade, or a large container transform.
- Entrances replayed on revalidation, or motion that delays input.

## Tokens

`motion.css` defines the full M3 easing and duration scales plus semantic
durations. Components use the semantic ones; the raw scale is for the rare
case that a specific M3 token is needed.

| Token | Value | Use |
| --- | --- | --- |
| `--m3-easing-standard` | `cubic-bezier(0.2, 0, 0, 1)` | colour, small utility transitions |
| `--m3-easing-standard-decelerate` | `cubic-bezier(0, 0, 0, 1)` | entering, fading in |
| `--m3-easing-standard-accelerate` | `cubic-bezier(0.3, 0, 1, 1)` | leaving |
| `--m3-easing-emphasized-decelerate` | `cubic-bezier(0.05, 0.7, 0.1, 1)` | a surface entering, a page arriving |
| `--m3-easing-emphasized-accelerate` | `cubic-bezier(0.3, 0, 0.8, 0.15)` | a surface leaving for good |
| `--m3-easing-expressive-fast-spatial` | `cubic-bezier(0.42, 1.67, 0.21, 0.9)` | direct manipulation only |
| `--m3-easing-expressive-fast-effects` | `cubic-bezier(0.31, 0.94, 0.34, 1)` | press and check feedback |
| `--m3-easing-spring` | `cubic-bezier(0.34, 1.56, 0.64, 1)` | the switch and the page it moves |
| `--m3-easing-theme` | `cubic-bezier(0.215, 0.61, 0.355, 1)` | the global palette fade |
| `--m3-duration-state` | 100ms | hover, focus, selection colour |
| `--m3-duration-press` | 150ms | press-down and release |
| `--m3-duration-feedback` | 150ms | late content, menus |
| `--m3-duration-surface-enter` | 200ms | dialogs, toasts, scrims |
| `--m3-duration-surface-exit` | 150ms | the same surfaces leaving |
| `--m3-duration-resize` | 250ms | expand, collapse, toast rows |
| `--m3-duration-page` | 300ms | route, tab, wizard step |
| `--m3-duration-large` | 400ms | a large container transform |
| `--m3-duration-direct` | 350ms | direct manipulation that is not a switch |
| `--m3-duration-switch` | 240ms | switch, segmented indicator, and the page they switch |
| `--m3-duration-theme` | 250ms shared; Luna overrides to 1500ms | the palette fade (Luna: the slow root-variable melt in its appearance switcher) |

The JS constants in `shared/ui/motion/index.js` mirror these for the places
that time an unmount or a Web Animation. Keep them in step.

## Recipes

- `m-state`, `m-state-slow`: colour only.
- `m-press`, `m-press-row`, `m-press-card`: the Expressive pressed give,
  shrink in place. A button gives 5%, a card 3%, a full-width row 1%.
- `m-press-photo`: a house extension of the Expressive press for a large tile.
  It keeps shrinking as it is held, so the depth is the length of the hold,
  capped at 90%; the release springs back.
- `m-indicator`, `m-indicator-fit`, `m-switch-thumb`: direct manipulation.
  `m-indicator` slides a fixed share of a segmented control's track;
  `m-indicator-fit` moves and resizes the same pill when the segments are as
  wide as their labels.
- `m-late`: content that arrives after the page is visible. Never first paint.
- `m-late-down`: the same, for a bar that drops in from above.
- `m-expand`, `m-chevron`: a grid row between 0fr and 1fr, plus a rotating
  chevron. The child needs `overflow: clip`.
- `m-dialog`, `m-scrim`, `m-sheet`, `m-menu`, `m-tooltip`, `m-toast`,
  `m-toast-row`: surfaces. They read `data-state="open|closed"` and are kept
  mounted through the exit by `usePresence`.
- `m-page-enter`, `m-axis-x`: route and segment changes. Gate them on a
  change, never the initial mount.
- The root `html` transition: in Luna (`luna/web/src/index.css`, as in Sol's
  own copy) picking a preset or custom colours interpolates the registered
  `--primary`, `--secondary` and `--accent` variables over the 1.5s
  `--m3-duration-theme` override, so the whole page melts to the new palette.
  `data-no-theme-transition` holds the first paint still, and reduced motion
  makes it instant. A light/dark switch swaps the two palette roles, so it
  does not interpolate the variables (which would drag every icon through its
  own background); ThemeContext holds the root transition off for that write
  and fades one veil of the old page colour over the final palette, on the
  same timing. The palette dots carry literal hex, so they morph on the same
  timing via `[data-palette-dot]` in Luna's CSS. This fade restyles the page
  per frame by design (measured before in `luna/web/perf/motion/reports/32-theme.md`);
  it is kept in Luna because the slow change is the point there.
- `SlidePages`: a multiselector's pages, and only those. It slides the old page
  out and the new one in on the same `--m3-easing-spring` and
  `--m3-duration-switch` the control uses, so the page and the pill move with
  one physics; the pages stay fully opaque. A page opened from a sidebar or a
  list uses a fade, not this slide.
- `m-progress-fill`, `m-progress-bar-1`, `m-progress-bar-2`: determinate and
  indeterminate progress.
- `m-comet`, `m-comet-dot`: the seven-dot Luna spinner. Pause it when idle.
- `m-skeleton`: a loading placeholder, only while loading.
- `m-check`: a tick arriving.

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

- `SlidePages` (the Photos, Settings and Shared page shared-axis slide);
- the file-operations dock and its rows (height, reorder, status swaps);
- the form builder and responder (drag reorder, question layout, stage swaps).

Those use the same M3 curves and durations through their own constants. Any
other surface adds CSS recipes, not a new Motion call.

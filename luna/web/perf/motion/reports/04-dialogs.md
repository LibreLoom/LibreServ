# Group 04: dialogs

`shared/ui/components/cards/ModalCard.jsx` (and its test): `m-dialog`,
`m-scrim`, and the `js:animated-height` glide the dialog uses when its content
changes size (`shared/ui/hooks/useAnimatedHeight.jsx`).

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=dialogs/ LUNA_MOTION_REPEAT=3 npm run perf:motion
```

- Target: dev server `http://127.0.0.1:5199` (StrictMode, unminified), CPU 1x.
- Two runs, both worst of three runs per case (the runner reports the worst
  run): `g04-dev` at 03:55Z (before the shared-hook fix in this file) and
  `g04-after` at 04:04Z (after it).
- The machine was shared with four other workers plus the desktop: load average
  5-10 on 8 cores during the pass. `smoke/shortcuts-dialog` (the light control
  dialog) failed 1 run of 3 with a 50.1ms frame and a 57ms task on the same
  machine, which is the noise floor. Every number below was reproduced across
  three runs (the per-run maxima are listed), so the long tasks are structural,
  not one-off; the exact `max` values still move with the machine.
- One supporting run against the existing production preview
  (`LUNA_MOTION_BASE_URL=http://127.0.0.1:5201`, bundle built at 19:25Z, before
  this group's edit) is included where it changes the story.

## Harness table (dev server, worst of 3 runs, before the hook fix)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Dialog + scrim, open | `dialogs/open-edit-user` | 16.7 | 33.3 | 83.4 | 3 | 72ms | 6 / 7.0ms | 17 / 8.2ms | fail |
| Dialog + scrim, close | `dialogs/close-edit-user` | 16.7 | 33.3 | 100.0 | 2 | 100ms | 2 / 0.6ms | 12 / 6.4ms | fail |
| Tall dialog (30 people, internal scroller) | `dialogs/tall-share-sheet` | 16.7 | 33.4 | 366.6 | 4 | 354ms | 9 / 14.5ms | 11 / 25.0ms | fail |
| Skeleton to content (`js:animated-height`) | `dialogs/grow-properties` | 16.7 | 33.4 | 100.0 | 5 | 108ms | 18 / 8.4ms | 48 / 16.6ms | fail |
| Second dialog over the first | `dialogs/stacked-confirm` | 16.7 | 66.7 | 83.3 | 4 | 71ms | 5 / 3.9ms | 22 / 12.5ms | fail |
| Nested close (top dialog only) | `dialogs/close-stacked-confirm` | 16.7 | 16.8 | 33.4 | 1 | 0ms | 2 / 0.3ms | 14 / 4.0ms | **pass** |

Per-run maxima / missed frames (open, close, tall, grow, stacked, nested close):

- open: 83.4/3, 83.4/2, 50.0/2
- close: 100/2, 50.1/1, 50/1
- tall: 366.6/4, 300/2, 266.7/3
- grow: 83.3/3, 100/5, 83.3/3
- stacked: 33.4/2, 33.3/1, 83.3/4
- nested close: 16.8/0, 16.8/0, 33.4/1

**Reading the rows:** the WAAPI height animation is labelled by the target's
class, not by its own type, so `js:animated-height` rows appear in the results
under `m-dialog` (see "Harness gap" at the end). Before the hook fix the grow
case's recipes read `m-scrim, m-dialog, m-skeleton` even though the glide ran;
the `g04-after` run records the glide as
`js:height | m-dialog | div.m-dialog.relative 448x635`. The height trace below
is the direct proof.

## After the hook fix (run `g04-after`, same tier, worst of 3 runs)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Dialog + scrim, open | `dialogs/open-edit-user` | 16.7 | 50.0 | 83.3 | 2 | 64ms | 6 / 6.2ms | 17 / 9.0ms | fail |
| Dialog + scrim, close | `dialogs/close-edit-user` | 16.7 | 16.8 | 66.8 | 1 | 75ms | 2 / 0.5ms | 13 / 7.0ms | fail |
| Tall dialog (30 people, internal scroller) | `dialogs/tall-share-sheet` | 16.7 | 66.7 | 400.0 | 4 | 380ms | 25 / 26.4ms | 27 / 35.2ms | fail |
| Skeleton to content (`js:animated-height`) | `dialogs/grow-properties` | 16.7 | 99.9 | 200.1 | 3 | 187ms | 23 / 12.4ms | 52 / 22.7ms | fail |
| Second dialog over the first | `dialogs/stacked-confirm` | 16.7 | 16.7 | 33.4 | 1 | 0ms | 5 / 1.9ms | 23 / 8.9ms | **pass** |
| Nested close (top dialog only) | `dialogs/close-stacked-confirm` | 16.7 | 16.8 | 33.4 | 1 | 0ms | 2 / 0.4ms | 15 / 6.1ms | **pass** |

Per-run maxima / missed frames: open 83.3/2, 50/3, 50/3; close 50.1/1, 50.1/2,
66.8/1; tall 333.4/2, 350/3, 400/4; grow 200.1/3, 83.4/4, 83.4/3; stacked
33.3/1, 33.2/1, 33.4/1; nested close 16.7/0, 33.4/1, 16.7/0.

This run happened at load average 6-9 (another worker's browser at ~100% CPU).
The first grow run (200/187ms) is that contention; the other two grow runs are
83.3-83.4ms max, the same as before the hook change. The hook fix changes *what
the first frame shows*, not the content commit that sets the budget (below).

## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `dialogs/open-edit-user` | `settings/edit-user` (`/settings#users`) | click the pencil on Sam | 700ms |
| `dialogs/close-edit-user` | same, opened in `setup` | Escape | 500ms |
| `dialogs/tall-share-sheet` | `share/many-people` (`/shared`) | Manage on a folder shared with 30 people and 8 links; taller than the viewport, so the max-height cap and the scroller engage | 900ms |
| `dialogs/grow-properties` | `files/upload-ok` (`/files/d1?path=Documents`) | Properties on the folder, with the fake's own latency set to 600ms so the skeleton really paints before the details arrive | 1200ms |
| `dialogs/stacked-confirm` | `settings/edit-user`, opened in `setup` | Remove Sam opens the confirm dialog (z-90) over it | 700ms |
| `dialogs/close-stacked-confirm` | same, both opened in `setup` | Escape closes only the top dialog, whose body is a function child | 500ms |

The growth case uses `window.__lunaFake.setLatency(600)` (the fake's control,
the same knob `scenario.latency` uses) because a cold-drive stat is the realistic
way the loading-to-content growth happens; without it the skeleton lives for a
single frame and there is nothing to glide.

The tall sheet really scrolls: after opening, its scroller is 4802px of content
in a 696px client box, with `overflow-y-auto` and the dialog pinned to
`max-height: 696px` (`calc(95vh - 4rem)`), and the case's window covers the
moment the cap and scroller engage.

## Verdict: the recipes are clean; the commit is the bottleneck

`m-dialog` and `m-scrim` are composited and add no per-frame layout. Across the
cases the whole window shows 2-25 layouts (0.3-26.4ms) and 11-52 style recalcs
(4-35ms) over 500-1200ms of sampling, including the content commits. A frame
trace of the open interaction (a throwaway Playwright diagnostic on the
dev server, not checked in) shows only two bad frames, both before the
animation has painted:

```
open Edit Sam, rAF intervals:
3:17 20:17 36:17 53:17 70:17 86:17 103:17 120:17 136:17 153:17 170:17 ...
  ... 83ms gap at +114  ...  67ms gap at +181  ...  17ms for the rest
longtasks [start,dur]: 4081:99 4181:64 4566:58
animationstart: m3-fade-in(dialog-scrim), m3-dialog-in(dialog-content)
animationend: +410ms (shifted out by the 163ms of blocking)
```

A stacked open (second dialog over the first) on the same machine:

```
frames: every interval 17ms except one 33ms
longtasks: none
animationstart: m3-fade-in(scrim), m3-dialog-in(dialog)
```

CPU profiles of the same interactions (self time, whole window, taken before
the shared-hook fix below) put the cost in the content, not the motion:

| Case | jsxDEV | createElement | useAnimatedHeight | other |
|---|---|---|---|---|
| open Edit Sam | 33.1ms | 15.2ms | 12.9ms | GC 5.7, focus 2.1 |
| tall share sheet | 133.1ms | 58.7ms | 5.7ms | `useSmoothResize.read` 21.7, setAttribute 10.8 |
| grow Properties | 98.2ms | 32.9ms | 4.0ms | GC 35.7, `useSmoothResize.read` 7.8 |
| close Edit Sam | 33.5ms | 21.4ms | - | focus 2.9 |

`jsxDEV`/`createElement` is the React dev build building the dialog body (the
Edit form, the 30 member rows, the Properties sheet). StrictMode double-renders
that newly mounted subtree. One run against the existing production preview cut
the tall case's longest task from 354ms (dev, worst of three) to 126ms (max 200,
p95 133.4), still over the 50ms line: 30 member rows plus 8 links is a large
single commit even minified.

### Unfixed: content mount (other groups' components)

- **Tall sharing sheet** (`luna/web/src/components/share/ShareSheet.jsx`): the
  sheet opens small (title + spinner) and then mounts 30 member rows, each with
  a Dropdown, plus 8 link rows in one commit. That is the 133ms `jsxDEV` /
  58.7ms `createElement` task (126ms in the built bundle). Nothing ModalCard
  does is on that path. To make the case pass this sheet needs its list mounted
  in an after-first-paint pass or virtualised. Not my file, not edited.
- **Edit user** (`settings/categories/EditUserModal.jsx`) and **Properties**
  (`files/PropertiesSheet.jsx`) mount a four-section form / the whole details
  sheet on the frame the entrance starts; the profile above is the attribution.
  Same story, different owners.

## Defects and fixes

### Fixed: a function child (and the footer) were rebuilt on the first exit frame

`handleClose` was a `useCallback` with `[open, userClosing]`, and it is a
dependency of the memo that builds the dialog body. The moment a close starts,
`userClosing` flips, `handleClose` changes identity, the memo invalidates, and
every *function* child (`FileViewer`, `ConfirmModal`, `PhotosFilterSheet`'s
footer, ...) rebuilds its whole subtree on the first frame of the exit - the
frame that must stay cheap. The comment above the memo claimed this was handled;
it was not, and the footer was not memoized at all.

Fix in `ModalCard.jsx`: `handleClose` reads `open`/`userClosing` from refs and
has an empty dependency list; the footer is memoized on
`[present, footer, handleClose]`, the same way the body already was.

Before/after, harness: `dialogs/close-stacked-confirm` (the top dialog's body is
a function child) measured 16.7 / 16.8 / 33.4ms, 0 long tasks, before the fix
and after it. The ConfirmModal body is ~15 nodes, so the harness cannot resolve
the saved rebuild; this is a guard for heavy function children, not a visible win
in that case. The proof is the unit test (`ModalCard.test.jsx`): a function body
and a function footer are each called once across a close, and the footer once
across the scroll-guard flip.

This is *not* the 100ms task in `dialogs/close-edit-user`: that dialog passes an
element child, so its body was never rebuilt on close start. That task is the
Settings page re-rendering after the dialog unmounts; the attribution with
profile numbers is below.

### Fixed (shared hook): `js:animated-height` lost the first frame of the glide

The height glide is real (trace of the Properties growth, dialog height per
frame, before the fix):

```
7:298 191:313 207:317 224:320 241:321 257:322 274:323 291:323 307:324 324:324
... still 324 while the stat call is in flight ...
774:594 791:604 807:612 824:618 841:623 857:626 874:629 891:631 907:633
924:634 941:635 ... 974:635 ...
... a later measurement of the same sheet: 1391:674 1424:689 1441:692 1491:696
```

At the first painted frame after the content commit the dialog was already at
594px of its 324-to-635px glide, and the WAAPI animation reported
`currentTime 83ms` of a 275ms run (`324px<635px`, `playState running`). The
content commit ate the front of the emphasized-decelerate curve, so the
"loading to form" growth read as a 270px snap followed by a 41px glide.

Fix in `shared/ui/hooks/useAnimatedHeight.jsx`, `play()`: the animation is
created paused, holding the first keyframe, and `play()` is called from a
`requestAnimationFrame` (guarded by `animationRef`, cancelled by
`stopAnimation`). Same trace after the fix:

```
744ms h=324 anim=ct=0;ps=paused attr=Y      <- first painted frame after the commit
761ms h=478 anim=ct=17;ps=running attr=Y
777ms h=532 anim=ct=33 ... 827ms h=594 ... 941ms h=635
```

The first painted frame is now the starting height (324, animation paused at 0),
and the glide runs from there: the snap is gone. The trade is intentional - the
motion now starts one frame later, which is invisible, and no frame is skipped.

Harness, `dialogs/grow-properties`, worst of 3 runs:

| | p50 | p95 | max | missed | longest task | layout | style |
|---|---|---|---|---|---|---|---|
| before | 16.7 | 33.4 | 100.0 | 5 | 108ms | 18 / 8.4ms | 48 / 16.6ms |
| after | 16.7 | 99.9 | 200.1 | 3 | 187ms | 23 / 12.4ms | 52 / 22.7ms |

The after run's worst run coincided with another worker at ~100% CPU; its other
two runs were 83.4 and 83.4ms max. An interleaved A/B of the same case on the
same loaded machine (original hook, then fixed, twice within a few minutes) gave
original 283.3ms max / 247ms task and 333.3/335, fixed 250.0/253 and 300/262:
the long task tracks the Properties content commit and the machine, not the
hook, so the fix is not claimed as a frame-pacing win. What it changes is the
first painted frame (the trace above), and the 12.9ms forced layout is gone from
the open task (see the next section). The second, late 61px glide at
+1.4s is a second measurement of the same sheet (an image/font settling inside
it), which the hook still animates; coalescing those two RO deliveries of one
commit is a separate possible improvement, not part of this fix.

### Fixed (shared hook): the first measurement forced a layout in the open task

`applyHeight` cost 12.9ms of self time in the open profile. On the first bind it
read `getComputedStyle(inner)`, `inner.offsetHeight` and the outer's `max-height`
and pinned the height, all in a layout effect in the same task that mounts the
dialog - a full synchronous layout of the subtree React had just committed.
It could not glide on that first measurement anyway (`prevHeight` is `NaN`).

Fix in the same file: `bind()` no longer calls `applyHeight()`. The
ResizeObserver's first delivery carries the same box in the frame's rendering
steps, after layout, so `applyHeight` receives the height as a number and only
reads computed style (clean at that point). The first pin still lands before
the first paint; the open task no longer layouts the dialog. Without
ResizeObserver the hook measures once in a `requestAnimationFrame` instead.

Unit tests in `shared/ui/hooks/useAnimatedHeight.test.jsx`: the glide is paused
and played on the next frame, the first observer delivery pins the height
without reading `offsetHeight`, and the no-observer fallback measures after
paint.

### Attributed: the `close-edit-user` long task is the Settings page re-rendering

The 100ms task in the close case is not the exit animation and not the close
re-render this group fixed (EditUserModal passes an element child, so that memo
was already stable). It is the page behind the dialog re-rendering when the
dialog finishes closing: `onClose` -> `setEditing(null)` in `UsersCategory`, at
`EXIT_ANIMATION_MS` (190ms) after Escape.

- Timing: with a MutationObserver on the overlay, the task starts at +210ms of
  the close and ends as the dialog leaves the DOM (+278ms); two of three rounds
  on the same page showed no long task, so it is load-sensitive.
- Profile attribution (parent chain of each `jsxDEV` sample): the JSX self time
  is spent in `UsersCategory`'s table cell renderers and its icon/Button/Card
  children (`Table.jsx` cells 5.5ms, Button 3.5ms, lucide icon components
  11.9 + 4.8 + 3.2ms, `UsersCategory` 2.8 + 2.7 + 2.5 + 2.1ms; jsxDEV 30-34ms,
  createElement 15-21ms in total).
- What ModalCard itself spends at unmount: `removeChild` 5.5ms,
  `commitMutationEffectsOnFiber` 5.8ms, `focus` (returning focus to the Edit
  button) 3.8ms, plus the scroll unlock.

Not fixable in ModalCard: it has to call `onClose`, and the parent then rebuilds
its whole Users section. The fix belongs in `UsersCategory.jsx` (memoize/extract
the people table, or hold the edit-dialog state lower so closing it does not
re-render the page), which is group 24's file.

### Reported only: closing a URL-opened file viewer runs the entrance again

Closing the viewer from `files/view-csv` / `files/view-pdf` with one Escape
produces `m3-dialog-out`, then `m3-fade-in` + `m3-dialog-in`, then
`m3-dialog-out` again in the same window: the dialog reopens once after the
close. The likely cause is `useFileNavigation` re-deriving `viewerPath` from
`?file=` while the router's `replace` navigation is still landing
(`luna/web/src/hooks/useFileNavigation.js`, `onViewerPathChange`). It is not a
ModalCard defect - the recipe follows `open` faithfully - so it is left for the
files/viewer groups. It is why there is no viewer close case in this file.

## The three checks in the brief

1. **The entrance leaves no transform or containing block.** After the entrance
   (`exit` of the animation), the dialog reports
   `scale: none`, `transform: none`, `will-change: auto`. The keyframes end at
   `scale: none` and the fill is `backwards`, so nothing survives. The scrim is
   opacity-only.
2. **The entrance does not re-run when content changes.** The growth trace
   records exactly one `m3-dialog-in` and one `m3-fade-in` across the open
   *and* the later content arrival; the skeleton-to-content swap does not touch
   `data-state`. A unit test also asserts the body is not rebuilt when the exit
   starts.
3. **Closing does not keep the scrim animating after unmount.** After closing
   the CSV/PDF viewer and after unwinding the stack: `dialogs: 0, scrims: 0`,
   and no dialog animation still running (the only animations left on the page
   are its own infinite `m-progress-bar`, which is group 06's). The stacked
   case keeps exactly one dialog and one scrim (`data-state="open"`) after the
   top one closes, then zero after the bottom one, with no animation still
   running at either point.

## Harness gap worth fixing

`sample.js`'s `recipeOf` walks the animation target's classes, so the
`js:animated-height` WAAPI animation on the dialog is labelled `m-dialog` and
never appears as `js:animated-height` in the results (the growth row's recipes
are `m-scrim, m-dialog, m-skeleton`). The runner still accepts a `covers` claim
for it, and the glide is proven by the height trace above, but the recorded
recipes under-report what ran. Checking `animation.animationName === undefined`
(or `transitionProperty === undefined`) on a Web Animation before falling back
to the class name would name it `js:height`.

## Files

- `luna/web/perf/motion/cases/04-dialogs.js` - the six cases.
- `shared/ui/components/cards/ModalCard.jsx` - stable close callback, memoized
  footer.
- `shared/ui/components/cards/ModalCard.test.jsx` - two regression tests.
- `shared/ui/hooks/useAnimatedHeight.jsx` - paused-then-played glide, first
  measurement moved out of the open task.
- `shared/ui/hooks/useAnimatedHeight.test.jsx` - paused start, deferred first
  measure, no-observer fallback.

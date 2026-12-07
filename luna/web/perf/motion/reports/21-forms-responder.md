# Group 21: forms responder and inputs

Owned files: `luna/web/src/components/files/forms/{FormResponder,ResponderBlocks,FormBehaviorSettings}.jsx`
and `luna/web/src/components/files/forms/inputs/*`. Recipes: `m-tick`, `m-check`,
`m-expand`, `m-slide`, `m-fade`, `m-late`, `m-press`; JS: `js:form-responder`.

Cases: `luna/web/perf/motion/cases/21-forms-responder.js`, ids under `forms/`.

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=forms/ LUNA_MOTION_REPEAT=3 npm run perf:motion
```

## How this was run

- **Production bundle, GPU raster.** The shared bundle (`:5202`,
  `/tmp/opencode/luna-ref`, built 20:32Z) was **not** rebuilt. The "after"
  measurement is my own copy of the same perf build of the working tree:

  ```sh
  npx vite build --config vite.perf.config.js --outDir /tmp/opencode/g21-after --emptyOutDir
  npx vite preview --outDir /tmp/opencode/g21-after --port 5311 --strictPort
  ```

  Both are `import.meta.env.DEV` builds (the fake is in them, minified, no
  StrictMode), i.e. what the perf pass calls production. Raster recorded by the
  harness: `gpu (ANGLE)`, CPU throttle 1x, viewport 1280x800, headless Chromium.
- **Dev server** `http://127.0.0.1:5199` (StrictMode, unminified) as the
  pessimistic tier, one run of the whole subset (`g21-dev-final2`, load 17.8).
- **The machine was shared.** Load average 11-28 on 8 cores across the pass
  (11-16 for the final table, 20-28 earlier and for the before/after A/B);
  other groups' suites were measuring throughout. The noise floor is measured
  with the smoke cases on the *same* bundle and machine: a plain route change
  and a plain dialog also fail (50-216.7ms frames). Every number here is
  therefore worst-of-three or a per-run list, never rounded into a verdict.
- Runs: `g21-prod-final2` (table below), `g21-dev-final2`, the earlier
  `g21-prod-final` / `g21-dev-final` at load 20-28,
  `g21-prod-control` (noise floor), `g21-prod-before` / `g21-ab-before-*` and
  `g21-prod-after` / `g21-ab-after-*` (the invalid-submit A/B, interleaved
  before/after to cancel drift).

## Harness table - production bundle, GPU (ANGLE), 1x

Worst of 3 runs per case (`g21-prod-final2`, load average 11-16); `missed`
counts frames over 24ms (budget 1), `long` is the longest main-thread task
(budget 50ms).

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | result |
|---|---|---|---|---|---|---|---|---|---|
| Choice dot ticks in | `forms/choice-pick` | 16.7 | 33.4 | 33.4 | 2 | 0 | 2 / 1.0ms | 30 / 28.8ms | fail (33.4/2, 16.8/0, 16.8/0) |
| Page advance (blocks swap) | `forms/page-next` | 16.7 | 33.4 | 50.0 | 3 | 0 | 26 / 13.7ms | 37 / 23.5ms | fail (33.3/1, 50/3, 16.7/0) |
| Page back (blocks swap) | `forms/page-back` | 16.7 | 16.7 | 33.4 | 1 | 0 | 21 / 14.7ms | 24 / 7.3ms | **pass** (16.7/0, 16.8/0, 33.4/1) |
| Invalid submit (error row + shake) | `forms/invalid-submit` | 16.7 | 33.3 | 33.4 | 2 | 0 | 17 / 24.3ms | 40 / 15.5ms | fail (16.7/0, 33.4/2, 33.4/1) |
| Done screen takes over | `forms/done-screen` | 16.7 | 16.8 | 16.8 | 0 | 0 | 19 / 6.6ms | 44 / 21.6ms | **pass** (16.8/0 in 3/3 runs) |
| "More options" folds open | `forms/more-options` | 16.7 | 49.9 | 66.7 | 5 | 68ms | 9 / 22.5ms | 9 / 3.3ms | fail (33.4/1, 66.7/5, 33.4/3) |
| Agree checkbox (`m-check`) | `forms/agree-check` | - | - | - | - | - | - | - | **skip** (see below) |

`missed` cells are per-run: frames over 24ms / the worst frame. Every row that
fails here misses on 1-5 frames at 33.4-66.7ms with **no long task** except
`forms/more-options` (68ms).

An earlier run of the same table at load 20-28 (`g21-prod-final`) was worse
across the board (`page-back` 83.4/4 with a 70ms task, `invalid-submit` 83.4/8
with a 73ms task, `done-screen` 50/6) - the difference between the two runs of
the *same* bundle is the machine, not the code.

Noise floor, same bundle (`g21-prod-control`, load 20-28): `smoke/route-change`
50-99.9ms frames, 71ms task; `smoke/shortcuts-dialog` 66.7-216.7ms frames, 238ms
task; `smoke/user-menu` 16.8-50ms frames, 0 tasks. A light dialog and a plain
route change miss the same budget on a loaded machine.

### Same cases on the dev server (StrictMode, unminified), load 17.8

| Case | p50 | p95 | max | missed | longest task | runs (max/missed) |
|---|---|---|---|---|---|---|
| `forms/choice-pick` | 16.7 | 50.0 | 83.3 | 4 | 79ms | 66.6/2, 16.8/0, 83.3/4 |
| `forms/page-next` | 16.7 | 33.4 | 133.3 | 4 | 122ms | 133.3/4, 100/2, 66.7/2 |
| `forms/page-back` | 16.7 | 33.3 | 83.4 | 3 | 60ms | 83.4/3, 33.3/1, 50.1/1 |
| `forms/invalid-submit` | 16.7 | 33.4 | 50.1 | 6 | 59ms | 50.1/6, 50.1/2, 33.4/1 |
| `forms/done-screen` | 16.7 | 16.8 | 50.0 | 1 | 51ms | 50/1, 16.8/0, 16.8/0 |
| `forms/more-options` | 16.7 | 33.3 | 33.4 | 2 | 0 | 16.8/0, 16.8/0, 33.4/2 |

The dev server is 2-4x worse than the bundle at the same time of day
(`forms/choice-pick` reaches 83.3ms there and 33.4ms in the bundle). Dev numbers
are used below only for attribution (DOM mutations, CPU profile), never as a
verdict.

## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `forms/choice-pick` | `forms/respond-link` (`/s/tokform`) | mouse down/hold/up on the "No" pill | 600ms |
| `forms/page-next` | `forms/sections-routing` (`/s/toksections`) | answer "Left", then mouse press on Next | 900ms |
| `forms/page-back` | same, page 2 opened in setup | press Back | 900ms |
| `forms/invalid-submit` | `forms/respond-link` | press Send twice with both required answers empty | 650ms |
| `forms/done-screen` | `forms/respond-link` | fill the name and pick "Yes", press Send | 900ms |
| `forms/more-options` | `files/edit-form` | "More options" on question 1 | 600ms |

The responder is only rendered on the public form page (`/s/:token`), so the
responder cases start there. The `m-expand` surface is the builder's
"More options" panel; `files/overview` and `files/long-names` have no
`.lunaform` in them, so the case opens the builder's own scenario
(`files/edit-form`, `Viewers/rsvp.lunaform`), which is the same file a person
would open from `/files`.

## What each recipe actually animates

Read from the sampler's recorded animations, not from claims:

| Recipe | Observed | Target |
|---|---|---|
| `m-tick` | `scale` | the 8px choice dot inside the pill |
| `m-slide` | `grid-template-rows`, `margin-top`, `opacity` | the error row (`div.m-slide.grid`, 584x0 collapsed) |
| `m-late` | `translate`, `opacity` | `p.m-late` (InlineError) and the page's section header card |
| `m-press` | `scale` | the Next/Submit `button` (81-101x48); the button's own `width` transition rides along when Next becomes Submit |
| `m-expand` | `grid-template-rows`, `opacity` | `div.m-expand` 560x115-134; `m-chevron` `rotate` on its 20x20 chevron |
| `js:form-responder` | Motion height enter/exit on `section.overflow-hidden` (`opacity` sampled on the same node) | the question blocks swapped by a page change |

## Defect and fix: an invalid submit blocked the main thread for 64-146ms (group 02's range; 101-132ms on the production bundle here)

This is the defect group 02 measured as `controls/invalid-submit-shake` and
attributed to `FormResponder.showPageErrors`. Confirmed on the production
bundle before touching anything.

### Cause

Three things happened in the same task, in this order:

1. `setErrors(found)` re-rendered the whole responder, and `layoutRevision` was
   `${order}:${errorOrder}` - so an error changed the layout dependency of
   every question block. `ResponseQuestion` is memoised, but this prop changed
   on all of them: every card rebuilt its fields on the error frame.
2. That new revision made every `Motion.section` (`layout="position"`) measure
   and project the column. A dev CPU profile of one press put
   `getClosestProjectingParent` 27ms, `measureScroll` 23ms, `calcProjection`
   15ms, `applyProjectionStyles` 9ms and Motion's keyframe setup
   (`resolveTargetDelta` 26ms, `measureAllKeyframes` 14ms, `JSAnimation` 13ms)
   in the window - about 75ms of layout-projection work for a four-node column.
3. `scrollIntoView({behavior: "smooth"})` then started a main-thread scroll, and
   `field.focus()` started a second scroll of its own (focus scrolls), while the
   error text was still being committed.

### Fix (in `FormResponder.jsx`)

- **The layout projection is not run for an error any more.** `layoutRevision`
  is now the question order alone (`order`). The blocks are still measured and
  projected when a question appears, hides or is re-ordered by logic - that is
  where a node really jumps. An error no longer changes it.
- **The error row folds open itself** with `SlideCollapse` (`axis="y"`,
  `gap="0.75rem"`, `m-slide`: `grid-template-rows` + `margin-top` + `opacity`),
  so the questions below glide to their new place *in layout* instead of being
  measured and projected on top of it. This keeps the "nothing snaps" rule: the
  row grows over 250ms, the shake draws the eye to the field, and no node needs
  a JS transform. It also gave the responder its `m-slide` surface.
  `QuestionField`'s fieldset changed from `space-y-3` to
  `flex flex-col gap-3` (same 12px gap) because a folding row needs a flex gap
  to pull its margin in.
- **The same errors are not committed twice.** `setErrors` now keeps the
  previous object when the found errors are equal (`sameErrors`), so pressing
  Send again on the same empty answers only shakes; React bails out of the
  render. This is the retry path the case exercises.
- **The scroll is instant, and focus does not scroll.** `scrollIntoView` uses
  `behavior: "auto"` (nothing in the app sets `scroll-behavior`, so this is one
  step) instead of `smooth`, and `focus({ preventScroll: true })` stops the
  focus from starting a second scroll behind it. On this scenario the form is
  short and never scrolls (`scrollTop` stayed 0, measured), so this is a guard
  for long forms rather than a measured win.

No test change was needed: the error is still an `InlineError` with
`role="alert"`, still found by the same text, and the responder tests query it
by text (`findByText("This one needs an answer.")` in eleven places). No unit
test was run for this pass (the group brief keeps test runs out of it), so that
is a reading of the tests, not a green run.

### Before / after

Production bundle, **interleaved** (before, after, before, after, four times) so
machine drift hits both sides equally. Each cell is one run of the case.

| | max frame (ms) | longest task (ms) | script in window (ms) |
|---|---|---|---|
| before (`:5202`) | 116.7, 133.3, 50.1, 149.9 | 105, 117, 0, 144 | 154.4, 193.9, 56.9, 139.3 |
| after (`:5311`) | 100.1, 100.1, 83.4, 83.3 | 94, 71, 78, 0 | 98.0, 87.8, 69.8, 75.0 |
| **median** | **125.0 -> 91.8** | **111 -> 74.5** | **146.9 -> 81.4** |

A later 3-run set of the fixed bundle on a less loaded machine
(`g21-prod-final2`, load 11-16) is **16.7ms / 33.4ms / 33.4ms max with 0 missed
frames in one run and 1-2 in the others, and no long task in any run**
(script 25.2ms in the window, down from 147ms median).

Two load-independent counts, because wall-clock on this machine is unreliable:

- **DOM mutations caused by one press** (MutationObserver, dev server, 4 runs
  each side): **44, 88, 44, 90 before -> 13, 13, 13, 13 after.** The error pass
  now touches one card's row instead of every question.
- **Layout-projection functions in the CPU profile**: present in every before
  profile (`measureScroll`, `calcProjection`, `getClosestProjectingParent`,
  `applyProjectionStyles`), absent from every after profile.

**Not claimed:** the case still misses 1-2 frames at 33.4ms under load after
the fix (the budget allows one). It is no longer a *task* problem - there is no
long task left in any run - and the residual 33.4ms frames are the row's own
layout per frame while it folds, which is the same fold every `m-expand` in the
app makes. What the fix removes is measurable and structural: no layout
projection, one re-rendered card instead of the page (13 DOM mutations instead
of 44-90), no smooth scroll fighting the commit.

## Unfixed / attributed

### `forms/page-next` and `forms/page-back`: 33-50ms frames (owner: this group)

Both are the page swap: the outgoing card and the incoming card animate
`height` through Motion (that is `js:form-responder`), which is a layout per
frame - 26 layouts / 13.7ms on the advance, 21 / 14.7ms on the back - plus the
nav button's `width` glide from "Next" to "Submit" (Button's `useSmoothResize`,
group 01) and the React build of the incoming card's fields. Neither produced a
long task in the final run (50.0ms and 33.4ms worst frames). I did not change
this: the height animation is the app's vocabulary for a page folding over, and
the advance misses the budget by one frame (`50/3` in the worst run). If the
integrator wants it cheaper on a quiet machine, the options are (a) enter/exit
with `opacity` + `translate` only and let the column height land in one frame,
or (b) keep the height fold and drop `layout="position"` from the question
blocks, which only helps when a node re-orders instantly.

### `forms/done-screen`: passes now, 33-50ms frames under load (owner: this group)

Swapping the form for the done screen rebuilds the whole stage subtree
(`AnimatePresence mode="wait"`, 19 layouts / 6.6ms, 60.8ms of script) and its
`m-press`/`m-late`; the final run is 16.8ms in 3/3 runs. The earlier run at load
20-28 measured 50/6 with a 51ms task, which is why it was on the watch list.
The case now fills both required answers; until then it sent an incomplete
form, so its earlier runs measured the *error* path under this name.

### `forms/more-options`: 50-68ms, one long task (owner: `forms/options/GeneralOptions.jsx`)

The `m-expand` recipe is clean: a probe of the same click recorded
`grid-template-rows` + `opacity` on a 560x115 box with 7 layouts / 5.1ms of
layout while the fold ran, and the chevron's `rotate`; no JS runs on its
frames. The task is the **first render of the panel's content** in the click
that opens it (`CollapsibleSection` mounting `GeneralOptions`' ~20 inputs,
15.6-37ms of script, one 52-68ms long task). `GeneralOptions.jsx` is not in this
group's file list; the fix there is to mount the panel's body on the frame after
the fold starts (or keep it mounted once opened), the same trick group 04 used
for dialog bodies. Not edited.

### `m-check` cannot be reached on the fake (skipped case)

`AgreeInput` (the responder's agree question) renders the shared
`AnimatedCheckbox` and its `m-check` tick, but a responder only gets an agree
question from a form document. No fake form has an `agree` or `toggle`
question, and the builder previews those types as a static `<input>`
(`typeSpecificPreview`), so there is no live surface to measure.
`forms/agree-check` is recorded as a skip. The recipe itself is group 02's
(`controls/checkbox-tick`) on the same shared component.

### Recipes with no surface in this group

`m-fade` is not used anywhere in `forms/{FormResponder,ResponderBlocks,FormBehaviorSettings}.jsx`
or `forms/inputs/*` (the responder's late content is `m-late`; the SQLite editor
uses `m-fade`, which is group 22). `m-press` in `inputs/ScaleInputs.jsx` and
`inputs/ChoiceInputs.jsx` (rating, scale, ranking) needs a rating/scale/ranking
question, which no fake form has; the one `m-press` in this group that is
reachable - the nav button - is proved by `forms/page-next`. `m-slide` had no
surface before this change and now folds the error row
(`forms/invalid-submit` proves it).

Left alone: `QuestionField.focusField` (a text input's `onFocus`) still asks for
a `smooth` scroll into the centre after the browser has already scrolled the
field into view. It is the same double-scroll the error pass had, but it is
user-initiated, no case measures it, and the fields are already on screen when
they take focus.

### Harness note

`js:form-responder` is a Web Animation on the question `section`, so the sampler
names it by the section's classes (`js:opacity`, and `m-late` when the section
sits under a `m-late` parent) rather than by its own identity; the height
`js:form-responder` animation shows up as `opacity` because `collect()` records
the first animation it finds on the node. The runner does not require a `covers`
entry for `js:` ids, so the claim is a record, not a check.

## Files

- `luna/web/perf/motion/cases/21-forms-responder.js` - the six cases plus the
  skipped `m-check` one.
- `luna/web/src/components/files/forms/FormResponder.jsx` - the invalid submit:
  stable layout dependency, folding error row (`SlideCollapse`/`m-slide`), error
  equality bail, instant scroll, non-scrolling focus.

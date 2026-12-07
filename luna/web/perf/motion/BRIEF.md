# Animation pass: worker brief

You own one group of the animation performance pass for the Luna web UI. Your
job is to prove, with measurements, that every animation in your group holds
60fps, and to fix the ones that do not.

Read `README.md` (harness), `SCENARIOS.md` (reachable app states), and the group
table at the bottom of `README.md`.

## What you must produce

1. **`perf/motion/cases/<your file>.js`** — one case per distinct animation in
   your group. A case is a scenario, an optional setup, one measured
   interaction, and the recipes it proves (`covers`). See the smoke cases in
   `cases/00-smoke.js` and the README. Aim for one case per animation *behaviour*
   (a dialog and its scrim are one case; each direction of a swap is two).
2. **`perf/motion/reports/<your group>.md`** — your evidence: a table of
   animation, case id, frame p50/p95/max, missed frames, longest task, and
   pass/fail, at the tier you ran; then each defect you found, the cause, the
   fix, and the before/after numbers. Keep the raw numbers from the harness
   output; do not round them into adjectives.
3. **Fixes** in your group's files when a case fails. If you cannot fix one,
   say so in the report with the numbers and why.

## Running

The dev server is already up at `http://127.0.0.1:5199` (HMR applies your
edits). Never start your own; never restart it.

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=<your-prefix>/ npm run perf:motion
```

- Suite runs are slow and other workers are running theirs. Only run your own
  prefix, one at a time.
- Dev-server numbers are pessimistic (StrictMode, unminified) and noisy under
  load. A single missed frame can be another worker's browser. Before you call
  something a defect, run that case alone three times (`LUNA_MOTION_REPEAT=3`);
  a repeatable hitch is real, a one-off is noise. Your final table may come
  from the dev server; say so.
- `LUNA_MOTION_CPU=4` emulates a slow machine. Use it to expose layout and
  paint costs, but the pass line is the default (1x).
- Do not run unit tests, `./ci`, or any other suite. If your fix needs a unit
  test updated (a changed class name, a removed element), update the test file
  next to the component — that is part of the fix, not a test run.

## Writing cases that are worth anything

- `setup(page)` does the cheap opening (open the menu, scroll into view).
  `trigger(page)` is the animation itself. Do not let Playwright's actionability
  wait into the measured window: `dispatchEvent("click")`, or `page.mouse` with
  `steps` for drags.
- `ms` must cover the animation and its tail (400ms for a 150ms recipe; 900ms
  for a page change). Too short misses the stall; too long measures idle.
- A case must actually animate the recipes it claims. The runner fails a case
  whose claimed recipe never appears in the sampled animations, so do not
  claim what you did not see.
- Pick the scenario that makes the animation *expensive*: the long list, the
  full dialog, the large photo, the many-item timeline. A case on empty data
  proves nothing.
- If a surface cannot be reached on the fake (office editors, real lunad only),
  mark the case `skip: "reason"` and say why in the report. Never fake a pass.

## Finding and fixing stutter

Measure first; do not guess. The report row tells you where to look:

- **`long` (a task over 50ms)** — JavaScript. The work that starts the
  animation is too big for one frame: a synchronous state update that mounts
  the whole surface, a layout read in a loop, a large list rendered at once.
  Fixes: defer non-urgent updates (`startTransition`, `useDeferredValue`),
  virtualise, split the commit, prefetch before the interaction.
- **`layout` high or a width/height/top/left/grid/max-height transition** —
  every frame re-lays out the page. Keep it if the surface is small (measure
  it); otherwise move the motion to `transform`/`opacity` (scaleX for a bar,
  translate for a height change with a clip, a FLIP for a list).
- **`style` high** — a class or CSS variable changes on an ancestor every
  frame; animate the element itself instead.
- **A stall with no long task and tiny layout/style** — paint/raster.
  `backdrop-filter`, `filter`, large `box-shadow`, `border-radius` + `overflow`
  on a moving full-screen layer, or a huge layer being created. Remove the
  effect from the animating path (the scrims already had their blur removed for
  this reason) or make the layer static.
- **Infinite animations** (`m-spin`, `m-skeleton`, `m-comet`, `m-progress-bar`,
  `m-caret`) must be transform/opacity only, must pause when nothing is
  loading, and must not keep a full-screen layer alive.

Do not add dependencies. Do not add `will-change` outside `motion.css`. Keep
the design rules in `AGENTS.md` (tokens only, no hex, one outline, press scales
in place, sentence case, plain language for UI copy).

## Files you may touch

Only your group's files, your case file, and your report file. If a fix really
belongs in `shared/ui/motion/motion.css` or another group's component, do not
edit it: measure it, and write the needed change in your report so the
integrator can apply it.

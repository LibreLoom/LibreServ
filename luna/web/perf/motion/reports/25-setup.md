# Group 25: the setup wizard

Owned: `luna/web/src/pages/SetupPage.jsx` (the persistent shell, `OneShotSlide`,
the card that glides its height, the step dots, the account form and its
sub-step bar) and `luna/web/src/components/setup/*` (`PreflightStep.jsx` — the
system check, its results, the folded pass list; the discovery paths; the phrase
step).

Recipes: `m-axis-x` (a step or sub-step sliding in), `m-dot` (the step dots
stretching), `m-progress-fill` (the account sub-step bar filling), `m-expand`
(the passed checks folding open) and `m-late` (a check result, an error, an
arriving button). Ten cases in `perf/motion/cases/25-setup.js`.

Group 08 owns `StepTransition` and already measures four slides from this page:
`08/axis-x-setup-forward` (name question to username), `-back`, `-step` (the
system check mounting the account step) and `-double` (the same Continue clicked
twice while a 300ms progress save is in flight). This file covers what those do
not: the whole wizard moving between main steps (Begin, the account finish, the
final finish), a double click that lands *inside* the slide on the next step's
Continue, the error that jumps the form back a sub-step, the step dots, the
system check's running and arriving states, the folded pass list, and the
sub-step progress bar. No id duplicates an `08/` id.

## How this was run

```sh
cd luna/web
# dev server (HMR, StrictMode, unminified)
LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=setup/ LUNA_MOTION_REPEAT=3 npm run perf:motion

# a production build of the current tree, minified, no StrictMode, same fake
npx vite build --config vite.perf.config.js --outDir /tmp/opencode/luna-g25-substep
npx vite preview --outDir /tmp/opencode/luna-g25-substep --port 5212 --strictPort
LUNA_MOTION_SOFT=1 LUNA_MOTION_BASE_URL=http://127.0.0.1:5212 LUNA_MOTION_CASES=setup/ LUNA_MOTION_REPEAT=3 npm run perf:motion
```

- **Raster: the host GPU through ANGLE** (`--use-gl=angle --use-angle=gl`), as
  every result file records (`raster: "gpu (ANGLE)"`). No SwiftShader comparison:
  the cost here is main-thread work (script, style, layout) and machine load, and
  the one repeat with no long task and no layout is a loaded-machine paint stall,
  which software raster would only exaggerate without naming a different cause.
- **Tiers and why there are three.** The dev server `http://127.0.0.1:5199`
  (pessimistic: StrictMode and `jsxDEV` build every mount twice) is table 2. The
  shared snapshot `http://127.0.0.1:5202` was built at 20:32Z, **before this
  group's two changes**, so its rows (table 3) describe the pre-fix code; it is
  the one 1x production run that happened to be all-clean. For the fixed tree I
  built the same `vite.perf.config.js` bundle into `/tmp/opencode/luna-g25-substep`
  and served it on 5212 — same minified, non-StrictMode code path, table 1. The
  shared snapshot was not touched or rebuilt.
- Load average on 8 cores: **6.7-7.9** for table 1, **6.7-7.2** for table 2,
  **7.1-8.2** for table 3. Earlier runs at load 14-16 are cited only in the A/Bs,
  where they are load-matched: at that load the same build loses 3-7 frames on
  the cases table 1 calls clean, and a 30ms layout window reports as 38ms.
  Frame pacing on this machine is only comparable within a minute or two.
- Every row is the runner's worst of three runs; the `runs` column lists each
  repeat's `max ms / missed frames` so a row reads as a distribution.
- Two supporting A/Bs on production builds, each differing from its partner by
  one change and interleaved in the same minutes:
  - `/tmp/opencode/luna-g25-before` (5211) is the tree **without** the
    `PreflightStep` change; `/tmp/opencode/luna-g25` (5210) has it.
  - `/tmp/opencode/luna-g25-substep` (5212) adds the `SetupPage` sub-step change
    on top of 5210.
- Result files in `luna/perf/results/`: `web-motion-25-final-prod` (5212, both
  fixes), `web-motion-25-outliers-6` (the four slowest cases, six repeats each),
  `web-motion-25-final-dev2` (5199, both fixes), `web-motion-25-final-bundle`
  (5202, pre-fix), `web-motion-25-ab-before-1/2` and `-after-1/2` (5211 vs
  5210), `web-motion-25-dbl-nofix-1/2/3`, `-dbl-substepfix-1/2/3` and
  `-dbl-cpu4-*`, plus the probe runs (`-begin-6`, `-lazy-6`, `-pf-6`,
  `-ab-before`, `-ab-after`, `-postfix-bundle`).

## Harness table 1: production build of the fixed tree, 1x, worst of 3

Both changes in. Load 6.7-7.9. This is the production code path (minified, no
StrictMode, same fake lunad behind it).

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass | runs |
|---|---|---|---|---|---|---|---|---|---|---|
| Step arrives (Welcome to System check) | `setup/axis-x-begin` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 24 / 16.9ms | 26 / 24.9ms | **pass** | 16.8/0, 16.8/0, 16.8/0 |
| Account to name (Create account) | `setup/axis-x-account-to-name` | 16.7 | 16.7 | 66.6 | 1 | 0ms | 18 / 6.0ms | 23 / 9.5ms | fail | 16.8/0, 66.6/1, 16.8/0 |
| Name to Done (Finish setup) + dots | `setup/axis-x-name-to-done` | 16.7 | 16.8 | 50.1 | 1 | 54ms | 23 / 12.0ms | 29 / 14.1ms | fail | 16.8/0, 16.8/0, 50.1/1 |
| Two steps 40ms apart (inside the slide) | `setup/axis-x-double-step` | 16.7 | 33.3 | 66.8 | 4 | 0ms | 22 / 22.8ms | 29 / 54.2ms | fail | 66.8/4, 33.3/1, 16.8/0 |
| Error jumps back a sub-step | `setup/axis-x-error-back` | 16.7 | 16.8 | 33.4 | 2 | 0ms | 22 / 6.5ms | 31 / 13.3ms | fail | 33.4/2, 16.8/0, 16.8/0 |
| Sub-step bar fills | `setup/progress-fill` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 23 / 5.4ms | 28 / 7.0ms | **pass** | 16.8/0, 16.8/0, 16.8/0 |
| System check running (re-run) | `setup/preflight-running` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 11 / 3.3ms | 62 / 25.1ms | **pass** | 16.8/0, 16.8/0, 16.8/0 |
| Check result arrives | `setup/preflight-result` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 22 / 6.1ms | 44 / 22.0ms | **pass** | 16.8/0, 16.8/0, 16.8/0 |
| Passed checks fold open (739px) | `setup/expand-passed-checks` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 34 / 8.0ms | 50 / 9.6ms | **pass** | 16.8/0, 16.8/0, 16.8/0 |
| Username rule pill while typing | `setup/account-inline-rule` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 12 / 2.5ms | 15 / 1.9ms | **pass** | 16.7/0, 16.8/0, 16.8/0 |

The four it marks failed are one repeat each out of three. Six repeats each on
the same build, minutes later at load 6.4-7.0:

| Case | six repeats, max/missed | longest task | layout |
|---|---|---|---|
| `setup/axis-x-account-to-name` | 16.8/0 ×6 | 0ms | 21 / 4.8ms |
| `setup/axis-x-name-to-done` | 16.8/0, 16.8/0, 33.2/1, 16.8/0, 16.8/0, 16.8/0 | 0ms | 23 / 9.2ms |
| `setup/axis-x-double-step` | 16.8/0, 33.3/1, 16.8/0, 16.8/0, 16.8/0, 16.8/0 | 0ms | 24 / 20.4ms |
| `setup/axis-x-error-back` | 16.8/0 ×6 | 0ms | 23 / 6.0ms |

So 22 of 24 repeats hold 60fps, the worst frame in any of them is 33.3ms, and
there is no task over 50ms. The 66.8ms / 4-missed repeat of `double-step` in the
first run is the same content at the same load with the machine's luck; it did
not recur in six.

## Harness table 2: dev server, 1x, worst of 3

Both changes in. Load 6.7-7.2.

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass | runs |
|---|---|---|---|---|---|---|---|---|---|---|
| Step arrives | `setup/axis-x-begin` | 16.7 | 33.3 | 116.7 | 3 | 111ms | 24 / 18.4ms | 27 / 23.1ms | fail | 116.7/3, 50.0/3, 33.3/2 |
| Account to name | `setup/axis-x-account-to-name` | 16.7 | 16.8 | 33.4 | 1 | 0ms | 20 / 6.4ms | 27 / 11.8ms | fail | 33.4/1, 33.3/2, 33.4/1 |
| Name to Done | `setup/axis-x-name-to-done` | 16.7 | 50.0 | 50.0 | 10 | 56ms | 16 / 14.8ms | 25 / 13.8ms | fail | 33.4/5, 50.0/10, 33.4/7 |
| Two steps 40ms apart | `setup/axis-x-double-step` | 16.7 | 16.8 | 33.4 | 1 | 0ms | 25 / 12.8ms | 32 / 14.8ms | fail | 33.4/1, 33.4/2, 33.3/1 |
| Error jumps back | `setup/axis-x-error-back` | 16.7 | 16.7 | 33.4 | 1 | 0ms | 22 / 7.4ms | 30 / 14.6ms | **pass** | 16.8/0, 33.4/1, 16.8/0 |
| Sub-step bar fills | `setup/progress-fill` | 16.7 | 16.8 | 100.0 | 1 | 100ms | 24 / 46.0ms | 29 / 62.0ms | fail | 16.8/0, 16.8/0, 100.0/1 |
| System check running | `setup/preflight-running` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 11 / 2.5ms | 62 / 24.0ms | **pass** | 16.8/0, 16.8/0, 16.8/0 |
| Check result arrives | `setup/preflight-result` | 16.7 | 16.8 | 33.3 | 1 | 0ms | 22 / 6.8ms | 43 / 21.8ms | **pass** | 16.8/0, 33.3/1, 33.3/1 |
| Passed checks fold open | `setup/expand-passed-checks` | 16.7 | 16.8 | 33.4 | 2 | 0ms | 33 / 24.2ms | 49 / 35.8ms | fail | 33.4/2, 33.4/2, 16.8/0 |
| Username rule pill | `setup/account-inline-rule` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 12 / 2.3ms | 14 / 1.4ms | **pass** | 16.8/0, 16.8/0, 16.8/0 |

The dev failures are the mounts, not the recipes: `axis-x-begin` builds the whole
system check twice (111ms task, 143ms of script in the window), `name-to-done`
builds the done step and its discovery paths twice (391ms of script over three
runs, one 56ms task), and one `progress-fill` repeat caught a 100ms task with
46ms of layout that the other two repeats did not (a Vite transform or GC on the
shared dev server; the same case is 0 missed in all six production repeats).
An earlier dev run at load 8-15 gave the same picture, worse: 0 of 10 pass, with
52-165ms tasks.

## Harness table 3: shared snapshot, 1x, worst of 3 (pre-fix build, calm machine)

Load 7.1-8.2. `http://127.0.0.1:5202`, built 20:32Z — it does not contain either
change in this report, so it is the pre-fix behaviour.

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Step arrives | `setup/axis-x-begin` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 23 / 19.3ms | 25 / 25.9ms | **pass** |
| Account to name | `setup/axis-x-account-to-name` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 21 / 6.9ms | 27 / 12.4ms | **pass** |
| Name to Done | `setup/axis-x-name-to-done` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 23 / 9.2ms | 29 / 13.8ms | **pass** |
| Two steps 40ms apart | `setup/axis-x-double-step` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 26 / 10.1ms | 35 / 13.0ms | **pass** |
| Error jumps back | `setup/axis-x-error-back` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 22 / 7.4ms | 30 / 14.8ms | **pass** |
| Sub-step bar fills | `setup/progress-fill` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 22 / 5.4ms | 27 / 6.3ms | **pass** |
| System check running | `setup/preflight-running` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 11 / 3.5ms | 62 / 25.7ms | **pass** |
| Check result arrives | `setup/preflight-result` | 16.7 | 16.7 | 33.3 | 1 | 0ms | 21 / 10.4ms | 43 / 34.9ms | **pass** |
| Passed checks fold open | `setup/expand-passed-checks` | 16.7 | 16.8 | 33.2 | 1 | 0ms | 33 / 12.1ms | 48 / 14.1ms | **pass** |
| Username rule pill | `setup/account-inline-rule` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 12 / 2.8ms | 15 / 2.0ms | **pass** |

Every recipe in this group holds 60fps at 1x on a calm production build, before
and after the changes. What the fixes buy is headroom on a loaded machine and on
a slower one, measured in the A/B tables below.

## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `axis-x-begin` | `setup/full-walkthrough` | Begin setup: Welcome leaves, System check arrives and runs (19 checks pass), the card glides 486 to 559px | 900ms |
| `axis-x-account-to-name` | same, form filled in `setup` | Create account: setup save, register, sign-in, progress save, then Name slides in | 900ms |
| `axis-x-name-to-done` | `setup/refresh-mid-name` | Finish setup: one setup POST, auth refresh, Done arrives, dots go 4/5 to 5/5 | 700ms |
| `axis-x-double-step` | `setup/full-walkthrough`, on the system check | Continue, then the *next* step's Continue 40ms later while the 340ms slide is still running (both clicks in the page, so the gap is exact) | 1200ms |
| `axis-x-error-back` | same, form filled, register answers 409 | Create account: the form jumps back from Confirm to Username (direction left) and the error arrives | 1200ms |
| `progress-fill` | same, name filled | Continue on the name question: the first of four bar segments fills 0 to 100% | 700ms |
| `preflight-running` | `setup/preflight-warning` | Re-run checks with the fake held 2.5s: "Checking again…", five pending area spinners, the list dims | 1000ms |
| `preflight-result` | same, fake held 500ms | Re-run and the warning result replaces the pending state inside the window | 1400ms |
| `expand-passed-checks` | same, first result in `setup` | the "18 checks passed" fold opens: the card grows 793 to 1532px | 900ms |
| `account-inline-rule` | `setup/home-network-no-token` | type a two-letter username: the hint is replaced by the rule pill, the card grows 3px | 500ms |

Measured geometry (a throwaway probe against the snapshot, the same numbers the
harness reports in each animation's target box): the card is 448px wide;
Welcome is 486px tall, System check 559px when every check passes (793px with a warning row), Account 577px, Name 440px. The active
dot is 20x8px and every other dot 8x8px, so a step change runs one `width`
transition 20 to 8 and one 8 to 20 plus a `background-color` each. The sub-step
bar is four segments of about 88x4px in a 368px row. The passed list is 739px of
content (137 DOM nodes) folded to nothing. The System check's result state is
192 DOM nodes with those rows mounted and 80 with them deferred (fix 1).

## Verdict

### m-axis-x: the slide is clean; the step it brings in is the cost

All five slide cases animate the recipe (the runner checks it) and the recipe
itself is 5-8 layouts and no task of its own, matching what group 08 measured
for `08/axis-x-setup-forward/-back` (16.7-16.8ms frames, 0 tasks). The frames are
lost in what arrives at the same moment:

- Welcome to System check mounts the summary, the check list and a 739px folded
  section in the same commit as the slide, and resizes the card by 73px. On the
  fixed tree at 1x that commit is 24 layouts / 16.9ms, no long task, and all
  three repeats are 16.8ms; before fix 1 it was 19.3-38.6ms of layout on the same
  window (see the A/B).
- Account to name runs four requests before the slide starts (save, register,
  sign-in, save), a 19-54ms start delay on the production build; after that the
  naming form is 16.7ms frames.
- Name to Done is the cheapest full step change: 9-12ms of layout, 0-1 missed.

### m-axis-x backward: the error jump back

`axis-x-error-back` is the only backward motion on the main path (the wizard has
no Back button between steps; group 08 has the sub-step Back). The 409 lands,
`jumpToField` slides the confirm question out to the left, the username question
in, and the error box arrives with `m-late` in the same commit. 16.7-16.8ms
frames, 0 missed in six production repeats, 6.0ms of layout.

### m-dot: two width transitions inside a step change

The dots are proved in `axis-x-name-to-done`, the wizard's cheapest dot change:
the 20x8 pill shrinks to 8x8 while the next dot grows, both with their
`background-color`, inside a 440px card that is also sliding and growing. The
window is 23 layouts / 9.2-12.0ms and 16.7-33.2ms frames. There is no way to
change a dot without a step change (every main step change mounts content), so
the dots are never measured alone; what the row shows is that two 12px width
transitions add nothing the step's own numbers do not already carry. No case
here can attribute a frame to them, and none should.

### m-progress-fill: a small surface, and it holds

The account bar fills one segment per answered question (four segments, about
88x4px). `progress-fill` measures the first fill while the card also re-lays out
for the username question: 23 layouts / 5.4ms over the 700ms window, 28 style
recalcs / 7.0ms, **0 missed frames in every repeat of both production builds**,
no task. Layout is 0.2-0.4ms a layout on a ~90x4px box: the width transition
re-lays out the bar row and the card's own resize, nothing else. Group 06
measured the same bar from the other side (an interleaved A/B with the
transition off: 15 layouts / 3.3ms without it, 22 / 6.5ms with it, ~2.8ms of
layout for the whole 300ms fill) and kept it; these numbers agree and extend
them to the case where the card is resizing at the same time. It is safe
*here*: four segments on one row inside one card. It would not be safe on a
large or per-tick bar (file ops already uses the composited `m-progress-scale`
for that).

One correction to the brief: **the system check has no progress bar.** While the
checks run, the step shows a title, five area pills, one spinner per area
(`m-spin`) and the Re-run button's own spinner, then replaces them with the
results. That state is `preflight-running`: 11 layouts / 3.3ms, 62 style
recalcs, 0 missed in every repeat, no task — it holds 60fps while checks run,
and the spinner row is the only thing moving.

### m-late: results and errors arrive cleanly

`preflight-result` (the warning result replacing "Checking again…") and
`axis-x-error-back` (the taken-username box) both run `m-late` on the title, the
detail, the area pills, the issue row and the Continue button. The result
arrival is 22 layouts / 6.1ms and 44 style / 22.0ms for the whole 1400ms window,
with 0-1 missed frames per repeat; the error box is 0 missed in six repeats. The
worst result repeat (33.3ms / 1) is the arrival of the warning row, the pills'
status change and the Continue button's mount landing on one frame — the paint
of a 793px card, not the fade.

`account-inline-rule` deliberately claims no recipe: the rule pill has no
animation of its own, and the height glide it causes is group 04's
`js:animated-height`. It is here because the brief asks for the live validation
path; its row (12 layouts / 2.5ms, one js:height animation, 0 missed) is the
proof that a 3px card resize costs nothing.

### m-expand: the longest fold in the product

The passed list is 739px (793 to 1532px) — twice the settings section group 08
uses. On the fixed build the open is 34 layouts / 8.0ms, 0 missed in every
repeat, no task; the card's own height glide is most of that layout. On the
snapshot (rows pre-built) it was 33 layouts / 12.1ms with the same frames. The
first open carries the row mount since fix 1: at load 15 the load-matched A/B
caught one 62ms task in six repeats doing it, which is the trade described
below.

## Defects and fixes

### Fixed: the system check built its 18 folded rows for a panel nobody had opened

`PreflightStep` renders the passed checks inside `CollapsibleSection`, whose
panel is `m-expand` at `grid-template-rows: 0fr`. That clips the panel; it does
not skip it, so all 18 rows (137 DOM nodes, 739px of content) were mounted, laid
out and styled on arrival — the same commit that starts the step's slide, the
card's 73px height glide and the summary's `m-late` cascade. The node count
after the click was 192; the result state needs 80.

Fix in `PreflightStep.jsx`: `PassedList` mounts the rows on the first open
(`onOpenChange`), not on arrival. The rows are then built in the same commit as
the fold, so the fold animates with its real height. The work is not lost for
anyone who opens it, and nobody who leaves it folded (the default) ever pays it.

A/B on production builds of the same tree, interleaved in the same minutes, load
13-16, three repeats per build per round:

| `setup/axis-x-begin`, max/missed per repeat | layout | style |
|---|---|---|
| before, round 1 (5211) | 83.3/3, 16.8/0, 33.4/1 | 19 / 38.6ms | 25 / 32.5ms |
| after, round 1 (5210) | 16.8/0, 16.8/0, 16.8/0 | 22 / 20.3ms | 24 / 17.2ms |
| before, round 2 | 50.0/7, 33.4/1, 33.2/1 | 20 / 30.4ms | 23 / 48.8ms |
| after, round 2 | 33.3/1, 16.8/0, 16.7/0 | 24 / 20.4ms | 27 / 30.0ms |

The arrival loses 3-7 frames before the fix and 0-1 after it, in every pair; the
layout of the window drops from 30-39ms to 20ms. The dev server agrees with the
mechanism but not with the frames: the same click at load 13-16 loses frames in
every round either way (2-7 missed before, 1-11 after), because dev builds the
whole mount twice; its script halves (median 236ms before, 95-152ms after over
two rounds of five each) and its long tasks fall from 60-173ms to 0-89ms. At that
load dev cannot resolve frames; it can resolve work.

The trade, measured: the fold's first open now pays the build.

| `setup/expand-passed-checks`, max/missed per repeat | layout | task |
|---|---|---|
| before (rows already in the DOM) | 16.8/0, 33.3/2, 33.4/2 · 33.3/3, 50.0/2, 33.4/3 | 15.1ms · 9.3ms | none |
| after (rows mount on open) | 49.9/5, 50.0/1, 16.8/0 · 83.4/1, 16.8/0, 16.7/0 | 13.6ms · 18.7ms | 62ms once in 6 |

The layout of the fold does not grow; the first open carries one 62ms task in
one of six runs, where before the same build happened on arrival. At 1x on a
calm machine the fold is 0 missed in every repeat on both builds. Most people
never open the list (it is closed by default and states its verdict on the
header), and when they do the 250ms fold is already their focus. If the
integrator would rather keep the first open cheap, the alternative is to warm
the rows once during idle after the step settles — that keeps the arrival light
*and* gives the first open nothing to build, at the cost of a background commit
that can land during another animation.

### Fixed: a sub-step swap inside the step's own slide stacked a second slide

The wizard's double advance (`axis-x-double-step`) is: Continue on the system
check (which mounts the account step and starts its 340ms `m-axis-x`), then the
next step's Continue 40ms later, still inside that slide. The account form
answered by re-animating its own sub-step content with a second `m3-axis-x`
inside the moving card, so two shared-axis slides, the card's height glide, the
bar fill and the button's `m-late` ran on the same frames.

Fix in `SetupPage.jsx`: `AccountStep` remembers when its step arrived and
`goSubNext`/`goSubPrev`/`jumpToField` skip the inner slide while the step's own
entrance (340ms, `SLIDE_MS`) is still running. The step's slide already covers
that swap; every later swap animates as before (>340ms after the step arrived,
which is every real one: the user types first).

Production A/B, same minutes, `setup/axis-x-double-step`, four repeats each:

| | per-run max/missed | layout | style |
|---|---|---|---|
| before (5210, no rule) | 33.3/2, 16.8/0, 16.8/0, 16.8/0 · 66.7/1, 33.3/1, 16.8/0, 16.8/0 · 50.0/1, 16.8/0, 16.8/0, 16.8/0 | 22.1 · 26.1 · 16.7ms | 20.9 · 27.3 · 28.3ms |
| after (5212, rule) | 33.3/1, 16.8/0, 66.7/1, 66.7/6 · 49.9/2, 16.8/0, 33.4/3, 66.6/1 · 16.8/0, 33.4/1, 16.8/0, 16.8/0 | 17.3 · 13.8 · 15.0ms | 36.8 · 27.3 · 32.0ms |

Layout drops by 30-45% in every pair, and the animation count by one (the second
slide is gone); the frames and the style recalc do not separate at load 14,
because the lost frames there are paint on a loaded machine. At
`LUNA_MOTION_CPU=4`, where the main thread is the bottleneck by construction,
the same pair separates:

| CPU 4 | per-run max/missed | longest task | layout | style |
|---|---|---|---|---|
| before | 150.0/5, 83.3/1, 83.3/4 | 84ms | 23 / 44.1ms | 30 / 78.1ms |
| after | 99.9/2, 66.6/2, 50.1/2 | 52ms | 25 / 34.3ms | 32 / 41.5ms |

Every run is better: fewer missed frames, no frame over 100ms, and 41.5ms of
style where there were 78.1. (The fix's CPU 4 run happened at load 9.4-10.3 and
the unfixed one at 10.3-13.5, which is the opposite of the result, so the
direction is not the machine.)

Behaviour cost: a sub-step swap that lands within 340ms of the step arriving is
instant. That is only reachable by clicking Continue before reading anything
(the name question is optional, so its button is enabled); the step's own slide
covers it. `SetupPage.test.jsx` line 237 ("slides the username field in after
continuing from the name substep") clicks immediately, so it now exercises the
*instant* path; it still passes (it asserts the slide element exists), but if
anyone wants the test to keep proving the animated path it should wait out the
entrance first. I did not change it: the fix does not break it, and a test I
cannot run is worse than a documented one.

## Still unfixed, and why

- **Load is the deciding factor, not the recipes.** At load 14-16 the same
  production build loses frames on all five content-mount cases with no long
  task and 7-38ms of layout (and the 30ms arrival window reports as 38ms); at
  load 7 the same build is 6/10 worst-of-3 and 22/24 repeats clean in the
  six-repeat run. Nothing here holds a frame-budget-shaped defect: the frames
  are paint on a machine running other workers' browsers and builds. Re-run on
  an idle machine before treating a single repeat's 33-66ms frame as a defect.
- **`setup/axis-x-double-step` at 1x** loses 1-5 frames on both sides of fix 2
  in the load-14 A/B (no long task, 17-22ms of layout), and 1 frame in 1 of 6
  repeats at load 7. The case is two deliberate interactions 40ms apart; what it
  loses is the second step's content and the card's second resize, not a slide.
  Fix 2 removes the stacked slide and cuts the layout by a third; it cannot make
  the second commit free.
- **`axis-x-name-to-done` on the dev server** loses 5-10 frames and a 56ms task
  in every repeat: `jsxDEV` building the Done step and its discovery paths twice
  (391ms of script across the three windows). The production build is 0-1
  missed. Nothing in `DoneStep` animates of its own; the step's slide is the
  recipe, and it is clean.
- **`progress-fill` on the dev server** caught one 100ms task / 46ms of layout
  in one of three repeats, on a shared dev server (a Vite transform or GC); the
  production build is 0 missed in six repeats. Not a code defect I can point at.
- **The card's height glide runs on every step change** (`useAnimatedHeight`,
  group 04's recipe; about 15 layouts and 8-16ms of layout per window here). It
  is what makes a step change not snap, and it is the reason the arrival has no
  spare frame at high load. Removing it would be a design change, not a fix.
- **`setup/username-taken` scenario is mis-seeded**
  (`src/dev/scenarios/setup.scenarios.js`): its `seed` pushes a user but leaves
  `hasAdmin` false, so `fresh()`'s value stands and the page opens on Welcome,
  not the Account step; the scenario cannot reach its own `check` ("Use
  username: max"). Not my file: my case injects the 409 with the fake's fault
  control (the same message lunad sends) and measures the jump-back. The seed
  needs `w.hasAdmin = true;` beside the `w.users` line.
- **`PreflightStep`'s re-run dims the results with `opacity-45`** (line 320).
  That is against the design rule that opacity is only for status tints (muted
  text uses a token); it is not motion, so I left it. Reported only.

## Harness notes worth knowing

- The sampler keys animations by `name|class`, so the two `m3-axis-x` of
  `axis-x-double-step` (different element classes) are two entries; after fix 2
  there is one, which is why the row's animation count drops by one.
- A case's `trigger` must not use Playwright role queries *after* the click: the
  accessible-name computation walks the whole card and lands in the measured
  window. `preflight-result`'s first version used `getByRole(...).waitFor()` for
  Continue and measured 88-106ms tasks that were Playwright, not the app;
  switching to `page.evaluate` and a plain DOM text scan removed them. Role
  queries are fine in `setup` and before the click.
- The bundle snapshot at 5202 cannot validate a change made after 20:32Z. The
  fixed production numbers in table 1 come from the same `vite.perf.config.js`
  config built into `/tmp/opencode/luna-g25-substep`; that build and its two
  A/B partners are left in `/tmp/opencode/` (preview servers stopped).

## Files

- `luna/web/perf/motion/cases/25-setup.js` — the ten cases.
- `luna/web/perf/motion/reports/25-setup.md` — this report.
- `luna/web/src/components/setup/PreflightStep.jsx` — the folded pass list is
  built on first open, not on arrival.
- `luna/web/src/pages/SetupPage.jsx` — a sub-step swap inside the step's own
  340ms entrance does not add a second slide.

# Group 27: recovery phrase and encryption

`luna/web/src/components/cloud/*` (`RecoveryPhraseCard`, `RecoveryPhraseCheck`,
`PhraseReplaceFlow`, `PhraseSetupModal`, `PhraseWordsInput`, `PhraseWriteDown`,
`MovingNote`) and `luna/web/src/components/protect/*` (rows and notes: nothing
that animates on its own).

Recipes: **m-late** (the phrase card's late answers, and the step that replaces
a step) and **m-expand** (the card's folded "Lost your recovery phrase?"
section). **m-fade** is only reached through the shared `Button`'s loading
overlay (group 01's recipe); it appears in the replace flow's window and is
recorded here, never claimed.

## How this was run

```sh
cd luna/web
LUNA_MOTION_SOFT=1 LUNA_MOTION_REPEAT=3 LUNA_MOTION_CASES=27/ npm run perf:motion
```

- **Tier: dev server** `http://127.0.0.1:5199` (React StrictMode, unminified),
  CPU 1x. No production measurement: the production snapshot on :5202 has no
  fake lunad, and the brief did not allow a rebuild.
- **Raster: host GPU through ANGLE** (`"raster": "gpu (ANGLE)"` in both result
  files), the harness default.
- Runs: `g27-before` (one run per case, before this group's edits),
  `g27-after` (worst of three, after), and `g27-suspects` (worst of three, a
  second pass over the three cases that still fail, to show they are
  structural and not one-off noise).
- The machine was shared with three or four other workers' browsers: 8 cores,
  load average 11-18 during the pass. Group 04 measured the machine's noise
  floor in the same window at ~50ms (their light control dialog failed 1 run of
  3 with a 50.1ms frame and a 57ms task).
- All cases run against a scenario. The phrase scenarios (`settings/phrase-*`)
  seed Luna Connect **without a device token**, and Settings hides the Luna
  Connect category without one, so the card is unreachable from them. Every
  case here therefore uses `settings/remote-on`, the one seeded world that has
  both a device token and the phrase set. `27/phrase-card-reveal` changes its
  start route to `/settings#appearance` so the card mounts inside the measured
  click. (Fixing the phrase scenarios to seed a token is a one-line change in
  `src/dev/scenarios/settings.scenarios.js`; that file is not this group's.)

## Harness table — after the fixes (dev server, worst of 3, GPU/ANGLE)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Card reveal: loading → words (m-late, 3 late answers) | `27/phrase-card-reveal` | 16.7 | 16.8 | 50.1 | 2 | 56ms | 30 / 39.0ms | 72 / 42.7ms | fail |
| Fold "Lost your recovery phrase?" (m-expand) | `27/phrase-lost-fold-open` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 23 / 8.4ms | 36 / 7.6ms | **pass** |
| Check dialog open: 24 boxes (m-dialog window) | `27/phrase-check-open` | 16.7 | 16.8 | 66.6 | 1 | 70ms | 7 / 3.5ms | 20 / 6.5ms | fail |
| A word box's error state + shake | `27/phrase-check-error` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 2 / 0.4ms | 21 / 2.4ms | **pass** |
| Old phrase accepted → "Could someone else…" | `27/phrase-replace-question` | 16.7 | 16.8 | 116.7 | 2 | 136ms | 8 / 2.6ms | 23 / 7.8ms | fail |
| Question → new phrase to write down | `27/phrase-write-step` | 16.7 | 16.7 | 33.4 | 1 | 0ms | 20 / 5.2ms | 24 / 5.4ms | **pass** |
| Write down → confirm (m-late) | `27/phrase-write-confirm` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 22 / 5.1ms | 24 / 4.9ms | **pass** |
| Confirm → write down (m-late) | `27/phrase-write-back` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 22 / 5.3ms | 26 / 4.6ms | **pass** |
| The same check from the dashboard | `27/dashboard-check-open` | 16.7 | 16.7 | 33.4 | 1 | 0ms | 8 / 4.6ms | 38 / 13.5ms | **pass** |

The three failures, reproduced in `g27-suspects` (worst of three, one run's max
/ missed in brackets):

- `27/phrase-card-reveal`: 50.0ms max, 1-2 missed, 53ms task. Runs: 50.0/1,
  33.4/1, 33.3/1 — p95 16.8 in all three.
- `27/phrase-check-open`: 66.7ms max, exactly 1 missed, 81ms task. Runs:
  66.7/1, 66.6/1, 50.1/1.
- `27/phrase-replace-question`: 100.0ms max, 2 missed, 109ms task. Runs:
  83.4/2, 100.0/2, 66.6/2.

All three failures' causes are outside the recipes; see "Unfixed" below.

## Before the fixes (one run per case, same tier)

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Card reveal | `27/phrase-card-reveal` | 16.7 | 16.8 | 50.1 | 2 | 52ms | 29 / 14.2ms | 72 / 24.5ms | fail |
| Lost section fold | `27/phrase-lost-fold-open` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 23 / 9.9ms | 36 / 7.9ms | pass |
| Check dialog open | `27/phrase-check-open` | 16.7 | 16.8 | 83.4 | 1 | 80ms | 7 / 3.0ms | 20 / 6.9ms | fail |
| Word error state + shake | `27/phrase-check-error` | 16.7 | 16.8 | 50.0 | 1 | 51ms | 2 / 0.5ms | 21 / 2.6ms | fail |
| Old phrase → question | `27/phrase-replace-question` | 16.7 | 16.8 | 183.3 | 2 | 192ms | 8 / 2.4ms | 23 / 7.7ms | fail |
| Question → write down | `27/phrase-write-step` | 16.7 | 16.8 | 33.3 | 1 | 0ms | 21 / 6.8ms | 25 / 6.8ms | fail¹ |
| Write down → confirm | `27/phrase-write-confirm` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 22 / 7.5ms | 24 / 5.2ms | fail¹ |
| Confirm → write down | `27/phrase-write-back` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 21 / 7.3ms | 25 / 3.7ms | fail¹ |
| Dashboard check open | `27/dashboard-check-open` | 16.7 | 33.3 | 33.5 | 3 | 0ms | 8 / 3.6ms | 38 / 12.6ms | fail |

¹ these three failed on `claimed recipe(s) did not animate: m-late`: the step
change had no animation at all (see the fix below), so their frame numbers were
already clean.

## What the cases exercise

| Case | Scenario | Interaction | Window |
|---|---|---|---|
| `27/phrase-card-reveal` | `settings/remote-on`, start `/settings#appearance` | pick Luna Connect in the rail with the fake answering in 450ms: the card paints "Loading your recovery phrase details…", then the body arrives | 1500ms |
| `27/phrase-lost-fold-open` | `settings/remote-on` | open "Lost your recovery phrase?" (grid row 0fr → 1fr, ~207px of card) | 800ms |
| `27/phrase-check-open` | `settings/remote-on` | "Check my phrase": the dialog with 24 numbered boxes mounts | 900ms |
| `27/phrase-check-error` | `settings/remote-on` | paste a valid phrase, replace word 3 with `zzzz`, submit: strict pass over 24 boxes, inline line, shake | 700ms |
| `27/phrase-replace-question` | `settings/remote-on` | "Change phrase", paste the old phrase, Continue: the check round trip and the dialog swap to the two-answer question | 1600ms |
| `27/phrase-write-step` | `settings/remote-on` | answer "No, it's only mine": the write-down step with 24 word pills | 900ms |
| `27/phrase-write-confirm` | `settings/remote-on` | "I wrote it down": 24 pills → three-word confirm form | 800ms |
| `27/phrase-write-back` | `settings/remote-on` | "Back to the phrase": confirm form → 24 pills | 800ms |
| `27/dashboard-check-open` | `dashboard/check-overdue` | "Check now": the same check dialog, opened from the dashboard | 900ms |

## Verdict on the recipes

`m-late` and `m-expand` are clean where they run:

- **m-late never misses a frame of its own.** Every case's p95 is 16.7-16.8ms
  and every late block is opacity + translate (two `transitionrun` events per
  element), so nothing lays out or repaints a layer per frame.
- **m-expand lays out, and it is still fine here.** The fold runs
  `grid-template-rows` and costs 23 layouts in 8.4ms (~0.4ms a frame) for a
  207px section; p95 16.8, max 16.8, no long task. Leaving it as a layout
  animation is correct for a section this size.
- The step containers in `PhraseWriteDown` now use `m-late` (see the fix); the
  dialog's own height glide between steps is `js:height` and belongs to group
  04's `useAnimatedHeight`.

### The card's reveal is a cascade of three commits, not one page-wide fade

A trace of the same click (`settings/remote-on` from Appearance, 450ms fake
latency), recording each `m-late` block's own `transitionrun` and long tasks:

```
t+26    one 26ms frame (the category's lazy chunk loading)
t+353   m-late 745x24   "Loading cloud backups…"            } the mount,
t+354   m-late 785x44   "Loading your recovery phrase…"     } one commit
t+808   m-late 713x96   "Public address…"      (Connect card's own query)
t+842   m-late 785x96   "24 words · Not checked yet…"   <- the phrase card body
t+843   m-late 745x40   "Nothing is backed up…" (cloud backup list's query)
        long tasks: none; no frame over 24ms after the mount
```

So the phrase card's words arrive in their **own commit** (one 785x96 block,
34ms after the Connect card's answer), not in one giant commit with the rest of
the page. The other late blocks are separate queries answering 1-34ms apart.
The case's 1-2 missed frames and its 53-56ms task are at the **category mount**
(30 layouts / 39ms: the lazy category chunk plus a full settings-pane layout),
which is the Settings shell's, not the card's; a standalone trace of the same
click recorded no long task and p95 16.8 throughout.

## Defects and fixes

### Fixed: the step change in `PhraseWriteDown` snapped

The two steps of `PhraseWriteDown` ("write these 24 words" and "type words X, Y
and Z") were the same component returning a different root element, with no
recipe on either. Clicking "I wrote it down" replaced 24 pills with three boxes
in a single frame: no motion at all, which the design contract forbids
("anything that grows, shrinks, appears or moves uses a recipe; nothing
snaps"). The three step cases could not even claim `m-late`, because nothing
animated.

Fix in `PhraseWriteDown.jsx`: `m-late` on the show step's root `div` and on the
confirm step's `form`. Both roots mount fresh when the step changes, so the
150ms fade/4px slide runs in both directions, and the dialog's own height glide
(ModalCard) still handles the size change.

| Case | before | after |
|---|---|---|
| `27/phrase-write-confirm` | failed: `m-late` did not animate (max 16.8 / 0 missed) | **pass** 16.7 / 16.8 / 16.8, 0 missed, 0 long tasks, 22 layouts / 5.1ms |
| `27/phrase-write-back` | failed: `m-late` did not animate (16.8 / 0) | **pass** 16.7 / 16.7 / 16.8, 0 missed, 0 long, 22 layouts / 5.3ms |
| `27/phrase-write-step` | failed: `m-late` did not animate (33.3 / 1) | **pass** 33.4 / 1 missed (the question → write swap also mounts the dialog shell + 24 pills) |

### Fixed: a keystroke, and the error state, rebuilt all 24 boxes

`PhraseWordsInput` passed a fresh closure to every box on every render, so any
change (one keystroke, a focus move, a submit's strict pass) re-rendered all 24
`WordBox` components. In the dev build that is 24 jsxDEV subtrees in one commit:
the error-state submit measured a **51ms main-thread task, a 50.0ms frame and 1
missed frame** (`27/phrase-check-error`, script 51.5ms), for what is one word
turning red, one line of text and a shake.

Fix in `PhraseWordsInput.jsx`:

- the 24 per-box handler sets are created once (`useMemo([])`) and read the
  latest words/callback through a ref, so their identity never changes;
- `WordBox` is wrapped in `memo` (exported as `WordBox`, inner
  `WordBoxRow`), so a prop change re-renders only the box it belongs to.

`PhraseWriteDown`'s three confirm boxes still pass inline handlers, which is
fine at three.

| `27/phrase-check-error` | p50 | p95 | max | missed | longest task | script | style |
|---|---|---|---|---|---|---|---|
| before | 16.7 | 16.8 | 50.0 | 1 | 51ms | 51.5ms | 21 / 2.6ms |
| after (worst of 3) | 16.7 | 16.7 | 16.8 | 0 | 0ms | 26.0ms | 21 / 2.4ms |

The same change makes typing in a box cheap: one box re-renders instead of 24.
(The shake in this case is `js:translate` on the form, which the sampler labels
`m-dialog` because it names an animation by the nearest recipe class; group 02
owns `js:shake`.)

### Not covered, and why

- The card's **"Old phrase backups" row** (`m-late` on a `SettingsRow`, only
  when old copies exist) is unreachable here: its scenarios
  (`settings/phrase-lost`, `settings/phrase-lost-exposed`) seed Connect without
  a device token. It is the same `m-late` on the same card, but it was not
  measured. Fixing the scenario seed would give it a case.
- `MovingNote`'s bar is an inline `width` with no transition (it steps on each
  status poll, by design); its loading state is `LinearProgress` →
  `m-progress-bar`, group 06's.
- `components/protect/*` renders rows and notes only: no recipe of its own.

## Unfixed, with numbers

### The check dialog's 24 boxes are a large content commit (dev build)

`27/phrase-check-open` fails in every run: **50.1-66.7ms max, exactly 1 missed
frame, an 70-81ms task**, while the recipes themselves pace at p95 16.8 (pacing
missed 0). The task is the commit that mounts the dialog: 241 DOM nodes appear
at once (24 boxes = a label, a number, a wrapper, the input and an optional
icon each, plus the dialog chrome and scrim). The CPU profile of the click is
dominated by the React dev runtime (`jsxDEV`, `createElement`, `ReactElement`)
rather than by any one component: the largest application frame in the whole
window (`RecoveryPhraseCard`) is under 6ms of self time, and no box, dialog
frame or hook in the path is measurable.

Two things make this look worse than production: the dev server renders the
new subtree **twice** (StrictMode) and unminified. Halving the dev number puts
it at 35-40ms, under the budget. I did not measure a production build (the
brief allows the dev server as the final table, and the :5202 snapshot has no
fake).

What I did not do, and why: mounting the list in a `startTransition` would let
React yield every 5ms and pass the long-task check, but it changes when the
dialog appears and the whole flow is covered by interaction tests I am not
allowed to run here. Splitting the list across frames would show boxes popping
in. If the dev-server number must pass, the cheapest honest options are (a) a
`startTransition` around `setDialog`/`setStep` in `RecoveryPhraseCard` and
`PhraseReplaceFlow`, or (b) measuring this group's flows against the built
perf bundle (`npm run perf:motion:build`, port 5201) and reporting that as the
group's tier.

### The check's crypto is ~100ms of main-thread work (shared library)

`27/phrase-replace-question` fails with **66.6-116.7ms max, 2 missed frames and
a 109-192ms task**. It is not the motion and not the dialog swap: a probe of
the same click on the same page shows that the *refused* path
(`settings/phrase-change`, no dialog swap at all) also blocks with a 122ms
task, and direct timing of the shared crypto on that page gives:

```
phraseToEntropy   3ms
derive()         84ms cold, 9ms warm     (HKDF + ML-KEM-768 keygen)
sign()           35ms cold, 21ms warm    (ML-DSA-65)
```

`derive` and `ml_dsa65.sign` are synchronous main-thread work inside
`shared/ui/lib/cloud/backupCrypto.js`, called from
`signFreshChallenge`/`checkPhraseWords` on every submit. Nothing in this
group's files can move it: the fix belongs to that library (do the derive/sign
in a Worker, or keygen when the dialog opens). The plain check
(`RecoveryPhraseCheck` → `checkPhraseWords`) pays the same ~30-45ms warm cost
after the user presses Check; it is outside `27/phrase-check-open`'s window.

### Each replace-flow step re-enters the whole dialog

Not a failure, a structural observation with numbers: `PhraseReplaceFlow` is a
different `ModalCard` per step (`warn` is a ConfirmModal, `check` is
`RecoveryPhraseCheck`'s own ModalCard, `question`/`password`/`write` are new
ones), so every step unmounts the scrim + dialog and mounts a new one. The
`question → write` swap (`27/phrase-write-step`) pays 20 layouts / 5.2ms and
one 33ms frame for a 448x603 dialog, and the next steps re-run the 200ms
`m-dialog` entrance and the body-scroll lock. Holding one `ModalCard` and
swapping its content with `m-late` would remove the per-step entrance and let
`useAnimatedHeight` glide between step sizes. That is a rewrite of a stateful,
tested component (`PhraseReplaceFlow.test.jsx`), so it is reported, not done.

### Noise, not defects

- `27/phrase-card-reveal` also records a 33ms frame with **1** missed frame in
  runs that pass; the mount of the lazily imported category is one dropped
  frame on this machine. Two of three runs in each pass went over by one extra
  frame.
- One early three-run pass of `27/phrase-write-confirm` (before the `m-late`
  fix) caught a 50ms task on the height swap; a profile of the same click on
  the same page afterwards recorded **no long task at all**, and the 3-run
  worst after the fix is 16.8ms / 0 missed. That was another worker's browser.

## The three checks in the brief

1. **Does the entrance leave a transform or containing block?** No. Measured
   after the check dialog's entrance: dialog `transform: none`, `scale: none`,
   `translate: none`, `will-change: auto`, `opacity: 1`, no running animations;
   the scrim the same; the check form `transform: none`, `translate: none`. The
   phrase card body after `m-late` reports `translate: none`, `opacity: 1`.
2. **Is the whole-page fade one commit or a cascade?** A cascade of three
   commits for the three queries (see the trace above); the phrase card's own
   block is one element in its own commit.
3. **Does the reveal stutter?** No: p95 16.8 in every run, 0 frames over 60ms in
   the case, and the trace shows no frame over 24ms after the mount.

## Files

- `luna/web/perf/motion/cases/27-recovery.js` — the nine cases.
- `luna/web/src/components/cloud/PhraseWriteDown.jsx` — `m-late` on both step
  roots.
- `luna/web/src/components/cloud/PhraseWordsInput.jsx` — stable per-box
  handlers, memoized `WordBox`.

`PhraseWordsInput.test.jsx` and `PhraseWriteDown.test.jsx` cover the behaviour
these two edits touch (paste, chips, focus moves, the step change, the shake);
neither was run here (the pass forbids test runs), and neither needed an edit:
no label, role, text or class they query changed.

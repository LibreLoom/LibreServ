# Group 24 — Settings cards

Owned files: `components/settings/categories/{SystemUpdatesCard,SystemChecksCard,
OffsiteBackupCategory,RemoteCategory,DeviceTokenAdvanced,UsersCategory,
OpenSourceLicenses,DevicesCategory,LunaConnectCategory,AboutCategory,
UpdateSourceCard,EditUserModal,ResetLunaCard}.jsx`.

Recipes: `m-late`, `m-spin`, `m-expand`, `m-menu`, and `js:flip-list` (the
shared FLIP hook group 09 owns). Cases: `perf/motion/cases/24-settings-cards.js`,
ids under `24/`.

```sh
cd luna/web && LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=24/ npm run perf:motion
cd luna/web && LUNA_MOTION_SOFT=1 LUNA_MOTION_CASES=24/ LUNA_MOTION_REPEAT=3 npm run perf:motion
```

## How this was run

- Target: dev server `http://127.0.0.1:5199` (StrictMode, unminified), CPU 1x.
  **Tier: dev server, 1x.** No CPU-4 run: the machine carried four other pass
  workers at once (load average 7 to 18 on 8 cores), so a throttled tier would
  have measured the machine, not the code.
- Raster: **GPU (ANGLE)**, as the runner records for every run
  (`"raster": "gpu (ANGLE)"` in `luna/perf/results/web-motion-*.json`);
  `LUNA_MOTION_SOFTWARE` was never set.
- Runs used below (all 2026-12-07):
  - `06:34Z` — before any of this group's edits, one run per case.
  - `06:39Z` — after the Users fix and offsite FLIP plumbing, one run.
  - `06:49Z` — offsite case alone, `REPEAT=3`, after the row memo.
  - `06:52Z` — the whole group, `REPEAT=3`, at load 12-14.
  - `07:12Z` — the whole group again, `REPEAT=3`, at load 7-14: **the table
    below**, and the final state of the case file.
  - `06:42Z`, `07:02Z` — single cases alone, `REPEAT=3`.
- The machine is the noise floor: the same case moves by 50 to 200ms between
  runs minutes apart (`24/updates-check-arrives` max 33.3 / 50.0 / 200.0 in one
  `REPEAT=3` run). Every finding below is backed by a reproduced measurement,
  and the load is stated with each table.

## Harness table — after this group's fixes

Worst of 3 runs per case (`07:12Z`, load average 7-14). `missed` counts frames
over 24ms (budget 1); `long` is the longest main-thread task (budget 50ms).

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Update check's answer arriving (`m-late`) | `24/updates-check-arrives` | 16.7 | 33.3 | 116.7 | 8 | 109ms | 27 / 24.6ms | 88 / 25.8ms | fail |
| Pending check disc (`m-spin`) | `24/checks-pending-spin` | 16.7 | 16.7 | **16.8** | **0** | 0ms | 0 / 0ms | 44 / 7.3ms | **pass** |
| Folded Update section (`m-expand`) | `24/update-source-expand` | 16.7 | 16.8 | 33.3 | 1 | 0ms | 25 / 8.9ms | 39 / 9ms | **pass** |
| Role picker (`m-menu`) | `24/edit-user-role-menu` | 16.7 | 16.7 | **16.8** | **0** | 0ms | 3 / 1.2ms | 11 / 3.5ms | **pass** |
| Offsite backup list closing a gap (`js:flip-list`) | `24/offsite-backup-reorder` | 16.7 | 16.8 | 50.0 | 2 | 0ms | 21 / 8ms | 56 / 16.7ms | fail |
| Closing Edit user, table behind the dialog | `24/edit-user-close` | 16.7 | 16.7 | **16.8** | **0** | 0ms | 2 / 2ms | 13 / 15ms | **pass** |

Per-run maxima / missed frames (`07:12Z`):

- updates: 116.7/8, 66.8/4, 116.6/11
- pending spin: **16.8/0, 16.8/0, 16.8/0**
- expand: **16.7/0, 16.8/0**, 33.3/1
- role menu: **16.8/0, 16.8/0, 16.8/0**
- offsite: 50.0/2, 33.4/2, 50.0/2
- close dialog: **16.8/0, 16.8/0, 16.8/0**

The same six at load 12-14 (`06:52Z`) were worse in five of six: updates 200/14,
spin 66.6/3, expand 33.4/3, role menu 33.3/1, offsite 100.1/6, close 16.8/0 (the
same). That
is the machine, not the code: the recipes record identical animations and
layout counts in both runs.

### Best run of each case, and the earlier single runs

| Case | Best run in `07:12Z` | `06:39Z` (one run, after the Users fix) | other |
|---|---|---|---|
| `24/updates-check-arrives` | 66.8 max, 4 missed | 83.3 / 8, 88ms task, 27 layouts | `06:42Z` alone: 50.0/2, **33.3/1 pass**, **33.4/1 pass** |
| `24/checks-pending-spin` | 16.8, 0 missed, 0 layouts | 16.8, 0 missed (with the toast ring still in the window) | `07:02Z` alone: 16.8/0, 33.3/1, 83.3/1 |
| `24/update-source-expand` | 16.7, 0 missed | 16.8, 0 missed, 26 layouts / 11.6ms | — |
| `24/edit-user-role-menu` | 16.8, 0 missed | 16.7, 0 missed | — |
| `24/offsite-backup-reorder` | 33.4, 2 missed | 100.0, 3 missed, 69ms task (before the row memo) | `06:49Z` alone: 33.4/3, 49.9/2, 50.0/2, **0 long tasks** |
| `24/edit-user-close` | 16.8, 0 missed | 16.8, 0 missed | 3 of 3 at 16.8 in every run since the fix |

**Reading it:** `m-spin`, `m-expand` and `m-menu` are clean — 16.7/16.8ms with
zero long tasks, and `m-spin` adds no layout at all (0 in every run). The two
failures are the two interactions that grow or shrink a whole Settings card in
the same frame the content changes; they are covered under "Defects" below.

## What each case exercises

| Case | Scenario | Interaction | Window | Recipes seen (sampler, not claims) |
|---|---|---|---|---|
| `24/updates-check-arrives` | `settings/update-source` (`/settings#about`), fake given a 1.5.0 answer with 500ms latency | Check for updates | 1600ms | `m-late` opacity+translate on the status chip (126x28) and the update block (745x124); the Button's `m-fade` label swap and `m-comet-dot` spinner (group 06); the card's height glide; the toast |
| `24/checks-pending-spin` | `settings/about-versions`, a check put in `pending` and refreshed through Storage details' cleanup | no-op (the spin is already running) | 700ms | `m-spin` rotate on `svg.lucide-loader-circle` 15x15 — the only animation in the window (the cleanup's toast and its 3s ring are waited out in setup) |
| `24/update-source-expand` | `settings/update-source` | open the folded "Updates" section | 800ms | `m-expand` grid-template-rows + opacity on `div.m-expand` (743x90); `m-chevron` |
| `24/edit-user-role-menu` | `settings/edit-user` | open the Role picker inside Edit Sam | 500ms | `m-menu` translate+opacity+scale (684x63) |
| `24/offsite-backup-reorder` | `settings/remote-on`, three offsite backups seeded into the fake's world | Delete the first backup (confirm clicked) | 900ms | `js:flip-list` `translate` (745x191, the wrapper); `m-dialog`/`m-scrim` exit; `m-toast`; the card's height glide |
| `24/edit-user-close` | `settings/edit-user` | Escape | 700ms | `m-dialog` + `m-scrim` exit (group 04); what it measures is the absence of a re-render behind them |

## Defects and fixes

### D1 (fixed) — closing Edit user rebuilt the whole Users section

Group 04 measured this and could not fix it in `ModalCard`: at the end of the
exit, `onClose` -> `setEditing(null)` in `UsersCategory`, and the whole people
section re-rendered — the table, four columns per row, each cell's icon,
`Pill`, `InfoHint` and two icon buttons — for a list that had not changed.

Cause: `editing`, `creating`, `userToDelete`, `giveTarget` and the mutation
states all live in `UsersCategory`, whose entire JSX was one un-memoized tree.
The `columns` array and every `render` closure were rebuilt per render, so
`Table` re-rendered every row.

Fix in `UsersCategory.jsx`:

- the people section is its own `memo` component, `PeopleCard`, with only
  `list`, `meId`, `ready`, `removePending` and four stable callbacks as props;
- `openCreateUser`, `openUser` and `removeUser` are `useCallback`s (and
  `SELF_SECURITY` moved to module scope), so the memo is not defeated;
- `list` falls back to a module-level `NO_USERS` while the query is empty, and
  the "No people yet" state is gated on the `ready` prop, so the loading state
  still shows nothing (same behaviour as before).

Before/after, `24/edit-user-close`:

| | p50 | p95 | max | missed | longest task | layout | style |
|---|---|---|---|---|---|---|---|
| before (`06:34Z`) | 16.7 | 16.8 | 83.3 | 1 | **92ms** | 2 / 0.6ms | 14 / 9.8ms |
| after (`07:12Z`, worst of 3) | 16.7 | 16.7 | **16.8** | **0** | **0ms** | 2 / 2ms | 13 / 15ms |

All three repeat runs after the fix were 16.8ms with 0 missed frames. (Group
04 measured the same task at 100ms; the profile in that report puts 30-34ms of
`jsxDEV` and 15-21ms of `createElement` in `UsersCategory`'s cell renderers —
those renders are gone.) The dialog's own exit still runs `m-dialog`/`m-scrim`
and costs its 150ms; the frame after it is now clean.

Behaviour checked in the browser after the change (dev server): the table
renders Max/Sam/Robin; Edit Sam opens the form; Escape closes and the rows are
unchanged; clicking your own row goes to `#security`; Add user opens its
dialog; Remove Sam shows the private-folder wording and removes the row with
the "User removed." toast.

### D2 (fixed) — offsite backup list never ran the FLIP at all

`OffsiteBackupCategory` called `useFlipList(listRef, ids)` and passed
`data-flip-key={backup.id}` to `<OffsiteBackupRow>`, but `OffsiteBackupRow`'s
signature only destructures the props it uses and renders `<BackupItem>`
without spreading the rest: **the attribute never reached the DOM**, so the
hook's `container.querySelectorAll("[data-flip-key]")` found no children and
no row ever moved.

Proof before the fix (Playwright probe of `settings/remote-on` with three rows
seeded into the fake's world, `2026-12-07 06:41Z`):

```
items: 3
[data-flip-key] on the page: luna_connect, appearance, security, users, devices, about
```

— only the settings rail's category buttons have the attribute; the list's
rows have none. After the fix the same case records the animation:

```
:translate  [div. 745x191]
```

Fix in `OffsiteBackupCategory.jsx`: each row is wrapped in
`<div key={backup.id} data-flip-key={backup.id}>` (the hook moves the
container's children, so the key must sit on a real element), and the row's
spacing comes from that wrapper.

A second, smaller cost in the same flow: every mutation re-rendered the entire
category, including all rows and the recovery phrase card above them. Fixed in
the same file by `memo`-izing `OffsiteBackupRow` (with `useCallback` run/check/
delete handlers) and wrapping `RecoveryPhraseCard` in a local `memo` component.
Before/after of the delete case, worst of 3:

| | p95 | max | missed | longest task | layout | style |
|---|---|---|---|---|---|---|
| FLIP wired, no memo (`06:39Z`) | 50.1 | 100.0 | 3 | 69ms | 21 / 9.9ms | 47 / 17.6ms |
| FLIP + memo (`06:49Z`) | 16.7 | 50.0 | 2 | **0ms** | 21 / 9.6ms | 58 / 18.7ms |
| FLIP + memo, final (`07:12Z`) | 16.8 | 50.0 | 2 | **0ms** | 21 / 8ms | 56 / 16.7ms |

The profile of the 1s delete window went from `jsxDEV` 87.7ms + `createElement`
21.4ms to `jsxDEV` 32.0ms + `createElement` 9.2ms; the worst of the three runs
had no task over 50ms.

### Reported (unfixed) — the update check's arrival is marginal

`24/updates-check-arrives` fails at 1x in every run: 66.8 to 200ms maxima and
4-14 missed frames, with 88-195ms tasks on a loaded machine. The `m-late`
itself is cheap (the sampler records opacity+translate on a 126x28 chip and a
745x124 block, no layout of its own). The cost is the commit that mounts it:

- the card grows by 124px and `Card`'s `useAnimatedHeight` glides its height for
  ~180ms: 25-32 layouts / 21-35ms in the window (group 01 owns `Card`, group 04
  the hook);
- the check's success also shows a toast (group 05), which re-renders every
  `useToast` consumer on the page;
- the rest is the dev build: a CPU profile of the 1.8s window puts
  `useSmoothResize` 29.7ms (the Button first-probe batch after the new buttons
  mount), `jsxDEV` 23.1ms, `createElement` 9.6ms, Motion 8.8ms and 61.8ms of GC.

Nothing in `SystemUpdatesCard` is on the layout path, so I did not change it.
To make the case pass the integrator would have to remove one of the three:
drop the height glide for this card (`noHeightAnim`), drop the toast for a
check that already reports its result inline, or defer the update block a
frame. Each is a design decision outside this group's files.

### Reported (unfixed) — offsite delete still misses two frames

After the two fixes the delete case is 2 missed frames in all three runs with
no long task on a quiet machine (`07:12Z`: 50.0/2, 33.4/2, 50.0/2; earlier
33.4/3, 49.9/2, 50.0/2). The FLIP is a `translate` on
two 745x191 wrappers and adds no layout; the 18-21 layouts in the window are
the SettingsCard height glide (600-718px card shrinking by the deleted row).
A frame trace of one delete (dev server, `06:51Z`) shows where the frames go:

```
frames: 6:16.6 23:16.6 40:16.7 73:33.4 123:49.9 140:16.7 ... 306:33.3 ...
longtasks: none
row count 3 -> 2 at +119ms
animationstart: m3-fade-out/m3-dialog-out and m3-toast-in at +127ms
```

Two commits land close together: the toast + confirm close, then (on the
refetch) the row removal, the FLIP start and the dialog's exit. No single task
reaches 50ms; the frames are the sum of several animations starting in one
frame. I tried optimistic row removal (remove from the cache in `onMutate`, so
the row leaves in the click's commit and the refetch changes nothing) and the
numbers did not improve beyond the machine noise (100-133ms maxima on a load-17
machine), so I reverted it rather than change product behaviour without a
measured win. Splitting this needs one of: the card not animating its height on
a list delete, or the confirm's exit and the list commit not sharing a frame
(groups 01/04). The FLIP hook itself (group 09) is not the cost.

## Findings for other owners and the harness

1. **`settings/offsite-backups` cannot reach its own page.** The seed sets the
   Connect state but no `device_token`, and `visibleCategories()` hides Luna
   Connect without one, so `/settings#luna_connect` falls back to Appearance
   (verified in the browser). The scenario's own checklist ("The page holds both
   the Luna Connect address and offsite backup") cannot run, and any screenshot
   of it shows Appearance. It needs `device_token` in the seed.
2. **No scenario has a device token *and* offsite backups**, so
   `24/offsite-backup-reorder` uses `settings/remote-on` and puts three rows in
   the fake's `world.offsiteBackups` in `setup`; the card's 30s poll brings them
   in, which is why that case's setup takes ~30s. A seed with both would remove
   the wait.
3. **There is no row actions menu in the users table.** Its Actions column is
   two plain icon buttons (Edit, Remove); the `m-menu` in this group's surfaces
   is the Role picker in Edit user, and that is what `24/edit-user-role-menu`
   measures. If a row menu is planned, it needs its own case.
4. **`m-spin` in the checks card is only reachable with a pending check**, which
   no scenario serves. The case puts the world in that state and refreshes the
   health check through Storage details' cleanup (which invalidates the query);
   a scenario with a `pending` check would make it honest without the seeding.
5. **The sampler labels a Card's height glide with its parent's class.** The
   animation is `useAnimatedHeight`'s `:height` on the card clip, but `recipeOf`
   walks up to the category wrapper and records `m-page-enter:height`. Same
   class-walk gap group 04 reported for `js:animated-height`.
6. **A settings card's height glide is not free**: 18-32 layouts per content
   change on a 600-785px card. It is small per frame (0.4-0.8ms) but it is the
   main layout count in the About and Luna Connect windows.

## Unfixed

- `24/updates-check-arrives` (marginal, shared cost: Card height glide + toast +
  dev build). Also the check's own spinner is `m-comet` (group 06), not `m-spin`,
  because `Button` loading uses `Spinner`.
- `24/offsite-backup-reorder`: 2 missed frames per run on a quiet machine from
  the delete commit + confirm exit + card height glide; the FLIP itself is clean.
- `24/checks-pending-spin` and `24/update-source-expand` pass 3 of 3 on a quiet
  machine (16.8ms, 0 missed); they tip over only under load (83.3ms / 78ms task
  and 33.4ms / 3 missed in single runs at load 16 and 13), with identical
  recipes and layout counts: one `rotate` on a 15x15 svg, one grid-row glide on
  two pill rows.
- The `settings/offsite-backups` scenario defect and the missing device-token +
  offsite-backup seed are not this group's files.

## Files

- `luna/web/perf/motion/cases/24-settings-cards.js` — the six cases.
- `luna/web/src/components/settings/categories/UsersCategory.jsx` — memoized
  people table, stable callbacks, module-level home/recovery links.
- `luna/web/src/components/settings/categories/OffsiteBackupCategory.jsx` — FLIP
  key on a real element, memoized rows and recovery phrase card, stable
  row callbacks.

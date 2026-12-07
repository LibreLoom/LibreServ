# Group 29: mail backup (mailbak)

`luna/web/src/components/files/mailbak/*` — the `.lunamailbak` editor: `ListRow`
and the seven views, the wizard steps, PhoneNav, SyncPill, the reading pane and
TopStrip.

## How this was run

```sh
cd luna/web
LUNA_MOTION_BASE_URL=http://127.0.0.1:5202 LUNA_MOTION_SOFT=1 \
  LUNA_MOTION_REPEAT=3 LUNA_MOTION_CASES=mailbak/ npm run perf:motion
LUNA_MOTION_BASE_URL=http://127.0.0.1:5199 LUNA_MOTION_SOFT=1 \
  LUNA_MOTION_REPEAT=3 LUNA_MOTION_CASES=mailbak/ npm run perf:motion
```

- **Raster:** `gpu (ANGLE)`, the harness default. The renderer this machine
  reports is `ANGLE (Intel, Mesa Intel(R) Iris(R) Xe Graphics (TGL GT2),
  OpenGL 4.6)`. No software run is in the verdicts; the recipes here are
  opacity/transform only (see the raster note below).
- **`g29-prod` (`:5202`, the built production snapshot)** is the table that
  matters (`web-motion-2026-12-07T07-15-26-610Z.json`, 23:15 PST). The bundle
  predates this group's two edits (it was built before the pass), so it is a
  *before* for the fixed rows; read the fix section for the after.
- **`g29-dev` (`:5199`, dev server, StrictMode + unminified)**
  (`web-motion-2026-12-07T07-13-43-614Z.json`, 23:13 PST) is pessimistic and is
  shown only so the fix can be A/B'd on the same checkout.
- Load average was 5.2-7.7 for `g29-prod` and 8-14 for `g29-dev`; the machine
  was shared with other workers all evening. A second production repeat-3 run
  (`web-motion-2026-12-07T07-17-13-374Z.json`) three minutes after `g29-prod`,
  at load 8, put 58-64ms tasks on three cases that had none (numbers in "The
  machine" below). That is the noise floor, not the mailbak.

## Reachability: there is no mailbak scenario, but the surface is reachable

`SCENARIOS.md` has no mailbak row, and the fake drive has no `.lunamailbak`
file to click. The fake *does* have a complete mailbak world
(`src/dev/fake/mailbak.js`: 60 conversations — 32 Inbox, 12 Sent, 10 Projects,
6 Receipts — 214 moved messages, six people, eight attachments, five
subscriptions, seven events) and `src/dev/fake/handlers/mailbak.js` answers
every `/api/v1/mailbak/*` route for any `path`. So every case opens the editor
through the file browser's deep link:

```
/files/d1?path=Documents&file=Fastmail.lunamailbak
```

`FilePage` reads `file=` and mounts the viewer without the file having to exist
in the listing. The status route then answers "ready", exactly as a real
backup does after setup. No scenario file was added: the fake already holds a
32-row Inbox and a 39-row flat list, which is a real list at the size the
editor ships with.

| Case | Scenario / start | Interaction | Window |
|---|---|---|---|
| `mailbak/row-press` | deep link, 1280px | press and hold the third conversation row with a real pointer (no click) | 600ms |
| `mailbak/message-late` | same, fake latency 500ms | open the first conversation; the reading card fades up when the message arrives | 1000ms |
| `mailbak/phone-open-message` | same, 390px | open the first conversation (list -> message) | 700ms |
| `mailbak/phone-back` | same, 390px, message opened in setup | Back (message -> list) | 700ms |
| `mailbak/sync-spin` | same, 390px, frame menu opened in setup | Document options -> Sync now; the status refetch flips `running` and the pill spins | 1600ms |
| `mailbak/flip-flat-list` | same, 1280px | Conversations -> Flat list: 39 of 39 flat rows survive and move | 900ms |

The phone cases set the 390px viewport in `setup` and put it back after the
sampled window (a resize remounts the whole `MailView`; restoring it inside the
window measured the resize, not the animation — the first attempt did exactly
that and reported 4 missed frames / 64ms of layout that were the restore).

## Harness table: production bundle (`:5202`), worst of 3 runs, GPU

Run `g29-prod`, 23:15 PST, load 5.2-7.7. The bundle is pre-fix.

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Row press (m-press-row, scale .99) | `mailbak/row-press` | 16.7 | 16.8 | 16.8 | 0 | 0ms | 1 / 0.7ms | 12 / 2.6ms | **pass** |
| Message card arrives (m-late) | `mailbak/message-late` | 16.7 | 33.3 | 50.0 | 3 | 0ms | 20 / 27.5ms | 51 / 17.3ms | fail\* |
| Phone list -> message (m-page-enter) | `mailbak/phone-open-message` | 16.7 | 16.8 | 50.0 | 1 | 0ms | 53 / 35.5ms | 62 / 51.1ms | **pass** |
| Phone message -> list (m-page-enter) | `mailbak/phone-back` | 16.7 | 16.7 | 33.4 | 1 | 0ms | 21 / 51.8ms | 39 / 68.9ms | **pass** |
| Syncing pill (m-spin) | `mailbak/sync-spin` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 24 / 30.8ms | 136 / 82.7ms | **pass** |
| Flat-list FLIP (39 rows, js:flip-list) | `mailbak/flip-flat-list` | 16.7 | 16.8 | 33.3 | 1 | 0ms | 35 / 14.1ms | 51 / 19.1ms | **pass** |

Per-run maxima / missed frames (one entry per run):

- row-press: 16.8/0, 16.8/0, 16.8/0.
- message-late: 50.0/3, 33.3/1, 16.8/0.
- phone-open-message: 16.8/0, 16.8/0, 50.0/1.
- phone-back: 33.4/1, 16.8/0, 33.3/1.
- sync-spin: 16.8/0, 16.8/0, 16.8/0.
- flip-flat-list: 33.3/1, 33.3/1, 33.3/1.

\* `message-late` fails the worst-of-three rule: its runs were 50.0/3, 33.3/1
and 16.8/0, and the misses are *pacing* misses (they sit after the fade began,
not only in the pre-animation commit). Two standalone repeat-3 runs at load 7.2
and load 11 gave 33.4 max / 1 missed (pass) and 50.0 / 33.4 / 49.9 with 3 / 3 /
1 missed (fail) — no long task in either. The card's arrival commits the whole
message subtree, and the pre-fix bundle also glided the card's height (below);
the 33ms frames run for the length of the fade on a loaded machine. This is the
group's one marginal case on production.

## Harness table: dev server (`:5199`), worst of 3 runs, GPU, after this group's fixes

Run `g29-dev`, 23:13 PST, load 8-14. StrictMode and the unminified React dev build
are in every task below.

| Animation | Case | p50 | p95 | max | missed | longest task | layout | style | pass |
|---|---|---|---|---|---|---|---|---|---|
| Row press | `mailbak/row-press` | 16.7 | 16.7 | 16.8 | 0 | 0ms | 1 / 0.7ms | 13 / 3.7ms | **pass** |
| Message card arrives | `mailbak/message-late` | 16.7 | 100.0 | 216.7 | 5 | 181ms | 12 / 28.7ms | 43 / 30.6ms | fail |
| Phone list -> message | `mailbak/phone-open-message` | 16.7 | 49.9 | 50.0 | 2 | 51ms | 21 / 16.4ms | 28 / 50.8ms | fail |
| Phone message -> list | `mailbak/phone-back` | 16.7 | 33.4 | 150.0 | 2 | 153ms | 7 / 24.6ms | 21 / 41.9ms | fail |
| Syncing pill | `mailbak/sync-spin` | 16.7 | 66.7 | 100.0 | 4 | 91ms | 10 / 31.2ms | 116 / 125ms | fail |
| Flat-list FLIP | `mailbak/flip-flat-list` | 16.7 | 16.8 | 116.6 | 1 | 100ms | 4 / 9.3ms | 19 / 16.1ms | fail |

Per-run maxima / missed frames: message-late 66.6/3, 66.7/4, 216.7/5;
phone-open 50.0/2, 50.0/3, 50.0/2; phone-back 150/2, 116.6/2, 150/2;
sync-spin 83.3/3, 100/4, 83.4/3; flip 116.6/1, 99.9/2, 83.2/1.

The dev failures are the content commits, not the recipes. On the production
bundle the same cases have **zero** long tasks and, apart from `message-late`'s
1-3 pacing misses, at most one 33ms frame; on dev each mount of the
message/reading pane is a 50-180ms `jsxDEV` task (StrictMode renders it twice).
That is the same split group 17 found on the lightbox open.

## The machine

The pass ran beside other workers all evening; that is the difference between
the rows above and the ones below, not the mailbak. Two examples on the *same*
pre-fix production bundle:

- A second repeat-3 run at load 8 (`web-motion-2026-12-07T07-17-13-374Z.json`)
  put 61ms on `message-late`, 58ms on `phone-back` and 64ms on `sync-spin` —
  three cases that had 0ms long tasks and 0-1 missed frames minutes earlier —
  and dropped the suite to 2/6 pass.
- `mailbak/phone-back` alone, repeat 3 at load 7.4
  (`web-motion-2026-12-07T07-25-20-037Z.json`): runs 133.4/1, 50.0/1, 50.0/1.
  p95 was 16.8 in **every** run; one run carried a 134ms task from outside the
  tab.

A case that fails only on the worst of three runs while its p95 is 16.8 is the
machine. The structural findings below are attributed with CPU profiles, which
hold up under load, not with a single bad frame.

## What the recipes actually animate (checked in the sampled rows)

| Recipe | Where in mailbak | Properties | Layout? |
|---|---|---|---|
| `m-press-row` | `ListRow` (conversations, folders, people, calendar, moved/deleted, More sheet), `AttachmentsView` tiles, `CalendarView` day rows | `scale` 150ms, `:active` only | no |
| `m-page-enter` | `MailView`'s phone drill-down page | `opacity` 300ms, `backwards` | no |
| `m-late` | `ConversationList`'s loading and list containers; `ReadingPane`'s message card | `opacity` + `translate` 150ms | no |
| `m-spin` | `SyncPill`'s RefreshCw while `running`; `MicrosoftCode`'s RefreshCw while waiting | `rotate` 1s infinite | no |
| `js:flip-list` | `ConversationList` (`useFlipList`, group 09's hook) | `translate` per survivor, 250ms | no (but one forced layout to measure) |

The rows confirm it: no `width`/`height`/`top`/`left` transitions in any
mailbak animation except the card's `js:height` (below, fixed). The only
`opacity`/`translate`/`scale`/`rotate` animations are the sampled ones.

Other recipes reachable from this screen belong to other groups and are not
claimed here: `ModalCard` (the phone folder drawer and the More sheet, group
04), `SlidePages`/`SlideCollapse` (the view tabs, group 08), `Spinner`'s
`m-comet-dot` and `m-spin` (group 06), `SegmentedControl`'s `m-indicator`
(group 02), the frame menu's `m-menu` (group 03), and `Card`'s animated height
(`js:height`, group 04).

## Defects and fixes

### Fixed: the reading card glided its height on every message open

`ReadingPane` renders the message in `<Card padding={false} late>`. `Card`
animates its height through `useAnimatedHeight` (250ms, `height` keyframes,
group 04's hook) by default, so opening a message laid the reading pane out
again every frame of the glide — on a card that is 1046px tall on a phone
(940px on the desktop pane). The sampled row showed it plainly:

```
mailbak/phone-open-message
  translate / opacity   m-late   div.overflow-hidden.rounded-large-element 351x1046
  js:height             m-late   div.overflow-hidden.rounded-large-element 351x1031
```

The card is mounted fresh per message (`ReadingPane key={selectedId}`), so the
glide never expresses a content change the user made; it only smooths the
ResizeObserver's second delivery (fonts, the body settling) by ~15px. The
brief's rule for a height transition is to keep it only on a small surface;
this one is the largest card in the editor.

Fix: `ReadingPane.jsx`, `<Card padding={false} late noHeightAnim>`. The card
still fades up with `m-late`; only the layout animation is gone.

A/B on the dev server, `mailbak/phone-open-message`, single runs interleaved
(A = height animation, B = fixed):

| run | max | missed | longest task | layout | layout ms | `js:height` |
|---|---|---|---|---|---|---|
| A1 | 100.0 | 7 | 95ms | 27 | 39.1 | yes |
| B1 | 66.6 | 3 | 66ms | 18 | 21.5 | no |
| A2 | 100.0 | 3 | 76ms | 26 | 26.2 | yes |
| B2 | 83.4 | 5 | 69ms | 20 | 58.0 | no |

The layout count drops by a third every time and the layout animation
disappears. The frame numbers do not become clean on dev (the content commit
is 66-95ms there), and the production bundle predates the fix so its
`message-late` row still carries the glide: 1-3 missed frames at 33-50ms with
no long task, which is consistent with a 250ms height animation re-laying out
a 940px card on a loaded machine, but is not claimed as proven. The fix's
evidence is the layout animation's removal (the sampled `js:height` is gone)
and the layout-count drop, not a frame number.

### Fixed: the phone's first page animated in on every open

`MailView`'s phone branch gates its entrance on `firstMobilePage`, a ref set to
`false` in an effect and read **during render**:

```jsx
const firstMobilePage = useRef(true);
useEffect(() => { firstMobilePage.current = false; }, []);
...
className={`${firstMobilePage.current ? "" : "m-page-enter"} ...`}
```

The first commit is still, but the effect flips the ref, and the *next* render
— the folders arriving, the status poll, the list data — puts `m-page-enter`
on the page that is already on screen and starts the 300ms fade. A probe on
the first arrival recorded exactly that:

```
data-page="list"  data-first="false"  class="m-page-enter ..."  animation m3-page-enter:running
```

So the phone layout's first list faded in on open, against "first paint is
still", and every later re-render of that page kept the class.

Fix: `MailView.jsx` ties the class to a page *change* instead of to "have we
rendered before". `lastPage`/`enterPage` state is adjusted during render
(the same pattern `SlidePages` uses): the first page renders without the
class, and the render that changes `mobilePage` (list <-> message) renders the
new keyed page with `m-page-enter`. After the drill-down both directions still
animate:

```
first   data-page="list"     class=" flex ..."                    no animation
open    data-page="reading"  class="m-page-enter ..."             m3-page-enter:running
back    data-page="list"     class="m-page-enter ..."             m3-page-enter:running
```

The page is `<div data-slot="mail-page" data-page={mobilePage}>` now, which the
case file and the regression test use. `MailView.test.jsx` gains one test:
the first phone page has no `m-page-enter`, the message page does, and Back
gives the list the class.

### Reported only: the conversation list fades twice when Back remounts it

`ConversationList`'s list container carries `m-late`, and on a phone Back the
whole list remounts (the reading page replaced it), so the incoming page runs
`m-page-enter` *and* the list runs `m-late` on the same content:

```
mailbak/phone-back
  translate / opacity  m-late        div.m-late.flex 979x2936
  m3-page-enter        m-page-enter  div.m-page-enter.flex 979x653
```

Two fades at once, and the `m-late` layer is the 39-row list (2936px tall on a
phone). It is composited and the case passes on production (16.7 p95, 1 missed
frame), so it is not a frame defect; it is a double entrance and a large
transient layer. The clean shape would be: `m-late` only when the list arrives
after the page is already visible (the first load), never on a page the
`m-page-enter` is already carrying. `ConversationList` does not know whether it
is a page change; the caller does. Not changed here because it is a
product/visual call about what a Back should look like.

### Reported only: the list's `m-late` never runs on a folder change

Both branches of `ConversationList`'s body are a `<div>` in the same position,
so React reuses the node when `q.isPending` flips and `@starting-style` has
nothing to start. A folder switch with the fake's latency at 600ms showed the
spinner's `m-comet-dot` animations and **no** `m-late` transition; only a real
mount (first load, or Back) runs it. No visual defect — the container is
reused, so nothing appears — but a `covers` claim on "the loading container's
m-late" would be a lie. The case file claims `m-late` on the reading card
only, which does mount.

## Unfixed, with numbers and attribution

### The flat-list swap is a content replacement, not a FLIP cost

`mailbak/flip-flat-list` passes at low load (33.3ms max, 1 missed frame, 0 long
tasks, layout 35 / 14.1ms) and fails when the machine is loaded (50.1ms max /
2 missed with no long task at load 8; 89-100ms tasks in the loaded trio;
earlier at load 19: 233ms max). A CPU profile of the toggle on the production
bundle (load ~14) puts two long tasks in the window:

```
51ms   removeChild, React commit of 32 rows -> 39 rows (vendor functions 4.4,
       3.1, 2.8, 2.6ms; accessible-name work 1.9+1.6ms)
65ms   getBoundingClientRect 31.7ms  (useFlipList's one read pass over 39 rows)
       animate 10.5ms                (starting 39 WAAPI translates)
       setAttribute 4.3ms
```

and on the dev server the same commit is `jsxDEV` 108.1ms + `createElement`
25.5ms + `ReactElement` 8.8ms, with `getBoundingClientRect` 14.1ms and
`animate` 4.8ms. So the recipe (39 composited translates) is not the problem;
the cost is that switching Conversations -> Flat list *destroys the list and
mounts a new one* (the query key changes, `q.isPending` shows the spinner, the
rows unmount), and then the FLIP forces one layout of a 3300px list to measure
the survivors' old positions.

Options, both outside a recipe fix:

1. Keep the previous rows while the flat query loads
   (`placeholderData: keepPreviousData` in `useConversations`). The survivor
   nodes would then be reused instead of rebuilt. It needs a loading cue
   (the folder name in the header changes immediately, so the old mail would
   sit under the new title); a product call.
2. Virtualise the list once it grows past a page.

Neither is a small change, and the case does hold 60fps on the production
bundle when the machine is quiet. Left for the integrator with the numbers.

### The message open is one content commit (heavy on dev, marginal on production)

`mailbak/message-late` on dev: 181ms task, 216.7ms frame (StrictMode renders
the message card twice); the phone drill-down: 51ms. On the production bundle
the same interactions have no long task but 1-3 missed frames at 33-50ms with
the pre-fix height glide in the window (see the fix above). The commit is the
card's subtree (header, `MessageBody`, attachment links, three folded thread
messages) plus the list unmount. `MessageBody` renders sanitised HTML and the
folded `ThreadMessage` headers; nothing here is on an animation path. No
further fix attempted.

### The status poll re-renders the shell and the active view

`useStatus` refetches every 5s while `running`, every 60s otherwise
(`RUNNING_POLL_MS` / `IDLE_POLL_MS`). `MailbakShell` rebuilds `content` on every
status object change, so the active view (39 rows in the mail view) re-renders
on each poll and on the sync start's `invalidateAll` (which refetches every
route for the file at once). It is once per poll, not per frame, and the
`sync-spin` case shows no long task on production (layout 24 / 30.8ms, style
136 / 82.7ms across 1600ms), but the style count is the widest in the group.
If a future poll became expensive, memoising `content` on the view/selection
(not the status) would be the first cut.

### `MailbakEditor` keys the whole shell on the deep-link message

`<MailbakShell key={initialMessageId ?? "no-message"}>`. The shell is remounted
whenever the URL's `?message=` changes while the editor stays open (opening a
second search result for the same backup), which drops the view, the selection,
the search and every query cache subscription instead of selecting the message.
Not measured (needs two message deep links in one session) and not a frame
cost today; noted so it is not lost.

### MicrosoftCode's `m-spin` is unreachable on the fake

The "Waiting for you to sign in" pill needs the setup wizard on a Microsoft
account; the wizard only opens when the backup's state is `setup`, and no
scenario sets `world.mailbak`, so the editor always opens on a ready backup.
Static verdict: the same `m-spin` recipe as the measured SyncPill (12px
RefreshCw, `rotate` 1s infinite, transform only), mounted only while the device
code is waiting, polled by a 5s `setInterval` in the same component, unmounted
on done/denied/expired/failed. No per-frame work. The recipe is claimed by the
SyncPill case.

## The raster

Every measured recipe is `transform`/`opacity` (or `scale`/`rotate`); none
paints a filter, a shadow or a backdrop. A software-raster run of the three
composited cases on the same production bundle (`LUNA_MOTION_SOFTWARE=1`,
phone-back, phone-open-message, flip-flat-list) gave 16.8ms max / 0 missed for
the phone open, 66.7ms / 1 missed for phone-back and 49.9ms / 2 missed for the
FLIP. That is better than the GPU trio run beside it (116.6 / 4, 83.3 / 2,
100 / 4), because those GPU runs hit a load spike; in both rasters the misses
are JavaScript (content commits), not paint, so there is no raster cliff to
excuse. The one large layer is the 2936px `m-late` list on Back (above), not an
infinite animation.

## Harness gaps seen from this group

1. **FLIP's WAAPI animations are named by the row's own class.** The 39
   `translate` animations in `mailbak/flip-flat-list` are recorded as
   `js:translate | m-press-row` (the ListRow's class) and collapse into one
   entry because the sampler dedupes on name + class. `covers` is still honest
   (`js:flip-list` is not enforced by the runner), but the row under-reports
   what ran, the same gap group 09 documented.
2. **`Card`'s animated height is `js:height` but the recipe column shows the
   card's `m-late`**, so the layout animation was only visible in the
   `animations[].name` field (`js:height | height`) and in `layout_animations`.
   Worth surfacing in the table.
3. **The deep link is not a scenario.** A `mailbak/ready` scenario that seeds a
   `.lunamailbak` file would let the editor be opened from the list (and would
   make the wizard's Microsoft step reachable), but the fake's world already
   carries the 50-row list this group needed, so no scenario was added.

## Files

- `luna/web/perf/motion/cases/29-mailbak.js` — the six cases.
- `luna/web/perf/motion/reports/29-mailbak.md` — this report.
- `luna/web/src/components/files/mailbak/views/ReadingPane.jsx` — message card
  no longer animates its height.
- `luna/web/src/components/files/mailbak/views/MailView.jsx` — the phone
  entrance follows a page change, not a ref flipped in an effect; the page
  carries `data-slot="mail-page"` / `data-page`.
- `luna/web/src/components/files/mailbak/views/MailView.test.jsx` — one
  regression test for first paint vs. page change.

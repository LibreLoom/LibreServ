# Email backup: UI spec for builders

For agents building the web screens (tasks U1 to U11 in `ORCHESTRATE.md`). The screens are arranged like `ui-sketches.html`; they are built from the repo's shared components, not from the sketch's CSS. This file tells you which component draws each thing, what it sits on, and what words it shows. If a screen below does not say what to use, find the nearest existing screen in `luna/web/src` that does the same job and copy its structure.

## 0. Before you write any JSX

1. Open `ui-sketches.html` in a browser and click through the tab for your screen. Read its caption.
2. Read these files fully (they are short) before using the component: `shared/ui/components/cards/Card.jsx`, `ui/Button.jsx` (read the `compoundVariants`), `settings/SettingsCard.jsx`, `settings/SettingsRow.jsx`, `common/Toggle.jsx`, `common/SegmentedControl.jsx`, `common/Callout.jsx`, `common/EmptyState.jsx`, `cards/ConfirmModal.jsx`. For lists, read `luna/web/src/components/files/FileRow.jsx` (how a selected row is drawn). For a finished example of the same kind of editor, read `luna/web/src/components/files/forms/FormResponses.jsx` (cards, table, confirm modal, toasts, empty state) and `FormBuilder.jsx` lines 120 to 170 and 420 to 500 (the save contract).
3. Create your files, and a `.test.jsx` beside each component (section 8).
4. Run `./ci check -r` once at the end (the colour scan is part of it). Read section 9 before you say you are done.

## 1. Imports (copy these paths exactly)

```jsx
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import SettingsRow from "@libreloom/ui/components/settings/SettingsRow.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import CollapsibleSection from "@libreloom/ui/components/common/CollapsibleSection.jsx";
import Callout from "@libreloom/ui/components/common/Callout.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import PathTrail from "@libreloom/ui/components/common/PathTrail.jsx";
import Table from "@libreloom/ui/components/common/Table.jsx";
import LinearProgress from "@libreloom/ui/components/common/LinearProgress.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { InfoHint, TermHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { useShortcut } from "@libreloom/ui/context/ShortcutsContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { haptic } from "@libreloom/ui/utils/haptics.js"; // only for custom surfaces, see rule 9
```

Icons come from `lucide-react` (`Mail`, `Users`, `Paperclip`, `Newspaper`, `CalendarDays`, `HardDrive`, `Ghost`, `Search`, `Settings`, `RefreshCw`, `Folder`, `Trash2`, `Download`, `FileText`, `Link`, `Check`, `X`, `ChevronLeft`, `Ellipsis`). Use `size={ICON_SIZE.sm}` (or `md`, `lg`; read `ui-tokens.js`) and `aria-hidden="true"`. Import order: React, third-party, then local; local imports end in `.jsx` or `.js`.

## 2. The rules that agents break, with the fix

| Do not | Do |
|---|---|
| A component with a `surface` prop (Toggle, SegmentedControl, Callout, CollapsibleSection, EmptyState, PageNotice, ValueDisplay, Button) left on its default while sitting on the other surface | Pass the surface it sits on: `surface="primary"` on the page or inside an inset `Card surface="primary"`, `"secondary"` on a card. `SettingsRow` hard-codes card text colour, so it is used only directly on a card or `SettingsCard`, never inside an inset (use `InsetRow`, section 5.1) |
| A hex colour, `bg-white`, `text-gray-500`, `bg-black` | Only the tokens: `surface-primary`, `surface-secondary`, `text-primary`, `text-secondary`, status tints `bg-error/20 border-error/30` |
| `bg-primary` or `bg-secondary` on their own | A background always comes as a surface class (`surface-primary` or `surface-secondary`), which sets its own text colour |
| Fade text to look muted (`opacity-70`, `text-primary/60`) | Make it smaller (`text-sm` or `text-xs`) in the same colour. Muted text and normal text differ by size, never by opacity |
| `font-bold`, `font-semibold`, `<strong>`, `font-mono font-medium` | Never bold. Emphasise with size. Headings are `font-mono` at normal weight; body is the default sans |
| `uppercase`, `tracking-wide`, Title Case Headings | Sentence case: `Search and Photos` |
| `focus:ring-*` on an input | `focus:border-accent` on a `border border-transparent` input (see snippet 3.8) |
| A `<button>` with hand-written classes | `Button` from the shared package. On the page surface pass `surface="primary"`; on a card pass `surface="secondary"` (the default). An `outline` or `ghost` button without the right `surface` is invisible |
| `variant="accent"` for a normal button | `accent` is for caution and danger only (Delete, Stop syncing). Normal actions are `primary` (the one main action), `outline`, or `ghost` |
| `text-accent`, `bg-accent` fills | Accent only appears as a border, divider or focus outline |
| `text-success`, `text-warning` as text | Status colours are for icons only |
| Your own modal (`position: fixed`) or tooltip | `ModalCard`, `ConfirmModal`, `InfoHint`, `TermHint`, the `tooltip` prop of `Button` |
| A long sentence under a card | One fact per place: a row (label left, value right), a pill, an icon with one short line. Two sentences is the hard maximum |
| A name, path or address typed inline in a sentence | `<InlinePill>maria@example.com</InlinePill>` |
| A literal `->` or a Unicode arrow in a visible label | `<PathTrail steps={["Settings", "Search and Photos"]} />`, or a lucide `ChevronRight`/`ArrowRight` icon |
| `active:translate-*`, hover growth | Press feedback is `active:scale-95` (buttons) or `active:scale-[0.99]` (rows), and the shared components already do it |
| Calling `haptic()` in a page | Shared components (Button, Toggle, Dropdown, SegmentedControl, ModalCard, ConfirmModal, `addToast`) already buzz. The custom controls in this feature call `haptic("selection")` on press, once, and nothing else does: `ListRow`, the attachment tile, the calendar day cell, `PhoneNav` items |
| `window.addEventListener("keydown", ...)` | `useShortcut("Mod+f", handler, { label: "Search this backup", group: "General" })` |
| A toast for an error shown in an open modal or form | Inline `InlineError` or `Callout`. Toasts are only for something that just finished |
| New card style, new colour, new border | `Card`, `SettingsCard`, `Callout`, inset `Card surface="primary"` |
| A custom spinner | `Spinner size="md"` (page) or the `loading` prop of `Button` |
| Importing from `../../../../shared/...` | Always `@libreloom/ui/...` |

## 3. Standard snippets (build everything from these)

### 3.1 Surfaces: where each region sits

The editor frame's content area is `surface-primary` (the page). Text on it inherits the page colour; do not set a text colour on page text. Everything the user reads in a block sits on a card (`surface-secondary`). A panel inside a card is an inset: `Card surface="primary"`. Never put a bare `div` with text straight on the page when it is more than a heading.

```
Frame content (surface-primary)
  Card (surface-secondary)            <- a block of related things
    Card surface="primary"            <- an inset: a list, a code, a group of rows
```

Buttons name the surface they sit on: page content `surface="primary"`, card `surface="secondary"`, inside an inset `Card surface="primary"` use `surface="primary"`.

### 3.2 Card with label and value rows (the default for any block of facts)

```jsx
<SettingsCard title="Backup file" icon={HardDrive}>
  <SettingsRow label="Size">{formatBytes(s.file_bytes)}</SettingsRow>
  <SettingsRow label="Messages">{s.messages.toLocaleString()}</SettingsRow>
  <SettingsRow label="Deleted, not yet freed" hideDivider>
    <Button size="sm" variant="outline" onClick={onFree}>Free up space</Button>
  </SettingsRow>
</SettingsCard>
```

`SettingsRow` always has `label`; its children are the control or value at the right. The last row gets `hideDivider`. `SettingsCard` needs a `title`. Both are used in Settings AND wherever a card of facts appears (People detail, Storage header). Do not hand-roll label/value markup.

### 3.3 Toggle row

```jsx
<div className="px-4 py-3 border-b border-primary/10">
  <Toggle checked={v} onChange={setV}
    label="Search this backup from anywhere"
    description="Mail from this backup shows up in search across Luna." />
</div>
```

`Toggle` prints its own label and description, so a toggle row is a padded `div` holding one `Toggle`, never a `SettingsRow` (that would print the label twice). This is how `AppearanceCategory.jsx` does it. Inside an inset `Card surface="primary"` (the steps), the same row passes `surface="primary"` to `Toggle` and uses `InsetRow` for non-toggle rows. Use `description` only when it adds something; keep the divider class on every row except the last.

### 3.4 Status pill

`<Pill variant="success">Connected</Pill>`. Variants: `default`, `muted`, `warning`, `error`, `info`. The pill is the whole state; do not add a sentence beside it.

### 3.5 Staged-delete banner (Callout)

```jsx
<Callout tone="warning" icon={Trash2} surface="primary"
  action={<Button size="sm" variant="outline" surface="primary" onClick={undo}>Undo</Button>}>
  1 message will be deleted when you save
</Callout>
```

Shown above the list whenever `pending_deletes` is above zero for what is on screen. The text is `N message(s) will be deleted when you save`. The frame's Save button is the commit; do not add a second Save button.

### 3.6 Empty and error and loading states (every data view has all three)

```jsx
if (q.isPending) return <div className="flex min-h-[30vh] items-center justify-center"><Spinner size="md" decorative /></div>;
if (q.isError) return <PageNotice variant="error">{apiErrorMessage(q.error, "Couldn't load the mail list.")}</PageNotice>;
if (!items.length) return <EmptyState icon={Mail} title="Nothing here yet" description="Mail shows up after the first backup finishes." />;
```

`apiErrorMessage` is from `../../../lib/api.js`. The fallback names what failed.

### 3.7 Selectable list row (`ListRow`, built once in U1, used by every view)

A row is a `button` with `rounded-large-element px-3 py-2`, laid out `[leading] [title and subtitle] [meta]`. Unselected it is a card (`surface-secondary`). Selected it uses the same fill treatment as `FileRow.jsx` (`selectedBg`): copy that `bg-[color-mix(in_oklab,currentColor_14%,var(--secondary))]` literal, keep the `// color-scan: ignore-next-line mixes theme CSS vars only (no hardcoded hex)` comment above it, and set `aria-current="true"`. Always render `border-2 border-transparent` so selection never changes the row size. Press feedback `active:scale-[0.99]`. A row staged for deletion keeps its place, its title gets `line-through`, and its subtitle becomes `Deleted from this backup when you save`. Props: `{ selected, onClick, leading, title, subtitle, meta, trailing, struck }`. Titles and subtitles truncate (`truncate`), never wrap.

### 3.8 Text input

```jsx
<input
  type="text"
  className="w-full rounded-pill border border-transparent surface-secondary px-4 py-2 text-primary outline-none focus:border-accent"
  placeholder="Search all mail"
/>
```

No `focus:ring`, no placeholder styling (the app's global rule fades and italicises placeholders). On the page surface (the top strip) use `surface-secondary` as above so the field reads as a card on the page. Inside a card use `surface-primary` instead. Labels use `FieldLabel` from `shared/ui/components/common/forms/FieldLabel.jsx` (read it).

### 3.9 Filter chips

An exclusive choice (Conversations or Flat list, sort order, time range) is a `SegmentedControl` (`surface="primary"` on the page, default inside a card). A removable filter (`From: Maria Chen`) is `<Button size="sm" variant="outline" surface="primary">From: Maria Chen <X size={ICON_SIZE.xs} aria-hidden="true" /></Button>`. A pick from a long list (folder, year, sender) is a `Dropdown` (read `Dropdown.jsx`). Do not invent chips.

### 3.10 Confirm before a bulk delete

```jsx
<ConfirmModal open={open} onClose={() => setOpen(false)} variant="danger-undoable"
  title="Delete from backup?"
  confirmLabel="Delete from backup" confirmIcon={Trash2}
  onConfirm={stage}>
  All 311 messages from <InlinePill>Climbing Gym</InlinePill> (24 MB) will be deleted from this backup when you save. Your email account is not touched.
</ConfirmModal>
```

`danger-undoable` is the variant for a staged delete: the action is reversible until Save. A single message delete does NOT confirm; it stages at once and the banner offers Undo. Anything that stages many messages (a sender, the whole Left your folders list, a storage row) confirms first and says how many and how much space.

### 3.11 Toasts

Only for something that just finished: `addToast({ type: "success", message: "Saved to Files." })`, `addToast({ type: "success", message: "Free up space finished.", description: "Freed 1.1 GB." })`. A failed action with no inline home (a menu item, a shortcut) gets `{ type: "error", message: "Couldn't save the attachment.", description: "Try again." }`. Staging a delete is not toast-worthy (the banner is the feedback). Do not toast on a poll or a retry.

### 3.12 Hints

Technical words get a gloss. `IMAP` and `MX records` and `app password` and `OAuth`: wrap the first use on a screen in `<TermHint content="A password just for apps, separate from your usual one.">app password</TermHint>`. Identifiers (file id, certificate fingerprint, server address in a detail row) go behind `<InfoHint content={...} />` beside the label.

### 3.13 Responsive branch

jsdom has no layout CSS, so the code picks the phone or desktop branch with `matchMedia`, the same helper pattern as `FullscreenEditorFrame.jsx` (`useIsMdUp`). Put one shared hook in `components/files/mailbak/useIsMdUp.js` (U1 writes it) and import it everywhere. Never branch only with `md:` Tailwind classes when the two layouts have different structure.

## 4. Data layer and states

All data comes through the hooks in `queries.js` (task A7), which wrap `api.js`, which wraps the routes in `ORCHESTRATE.md` section 3. A component never calls `fetch`. Every component takes `file` (`{ driveId, path }`) and `canWrite` from `MailbakEditor` through props (no context needed).

Each view handles exactly these states, in this order: pending (spinner), error (`PageNotice variant="error"` plus a `Retry` button that refetches), empty (`EmptyState`), populated. A mutation (stage, unstage, sync, save to Files) shows its pending state on its own button through `Button loading`, and on failure shows a toast per snippet 3.11.

Read-only people (no Write) get the same screens with every mutating control absent (not disabled). `canWrite` false hides: Delete, Delete from backup, Free up space, Sync now, Settings changes (Settings opens read-only: toggles disabled with `disabled`, action buttons absent), Stop syncing.

## 5. Components

Every file below goes in `luna/web/src/components/files/mailbak/` (steps in `steps/`, views in `views/`). A component's test file has the same name with `.test.jsx`.

### 5.1 Shared bits (task U1)

**`useIsMdUp.js`**: hook per snippet 3.13.

**`Avatar.jsx`** props `{ name, surface = "secondary", size = "md" }`. A circle (`rounded-pill`) showing `initials(name)` in mono. On a `surface-secondary` parent use class `surface-primary`; on a `surface-primary` parent use `surface-secondary`. `md` is `size-9 text-xs`, `lg` is `size-12 text-sm`. No image, no colour per person.

**`ListRow.jsx`** per snippet 3.7. Calls `haptic("selection")` in its click handler.

**`InsetRow.jsx`** props `{ label, description, children, hideDivider }`. The same layout as `SettingsRow` (`flex items-center justify-between px-4 py-3`, label left in a `flex-1 min-w-0`, `description` under it in `text-sm`, children at the right, `border-b border-secondary/10` unless `hideDivider`) but with no text colour class, so it reads correctly on a `surface-primary` inset. Used for every row inside an inset `Card surface="primary"`.

**`SyncPill.jsx`** props `{ status }` (the `/status` answer). A pill, not a button. Layout: icon then words. States, in priority order: `problem` set gives `Pill variant="error"` with `Needs attention`; `state: "reconnect"` gives `Needs sign-in`; `running` gives `Syncing...` with the `RefreshCw` icon spinning (`motion-safe:animate-spin`); `paused` gives `Paused`; otherwise `Synced {formatAgo(last_sync_at)}, {counts.messages.toLocaleString()} messages`. Wrapped in a `Tooltip`/`InfoHint` only when `problem` is set; the tooltip text is `problem.message`.

**`PendingBanner.jsx`** props `{ count, onUndo, label }`: snippet 3.5. Renders nothing when `count` is 0. Text: `{count} message{s} will be deleted when you save`. `label` overrides the text for a bulk case (`All 311 messages from Climbing Gym will be deleted when you save`).

**`FilterChips.jsx`**: a flex-wrap row (`flex flex-wrap items-center gap-2`) that takes children; it exists so every view's filter row has the same spacing. Props `{ children, trailing }`; `trailing` is pushed to the right with `ml-auto`.

**`ViewHeader.jsx`** props `{ title, subtitle, actions }`. A `Card` row (`flex items-center gap-3 flex-wrap`): left, `<h3 className="font-mono">` title and a `text-sm` subtitle under it; right, `actions`. Used for the Storage summary and the Left your folders summary.

**`DeleteConfirm.jsx`** props `{ open, onClose, onConfirm, loading, title, children }` wrapping snippet 3.10.

Tests: `Avatar` renders initials and passes contrast; `ListRow` selected and struck; `PendingBanner` hidden at 0 and calls `onUndo`.

### 5.2 Step components (task U2)

Each step is a plain component that works in two places: the wizard (as a full step) and Settings (inside a `SettingsCard`). Every step takes the same props and does not draw an outer card (the wizard or the `SettingsCard` is the outer card). A step that contains rows or a list draws its own inset, `Card surface="primary"`, filled with `InsetRow`s and `Toggle surface="primary"`, in both modes:

```
props: { value, onChange, ctx }
  value    this step's slice of the draft ({ address, provider, ... })
  onChange (patch) => void
  ctx      { file, canWrite, mode: "wizard" | "settings", onValid: (ok: boolean) => void }
```

A step reports whether Continue may proceed by calling `ctx.onValid(true|false)` in an effect. A step renders rows and fields only. The wizard puts it inside one `Card`; Settings puts it inside a `SettingsCard`. The `mode` prop changes only the words that depend on it (wizard: a heading is shown by the wizard, not by the step).

**`steps/AccountStep.jsx`**: value `{ address, check }` where `check` is the `/setup/check-address` answer or null.
- Layout: `FieldLabel` "Email address" and the text input (snippet 3.8, `type="email"`, `autoComplete="off"`).
- On blur or after 600 ms of no typing, if the address looks valid (one `@`, a dot after it), call `checkAddress` once per distinct address. While waiting show a small `Spinner` at the right of the field.
- Result block, an inset `Card surface="primary"` below the field, one of:
  - found: `Check` icon, line one `{provider_name} found`, line two `From the mail records for {domain}.`, and a `Button variant="outline" size="sm"` `Not right?` that sets `provider` to `generic`.
  - `generic`: line one `We couldn't tell who hosts this mail.`, line two `You can enter the server details next.`
  - `provider_unsupported` or `no_mail_servers` (HTTP 422): `X` icon and the error's `error` text. `onValid(false)`.
- `onValid(true)` only when a non-error `check` exists for the current address.

**`steps/SignInStep.jsx`**: chooses by `value.signin`. Renders one of three children, never all:
- `AppPasswordForm` for `app_password`: heading line `Add an app password` (this is the wizard's job; the step itself renders only the body); a link button (`Button asChild` with an `<a>` child; read `Button.jsx` around line 225) `variant="outline" size="sm"` with the `Link` icon reading `How to get one from {provider_name}` pointing at `check.help.url` when `help.kind` is `vendor`, or `Ask ChatGPT how to get one` when `help.kind` is `chatgpt` (open with `target="_blank" rel="noopener noreferrer"`); the password field (`type="password"`, label `App password`); an inset note `Luna keeps this password on this Luna only. It is not stored in the backup file.`; and when `check.warning` is set a `Callout tone="warning" surface="secondary"` containing the warning. The first mention of the words app password carries a `TermHint`.
- `MicrosoftCode`: for `microsoft`. On mount call `microsoftStart()`. Show the `user_code` large and mono inside an inset card, the instruction `On any phone or computer, go to {verify_url} and enter this code.` (the URL in an `InlinePill`), and a `Pill variant="info"` with the `RefreshCw` icon and `Waiting for you to sign in`. Poll `microsoftPoll()` every `interval` seconds. `done` calls `onValid(true)`; `expired` shows `This code expired.` and a `Get a new code` button; `denied` shows the `token_expired` text. A note under it: `Microsoft may email you that a new app was connected. That is this backup.`
- `ServerDetails`: for `password` (generic). Fields in two flex rows: Server (grows) and Port (fixed 90px); Security (a `Dropdown` with `SSL/TLS`) and Username; then Password. Prefilled from `check.server` and the address. Under them the `Ask ChatGPT` link as in the app-password case. `onValid(true)` when host, port, username and password are non-empty.
- `SignInFailure`: not a separate screen. It is a small component `{ error }` that renders the `error.error` string in an inset card with an `X` icon; the Test step uses it.

**`steps/TestStep.jsx`**: on mount (wizard only) calls `setupTest(...)` with the draft. Layout: an inset `Card surface="primary"` holding one `InsetRow` per entry of `steps` with `Check` (ok) or `X` (not ok) at the right (icon only; `text-success`/`text-error` allowed for icons). Below it, on failure, `SignInFailure`. For `certificate_not_trusted` also a row `Fingerprint` with the value inside `InfoHint`, and a `Button variant="outline"` `Trust this certificate` which re-runs the test with `trust_fingerprint`. A `Button variant="outline"` `Try again` always appears on failure. `onValid(true)` only on success; the wizard's Back from a failed test goes to the sign-in step.
- Fastmail and Yahoo failures need no special code here: the server's `error` text is already specific.

**`steps/FoldersStep.jsx`**: value `{ folders: string[] }`, data from `GET /folders` (settings) or the `folders` of the test answer (wizard). Layout: an inset card; one toggle row (snippet 3.3, `surface="primary"`) per folder: `label` is the folder name, `description` is the count (`12,408 messages`). Default selection in the wizard is the folders with role `inbox` and `sent` only. A line under it, `text-sm`: `You can change this any time in Settings.` (wizard mode only). `onValid(true)` when at least one folder is on.

**`steps/ScheduleStep.jsx`**: value `{ schedule }`. A `SegmentedControl` with options `15m` `15 minutes`, `1h` `Hour`, `6h` `6 hours`, `1d` `Day`, and below it an inset note `The first backup of a large mailbox can take hours. You can close this window while it runs.` (wizard only). In Settings the same `SegmentedControl` (with `surface="primary"`) is followed by an inset with a toggle row `Pause syncing` and an `InsetRow` `Check now` holding a `Button variant="outline" size="sm" surface="primary"` `Sync`.

**`steps/SearchStep.jsx`**: value `{ index_search, index_ocr, index_photos }`. An inset card with three toggle rows (snippet 3.3, `surface="primary"`): `Search this backup from anywhere`, `Read text in attachments`, `Show attachment photos in Photos`. A line under: `Turn these off to keep this mail out of search and Photos.` Defaults on.

### 5.3 Wizard, Settings, Reconnect (task U3)

**`Wizard.jsx`** props `{ file, canWrite, onDone }`. The frame shows only the wizard (no search, no tabs, no Save; `MailbakShell` hides them while `status.state === "setup"`). Layout, centred:

```
<div className="flex flex-1 items-center justify-center p-4">        // page surface
  <Card className="w-full max-w-[560px] space-y-4">                  // surface-secondary
    <div header row>   "Step 2 of 6: Sign in" (font-mono)   + 6 dots (the current one a wider pill)
    <StepTransition step={step} order={STEPS}> ...the current step... </StepTransition>
    <div footer row, justify-end>  [Back (outline)]  [Continue | Start backup (primary)]
```

`StepTransition` is `@libreloom/ui/components/common/StepTransition.jsx` (props `step`, `order`, `children`). The six steps and their titles: `account` Email address, `signin` Sign in, `test` Test, `folders` Folders, `schedule` Schedule, `start` Start. The sixth step is a summary (a `SettingsRow` list sitting directly on the wizard card, no inset: `Account`, `Sign-in`, `Folders`, `Check`, `In search and Photos`) plus `Mail will show up in search and Photos. Change this in Settings.` and the primary button reads `Start backup` and calls `setupFinish`. Continue is `disabled` until the current step has called `onValid(true)`. Back from `test` goes to `signin`. A step heading is an `h3` in `font-mono`, one short line (copy deck). The dots are `span`s: `h-2 rounded-pill border border-secondary`, current one `w-6`, done ones filled; no clicking. Keep the draft in one `useState` object in `Wizard`; steps get slices.

**`SettingsView.jsx`** props `{ file, canWrite, onBack, status }`. Opens from the gear. Header row: a `ChevronLeft` `Button variant="ghost" size="icon" surface="primary" aria-label="Back to mail"` plus `h3 font-mono` `Settings`. Body is two columns on desktop (`grid gap-3 lg:grid-cols-2`), one on phone. Column one: `SettingsCard title="Account"`, `SettingsCard title="Folders"`, `SettingsCard title="Schedule"`. Column two: `SettingsCard title="Search and Photos"`, `SettingsCard title="Backup file"`, `SettingsCard title="Stop syncing"`.
- Account card rows: the address (label) with a `Pill variant="success"` `Connected` (or `error` `Needs sign-in`); `Provider`; `Sign-in` (`App password` or `Microsoft sign-in` or `Password`); for generic a `Server` row with the host and port inside an `InfoHint`; `Last checked` (`formatAgo`); a final row with two `Button variant="outline" size="sm"`: `Test connection` and the sign-in action (`Change app password`, `Sign in again` for Microsoft, `Edit server details` for generic). The sign-in action opens a `ModalCard` containing `SignInStep` and `TestStep`; saving calls `PUT /setup/credentials`. Gmail adds a muted `text-sm` row `Google can stop allowing app passwords. If it does, Luna asks you to sign in another way.`
- Folders card: `FoldersStep`. Schedule card: `ScheduleStep` (settings mode). Search and Photos card: `SearchStep`.
- Backup file card: `Size`, `Messages`, `Attachments`, `Left your folders` (a link-style `Button variant="ghost" size="sm"` that goes to that view), `Deleted, not yet freed` with the size and a `Free up space` button (`variant="outline"`). Free up space runs `POST /compact` and toasts.
- Stop syncing card: one `text-sm` line `Luna forgets the password and stops checking. Your backed-up mail stays in the file.` and a `Button variant="accent" size="sm"` `Stop syncing` that opens a `ConfirmModal variant="danger"` before calling `POST /stop`.
- Every control writes through `PUT /settings` on change (debounced 400 ms for toggles), invalidating the queries. Settings has no Save of its own; it is not part of the frame's dirty state.
- A path hint appears wherever copy points here: `<PathTrail steps={["Settings", "Search and Photos"]} />`.

**`ReconnectView.jsx`** props `{ file, canWrite, status }`. A centred `Card` (like the wizard) with `h3 font-mono` `Sign in again`, one line `This backup lost its sign-in. Your mail is still here.`, then the same `SignInStep` for the saved provider and a primary `Button` `Connect`, calling `PUT /setup/credentials`. Read-only people see the line `Ask someone with Write access to sign in again.` and no form.

### 5.4 Mail view (task U4)

Desktop, three panes in one row (`flex min-h-0 flex-1 gap-3`), each pane its own scroll (`overflow-y-auto`):

```
FolderPane (w-44, shrink-0)         ConversationList (flex-[1.2])         ReadingPane (flex-[1.4], Card)
```

Dividers: a vertical `border-r border-secondary/20` between folder and list (the sketch had a missing-divider bug once, keep it). The reading pane is a `Card` (it is the focus).

**`FolderPane.jsx`** props `{ file, folder, onPick }`. Data: `useFolders` filtered to `selected`. One `ListRow` per folder: leading `Folder` icon, title the name, meta the unread count when above 0. Under the list `text-sm` `Only the folders you picked in settings are listed.`

**`ConversationList.jsx`** props `{ file, folder, selectedId, onSelect, filters, onFilters }`. Top: `FilterChips` with a `SegmentedControl` (`Conversations` / `Flat list`, `surface="primary"`) and, for each active filter, a removable chip (`From: Maria Chen`, `Year: 2025`). `PendingBanner` under it. Then the rows, one `ListRow` per item: leading `Avatar` (`name` of the first person), title the first person's name followed by a `text-sm` `unread` marker as a filled dot icon `Circle` (`fill-current`) when `unread`, subtitle the subject, a second line (`text-sm`) with `snippet`, meta the date (`formatWhen`) and a `Paperclip` icon when `has_attachments`, plus the conversation `count` in a `Pill variant="muted"` when above 1. A struck row (pending delete) per snippet 3.7. Paging: when scrolled near the end call the next page (`offset += 50`); use one `useInfiniteQuery` if A7 provides it, else a `Load more` `Button variant="outline" surface="primary"` at the end (acceptable). Search text from the top strip arrives as the `q` filter.

**`ReadingPane.jsx`** props `{ file, id, canWrite, onOpenPerson, onFilters }`. Empty (nothing selected): `EmptyState icon={Mail} title="Pick a message" description="Choose a conversation to read it."`. Populated, top to bottom inside one `Card`:
1. `h3 font-mono` subject.
2. A header inset (`Card surface="primary"`, flex row): `Avatar size="lg"`, then name (a `Button variant="ghost" size="sm"` that calls `onOpenPerson(addr)`) and below it `text-sm` `to you, {formatWhen with time}, {folder}`; `Left {date}` shows as `Pill variant="warning"` `Left {folder} {date}` when `left_folder` is set.
3. The body inset: `MessageBody`.
4. Attachments: a flex-wrap row of `Pill`-like buttons (`Button variant="outline" size="sm"`, `FileText` icon, `quote-v2.pdf, 212 KB`) that download on click.
5. Actions row: `Button variant="outline" size="sm"` `Save to Files` (`Download` icon, opens a folder picker (`components/files/FolderPickerModal.jsx`, read its props) then `POST /attachment/save` for all attachments), `Export .eml` (plain link to `/message/raw`), and, when `canWrite`, `Delete from backup` (`Trash2`, `variant="outline"`): stages immediately and the row strikes through. When the conversation has several messages, they stack as separate `Card surface="primary"` insets, newest first, older ones collapsed through `CollapsibleSection` (title is sender and date).

**`MessageBody.jsx`** props `{ html, text }`. If `html` exists: `<iframe sandbox="" srcDoc={html} title="Message" className="w-full rounded-large-element surface-secondary" />` auto-sized by a `ResizeObserver`-free approach (fixed `min-h-[240px]`, `h-[60vh]`, scrolls inside). Else `<pre className="whitespace-pre-wrap font-sans text-sm">`. A one-time `text-sm` note above the iframe `Images from the web are not loaded.` when the sanitizer removed any.

**Phone:** under 768px the three panes become a stack. `FolderPane` is a drawer opened from a `Menu` icon button next to the search field; `ConversationList` is the screen; selecting a row replaces it with the `ReadingPane` and a `ChevronLeft` `Button` `Back` at its top.

Tests: renders list rows from the mocked queries, a struck row, an empty reading pane, selecting a row shows the subject.

### 5.5 People view (task U5)

Row: left list (`w-72 shrink-0`), right detail (`Card`, `flex-1`). Phone: list, then detail with a back button.
- List: a `SegmentedControl` (`Most messages` / `Recent` / `A to Z`, sort `count|recent|name`), then `ListRow`s: leading `Avatar`, title the name, meta the message count.
- Detail `Card`: header row `Avatar size="lg"`, `h3 font-mono` name, `text-sm` addresses (comma separated, each in an `InlinePill`).
- A three-column stat grid (`grid grid-cols-3 gap-3`), each stat an inset `Card surface="primary"` with a `text-sm` label (`Messages`, `First contact`, `Last contact`) and an `h3 font-mono` value (`412`, `Mar 2019`, `Nov 27`).
- `Messages per year`: an inset card containing bars. One flex column per year, a div of height proportional to count with class `surface-secondary rounded-chip`, the year in `text-xs` under it. Max bar height 70px. Add `role="img"` and an `aria-label` that lists the years and counts.
- Actions row: `Open their mail` (`Mail` icon; switches to the Mail view with the `from` filter set) and `Their attachments (38)` (switches to Attachments with `from` set), both `Button variant="outline" size="sm"`.
- `Often together with`: an inset card with a flex-wrap row of `Button variant="outline" size="sm"` chips that select that person.
- Merge: a `Dropdown menu` (the `Ellipsis` trigger) item `Merge with another person` opens a `ModalCard` with a list to pick from; calls `POST /people/merge`. Only with `canWrite`.

### 5.6 Attachments view (task U6)

- Filter row (`FilterChips`): a `SegmentedControl` `All types` / `PDFs` / `Images` / `Documents` / `Other` (`kind`), then at the right (`trailing`) two `Dropdown`s `From: any` (people names from the people query) and `Year: any`, and `Sort: newest` (`Dropdown`: Newest, Oldest, Largest).
- Grid: `grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4`. Each tile is a `button` `Card`-like (`rounded-large-element surface-secondary overflow-hidden`, `active:scale-[0.99]`, `border-2 border-transparent`, selected `border-secondary`): a square thumbnail area (`aspect-[4/3]`, `surface-primary`) that shows `<img src=thumb loading="lazy">` when `has_thumb` else the type label in mono (`PDF`, `IMG`, `XLS`, from the extension), below it a `p-2` block: name (`truncate`), `text-sm` `{from_name}, {formatBytes}`, `text-sm` date.
- Selecting tiles (click toggles selection; a checkbox is not drawn): when at least one is selected a `Card` action bar appears pinned to the bottom of the view (`sticky bottom-0`): `{n} selected` and `Button variant="primary" size="sm"` `Save to Files` and `Button variant="outline" size="sm"` `Show messages` (opens the first selected attachment's message in the Mail view).
- Double click or Enter on a tile opens the file in a new tab through `/attachment?id=`.
- Phone: two columns, the filter row scrolls horizontally (`overflow-x-auto`).

### 5.7 Subscriptions view (task U7)

- Filter row: `SegmentedControl` `By space` / `By count` / `By last received`, and at the right `text-sm` `Found from the List-Id and List-Unsubscribe headers in your mail.` (as an `InfoHint` on a small `Info` icon on phones).
- `PendingBanner` when something here is staged.
- A `Table` (`@libreloom/ui/components/common/Table.jsx`, read its props; it takes `columns`, `data`, `rowKey`, `mobileCards`, `renderMobileCard`, `surface="primary"` here) with columns `Sender` (name, address under it in `text-sm`; struck when pending), `Messages` (right aligned), `Space` (right aligned, `formatBytes`), `Last` (`formatWhen`), and an actions cell with `Button variant="outline" size="sm"` `Unsubscribe page` (a link, only when `unsubscribe_url`) and `Delete from backup` (only when `canWrite`; opens `DeleteConfirm` with the sender name and the space). On phones `mobileCards` renders each sender as a card with the same actions.
- Under the table: `text-sm` `Luna can't unsubscribe for you. The link opens the sender's own page.`

### 5.8 Calendar view (task U8)

- Left, `flex-[1.6]`: a header row with `h3 font-mono` `November 2026` (month name and year from state), a `SegmentedControl` `Month` / `Agenda`, a `Button variant="outline" size="sm"` `Today`, and two `Button variant="ghost" size="icon"` (`ChevronLeft`, `ChevronRight`, `aria-label` `Previous month`, `Next month`). Data: `GET /events` for the visible range.
- Month grid: a `Card` containing `grid grid-cols-7`; first a header row of `Mon` ... `Sun` (mono, `text-xs`), then 6 rows of day cells. A day cell is a `button` (`min-h-20 p-1 text-left`) with the day number (`text-sm`) and up to 2 events as small chips (`rounded-chip surface-primary px-1 text-xs truncate`) plus `+N more`. Days outside the month have `text-sm` only and no events. Today has `border-2 border-secondary`; a selected day has the same selected fill as `ListRow`. Week starts Monday.
- Agenda: a `ListRow` list grouped by day (a `font-mono text-sm` day heading between groups).
- Right, `flex-1`, a `Card` for the selected event: `h3 font-mono` title; inset `Card surface="primary"` with the start time (`Fri Nov 6, 6:40 AM`) and, under it, `text-sm` `From an invite in {source}`; another inset with `Where` (`text-sm`) and the location; a `Button variant="outline" size="sm"` `Open the message` (`Mail` icon; goes to Mail with that message selected); `text-sm` `Events come from calendar files (.ics) attached to your mail. Luna only reads them.` With nothing selected: `EmptyState icon={CalendarDays} title="Pick an event"`.
- Phone: the month grid shows only the day number and a dot for a day with events; tapping a day shows that day's agenda below; the detail opens as a `ModalCard`.

### 5.9 Storage view (task U9)

- Top: `ViewHeader`: title `{formatBytes(file_bytes)} used`, subtitle `{messages} messages and {attachments} attachments in this file`; actions: when `reclaimable_bytes > 0`, a `text-sm` `Deleted messages still take up {formatBytes} until you free up space.` and `Button variant="outline" size="sm"` `Free up space` (`canWrite`); the button's `loading` covers the run and a toast announces the result.
- `PendingBanner` with the bulk label when a sender is staged (`1,840 messages from The Daily Brief (212 MB) will be deleted when you save. The space is freed after that.`).
- `SegmentedControl` `By sender` / `By year` / `By folder` / `Largest messages` (`by`).
- The breakdown inset (`Card surface="primary"`): one flex row per `rows` entry: label (`w-44 truncate`; struck when pending), a `LinearProgress` bar filled `bytes / max(bytes)` (read `LinearProgress.jsx` for props), `formatBytes`, and `Button variant="outline" size="sm"` `Delete` (`canWrite`; opens `DeleteConfirm` with count and bytes). In `largest`, the row opens that message in Mail instead of deleting in bulk, and `Delete` stages that one message.
- Footer `text-sm`: `Deleting here removes the copy in this backup only. It never touches the email account.`

### 5.10 Left your folders view (task U10)

- `ViewHeader`: title `{total} messages left your backed-up folders`, subtitle `Deleted or moved on the server. They are safe here.`; action `Button variant="outline" size="sm"` `Delete all from backup` (`Trash2`, `canWrite`, opens `DeleteConfirm` for `{ left: true }`).
- `PendingBanner`.
- Filters: a `SegmentedControl` with `All` only is pointless, so use two `Dropdown`s: `Folder: any` and `Year: any`.
- Rows: `ListRow` per item. Leading `Avatar`, title sender name, subtitle subject, meta a `Pill variant="warning"` with the `Ghost` icon and `Left {formatWhen(left_at)}` (the first row of the sketch has this; all rows do), trailing `text-sm` the folder it left. Selecting a row opens the message in a `ModalCard size="xl"` showing `MessageBody` with the same actions as `ReadingPane` (Save to Files, Export .eml, Delete from backup). On desktop, the list takes the full width until a row is selected, then the message opens in the modal (do not build a fourth pane).
- Footer `text-sm`: `Pick a message to read it. Deleting from backup asks first, and sync will not bring it back even if the server still has it.`

### 5.11 Shell and editor (task U11, after U1 to U10)

**`MailbakEditor.jsx`**: the component `FileViewer.jsx` mounts. Props exactly like `SqliteFileEditor` and `FormBuilder`: `{ driveId, path, name, canWrite, onSaved, onRegisterSave, onSaveStateChange }`. It owns:
- `useStatus(file)`; while pending it renders nothing (the frame's loading screen covers it: use `EditorLoadingContext` the same way `FormBuilder.jsx` does; read how it calls `markMounted`/`setLoader`).
- State switch: `setup` renders `Wizard`; `reconnect` renders `ReconnectView`; otherwise `MailbakShell`.
- The save contract. `pending_deletes` from `GET /deletes` drives `onSaveStateChange(count > 0)`. `onRegisterSave(save)` registers `save = async () => { await commitDeletes(file); invalidate(); onSaveStateChange(false); onSaved?.(); return true; }` only when `canWrite` and the state is `ready`; register `null` otherwise. No `recovery` second argument is needed. The frame already shows its own failure dialog if `save` throws.
- `useShortcut("Mod+k", focusSearch, { label: "Search this backup", group: "General" })` and `useShortcut("Alt+1" ...)` is NOT used (Alt+Shift is reserved for the app navbar). Number keys are not registered either.

**`MailbakShell.jsx`** props `{ file, canWrite, status }`. Layout, top to bottom, all inside the frame's content area:

```
<div className="flex min-h-0 flex-1 flex-col gap-3 p-3">          // page surface
  <TopStrip ... />          // search field, SyncPill, gear button
  <ViewTabs ... />          // desktop only; the seven views
  <div className="flex min-h-0 flex-1">{active view}</div>
  (phone) <PhoneNav ... />  // bottom bar
</div>
```

State kept here: `view` (one of the view ids), `selection` for cross-view jumps (a person key, a message id, an attachment filter), and `search` text. Cross-view links (a name in a message opens that person in People; `Open their mail` sets the Mail `from` filter) go through one `goTo(view, params)` function passed down.

**`TopStrip.jsx`**: one row (`flex items-center gap-2`). Left, the search field (snippet 3.8, `flex-1`, a `Search` icon inside at the left via padding `pl-10` and an absolutely positioned icon), placeholder `Search all mail`; typing debounces 250 ms into `search` and, when the active view is not Mail, switches to Mail. Right: `SyncPill`, then the gear: `<Button variant="ghost" surface="primary" size="icon" aria-label="Settings" tooltip="Settings"><Settings size={ICON_SIZE.lg} aria-hidden="true" /></Button>`. The gear is a plain icon button, not inside a pill or a bordered container (the sketch history: a "vanity pill" was explicitly rejected). It opens `SettingsView` in place of the view area (back arrow returns). While the state is `setup` none of this renders.

**`ViewTabs.jsx`** (desktop): a horizontally scrollable row of `Button`s, `variant` `primary` for the active view and `ghost` (`surface="primary"`) for the others, `size="sm"`, each with its lucide icon and label: Mail, People, Attachments, Subscriptions, Calendar, Storage, `Left your folders` with the count in a `Pill variant="muted"` when above 0. Wrap in `role="tablist"`, buttons `role="tab"` `aria-selected`. Left and Right arrow keys move between tabs.

**`PhoneNav.jsx`** and **`MoreSheet.jsx`** (under 768px, via `useIsMdUp`): a bottom bar `flex border-t border-secondary/20 surface-primary` with four equal `button`s (icon over label, `text-xs`): Mail, People, Attachments, More. The active one is `surface-secondary rounded-pill`. `More` opens `MoreSheet`, a bottom sheet from `ModalCard` (`mobileFullscreen={false}`) listing `ListRow`s: Subscriptions, Calendar, Storage, Left your folders (with the count). The frame's three-dot menu already has Save, Share and Close; add only `Settings` and `Sync now` through the `menuItems` prop (task A9). Never add a second Save. Because the frame is rendered by `FileViewer.jsx`, `MailbakEditor` exposes its items through a small callback prop `onMenuItems(items)` that `FileViewer` stores and passes as `menuItems`; add that wiring in `FileViewer.jsx` (this is the one file outside `mailbak/` that U11 edits, together with `EDITOR_BY_KIND`).

**`FileViewer.jsx` wiring**: add `const MailbakEditor = lazyWithPreload(() => import("./mailbak/MailbakEditor.jsx"));`, add `mailbak: MailbakEditor` to `EDITOR_BY_KIND`, add `isMailbak` to the frame view (next to `isForm`), pass `editorKind="mailbak"`, and add the render branch after `isForm`. Follow the form branch line for line; `onClose` and `requestClose` are not used by this editor.

Tests: shell renders every tab and switches views; the gear opens Settings; the setup state hides search, tabs and the gear; phone branch renders the bottom bar.

## 6. Copy deck (use these strings verbatim)

Buttons: `Continue`, `Back`, `Start backup`, `Test connection`, `Try again`, `Trust this certificate`, `Not right?`, `Sync`, `Sync now`, `Free up space`, `Stop syncing`, `Save to Files`, `Export .eml`, `Delete from backup`, `Delete all from backup`, `Delete`, `Undo`, `Unsubscribe page`, `Open their mail`, `Show messages`, `Open the message`, `Get a new code`, `Connect`, `Retry`, `Load more`.

Headings (sentence case, `font-mono`): `Settings`, `Account`, `Folders`, `Schedule`, `Search and Photos`, `Backup file`, `Stop syncing`, `Which email account?`, `Add an app password`, `Sign in with Microsoft`, `Enter your mail server`, `Testing the connection`, `The test didn't pass`, `Which folders?`, `How often should Luna check?`, `Ready to start`, `Sign in again`.

Empty states: Mail `Nothing here yet` / `Mail shows up after the first backup finishes.`; People `No people yet` / `People appear once mail is backed up.`; Attachments `No attachments` / `Files attached to your mail show up here.`; Subscriptions `No subscriptions found` / `Senders with an unsubscribe link show up here.`; Calendar `No events` / `Events come from calendar files attached to your mail.`; Storage `Nothing to show` / `Sizes appear once mail is backed up.`; Left your folders `Nothing has left your folders` / `Mail that is deleted or moved on the server shows up here.`

Sync pill: `Synced {x} ago, {n} messages`, `Syncing...`, `Paused`, `Needs sign-in`, `Needs attention`.

Staged: `{n} message will be deleted when you save` and `{n} messages will be deleted when you save`; struck row subtitle `Deleted from this backup when you save`.

Provider found: `{Provider} found` / `From the mail records for {domain}.`; unknown: `We couldn't tell who hosts this mail.` / `You can enter the server details next.`; Proton and bad domain use the error text from `ORCHESTRATE.md` 3.1.

Test rows: `Reached the server`, `Signed in`, `Signed in with Microsoft`, `Found {n} folders`, `Sign in failed`, `Could not reach {host}`, `Certificate not trusted`.

Wizard hints: `You can change this any time in Settings.`, `The first backup of a large mailbox can take hours. You can close this window while it runs.`, `Luna keeps this password on this Luna only. It is not stored in the backup file.`, `Mail will show up in search and Photos. Change this in Settings.`, `Turn these off to keep this mail out of search and Photos.`

Never write: "Couldn't do that", "compacting", "tombstone", "UID", "IMAP" without a gloss, "gone from your account".

## 7. Phone rules (every view)

Under 768px: one column; lists become stacks; a detail replaces the list with a `ChevronLeft` back button at its top; filter rows scroll horizontally; tables use `mobileCards`; side-by-side cards stack; tap targets are at least 40px (`Button size="md"` or a `ListRow` with `py-2`); text never gets smaller than `text-xs`. The frame already gives a 40px top bar; nothing in the content area adds another top bar.

## 8. Test template (every component)

```jsx
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import PeopleView from "./PeopleView.jsx";

vi.mock("../api.js", () => ({ people: vi.fn().mockResolvedValue([{ key: "maria@x", name: "Maria Chen", addrs: ["maria@x"], count: 412, attachments: 38, first: 1552000000, last: 1764229000 }]) }));

function renderView(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <PeopleView file={{ driveId: "d1", path: "Fastmail.lunamailbak" }} canWrite {...props} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("PeopleView", () => {
  it("lists people", async () => {
    renderView();
    expect(await screen.findByText("Maria Chen")).toBeTruthy();
  });
});
```

The file reference prop is always called `file` (`ref` is reserved by React). Every component gets a render test: it is what runs the contrast check, which fails when text is the colour of its background or a button blends into its backdrop. Test at least: renders populated, renders empty, one interaction (click, toggle, stage). Do not start the tests; write them.

## 9. Before you say you are done (self-review)

Go through your files and answer every line with yes:

- No hex colours, no `bg-white`/`bg-black`/`bg-gray-*`, no bare `bg-primary`/`bg-secondary` (each background is a `surface-*` class).
- Every `Button` on the page surface has `surface="primary"`; every `outline`/`ghost` was checked against its backdrop.
- Every component with a `surface` prop got the surface it actually sits on; no `SettingsRow` sits inside an inset.
- No `font-bold`, `font-semibold`, `<strong>`, `<b>`, `uppercase`, `tracking-*`, `opacity-*` on text, `focus:ring-*`.
- No `text-accent` or `bg-accent`; `variant="accent"` appears only on Delete or Stop syncing.
- No Unicode arrows; no `->` in visible text (use `PathTrail` or an icon).
- No paragraph longer than two sentences; every fact sits in a row, pill, card, icon list or table.
- Every name, address, path, host or file name inside a sentence is in an `InlinePill`.
- Every technical word on first use has a `TermHint` or a gloss; identifiers sit behind an `InfoHint`.
- Headings and labels are sentence case; copy matches the deck in section 6.
- Loading, error, empty and populated states all exist; read-only people see no mutating control.
- No custom modal, tooltip, spinner, toggle, dropdown or toast; no raw `keydown` listener; `haptic("selection")` is called only in `ListRow`, the attachment tile, the calendar day cell and `PhoneNav` items.
- Every component has a `.test.jsx` that renders it; nothing was run.
- Imports use `@libreloom/ui/...` and end in `.jsx` or `.js`; the file is `.jsx` (not `.tsx`); JSDoc types on props.
- `./ci check -r` passed, or its remaining complaints are only in files you do not own.

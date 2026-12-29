# Contacts backup UI

This is the visual and interaction contract for the contacts backup surfaces. `DESIGN.md` says what the feature does; this says what it looks and feels like.

It extends the app's existing monochrome system. It adds no colors, no fonts, no icons beyond the ones already in the app, and no navigation pattern beyond the drawer and full-screen activities. The intent is that a person cannot tell which screens were added later.

## Principles

1. **Two features, one system.** Media and Contacts share the same page skeleton: status, primary action, controls, secondary card. They feel like siblings, not two apps.
2. **Different silhouettes for different jobs.** Media is a stream; its page is about what is happening. Contacts is a set; its page is about how many people are on the phone. The display number is what makes the two pages distinguishable at a glance.
3. **The status card is the hero.** One inverse card per page. It holds the live state. Everything else is an ordinary outlined card below it.
4. **One primary action per screen.** A filled button is the one next action. Secondary actions are outlined buttons or text links. The hierarchy changes with state, not with chrome: on a phone with no contacts and a copy on Luna, restore becomes the filled action.
5. **Settings is a map, not a second control panel.** Settings answers where and how; the feature page answers whether and now. No control appears twice.
6. **Monochrome, inversion for emphasis.** No green success, no red error, no amber warning. State is words, weight and inversion.
7. **Reassurance is structural.** "No contacts or details on this phone are deleted or overwritten" sits next to the button, not in a help article. Added details are a row in the facts, not a paragraph.
8. **The result is factual.** Counts, not celebration. No confetti, no checkmark illustration, no exclamation marks.
9. **Restore is a focused task.** A full-screen activity, because it involves permissions, a download, a write and a result. The confirm is a calm list of facts, not a warning dialog.
10. **Motion only does a job.** Progress moves because progress is happening; the names list opens because the person asked. Nothing animates to decorate an arrival.

## The system being extended

Everything below already exists in the app.

| Element | Spec |
| --- | --- |
| Page | `luna_page`, 24dp padding, scrolls |
| Card | `luna_card`: page fill, 2dp ink outline, 24dp radius, 20dp inner padding |
| Hero card | `luna_card_inverse`: ink fill, 24dp radius, 20dp inner padding, page-coloured text |
| Row | 56dp minimum height, 16dp horizontal padding, 1dp divider inset 16dp |
| Chip | `luna_chip` (outline) or `luna_chip_filled` (ink), 12sp, pill |
| Choice row | `luna_choice_bg`, selected inverts, 24dp radius |
| Field | `luna_field`, 2dp stroke, 24dp radius |
| Primary button | Material 3 filled, full width |
| Secondary button | Material 3 outlined |
| Text link | 15sp, ink, selectable background, at least 48dp tall |
| Section heading | monospace 18sp |
| Card title | monospace 18sp, 20sp for the hero |
| Body | 15sp |
| Helper | 13sp or 14sp |
| Toolbar | `MaterialToolbar`, ink title, page background, `?attr/homeAsUpIndicator` |

Spacing scale: 4, 8, 12, 16, 20, 24, 32. Page padding 24, card padding 20, card gap 16, section gap 32, header-to-card 8.

No `luna_hint` for body text. It is the placeholder colour; helper text is ink at 13sp or 14sp.

## New patterns

Six new shapes, all built from the existing pieces. Do not introduce more than these.

### The display number

A monospace number, 40sp (auto-size 28sp to 40sp), page-coloured on the hero card, with a 15sp label under it.

```text
412
contacts on this phone
```

- It is the phone's contact count, not the backup's count. The backup copy has its own count in the restore card.
- Singular label for one: `contact on this phone`.
- Do not show a display number for zero. A large `0` reads like a broken dashboard. When the phone has no contacts the hero card is text only: "No contacts on this phone." and "Nothing to back up."
- Do not show it when `READ_CONTACTS` is missing; the number is unknown, not zero.
- Auto-size so a four- or five-digit count still fits at 360dp.

This is the app's largest type. It earns it: the page's whole job is that number, and the restore progress borrows the same shape so the task feels like a continuation of the page.

### The status chip

Used only in the Settings section headers.

| State | Style | Text |
| --- | --- | --- |
| Enabled and configured | `luna_chip_filled` | On |
| Configured, auto off | `luna_chip` | Off |
| Not configured | `luna_chip` | Not set up |

The chip is 12sp, vertically centred with the 18sp monospace section title. `This phone` has no chip because it is not a feature.

### The choice card

A whole-card target for a fork in the setup flow.

- `luna_card`, 20dp padding, 16dp between cards.
- Title row: monospace 18sp left, the existing `open_folder_mark` chevron 18sp right.
- Body: 14sp, 6dp below the title.
- Clickable, `clipToOutline` plus a foreground ripple, 48dp minimum target.
- No separate button inside. The card is the button.

### The detail row

A stacked label and value, for facts that do not fit the label-left/value-right row.

```text
Save new contacts to
Google - you@gmail.com                    >
```

- Label 13sp, 4dp gap, value 16sp.
- 16dp vertical padding, divider between rows.
- Used on the restore confirm. The normal label-left/value-right row stays for short values.

### The stat row

The result counts.

```text
New contacts                              375
Details added to existing contacts         34
Left alone                                  3
```

- Label 15sp left, number monospace 24sp right.
- 16dp vertical padding, divider between rows.
- Numbers are right-aligned so the eye can compare them. The label may wrap; the number stays vertically centred.
- Zero is shown, not hidden. A zero is information.

### The notice

A card with a sentence and one text link, for a state the person can fix elsewhere.

```text
Background use is off, so Luna
pauses backups when you leave
this app. Allow background use to
let them continue.
Open Settings
```

- `luna_card`, 20dp padding, body 14sp, text link 15sp.
- The link navigates; the card does not open a second setting surface.

## Screens

### Drawer

```text
Luna
[ Media backup     ]
[ Contacts backup  ]
[ Settings         ]
...
Account
Sign out
```

Contacts backup is the new item; Media backup is the renamed first item; Settings is unchanged. The selected item keeps the existing inversion. No counts, no status dots, no badges: the drawer is a map, not a dashboard.

### Media backup page

The page mirrors Contacts:

- The toolbar title and the drawer item are `Media backup`.
- The hero holds a photo and video count, the live state ("Up to date.", "Copying to Luna...", "Backup is off.", "Last backup failed.", "No photos or videos on this phone.") and one detail line (last backup, "Nothing to back up.", or the error). Running shows the same indeterminate bar as Contacts.
- A missing-permission card owns the only action while Android hides the library.
- The verbs are "back up": `Back up automatically`, `Back up now`. `Back up now` is hidden when the phone has no photos or videos.
- The `Background upload` row leaves the controls card. When background use is off, a notice card appears: "Background use is off, so Luna pauses backups when you leave this app. Allow background use to let them continue." with `Open Settings`. The grant lives in Settings -> This phone, once for both features.
- The controls card holds the auto switch and a saved-destination line, "Saved to <chosen folder>".
- The photo-access card is unchanged, and appears when only some photos and videos are allowed.

Order: hero, permission card if any, photo-access card if any, `Back up now`, setup button when not configured, background notice if any, controls card.

### Contacts backup page

This page changes composition with state. The hero card is always the same shape.

**Hero card, access granted, count above zero**

```text
+--------------------------------------+
| 412                                  |  40sp mono
| contacts on this phone               |  15sp
|                                      |
| Up to date.                          |  18sp mono
| Last backup today, 09:14             |  14sp
+--------------------------------------+
```

The second line is the state, the third is the detail:

| State | State line | Detail |
| --- | --- | --- |
| Configured, idle | Up to date. | Last backup today, 09:14 |
| Configured, running | Copying to Luna... | This can take a minute. |
| Configured, off | Backup is off. | Last backup today, 09:14 |
| Configured, failed | Last backup failed. | the reason and the next step |
| Configured, attention | Backup needs attention. | the reason and the next step |
| Not configured | Not backed up yet. | Keep a copy on Luna. |
| No contacts | No contacts on this phone. | Nothing to back up. |
| Access missing | Contacts can't be backed up yet. | Luna needs access to your contacts. |

Running shows an indeterminate 6dp bar inside the hero card: `luna_page` indicator, `luna_ink` track. The track disappears into the card, so the bar reads as a line growing, not a grey trough.

No display number when access is missing. No display number when the count is zero; the card becomes text.

The access-missing row in the table is the configured page. Before setup, the hero stays "Not backed up yet." and the setup flow asks for access; there is no separate permission card.

**Normal composition, configured and a copy exists**

```text
[ 412 contacts on this phone ]  hero

[        Back up now        ]   filled

Back up automatically    [ o ]  card
------------------------------------
Saved to Contacts - Private

[ Restore                      ]  card
  Pixel 8 - 1 December, 09:14
  412 contacts - 24 MB
  [    Restore contacts    ]      outlined
```

- `Back up now` is the one filled button. When the phone has no contacts, hide it; the restore card carries the action. The auto switch stays, because new contacts may arrive.
- The destination line is information, not a control. It carries the lock icon and `Private`, or `Shared` when the folder is not private.
- The Restore card is secondary: outlined button, below the controls. If the sidecar cannot be read (offline, drive unplugged), it falls back to "Restore contacts" without details; the finder can still be used.

**Not configured, the phone has no contacts**

```text
[ No contacts on this phone. ]  hero
[ Nothing to back up.        ]

[ Restore                      ]  card
  Add contacts from your Luna copy to
  this phone. Contacts already here
  stay, with only missing details
  added; nothing is deleted.
  [ Restore contacts from Luna ]  filled

[ Set up contacts backup ]        outlined
```

Here restore is the main job, so its button is filled and it comes first. Setup is the escape hatch below. This is the only place the Restore card is promoted.

The rule for the unconfigured page:

- Access granted and count is zero: Restore first, filled; setup below, outlined.
- Access missing or count above zero: setup first, filled; restore below, outlined.

The unconfigured page never searches Luna when it opens. It has no destination, so it cannot show copy details without searching, and a search on every visit would make a calm page do networking. The finder searches when the card is tapped; the setup fork searches once because that is a guided moment. A configured destination is different: the page reads the sidecar and shows the device, date, count and size on the card.

If the destination is set and the folder has no copy, the restore card says "No copy in this folder yet." and has no button; the destination is changed in Settings.

**Access missing, configured**

```text
[ Contacts can't be backed up yet. ]  hero
[ Luna needs access to your contacts. ]

+--------------------------------------+
| Luna can't read your contacts.       |  card
| This phone is blocking Luna from     |
| reading them. Tap Allow contacts,    |
| then Allow on this phone's prompt    |
| so Luna can save a copy on your Luna.|
| [       Allow contacts       ]       |  filled
+--------------------------------------+
```

The permission card owns the only action; `Back up now` is hidden, not disabled. A disabled button would say "you could, but I won't"; a missing button with a reason is honest.

**Background notice** appears above the controls card when background use is off.

### Settings

```text
Settings

Media backup                        [On]
+--------------------------------------+
| Wi-Fi only                    [ o ]  |
| Only while charging           [ o ]  |
| Drive                    Kitchen     |
| Folder                   Photos      |
+--------------------------------------+
[ Choose drive and folder ]              outlined

Contacts backup                    [Off]
+--------------------------------------+
| Wi-Fi only                    [ o ]  |
| Only while charging           [ o ]  |
| Drive                    Kitchen     |
| Folder                   Contacts    |
|                    [Private]         |
+--------------------------------------+
[ Choose drive and folder ]              outlined

This phone
+--------------------------------------+
| Background use           Allowed     |
| Notifications            Allowed     |
+--------------------------------------+
```

- The section header is a row: monospace 18sp title, status chip right.
- 32dp between sections, 8dp between a header and its card.
- The Contacts folder row stacks the path and the `Private` chip or the `Shared` chip below it. A long path ellipsizes, never pushes the chip off-screen.
- The `This phone` rows show `Allowed` or `Not allowed` plus an outlined `Allow background use` or `Allow notifications` button when missing. The action is here once, not on both backup pages.
- Sign out stays in the drawer.

The settings page is the only place the two features are compared side by side, which is why the identical section shape matters. A person should be able to change the contacts folder by pattern, without reading.

### First-run setup

**Media step**

```text
Luna                                 28sp mono
Media backup                         20sp mono
Choose where new photos and videos
go.

[ drive choices ]

[            Continue            ]    filled
           Skip media for now         link
Sign out                              link
```

- The app name appears once, on the first step.
- `Skip media for now` is a centred text link 16dp under the primary. It is an escape hatch, not a competing action.
- Sign out is a small start-aligned link at the bottom.

**Media permissions step**

```text
Allow photo access                   20sp mono
Luna needs these to copy your
photos and videos to your Luna.
After you tap the button, this
phone will ask for your permission.

+--------------------------------------+
| Photos and videos        [Required]  |
| Lets Luna read your photos and       |
| videos so it can copy them to your   |
| Luna.                                |
| ------------------------------------ |
| Where each photo was     [Optional]  |
| taken                                |
| Keeps the place each photo was       |
| taken in the copy on Luna.           |
+--------------------------------------+
[     Allow photos and videos     ]    filled
          Skip media for now           link
```

Only media's own permissions. Notifications and background use move to the shared step. When only photo locations are missing, the button reads `Allow photo locations`.

**Contacts fork**

When no copy is found:

```text
Contacts                             20sp mono
Keep a copy of your contacts on
Luna, or add contacts from a Luna
copy to this phone.

+--------------------------------------+
| Back up contacts                 >   |  choice card
| Copy this phone's contacts to a      |
| private folder on Luna.              |
+--------------------------------------+
+--------------------------------------+
| Restore contacts                 >   |
| Add contacts from your Luna copy to  |
| this phone. Contacts already here    |
| stay, with only missing details      |
| added; nothing is deleted.           |
+--------------------------------------+
              Not now                  link
```

When a copy is found, the order flips and the restore card carries the facts:

```text
A copy from Pixel 8 is on Luna.       14sp

+--------------------------------------+
| Restore contacts                 >   |
| Pixel 8 - 1 December, 09:14          |
| 412 contacts - 24 MB                 |
+--------------------------------------+
+--------------------------------------+
| Back up this phone instead       >   |
| Keep a copy of this phone's          |
| contacts on Luna.                    |
+--------------------------------------+
              Not now                  link
```

The found-copy search runs when the contacts step opens. The step shows a single "Looking for a copy on Luna..." line while it runs, then renders the cards in the right order; waiting avoids a visible card shuffle a moment after the screen appears. A short timeout falls back to the backup-first order, and a failed search is not an error on this screen: the restore card simply falls back to the finder.

**Contacts folder picker**

`Back up contacts` opens the folder picker directly. There is no "Where to save" confirmation screen and no default folder filled in: the picker starts at the contacts folder already saved, or at the drive root, and the person picks an existing folder or makes one. The picker offers `New private folder` and a shared `New folder`; choosing a folder that is not private, including one made with `New folder`, shows one confirm dialog: "Anyone with access to this folder can see your contacts." with `Choose another` and `Use this folder`. The warning is about other people's data, so it is a decision, not a notice. Backing out of the picker returns to the Contacts choice (first run) or the page that opened setup.

**This phone step**

```text
This phone                           20sp mono
These phone settings let Luna
finish backups and tell you when
one stops. Both are optional.

+--------------------------------------+
| Notifications    [Allow notifications]|
| Sends a notice when a backup stops   |
| so you can fix it.                   |
| ------------------------------------ |
| Background use  [Allow background use]|
| Lets Luna keep copying when you      |
| leave this app.                      |
+--------------------------------------+
[            Continue            ]     filled
              Not now                  link
```

Rows flip to `Allowed` as each grant lands. The Continue button never waits on an optional grant.

**Back behaviour**

The system back goes to the previous step. On the first step it leaves setup. The form never discards an answer silently; the contacts folder and the media folder stay as chosen when the person steps back.

### Restore activity

A full-screen `RestoreActivity`, launched from the Contacts page, the setup fork, or the empty state. It has one toolbar (`Restore contacts`, back arrow) and four content states: finding, confirm, restoring, result. The toolbar back cancels finding and confirm, asks before stopping a restore, and finishes the result. If the caller already has a copy (the page passes a configured destination), the activity opens on confirm; otherwise it opens on finding.

#### Finding

```text
Restore contacts                     toolbar

+--------------------------------------+
| Looking for a copy on Luna...        |  15sp
| [------------------------------]     |  indeterminate
+--------------------------------------+
```

When copies are found:

```text
Choose a copy                        20sp mono
Luna found these copies.

+--------------------------------------+
| Pixel 8                          >   |  copy card
| 1 December, 09:14                    |
| 412 contacts - 24 MB                 |
| Contacts                             |
+--------------------------------------+
+--------------------------------------+
| Pixel 6                          >   |
| 3 March, 18:02                       |
| 388 contacts - 21 MB                 |
| Contacts                             |
+--------------------------------------+
           Choose a folder             link
```

- The list is shown even when there is one copy. It is the moment the person sees what they are about to bring back; skipping it makes the confirm feel like it came from nowhere.
- The folder path is the third line, because two copies from the same device need a tiebreaker.
- `Choose a folder` is the manual fallback, and the way out when the copy is on a drive that is not plugged in.

When nothing is found:

```text
+--------------------------------------+
| No copy found.                       |  18sp mono
| If your copy is on a drive that      |  14sp
| isn't plugged in, plug it in and     |
| try again.                           |
| [        Choose a folder        ]    |  filled
+--------------------------------------+
```

A failed search uses the same card with the reason and a `Try again` outlined button above `Choose a folder`.

#### Confirm

```text
Restore contacts                     toolbar

Restore 412 contacts?                24sp mono
From Pixel 8, 1 December, 09:14.     15sp

+--------------------------------------+
| Size                                 |
| 24 MB                                |
| ------------------------------------ |
| Save new contacts to                 |
| Google - you@gmail.com           >   |
| ------------------------------------ |
| Already on this phone                |
| Kept, with missing details added     |
| ------------------------------------ |
| Contact photos                       |
| Included                             |
+--------------------------------------+

No contacts or details on this phone
are deleted or overwritten.           13sp

[         Restore contacts         ]  filled
              Cancel                  link
```

- The count is in the question and in the facts; the person never has to remember it.
- The account row is the only tappable row; the chevron says so.
- The permission line replaces the reassurance line only when access is missing: "Luna needs access to this phone's contacts to add new ones and fill in missing details."
- `Cancel` is a text link even though the toolbar back does the same. The explicit exit is kind on a screen with a consequential button.

**Account chooser**

```text
Save new contacts to                 18sp mono
+--------------------------------------+
| This phone only                  >   |  selected inverts
| Keeps contacts on this phone.        |
+--------------------------------------+
| Google                               |
| you@gmail.com                        |
+--------------------------------------+
              Cancel                  link
```

A custom dialog, not a system single-choice list: a radio list with the system styling looks like it belongs to another app. Rows use `luna_choice_bg`; the selected row inverts. The dialog is the same 24dp card on a dimmed page.

#### Restoring

```text
Restore contacts                     toolbar

+--------------------------------------+
| 120                                  |  40sp mono
| of 412 contacts                      |  15sp
| [##################--------]         |  6dp bar
|                                      |
| You can leave this screen.           |  13sp
+--------------------------------------+

[               Stop               ]   outlined
```

- The number is the same display shape as the hero card, so the restore feels like the contacts page continuing.
- The bar is determinate; the count is the truth, the bar is the glance.
- `Stop` is outlined, not filled: stopping is the exception, not the goal. Tapping it opens the confirm dialog: "Stop restoring? Luna has added 120 contacts so far. You can run it again later." with `Stop` and `Keep going`.
- The toolbar back does the same as `Stop` while restoring.
- The screen keeps the display awake; the foreground notification mirrors the same count and opens this screen.

#### Result

```text
Restore contacts                     toolbar

412 contacts restored.               24sp mono

+--------------------------------------+
| New contacts                     375 |
| Details added to existing contacts 34 |
| Left alone                         3 |
+--------------------------------------+

3 left alone                          13sp
Show names                            link

+--------------------------------------+
| Keep backing up contacts     [ o ]   |
| Luna will copy this phone's          |
| contacts to the chosen folder.       |
+--------------------------------------+

[               Done               ]   filled
            Open Contacts               link
```

- The counts are the payload. No checkmark, no "All done!".
- `Show names` expands the left-alone names inline, 15sp, one per line, with the explanation: "These matched more than one person on this phone, or Luna couldn't add their details." Up to 20, then "and N more."
- The keep-backup switch is on by default and applied by `Done`. Same outcome as a separate offer, one less screen. If the folder is read-only, the card is absent and `Done` just finishes.
- `Open Contacts` is a text link to the system Contacts app; it is hidden when there is no handler.

**Partial result**

```text
Restored 300 of 412.                 24sp mono
Luna lost the connection.
Run it again; the rest will be added. 15sp

[ counts so far ]                     stat card

[             Try again            ]  filled
                Done                  link
```

The keep-backup card is absent after a partial restore; a backup at that moment would capture a half-restored phone. The next full restore offers it again.

**Failure before writing**

```text
Luna couldn't restore your contacts. 20sp mono
This copy is still being written.
Try again in a minute.               15sp

[             Try again            ]  filled
              Cancel                  link
```

No counts, because nothing was written. The copy names the action and the next step.

### Folder picker

No visual change. The toolbar title is `Choose the folder with your contacts copy` when it is opened for restore, and the existing private-folder lock stays. The picker is the fallback, not the main path.

## Motion

| Change | Motion |
| --- | --- |
| Drawer page switch | Existing instant swap; leave it |
| Setup step forward/back | 150ms crossfade |
| Restore state change | 150ms crossfade, no slide |
| Progress count and bar | Value updates in place; the bar animates to the new value |
| Left-alone names | 150ms height expansion |
| Status card text change | In place, no fade; a flashing hero card is noise |

The web motion rules do not apply to the native app. The native rule is simpler: if the change is a state the person caused, a short crossfade explains it; if the change is data updating, it updates in place.

## Touch

The app currently has no haptics. This feature is the moment to add a small, shared vocabulary, and to apply it to the existing primary controls in the same pass so it is not a contacts-only quirk.

| Moment | Feedback |
| --- | --- |
| Choosing a copy, account, drive or folder | `CLOCK_TICK` |
| Toggling a switch, opening names | `VIRTUAL_KEY` |
| Starting a backup or restore | `VIRTUAL_KEY` |
| Restore finished | `CONFIRM` (API 30+), `LONG_PRESS` below |
| Restore failed, stop dialog opened | `REJECT` (API 30+), `LONG_PRESS` below |

Implement one helper that checks the system haptic setting and the API level. No permission. Never buzz on scroll, hover or typing.

## Accessibility

- The hero card's state line is `accessibilityLiveRegion="polite"`. The count is not; it changes on resume, not while the person is reading.
- The restore progress count is a polite live region; the bar has a content description from the same count.
- Meaningful headings get `accessibilityHeading="true"`: page section titles, card titles, the restore question.
- The display number and its label read as "412, contacts on this phone". No custom content description is needed, but do not put the number in a container that overrides its text.
- Tappable cards are one focus target with a description that includes the action: "Restore from Pixel 8, 1 December, 412 contacts".
- The chevron and the lock icon are decorative when the adjacent text says the same thing (`importantForAccessibility="no"`).
- Status is never colour-only. It never is in this app, but the rule is worth stating because it is the usual regression.
- Minimum target 48dp. Text links get 48dp of height even when they look like a line of text.
- Test at font scale 2.0: the count auto-sizes, stat labels wrap, choice cards grow, toolbar titles ellipsize.

## Implementation notes

- `fragment_contacts.xml`, `view_contacts_status.xml`, `view_detail_row.xml`, `view_stat_row.xml`, `item_copy_row.xml`, `view_choice_card.xml`, `view_notice.xml`, `activity_restore.xml`, `dialog_account_choice.xml`.
- The restore activity uses a `FrameLayout` with one child per state and `TransitionManager` for the crossfade. Do not stack all states in a `ScrollView` and toggle visibility; the scroll position belongs to each state.
- The count uses `autoSizeTextType="uniform"`, 28sp to 40sp, `maxLines="1"`.
- The hero progress bar is a `LinearProgressIndicator` with `trackThickness="6dp"`, `indicatorColor="@color/luna_page"`, `trackColor="@color/luna_ink"`.
- The status chips reuse `luna_chip` / `luna_chip_filled`; no new drawables.
- The choice card uses `android:clipToOutline="true"` and `?attr/selectableItemBackground` as a foreground ripple.
- The account dialog is a custom `Dialog` with `luna_card`; the window background is transparent.
- The restore activity keeps the screen on while writing, and clears the keep-screen-on flag in `onStop`.
- The notification uses the existing channel and its own ids; it must not collide with media backup progress.

## QA matrix

| Surface | Light | Dark | 320dp | 360dp | 411dp | Font 2.0 | TalkBack |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Contacts page, configured + copy | yes | yes | yes | yes | yes | yes | yes |
| Contacts page, configured, no copy | yes | yes | yes | yes | yes | yes | yes |
| Contacts page, not configured, zero contacts | yes | yes | yes | yes | yes | yes | yes |
| Contacts page, not configured, contacts present | yes | yes | yes | yes | yes | yes | yes |
| Contacts page, access missing | yes | yes | yes | yes | yes | yes | yes |
| Settings, two sections + phone | yes | yes | yes | yes | yes | yes | yes |
| Setup fork, copy found / not found | yes | yes | yes | yes | yes | yes | yes |
| Restore finder, list / none / error | yes | yes | yes | yes | yes | yes | yes |
| Restore confirm, account dialog | yes | yes | yes | yes | yes | yes | yes |
| Restore progress, stop dialog | yes | yes | yes | yes | yes | yes | yes |
| Restore result, partial, failure | yes | yes | yes | yes | yes | yes | yes |

Check contrast for: ink on page, page on ink, a 12sp chip on both surfaces, a 13sp helper on both surfaces, and the progress bar on the hero card. The app's tokens should pass; the point is to catch a new surface that quietly used `luna_hint`.

## New strings

| String | Text |
| --- | --- |
| `nav_media_backup` | Media backup |
| `nav_contacts_backup` | Contacts backup |
| `settings_media` | Media backup |
| `settings_contacts` | Contacts backup |
| `this_phone` | This phone |
| `contacts_count_label` | contacts on this phone |
| `contacts_count_label_one` | contact on this phone |
| `contacts_state_idle` | Up to date. |
| `contacts_state_running` | Copying to Luna... |
| `contacts_state_off` | Backup is off. |
| `contacts_state_failed` | Last backup failed. |
| `contacts_state_attention` | Backup needs attention. |
| `contacts_state_not_set_up` | Not backed up yet. |
| `contacts_state_detail_not_set_up` | Keep a copy on Luna. |
| `contacts_state_none` | No contacts on this phone. |
| `contacts_state_detail_none` | Nothing to back up. |
| `contacts_state_denied` | Contacts can't be backed up yet. |
| `contacts_state_detail_denied` | Luna needs access to your contacts. |
| `contacts_running_detail` | This can take a minute. |
| `contacts_restore_heading` | Restore |
| `contacts_restore_no_copy` | No copy in this folder yet. |
| `contacts_restore_from_luna` | Restore contacts from Luna |
| `contacts_setup` | Set up contacts backup |
| `contacts_restore` | Restore contacts |
| `contacts_saved_to` | Saved to %1$s - %2$s |
| `contacts_shared` | Shared |
| `contacts_permission_title` | Luna can't read your contacts. |
| `contacts_permission_body` | This phone is blocking Luna from reading them. Tap Allow contacts, then Allow on this phone's prompt so Luna can save a copy on your Luna. |
| `contacts_permission_allow` | Allow contacts |
| `settings_status_on` | On |
| `settings_status_off` | Off |
| `settings_status_unset` | Not set up |
| `setup_contacts_body` | Keep a copy of your contacts on Luna, or add contacts from a Luna copy to this phone. |
| `setup_contacts_found` | A copy from %1$s is on Luna. |
| `setup_backup_contacts` | Back up contacts |
| `setup_backup_contacts_body` | Copy this phone's contacts to a private folder on Luna. |
| `setup_restore_contacts` | Restore contacts |
| `setup_restore_contacts_body` | Add contacts from your Luna copy to this phone. Contacts already here stay, with only missing details added; nothing is deleted. |
| `setup_skip_media` | Skip media for now |
| `setup_not_now` | Not now |
| `setup_backup_this_phone` | Back up this phone instead |
| `setup_backup_this_phone_body` | Keep a copy of this phone's contacts on Luna. |
| `setup_this_phone_body` | These phone settings let Luna finish backups and tell you when one stops. Both are optional. |
| `setup_shared_folder_warning` | Anyone with access to this folder can see your contacts. |
| `setup_choose_another` | Choose another |
| `notice_background_off` | Background use is off, so Luna pauses backups when you leave this app. Allow background use to let them continue. |
| `notice_open_settings` | Open Settings |
| `restore_choose_copy` | Choose a copy |
| `restore_found_copies` | Luna found these copies. |
| `restore_finding` | Looking for a copy on Luna... |
| `restore_found_none` | No copy found. |
| `restore_found_none_body` | If your copy is on a drive that isn't plugged in, plug it in and try again. |
| `restore_copy_writing` | This copy is still being written. Try again in a minute. |
| `restore_copy_damaged` | This copy looks damaged. Try again, or make a new backup. |
| `restore_choose_folder` | Choose a folder |
| `restore_confirm_title` | Restore %1$d contacts? |
| `restore_from_device` | From %1$s, %2$s. |
| `restore_size_label` | Size |
| `restore_account_label` | Save new contacts to |
| `restore_already_label` | Already on this phone |
| `restore_already_value` | Kept, with missing details added |
| `restore_photos_label` | Contact photos |
| `restore_photos_value` | Included |
| `restore_note` | No contacts or details on this phone are deleted or overwritten. |
| `restore_permission_note` | Luna needs access to this phone's contacts to add new ones and fill in missing details. |
| `restore_progress_count` | %1$d of %2$d contacts |
| `restore_progress_notification` | Restoring contacts... %1$d of %2$d |
| `restore_leave_screen` | You can leave this screen. |
| `restore_stop` | Stop |
| `restore_stop_title` | Stop restoring? |
| `restore_stop_body` | Luna has added %1$d contacts so far. You can run it again later. |
| `restore_stop_keep` | Keep going |
| `restore_result_title` | %1$d contacts restored. |
| `restore_added` | New contacts |
| `restore_merged` | Details added to existing contacts |
| `restore_left` | Left alone |
| `restore_show_names` | Show names |
| `restore_hide_names` | Hide names |
| `restore_left_help` | These matched more than one person on this phone, or Luna couldn't add their details. |
| `restore_and_more` | and %1$d more |
| `restore_keep` | Keep backing up contacts |
| `restore_keep_body` | Luna will copy this phone's contacts to %1$s. |
| `restore_open_contacts` | Open Contacts |
| `done` | Done |
| `restore_partial_title` | Restored %1$d of %2$d. |
| `restore_partial_body` | Luna lost the connection. Run it again; the rest will be added. |
| `restore_failed_title` | Luna couldn't restore your contacts. |
| `restore_try_again` | Try again |
| `account_dialog_title` | Save new contacts to |
| `account_this_phone` | This phone only |
| `account_this_phone_body` | Keeps contacts on this phone. |

The app's existing `cancel` and `use_this_folder` strings are reused; they are not repeated here. The rename touches existing keys rather than adding new ones: `backup_automatically` becomes "Back up automatically" and `backup_now` becomes "Back up now"; the last-backup line uses `media_last_backup_fmt` / `contacts_last_backup_fmt`, with a "No backup yet." fallback. The count label uses two explicit strings (`contacts_count_label` and `contacts_count_label_one`) rather than a plural, because the number is rendered separately at a different size. Counts use `<plurals>` for `restore_confirm_title`, `restore_progress_count`, `restore_stop_body`, `restore_result_title` and `restore_partial_title`; the table shows the plural form.

## What this plan does not do

- No new colors, fonts, icons or illustrations.
- No bottom sheets. The app's modal vocabulary is cards, dialogs and full-screen activities; the restore confirm is a screen because the task has multiple states.
- No nested cards. The photo-access card's button is inside a card, but a card never contains another card.
- No icon-only buttons beyond the toolbar back and the drawer menu.
- No status dots or badges in the drawer.
- No count-up animation, no confetti, no success illustration.
- No second settings surface. The page shows the destination; Settings owns the choice.
- No new media screen: the media page keeps its structure and gains the shared count/state hero, the permission card, the saved-destination line and the background notice.

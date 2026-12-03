# Luna contacts backup

This is the implementation contract for contacts backup in Luna Mobile: a contacts snapshot written to a private folder on a Luna drive, and a restore flow that merges that snapshot back into the phone.

It is a second, independent pipeline beside media backup. Media keeps its current shape and stays one-way: the app never restores photos or videos. Text messages are out of scope (see [Non-goals](#non-goals)).

No daemon work is required. The feature uses existing endpoints only: private folder creation, chunked uploads with overwrite, file content download, and cross-drive search.

## Decisions

- **Contacts is its own feature.** Its own tab, folder, drive, auto toggle, Wi-Fi and charging switches, status, permission and worker. It can be set up, used and turned off without touching media backup, and the reverse is true.
- **Snapshot, not sync.** One `contacts.vcf` in the chosen folder, replaced when the phone changes. There is no CardDAV server, no two-way merge with the phone, and no conflict handling.
- **Contact photos are included** in the snapshot and restored. The vCard uses the provider's own export, so photos ride along without a separate format.
- **Restore merges duplicates.** People already on the phone are matched by phone number or email and receive only the values they are missing. Nothing is overwritten or deleted.
- **The folder is private by default.** Contacts contain other people's names, numbers, addresses and birthdays. The default folder is created private; choosing a shared folder warns once and is allowed (a household address book is a legitimate choice).
- **One snapshot per folder.** A second phone using the same folder replaces the first phone's copy. The sidecar records the device so the restore sheet can say whose copy it is. Per-device subfolders are future work.
- **No history in v1.** The snapshot reflects the phone now. A contact deleted on the phone disappears from the next snapshot. History is future work, and would exclude photos to stay small.
- **Media has no restore.** The app restores contacts only.
- **The copy is found automatically.** Restore searches Luna for `contacts.vcf`, reads the sidecar beside it, and offers the copies it finds. The folder picker is the fallback, and also accepts a vCard copied into Luna by hand.
- **Either feature can be skipped at setup.** The wizard completes with one, both, or neither configured. Each tab owns its own setup state.

## Non-goals

- **Text messages and call history.** RCS conversations live outside the SMS/MMS provider, so an SMS archive would silently miss most modern conversations. A Matrix client is a different product. Neither belongs in this feature.
- **Restoring photos and videos.** Media backup stays a one-way copy.
- **CardDAV.** Luna is not becoming the address book server in this version.
- **Contact groups.** vCard `CATEGORIES` is preserved in the file but not recreated as groups on restore.
- **Work-profile contacts.** A normal app cannot read another profile's contacts; the page says so where it matters.

## Navigation and pages

The drawer becomes three pages:

```text
Media backup
Contacts backup
Settings
```

`Media backup` is today's Backup page with the copy renamed. `Contacts backup` uses the same skeleton and adds a Restore card. `Settings` holds both option sections and the shared phone permissions.

The rename is a copy sweep, not just a tab label: `Upload automatically` becomes `Back up automatically`, `Upload now` becomes `Back up now`, `Last upload` becomes `Last backup`, and the paused and error strings say "backup".

### Media backup page

Unchanged in shape: status, `Back up automatically`, `Back up now`, last backup, photo-access card. No Restore card.

### Contacts backup page

| State | Heading | Detail |
| --- | --- | --- |
| Not set up | "Contacts are not backed up yet." | `Set up contacts backup` |
| On, idle | "Contacts are up to date." | "Last backup: today, 09:14" |
| Running | "Copying contacts to Luna..." | progress |
| Off | "Contacts backup is off." | auto toggle |
| No contacts | "No contacts on this phone." | Restore card promoted |
| Denied | "Luna can't see your contacts." | `Allow access` |
| Error | "Luna couldn't copy your contacts." | the reason and the next step |

Below the status: `Back up automatically`, `Back up now`, the permission card when needed, and a read-only destination line: "Saved to Phone/Contacts - Private". The line is information; changing the folder happens in Settings.

Then the Restore card:

```text
Restore
From Pixel 8 - 1 December, 09:14 - 412 contacts - 24 MB
[ Restore contacts ]
```

When the destination is set and the folder has no copy: "No copy in this folder yet." When there is no destination at all: `Restore contacts from Luna`, and the flow works without setting up backup first.

### Settings

```text
Settings

Media backup
  Wi-Fi only                  [switch]
  Only while charging         [switch]
  Drive                       Kitchen
  Folder                      Photos
  [ Choose drive and folder ]

Contacts backup
  Wi-Fi only                  [switch]
  Only while charging         [switch]
  Drive                       Kitchen
  Folder                      Phone/Contacts   [Private]
  [ Choose drive and folder ]

This phone
  Background use              Allowed / [Allow]
  Notifications               Allowed / [Allow]
```

The rule that keeps the two sections from feeling like two apps: **Settings answers where and how, the feature page answers whether and now.** The auto toggle and `Back up now` are never duplicated in Settings. Both sections use the same rows in the same order.

`This phone` owns the shared grants. Each backup page shows a quiet line when background use is off ("Background use is off, so backups stop when Luna is closed") that opens Settings. Sign out stays in the drawer.

## First-time setup

Sign-in is unchanged: paste an access token, or scan the QR code from Luna. The wizard after it becomes three optional steps.

### 1. Media backup

```text
Media backup
Choose where new photos and videos go.

[drive list]
[Continue]
Skip media for now
```

Then the folder picker, then a permissions screen reduced to what media needs:

```text
Allow on this phone
Photos and videos    Required
Photo locations      Optional
[Allow access]
```

Skipping saves no drive, folder or photo permission. The Media backup page later shows its setup state.

### 2. Contacts

```text
Contacts
Keep a copy of your address book on Luna, or put back a copy you already have.

[Back up contacts]
[Restore contacts]
Not now
```

**Back up contacts** shows a folder screen with the default already filled in:

```text
Where to save
Phone/Contacts on Kitchen    Private
[Change]

Luna creates this folder for you. Only you can see it.
[Continue]
```

The default drive is the one chosen for media; if media was skipped, the first usable drive. The folder is created with `mkdir` and `private: true`. Then one `READ_CONTACTS` prompt, then the step is done.

**Restore contacts** runs the flow in [Restore flow](#restore-flow).

### 3. This phone

Shown when at least one feature is on:

```text
Notifications     Tells you when a backup stops.        [Allow]
Background use    Lets backups run when Luna is closed.  [Allow]
[Continue]
```

These moved out of the media permission screen because they apply to both workers, and they match the `This phone` section in Settings.

### 4. Done

The wizard tests each configured folder, saves, schedules only the features that are on, and opens the shell on the page that was just configured. If both features were skipped, the wizard still finishes and the shell opens with both pages in their setup state.

This changes what setup means: `setupComplete` becomes "the wizard ran". Each feature has its own `configured` and `enabled` state, and the shell no longer refuses to open because one of them is missing. An existing install with the old `setup_complete` flag is treated as having run the wizard.

`SetupActivity` gains modes so the pages reuse the same screens and copy:

| Mode | Steps | Launched from |
| --- | --- | --- |
| `FIRST_RUN` | media, contacts, this phone | After sign-in |
| `MEDIA_ONLY` | media | Media backup page |
| `CONTACTS_BACKUP` | contacts backup | Contacts backup page |
| `CONTACTS_RESTORE` | contacts restore | Restore card |

## Restore flow

### Finding the copy

On a new phone the person usually does not know which folder holds the old copy, so the app looks first:

1. `GET /api/v1/search?q=contacts.vcf&kind=file&quick=1&limit=20`.
2. Keep hits whose `name` is exactly `contacts.vcf`, case-insensitive.
3. For each, fetch `contacts.json` from the same `parent` with `GET /api/v1/drives/{drive_id}/files/content?path=...`.
4. Show the copies that have a valid sidecar, newest first.

```text
Looking for a copy on Luna...

[Pixel 8 - 1 December, 09:14 - 412 contacts - 24 MB]
[Pixel 6 - 3 March, 18:02 - 388 contacts - 21 MB]
```

If none turn up: "No copy found. If your copy is on a drive that isn't plugged in, plug it in and try again." plus `Choose a folder`.

The manual picker uses `FolderPickerActivity` with `pickDrive = true` and a title extra ("Choose the folder with your contacts copy"). It accepts a bare `contacts.vcf` without a sidecar: the sheet then shows the file's modified date and no count, and restore runs without a checksum.

Search is access-checked and private-aware, so the finder only sees copies the signed-in person can read. If the search index is still warming up, or the Luna is too old for the route, the picker is the fallback.

### Confirming

```text
Restore 412 contacts?

Copy from             Pixel 8 - 1 December, 09:14
Size                  24 MB
Save new contacts to  Google - you@gmail.com   >
Already on this phone Kept, and merged, not duplicated
Contact photos        Included
```

One line underneath: "Nothing on this phone is changed or removed." Buttons: `Restore` and `Cancel`.

`Save new contacts to` opens a chooser with `This phone only` and every account that already holds contacts on this phone, with the account holding the most contacts preselected. When the phone has no contacts, `This phone only` is preselected. The backup never carries account information; it lands wherever the person chooses here.

### Permissions

Restore needs `READ_CONTACTS` to build the duplicate index and `WRITE_CONTACTS` to write. If either is missing, the prompts come after `Restore`, with our line first: "Luna needs to see and change contacts on this phone to restore them." Declining writes nothing.

### Progress

"Restoring contacts... 120 of 412" with a bar, run as a short foreground job with its own notification so leaving the page does not kill it. `Stop` is allowed between batches. Each batch is complete on its own, so a stopped or failed run is safe to repeat.

A process-wide `restoring` flag (mirrored in prefs for a crash) makes the contacts backup worker skip while a restore runs. The next backup after a restore captures the merged state.

### Result

```text
412 contacts restored.
  375 added
   34 merged into contacts already here
    3 left alone
```

`Left alone` expands to the names (up to 20, then "and N more") with: "These matched more than one person on this phone, or the phone wouldn't let Luna change them."

A partial run says what landed: "Luna added 300 contacts, then lost the connection. Run it again; the rest will be added." Re-running is idempotent.

### After a restore

If the copy came from a folder Luna can write to, the last screen offers:

```text
Keep backing up contacts?
Luna will copy this phone's contacts to Phone/Contacts.
[Back up contacts]  [Not now]
```

On by default, one tap to accept. If the folder is read-only, the offer is skipped.

## Data on the drive

```text
<folder>/
  contacts.vcf
  contacts.json
```

`contacts.vcf` is the provider's multi-vCard export: vCard 3.0, UTF-8, photos embedded. `contacts.json` is the sidecar:

```json
{
  "schema": 1,
  "app": "luna-android/0.0.3",
  "device": "Pixel 8",
  "exported_at": "2026-12-01T09:14:00Z",
  "contacts": 412,
  "bytes": 25165824,
  "sha256": "…",
  "photos": true
}
```

`bytes` and `sha256` describe the vCard. `contacts` is the number of vCard entries. `device` is `Build.MODEL`. `photos` records whether the export included them, so a future photo-less history can be told apart.

Both files are uploaded with `overwrite=1`: the vCard first, then the sidecar. Each upload installs atomically, so a failed vCard upload leaves the previous pair untouched. The only inconsistent window is between the two completes, when a new vCard sits beside the old sidecar; a restore that hits it fails the checksum and says "This copy is still being written. Try again in a minute."

### Export

- Query `Contacts.CONTENT_URI` for `LOOKUP_KEY`, ordered by `_ID`.
- Batch the keys (about 200 per request), join with `:`, and `Uri.encode` the joined string.
- Open `Uri.withAppendedPath(Contacts.CONTENT_MULTI_VCARD_URI, encoded)` and copy the stream to a cache file, hashing as it goes.
- Delete the cache file in `finally`.
- The provider's exporter handles names, phones, emails, addresses, org, title, notes, websites, IMs, birthdays, nicknames, groups and photos. No hand-written vCard writer.

### Change detection

Photos make the export tens of megabytes, so the six-hourly run does not build it every time:

1. Query `_ID`, `LOOKUP_KEY`, `CONTACT_LAST_UPDATED_TIMESTAMP` ordered by `_ID`; hash the rows into a fingerprint.
2. If the fingerprint matches the last run and the last full export is under 24 hours old, skip the export.
3. If the column is missing or any value is 0, skip the fingerprint optimization and export every run.
4. Otherwise export, then hash the bytes. Upload only when the byte hash differs from the last successful upload. The daily export is the backstop for providers that do not maintain the timestamp for sync changes.

### Scheduling

- `luna-contacts-backup`, unique periodic work every 6 hours, constraints built from `contacts.*` preferences. Defaults: Wi-Fi only on, charging off (contacts change rarely, and the file is small compared with a photo library).
- `runSoon(type)` for `Back up now`, which ignores the constraints.
- The upload promotes itself to a foreground data-sync job, like the photo worker, because a photo-heavy address book can be tens of megabytes.
- Its notification uses its own ids; the media worker's progress notification is never reused.

## Restore internals

### Download and verify

`GET /api/v1/drives/{drive_id}/files/content?path=<parent>/contacts.vcf`, streamed to cache. When the sidecar has a `sha256`, verify before writing anything; a mismatch aborts with "This copy looks damaged. Try again, or make a new backup." Delete the cache file afterwards.

### Parse

`ez-vcard` (FreeBSD licence) reads the stream one card at a time, so a large address book never sits in memory whole. It handles folding, quoted-printable, base64, charset and the vCard 3.0 output the Android provider produces, and the 2.1 files older phones export. Add it to `app/build.gradle.kts` and `gradle/verification-metadata.xml`.

For each card: name parts, phones with types and labels, emails, addresses, organization and title, notes, websites, IMs, birthday, nickname, photo bytes. A photo that fails to decode is skipped; the rest of the card still restores.

### Build the phone index

Three bulk queries, no per-contact lookups:

- `Contacts`: `_ID`, `PHOTO_ID`.
- `Data` where the mimetype is Phone or Email: `CONTACT_ID`, `RAW_CONTACT_ID`, `MIMETYPE`, `DATA1`, `DATA4` (the provider's normalised phone).
- `RawContacts`: `_ID`, `CONTACT_ID`, `ACCOUNT_TYPE`, `ACCOUNT_NAME`, for the write target and the account list.

Build `phone -> [contact_id]`, `email -> [contact_id]`, `contact_id -> raw_contact_ids`, and `contact_id -> has_photo`.

Normalisation:

- Phone: `PhoneNumberUtils.formatNumberToE164(number, countryIso)` when the country is known, otherwise digits only. Numbers shorter than 7 digits match only exactly.
- Email: trim and lowercase.

### Match and merge

| Existing matches | Action |
| --- | --- |
| 0 | Add a new contact in the chosen account |
| 1 | Merge missing values into it |
| More than 1 | Leave it alone and report it |

Merge rules:

- Add only phones, emails, addresses, websites and IM handles the contact does not already have, compared after normalisation.
- Add a photo only when the contact has none. Never replace an existing photo.
- Never change a name, an existing value, a note or a birthday on an existing contact. Single-valued fields are restored in full only on new contacts.
- Never delete anything.
- After adding a contact, add its keys to the in-memory index, so duplicates inside the same file collapse too. Do the same for any new phone or email added by a merge.
- A contact with no phone and no email can never match; it is added.

Matching by phone or email alone is deliberate. It handles nicknames ("Mom" and the same number under a real name) at the cost of the rare shared landline, where one card can end up holding two people's details. Because nothing is overwritten, that is a cleanup, not a loss. A name alone is never a match.

### Write

- Insert new contacts with `RawContacts` (`ACCOUNT_TYPE`, `ACCOUNT_NAME`) and a back-reference for the `Data` rows in the same `applyBatch`.
- For a merge, insert `Data` rows into one of the matched contact's raw contacts. Try each until one accepts; an account that refuses the write is skipped and counted.
- `This phone only` uses the local account from `RawContacts.getLocalAccountType` where available (API 34+), otherwise inserts with no account.
- Batch about 50 contacts per `applyBatch`, so progress moves and a stop leaves a consistent state.
- Photos are `Photo.CONTENT_ITEM_TYPE` rows with the decoded bytes.

### Result and idempotency

Count added, merged and left alone. A second run over the same copy finds every added contact and merges (adding nothing), so re-running is safe after a stop, a failure or a mistaken tap.

## Permissions and privacy

- Backup: `READ_CONTACTS`.
- Restore: `READ_CONTACTS` and `WRITE_CONTACTS`.
- The manifest declares both; the runtime prompts ask only for what the current action needs.

The snapshot lives in a private folder:

- Private items are stored under `.luna-<drive-uuid>-<id>` names and shown under their real names only to the owner and the people they share them with. Admins cannot see another person's private items, and zips and shared drive backups skip them.
- A private folder can still be a cloud backup source on its own, sealed to the owner's keys. A shared drive backup skips private items by design.
- The content index treats `.vcf` and `.json` as text up to the 32 MiB text cap, and resolves private paths; search checks the caller's access before returning a hit. Contact names and numbers can therefore be found in Luna search by their owner only. An address book with photos that exceeds the cap is simply not content-indexed; the file itself is unaffected.
- The sidecar contains no contact data, only the device name, counts and hashes.
- The app never logs contact names, numbers or addresses. Cache files are deleted after export and restore.

## Edge cases

| Case | Behavior |
| --- | --- |
| No contacts on the phone | No upload; the page says so and promotes restore |
| Permission denied | Card with `Allow access`; the worker reports the same reason |
| Drive unplugged or locked | Name the drive and the step that fixes it |
| Folder deleted or moved | "Luna can't find the contacts folder. Check Settings." |
| Several copies | Finder lists them with device, date, count and size |
| Two phones, same folder | Last writer wins; the sidecar names the device |
| Shared folder chosen | Warn once; default is private |
| Work-profile contacts | Not visible; documented in the page's help |
| Read-only account | Merge writes to that contact are skipped and reported |
| Large address book | Streamed export and parse, batched writes, progress |
| Interrupted restore | Batches are complete; re-run resumes |
| Corrupt photo | Photo skipped; the contact lands |
| Contact with only a name | Added; never merged |
| Same name, different number | Added; a name alone is never a match |
| Shared landline | May merge into one card; no data is lost |
| Permission revoked mid-run | Stop and report; nothing half-written within a batch |
| Restore during a backup | Backup worker skips while the restore flag is set |

## Implementation plan

### Phase 1: plumbing (2-3 days)

- `BackupPrefs`: namespaced `media.*` and `contacts.*` keys, one-time migration from the flat keys, a `BackupTarget` type, `configured`/`enabled` per feature.
- `BackupProgress`: per-type snapshots so one feature never overwrites the other's status.
- `WorkScheduler`: two unique periodic works, `runSoon(type)`, per-type constraints.
- `ShellActivity`: third page, titles, `wizardDone` gate.
- `strings.xml`, `activity_shell.xml`.

### Phase 2: contacts backup (3-4 days)

- New `ContactsBackupWorker`, `ContactsVCard`, `ContactsSidecar`.
- `LunaApi`: `overwrite` on complete, search, content download.
- `BackupConfig`: contacts permission helpers, target test.
- `ContactsFragment` and layout.

### Phase 3: setup and settings (2-3 days)

- `SetupActivity` modes, media skip, contacts step, shared `This phone` step, per-target test.
- `SettingsFragment`: two sections, `pendingTarget` for the folder picker, shared phone rows.
- `FolderPickerActivity`: optional title extra, private badge on the result.

### Phase 4: restore (5-7 days)

- New `ContactsFinder`, `ContactsRestore` (planner and writer), `ContactsRestoreJob`.
- Restore sheet, progress, result, keep-backup offer.
- `AndroidManifest.xml`: `READ_CONTACTS`, `WRITE_CONTACTS`.
- `app/build.gradle.kts` and `gradle/verification-metadata.xml`: ez-vcard.

### Phase 5: polish and tests (3-4 days)

- Copy sweep, empty and error states, large-address-book pass.
- Unit and emulator tests below.

Roughly three weeks of focused work. The merge and write path is more than half of it; backup alone is the easy week.

## Testing

Unit (host JVM, `./gradlew testDebugUnitTest`):

- Phone and email normalisation, including short numbers, country codes and formatting differences.
- The matcher truth table: zero, one and several matches; name-only; shared landline; duplicates inside one file.
- The merge planner: which fields are added, which are skipped, photos only when missing.
- Sidecar parse and serialise, including a missing or wrong schema.
- vCard fixtures: Android 3.0 export with photos, a folded line, quoted-printable, a card with no name, multiple numbers, a vCard 2.1 file.

Emulator (`make mobile-dev`):

- Create contacts, run the backup, verify the uploaded vCard and sidecar.
- Delete a contact, restore, verify it is added back.
- Restore onto a phone that already has the same contacts; verify merges and no duplicates.
- Restore with two matching cards; verify the "left alone" count.
- Deny `READ_CONTACTS` and `WRITE_CONTACTS`; verify the messages and that nothing is written.
- Stop a restore mid-run; verify the re-run completes without duplicates.
- Choose each account option, including `This phone only`.

Manual:

- 1,000 contacts with photos; check size, upload and restore time.
- Two accounts on one phone.
- Drive unplugged and folder deleted.
- A shared folder, and the warning.
- A work profile on the same phone.

CI: `./ci check -r` after edits. A full `./ci run -p luna` only when authorized.

## Copy

| String | Text |
| --- | --- |
| `nav_media_backup` | Media backup |
| `nav_contacts_backup` | Contacts backup |
| `contacts_not_set_up` | Contacts are not backed up yet. |
| `contacts_idle` | Contacts are up to date. |
| `contacts_running` | Copying contacts to Luna... |
| `contacts_paused` | Contacts backup is off. |
| `contacts_none` | No contacts on this phone. |
| `contacts_setup` | Set up contacts backup |
| `contacts_restore` | Restore contacts |
| `contacts_restore_none` | No copy on Luna yet. Back up first. |
| `restore_title` | Restore %1$d contacts? |
| `restore_from` | Copy from |
| `restore_size` | Size |
| `restore_account` | Save new contacts to |
| `restore_already` | Already on this phone |
| `restore_already_value` | Kept, and merged, not duplicated |
| `restore_photos` | Contact photos |
| `restore_note` | Nothing on this phone is changed or removed. |
| `restore_progress` | Restoring contacts... %1$d of %2$d |
| `restore_done` | %1$d contacts restored. |
| `restore_added` | Added |
| `restore_merged` | Merged into contacts already here |
| `restore_left` | Left alone |
| `restore_left_help` | These matched more than one person on this phone, or the phone wouldn't let Luna change them. |
| `restore_retry` | Run it again; the rest will be added. |
| `restore_keep` | Keep backing up contacts? |
| `restore_keep_body` | Luna will copy this phone's contacts to %1$s. |
| `finder_searching` | Looking for a copy on Luna... |
| `finder_none` | No copy found. If your copy is on a drive that isn't plugged in, plug it in and try again. |
| `finder_choose` | Choose a folder |
| `setup_contacts_body` | Keep a copy of your address book on Luna, or put back a copy you already have. |
| `setup_backup_contacts` | Back up contacts |
| `setup_restore_contacts` | Restore contacts |
| `setup_not_now` | Not now |
| `setup_skip_media` | Skip media for now |
| `settings_media` | Media backup |
| `settings_contacts` | Contacts backup |
| `this_phone` | This phone |

Counts use `<plurals>` for `restore_title` and `restore_done`; the table shows the plural form.

## Future work

- **History.** Three monthly copies, exported with `no_photo=1`, so "bring back the person I deleted in March" is possible without storing tens of megabytes per month. Needs a copy picker in the restore sheet.
- **CardDAV.** If contacts should follow people between phones rather than be restored, Luna becomes the address book server. The vCard file remains the import and export path, so this work is not throwaway.
- **Calendar.** `.ics` has the same shape with less work.
- **Per-device folders.** `Phone/<device>/` plus a device picker on restore, for households with more than one phone.
- **Selective restore.** A Contacts view in Luna web, with "put this one person back on the phone" for accidental deletions.
- **Groups.** Recreate vCard `CATEGORIES` as contact groups on restore.

## Open

- The default account is the one holding the most contacts, or `This phone only` when the phone has none. Revisit if restoring onto a Google-signed-in phone turns out to surprise people.
- `CONTACT_LAST_UPDATED_TIMESTAMP` is the cheap fingerprint; the daily full export is the backstop. If it proves unreliable across OEMs, drop the fingerprint and accept the daily export as the normal cost.

# Email backup: as built

A `.lunamailbak` is one email account's backup: a single SQLite file in Files,
fetched over IMAP, opened in the fullscreen editor frame, and readable through
seven views plus a setup wizard. It is ordinary file content, so normal file
permissions decide who may look and who may change it, and it takes part in
global search, Photos and OCR like anything else on a drive.

This note describes the code that exists, the decisions inside it, and the
places where the build stopped short of the plan. It is the maintenance entry
point; `luna/AGENTS.md` has the short operational summary and
`docs/THIRD_PARTY_MAIL_PARSER.md` records the one new dependency.

## Code map

| Layer | Where |
|---|---|
| File format and store | `crates/lunad/src/mailbak/{schema,store,mime,commit}.rs` |
| Sync and scheduling | `mailbak/{sync,scheduler}.rs`, `jobs.rs` (kind `mailbak_sync`) |
| Per-drive register | `mailbak/registry.rs`, table in `drives/drive_db.rs` |
| Provider detection and DNS | `mailbak/{provider,dns}.rs` |
| IMAP | `mailbak/imap/{wire,client,tls}.rs` |
| Sign-in and credentials | `mailbak/auth/{password,microsoft}.rs`, extended `secrets.rs` |
| HTTP API | `api/mailbak/{mod,setup,mail,views,settings,deletes}.rs`, merged in `api/mod.rs` |
| Virtual files | `files/container.rs`, with hooks in `files/index.rs` and `files/dav_fs.rs` |
| Search, text and Photos | `files/search.rs`, `files/content/indexer.rs`, `photos/photos_indexer.rs`, `photos/mod.rs` |
| Web | `web/src/components/files/mailbak/`, plus `lib/fileKinds.js`, `lib/createKinds.js`, `FileViewer.jsx` and `FullscreenEditorFrame.jsx` |
| Fake lunad | `web/src/dev/fake/mailbak.js`, `web/src/dev/fake/handlers/mailbak.js`, `web/src/dev/contract/known-gaps.js` |

## The file

The schema is `mailbak/schema.rs`, `PRAGMA user_version` 3. There is no
migration path: a file with another version is refused rather than opened with
guesses, because an older Luna must never write into a newer file. Version 2
added `skipped_large`; version 3 records the UIDVALIDITY beside each tombstone,
so a folder the server renumbers cannot make new mail disappear behind an old
UID. A file made by an earlier build is refused and must be recreated. The
tables are:

- `meta`, a key/value table holding the account and the settings.
- `folders`, one row per folder the server listed, with its role, UIDVALIDITY,
  last UID, selected flag and last known server count.
- `messages`, the headers as columns and the whole raw message in
  `raw_zstd`.
- `attachments`, the attachment index with a blake3 hash per decoded part.
- `events`, calendar entries found in `.ics` attachments.
- `tombstones`, the messages a Save removed, so sync can never fetch them back.
- `pending_deletes`, the staged set the editor frame's Save commits.
- `skipped_large`, the `(folder, uid)` pairs above the literal cap that sync
  could not fetch, with their size and when they were noticed.

The pragmas are chosen for a user-visible file that is itself copied to backup
drives:

- `journal_mode=DELETE`, so no `-wal` or `-shm` sidecar appears and a plain
  file copy is a complete backup. `-journal` scratch beside a `.lunamailbak` is
  hidden from Files, the index, DAV and drive backup (`files::is_internal_temp`
  and `backup/scope.rs`).
- `synchronous=FULL`, because a power cut must not lose the last transaction.
- `auto_vacuum=INCREMENTAL`, set before the first table, so "Free up space"
  returns pages without rewriting the file.

A zero-byte file is a valid new backup. Opening it with the writing store
creates the schema and stamps the version; the web create kind deliberately
creates an empty file and lets the wizard's first open do the rest. Readers
open a separate read-only connection, so a list never waits on a sync's write
transaction. Writers commit in short transactions of at most 200 messages
(`INSERT_BATCH`); the busy timeout is 10 seconds.

`meta` holds: `file_id`, `address`, `provider`, `signin`, `host`, `port`,
`security`, `username`, `folders_selected`, `schedule`, `paused`,
`index_search`, `index_ocr`, `index_photos`, `cert_fingerprint`, `last_sync_at`,
`last_error_code`, `last_error_text`, `created_at`, `people_merges` (the
address-to-person merge map, which the plan's schema did not anticipate but the
merge action needs), and `setup_progress` (the wizard's current step and
non-secret draft, cleared by finish) while setup is unfinished. Mail is
compressed with zstd level 3. The file never holds a password or token. The
mail itself is not separately encrypted; it relies on the drive's permissions
and whatever encryption the drive provides.

## Identity, credentials and state

`file_id` identifies the backup inside the file. The credential store keys a
secret by the drive, path and file id, and the drive registry keys a row by
path. It is created on the first write that needs one, which is Microsoft's
code start or `/setup/finish`. A file copied to another Luna keeps the id but
arrives without the secret, so it opens signed out with a sign-in alert while
its saved mail stays readable. A copy on the same Luna also opens signed out,
because its path is different; it never inherits the original's sign-in.
Renaming or moving a backup carries its credential to the
new key. A different file placed at the old path starts without the old secret.

Credentials live in `{data_dir}/mail-credentials/`, named by a hash of the
drive, path and file id, in a private folder, written atomically with mode
0600. Two kinds exist: `password` (an app password and an ordinary mail server
password are the same IMAP `LOGIN` secret) and `microsoft_refresh`. Both are
zeroized on drop and hidden from `Debug` output. Deleting a backup through the
Files API removes the credential for that path; `POST /stop` removes it and
pauses, keeping every message already in the file.

`Store::state` answers the four states in this order:

| State | Condition |
|---|---|
| `reconnect` | `last_error_code` is `needs_reconnect` |
| `paused` | `paused` is set |
| `setup` | no address has been saved |
| `ready` | everything else |

A credential-class sync failure is stored under the `needs_reconnect` code,
whatever its specific cause, so the scheduler stops trying and the editor shows
a `Needs sign-in` alert while keeping the saved mail readable. The specific sentence (a refused password, a revoked
Microsoft token, or a missing saved sign-in) stays in `last_error_text`, and
`/status` exposes both as `problem: { code, message }`.

A `NO` to `LOGIN` is not always a password decision: Gmail and other servers
answer `[LIMIT]`, `[UNAVAILABLE]`, `[SERVERBUG]`, or
`[AUTHENTICATIONFAILED] Too many simultaneous connections` when they are
temporarily limiting sign-ins. Those refusals become `server_busy`, not a
credential failure: the backup stays `ready`, the saved password stays in
place, and the scheduler retries on its normal 15-minute window (the UI shows
the reason as the problem until a run succeeds).

## Registry and scheduling

Each drive's microdb has a `mailbaks` table:
`file_id`, `rel_path`, `created_by`, `schedule`, `paused`, `last_result`,
`last_error`, plus an index on `rel_path`. It is created with the rest of the
drive schema, so an older drive gains it on the next mount. The table is a
find-me index for the scheduler, not the truth: the file's own `meta` remains
authoritative after a copy or a restart.

- `register` on finish, and on a manual sync whose row was lost (a fresh
  drive). The path is the key: a copy at another path gets its own row and no
  credential, so it opens signed out instead of taking over. The scheduler's
  rebuild is the other way a row appears.
- `on_moved` follows a file or a folder it sits in, on the same drive or onto
  another connected drive, and moves the saved credential with it. It is best
  effort; the move already happened.
- `forget` drops every row at or under a path that left Files, with its
  credentials. `delete` does the same for one path.
- `rebuild_from_scan` walks a drive for `.lunamailbak` files, reads their
  `file_id`, registers them by path and drops rows whose file is gone. The
  scheduler runs it once per drive it has not seen in this process.

`mailbak/scheduler.rs` starts in `main.rs` beside the drive-backup loop and
ticks every 60 seconds. A tick rebuilds new registries, then asks each row
whether its file is ready, unpaused, on a schedule, and due; the schedule,
last sync and problem are read from the file. The file's settings, not the
registry copy, win. `15m`, `1h`, `6h` and `1d` are recurring; `manual` never
falls due. A backup that has never finished is due immediately, which is how
the first sync after setup starts.

One sync runs at a time on a Luna. The scheduler and `POST /sync` share one
slot in `jobs.rs`, named `mailbak_sync` in the jobs list, and a second start
answers `busy`. A failed run is retried after 15 minutes; a run that needs a
sign-in waits for the person and is not retried. A scheduled job runs on the
blocking pool as the registry's `created_by` account; a manual sync runs as the
person who asked. `scheduler::running(file_id)` and
`scheduler::next_run(file_id)` feed `/status`, and `next_run_after` answers
before the scheduler has seen a file.

## Sync

`mailbak/sync.rs` is blocking on purpose; the job layer runs it on a worker
thread. One run opens the file, returns early if paused, loads the credential
and the server settings, connects, signs in, lists the account, and walks the
selected folders in order.

Sign-in is `LOGIN` for a password or app password, and a Microsoft refresh
exchange followed by `AUTHENTICATE XOAUTH2` for Outlook. The IMAP client
(`mailbak/imap/`) speaks `CAPABILITY`, `LOGIN`, `AUTHENTICATE`, `LIST`,
`EXAMINE`, `UID SEARCH`, `UID FETCH` and `LOGOUT`. It never writes to the
mailbox: no flags change on the server, nothing is moved and nothing is
expunged.

TLS is either `WebPki` with the public root list from `webpki-roots`, or a
pinned SHA-256 certificate fingerprint that the person confirmed in the
wizard. A failed chain still reports the fingerprint it saw, so the wizard can
offer to trust that one certificate. Connect times out after 15 seconds, every
read after 60. A response line is capped at 64 KiB and a literal at 64 MiB; a
larger message is skipped, recorded in `skipped_large` (and counted in the
run's skipped total, which Settings shows as Too large to back up), and the
folder's last UID moves past it.

For each selected folder:

1. `EXAMINE` reads the message count, UIDVALIDITY and UIDNEXT.
2. A changed UIDVALIDITY resets that folder's `last_uid`; messages already in
   the file are re-matched by `Message-ID` before any body is fetched, so a
   renumbering server does not download the mailbox twice and nothing is
   deleted.
3. `UID SEARCH` above `last_uid`, in ranges of 1000 UIDs, finds new messages.
   One run searches at most 200,000 numbers per folder: `UIDNEXT` can sit far
   above a folder's message count, and an incremental run saves the end of the
   range it covered and continues from there on the next run.
4. Bodies arrive in FETCH batches of 50, are parsed by `mailbak/mime.rs`, and
   are inserted in batches of at most 200 rows. A tombstoned message is
   skipped; a `(folder, uid)` already held keeps its row. A tombstone's UID
   only matches inside the UIDVALIDITY epoch it was written in, so a server
   that renumbers a folder cannot hide new mail behind an old delete; the
   `Message-ID` still matches in any epoch.
5. A flags fetch both refreshes seen/flagged/answered and tells the store which
   held UIDs the server still has. `mark_left` stamps `left_folder_at` on the
   missing ones, clears it if one reappears, and never deletes.
6. `last_uid` moves forward to the highest UID seen, or to the end of the
   range the search covered, and never backwards, so a server that loses its
   newest messages cannot trigger a full re-download. The mark is written to
   the file with each stored group of messages and its skipped records in one
   transaction, and never past a found UID that is still unfetched, so Stop, a
   failure or a power cut resumes from the last stored group instead of
   downloading its bodies again.

Between batches the run waits while free memory is below 320 MiB and then
sleeps 50 ms, copying the content indexer's guard. A run records the first
failure, keeps what earlier folders committed, and returns; it never retries
inside the run. On success it stores `last_sync_at` and clears the problem. On
a credential-class failure it stores `needs_reconnect`; on any other failure it
stores that error's code and sentence.

`mailbak/commit.rs` is the other half of deletion. Commit writes tombstones
first, then deletes message rows in batches of 200; attachments and events
follow by `ON DELETE CASCADE`. It vacuums only when free pages are at least 15
percent of the file, because rewriting a multi-gigabyte backup costs more than
it returns; otherwise the pages stay counted as reclaimable and "Free up
space" (`compact`) vacuums on demand. `freed_bytes` always means bytes the
filesystem got back.

## Providers and setup

`POST /setup/check-address` asks the domain's MX records through
`mailbak/dns.rs`, an in-house client because the static musl resolver cannot
request MX records. It reads `/etc/resolv.conf` (falling back to 1.1.1.1),
builds the query by hand, tries UDP then TCP on truncation, and caps
compression-pointer hops. No records, NXDOMAIN and a null MX all become
`no_mail_servers`, which is the only answer that step exposes; the real reason
goes to the debug log.

The provider table (`mailbak/provider.rs`) maps MX suffixes to Fastmail, Gmail,
iCloud, Yahoo, Outlook, Proton and generic. Proton is marked unsupported and
refused. Each known provider carries its IMAP host, port, sign-in method, help
link and, for Gmail, the app-password warning from the copy deck. A domain the
table does not name falls back to the domain's own
`https://autoconfig.<domain>/mail/config-v1.1.xml`, then an `_imaps._tcp` SRV
record, then `imap.<domain>:993`. No third-party settings database is asked, so
the domain is not sent to a settings service.

The help block is `vendor` with the provider's own page, `chatgpt` with a link
whose prompt contains only the provider's domain, or `null` for Outlook. The
ChatGPT link is built so it can never contain the local part of the address.

`POST /setup/test` connects, signs in, lists folders and reads each folder's
count with `EXAMINE`; it stores nothing. The answer lists the steps reached and
the folders found. A failure carries the steps so far and, for
`certificate_not_trusted`, the fingerprint. A NO to `LOGIN` is turned into the
provider's own sentence (`app_passwords_off` for Fastmail, `yahoo_use_app_password`
for Yahoo, `sign_in_refused` otherwise). When Settings re-tests a finished
backup, the saved credential is used and the test does not need the password
again. A file the wizard has not finished yet has no saved server, so its test
uses the answers in the draft; for a Microsoft account it signs in with the
refresh token the approved code already saved, and says to go back and finish
the sign-in when there is none. A Microsoft sign-in the mail server refuses is
compared with the account named in the access token: when the code was approved
with a different Microsoft account, the answer says so, names both addresses,
and carries the signed-in address so the wizard can offer it.

`PUT /setup/finish` validates the provider, sign-in, folder list and schedule,
saves the account fields and settings, saves the credential (Microsoft's
refresh token was already saved by the poll), clears the old problem and pause,
and registers the file. It does not start the sync itself: the new row has no
`last_sync_at`, so the next scheduler tick starts it at once. `PUT
/setup/credentials` replaces a password, or a Microsoft credential that the
poll saved, clears the problem, and also accepts host, port, username,
security and a fingerprint because Settings' "Edit server details" saves
through it.

`GET/PUT /setup/progress` saves the wizard's `current_step` and non-secret
`step_data` (account, check answer, folders, schedule, test answer, server
details and pin) in `meta.setup_progress` after each step move, with the same
granularity as Luna's own setup wizard. Finish clears it. A typed password is
sent apart from the draft and saved in the 0600 credential store when the
wizard moves past sign-in, so the file never holds it. The saved password is
used by test and finish only while the draft's address, sign-in method,
username, server, port, security and pin still match; a progress save that
changes them without a new password removes the saved credential. Microsoft's
device code is not stored in progress either.

Microsoft's device-code sign-in (`mailbak/auth/microsoft.rs`) talks to
`login.microsoftonline.com/consumers` with the scope
`offline_access https://outlook.office.com/IMAP.AccessAsUser.All`. The device
code is a polling secret, so it lives in an in-memory map keyed by file id,
never in the file or the credential store; a restart makes the poll answer
`expired`. Every new refresh token is written before the access token that came
with it is used, because Microsoft retires the old token on each exchange. The
client id is the registered "Luna Mail Backup" app in the
`lunamb482913outlook.onmicrosoft.com` tenant, configured for personal Microsoft
accounts only with public client flows; the live Outlook and Hotmail sign-in
checks are still pending.

## HTTP API

Every route is under `/api/v1/mailbak/` and takes `drive_id` and `path`. The
shared `open_file` helper checks the extension, resolves the path through the
path jail, checks `CAP_VIEW` for a read or `CAP_EDIT` for a write, and opens the
store read-only or writable. A zero-byte file takes the writing open even for
a read, because that open is what creates the schema.

| Group | Routes |
|---|---|
| Status and settings | `GET /status`, `GET/PUT /settings`, `GET /folders`, `POST /sync`, `POST /stop` |
| Setup | `GET/PUT /setup/progress`, `POST /setup/check-address`, `POST /setup/test`, `POST /setup/microsoft/start`, `POST /setup/microsoft/poll`, `PUT /setup/finish`, `PUT /setup/credentials` |
| Mail | `GET /conversations`, `GET /message`, `GET /message/raw`, `GET /attachment`, `GET /attachment/thumb`, `POST /attachment/save` |
| Views | `GET /people`, `GET /people/detail`, `POST /people/merge`, `GET /attachments`, `GET /subscriptions`, `GET /events`, `GET /storage`, `GET /left` |
| Deletes | `GET/POST /deletes`, `POST /deletes/remove`, `POST /deletes/commit`, `POST /compact` |

Feature errors use `{ "error": "<plain sentence>", "code": "<code>" }` and
the agreed status. The codes are `no_mail_servers` and `provider_unsupported`
(422), `cannot_reach_server` and `certificate_not_trusted` (502),
`server_busy` (503, a sign-in the server refused as its own temporary trouble),
`sign_in_refused`, `app_passwords_off`, `yahoo_use_app_password` and
`token_expired` (401), `not_set_up`, `needs_reconnect` and `busy` (409),
`microsoft_account_mismatch` (422, the approved Microsoft account is not the
address the backup is for), plus `internal` (500), which the contract table did
not list but `/status` needs so a `problem.code` is always one of the set. Path
and permission failures use a plain `{ "error": ... }` from `json_error`.

`/status` returns the state, address, provider and display name, sign-in
method, last sync, running flag, next run, counts, problem, pending-delete
count and `can_edit`. It also returns `host`, `port`, `username` and `security`
when the file has them, which the contract omitted but Settings needs to show
the generic provider's server details. `GET /settings` returns the six
settings fields and `PUT /settings` layers only the fields sent, then mirrors
the schedule and paused flag into the drive registry.

Every route opens the backup, queries it and reads its blobs on the blocking
pool. lunad runs two async workers, and a query or a decompression waiting on
a sync's write lock must not stall unrelated requests.

List routes default to 50 rows; attachments default to 60 and stop at 200.
`/folders`, `/people`, `/subscriptions`, `/events` and `/storage` answer whole
results because the contract gives them no paging and the views need every row;
capping those would hide rows with no way to reach them. `/conversations`,
`/attachments` and `/left` page with `offset` and `limit`.

`/conversations` groups by thread key and returns the newest message in each.
`flat=1` returns one row per message. `q` is answered in two parts: the store
matches subject, snippet and the people on the message, and the first page
also reads the drive's content index for message paths under this backup, so a
body that says the same thing in other words still appears. `/message` returns
the sanitized HTML, plain text, attachment index, thread ids, `left_folder` and
`pending_delete`; the client renders HTML only in a fully sandboxed iframe
whose own `default-src 'none'` content policy is the second wall behind the
sanitizer. A picture hosted on the web keeps its tag and alt text but loses
its address to `data-remote-src`, which the frame has no permission to follow;
the reader's Load images button puts the address back for that message and
limits the policy to the origins those pictures name, so no other host can
load and the sender learns nothing until the reader asks.
`/message/raw` is the original `.eml`; `/attachment` and `/attachment/thumb`
serve bytes; `/attachment/save` copies an attachment into another drive,
requiring upload permission there and adding " (2)" on a name clash.

The views are derived from stored columns: people from the address headers
(with the account's own address left out), subscriptions from `List-ID` or
`List-Unsubscribe` (only an http(s) unsubscribe URL is exposed, never a
`mailto:`), events from `.ics` attachments, storage by sender, year, folder or
largest message, and left from `left_folder_at`. Staged deletes accept message
ids, a sender, or everything in Left; commit and compact answer `busy` while
this file is syncing, because they would wait on the sync's write lock.

## Virtual files and indexing

`files/container.rs` turns a backup into a read-only virtual tree:

```text
Fastmail.lunamailbak/
  Inbox/
    981                    the message, as its original .eml bytes
      quote-v2.pdf         one real attachment
  Sent/
```

The message id is one whole path segment, which is what lets a content-index
hit map back to its conversation. Attachment names are de-duplicated within
one message; inline images are not files and are never listed. Every entry has
size, modified time and child count, and every access check resolves to the
container file, so a child is visible exactly to people who can see the
backup. The module is read-only: writing goes through the mail API.

The existing indexers grew a branch rather than a second pipeline:

- `files/index.rs` lists virtual children in the drive index.
- `files/search.rs` matches a message's subject and people in a mail pass, and
  the words inside a message through the ordinary content index. Both name the
  same virtual path.
- `files/content/indexer.rs` indexes a message as cleaned text (quoted reply
  history and the signature cut off, duplicate bodies in one thread read once)
  and an attachment through the usual extractor, copying the bytes to a private
  temp file so the sandboxed tools see a normal suffix.
- `photos/photos_indexer.rs` reads attachment images: a real attachment (not
  inline), at least 32 KiB, a still-image format, deduplicated by blake3. The
  thumbnail is decoded from the bytes; a watcher event on the backup waits 60
  seconds for a sync's batches to settle and then refreshes that file's rows.

Exclusion has two forms. A `.nomedia` folder marker keeps a folder out of
Photos; `.noindex` keeps it out of Search. Inside a backup the switches in
its own Settings do the same job: "Search this backup from anywhere", "Read
text in attachments" and "Show attachment photos in Photos" are checked through
`photos::excluded_from`, which reads the file's meta and caches the answer
against the file's size and mtime. Each switch is read on the next pass: search
text already stored is dropped when its switch goes off, a backup kept out of
Photos loses its gallery rows, and OCR stops reading new pictures.

The Files API reads the same tree. `files::stat_at` and the directory listing
resolve a path inside a backup through `container.rs`, and the content route
serves a message or attachment from the container's bytes instead of a disk
path; `api/photos.rs` does the same for a full-size attachment preview. Access
is checked once on the backup file: `auth::caps_on_path` maps a virtual child
to its container. What the Files page lacks is a way to *enter* a backup as a
folder; its listing and content routes answer for virtual paths when something
links to them, and a `message` search hit opens the editor at that message.

System check reads the same state for its "Search finds words inside documents"
and "Search also finds documents about what you type" rows: how many backups
the mounted drives hold, how many let their mail into search, and whether
attachment text is read. A passing row gains the mail note as its second
level; a warning keeps its own text.

## Web

`lib/fileKinds.js` adds the `mailbak` kind and deliberately leaves it out of
`viewerNeedsSession`: the mail routes resolve by drive and path and need no
editor session. `lib/createKinds.js` creates "Email backup" with empty initial
bytes. `FileViewer.jsx` lazy-loads `MailbakEditor` and passes
`editorKind="mailbak"` to the frame. A message search hit links to
`?file=<backup>&message=<id>`; `FilePage` carries that id through
`DriveFileExplorer` to `MailbakEditor`, and `MailbakShell` opens Mail with that
message selected.

`MailbakEditor` picks the screen from `/status`: the six-step wizard in
`setup`, and `MailbakShell` in `ready`, `paused`, or `reconnect`. A backup that
lost its credential stays readable in the shell with a `Needs sign-in` pill;
Settings offers "Sign in again" and reuses the sign-in components to send the
credential form. It owns the frame contract: Save is registered only when the
person can edit and setup is finished, and the staged-delete count is the dirty
state, so the frame's Save turns solid while something waits. It also gives the
phone menu its "Settings" and "Sync now" items through the frame's optional
`menuItems` prop; the desktop rail ignores those, as the frame documents.
"Sync now" is disabled while a sync runs or the backup needs sign-in.

The wizard keeps one flat draft, so every step's patch lands at the top level,
and its step components are the same ones Settings shows as cards: account,
sign-in (app password with the provider's help link and warning, Microsoft
code, or server details), test, folders, schedule, and start. The Start step's
Settings link opens the same Search and Photos switches as a dialog. Moving
between steps saves the draft and target step through `/setup/progress`
(password sent separately, never in the draft); the editor holds its loading
screen until the saved progress is read and resumes at that step. Start sends
the whole draft to `/setup/finish`; the server's scheduler starts the first
sync. Reconnect reuses the sign-in components and sends the credential form.

The shell has a search strip with a short debounce, the sync pill, the desktop
tabs and the phone bottom bar plus More sheet. Its views are Mail (folder pane,
conversation list, reading pane, sandboxed HTML body), People, Attachments,
Subscriptions, Calendar, Storage and Left your folders. Cross-view links use
`goTo(view, params)` so a person or sender opens the next view already filtered.
`Mod+k` focuses the search field through `useShortcut`. Settings replaces the
view area and returns with the back arrow.

The fake lunad builds one believable account (60 conversations, the sketch's
people and attachments, subscriptions, events, 214 left rows and storage rows)
and implements every route with real mutations for staging, settings and sync
state. It supports the `setup`, `ready`, `reconnect` and `paused` scenarios and
provider behaviour by address. The contract fixture skips the mailbak routes
with the reason recorded in `known-gaps.js`; the raw and attachment byte routes
are skipped in `cases.js` because they answer bytes, not JSON. Every component
has a render test, and the API, queries and format helpers have their own.

## Known limits

These are the places where the build is intentionally or accidentally short.
None blocks the app-password providers; the first two are the ones that show.

- The Entra app is registered, but a live Outlook/Hotmail sign-in and IMAP sync
  still have to be checked against a real mailbox before release.
- The Files browser has no "enter this backup as a folder" affordance. The
  listing, stat and content routes resolve virtual paths when a link or a
  search hit supplies one, and a `kind: "message"` hit opens the mail viewer at
  that message.
- A full-size attachment photo is served as its original bytes. HEIC, TIFF and
  RAW attachments get a JPEG thumbnail in Photos but no converted full-size
  preview.
- Storage rows grouped by year or folder have no bulk-delete body in the
  contract, so only sender, message-id and left-your-folders rows stage
  deletes in bulk. One large message stages on its own.
- A message larger than the 64 MiB literal cap is never fetched. The run records
  it in `skipped_large`, Settings shows it under Too large to back up, and the
  folder's last UID moves past it, so only a server renumbering brings it back
  into range.
- A backup deleted through WebDAV or a background job keeps its registry row
  and credential until the next restart's rebuild prunes the row. Deleting
  through the Files API forgets it immediately.
- There are no performance measurements for a first sync, the content reader
  or the meaning index yet; the development machine is the only one planned.

Tests are written beside the code but were not run during the build, per the
repo rule; `./ci check -r` covers formatting, vet, lint, typecheck and the
colour scan only. The real-account checks (Fastmail on a custom domain, Gmail,
iCloud, Yahoo, Outlook and Hotmail, a self-signed server, a domain with no MX)
are still the release step that proves the provider table and the sign-in
paths.

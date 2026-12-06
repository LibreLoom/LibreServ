# Email backup web UI and fake lunad (deep review E5)

Scope: the email-backup web UI, its fake-lunad world and handlers, the file-kind
wiring, and the contract-gap list, between `luna/v0.0.12` (5e8119744) and HEAD
(0850cd91b). Read-only review: no builds or tests were run, and no source was
edited. Findings were checked against the current Rust handlers and store so that
web assumptions are compared with what lunad actually answers.

Files reviewed (mailbak source in full; tests and fixtures as cited):
`luna/web/src/components/files/mailbak/**` (components, views, steps, hooks,
tests), `luna/web/src/lib/fileKinds.js`,
`luna/web/src/lib/createKinds.js`, the mailbak branches of `FileViewer.jsx` and
`FullscreenEditorFrame.jsx`, `FilePage.jsx`, `DriveFileExplorer.jsx`,
`useFileNavigation.js`, `FolderPickerModal.jsx`,
`luna/web/src/dev/fake/mailbak.js`,
`luna/web/src/dev/fake/handlers/mailbak.js`,
`luna/web/src/dev/contract/known-gaps.js` and `cases.js`, plus the matching
`mailbak/{store,setup,mail,deletes,mime}.rs` and `DESIGN.md`.

## Summary, ranked

| # | Severity | Finding |
|---|---|---|
| R-EW-1 | P1 | Left your folders: "Delete all" under a folder/year filter stages every left message but confirms only the filtered total |
| R-EW-2 | P2 | Subscriptions: a List-ID group's delete stages only the newest sender address; the row never shows pending, fake hides it |
| R-EW-3 | P2 | Reconnect and Settings save a credential without testing it, then say "Signed in again"; the next sync fails again |
| R-EW-4 | P2 | Settings keeps a stale draft after Stop syncing; the next setting change silently unpauses the backup |
| R-EW-5 | P2 | Reconnect for a generic provider starts with blank server and port although `/status` has them; moved self-signed backups cannot reconnect |
| R-EW-6 | P2 | "Trust this certificate" in Settings tests with the pin but never saves it; the next sync refuses the same certificate |
| R-EW-7 | P2 | `cid:` images in message HTML never render; inline images are also listed and saved as attachments |
| R-EW-8 | P2 | Attachment tiles cannot be opened with a click, Enter is the only keyboard path, and touch has no open action |
| R-EW-9 | P2 | Read-only people are shown "Save to Files" although `/attachment/save` requires Write on the backup |
| R-EW-10 | P2 | A public link guest can open a mailbak in the viewer, but every mailbak route needs an account and answers 401 |
| R-EW-11 | P2 | Empty states under search and filters claim the backup has no mail or no attachments |
| R-EW-12 | P2 | Calendar shows every invite at a shifted local time; an all-day event is the previous day west of UTC |
| R-EW-13 | P2 | Opening a conversation fetches the full body of every older message in the thread at once |
| R-EW-14 | P2 | "Test connection" opens a sign-in dialog (and for Microsoft starts a device code); that dialog also loses the provider help |
| R-EW-15 | P3 | Broken attachment thumbnails: `has_thumb` is true for every image MIME, but SVG and undecodable images answer 404 |
| R-EW-16 | P3 | Settings auto-save can write an older body after a newer one |
| R-EW-17 | P3 | Storage caps sender groups at 50 with no paging, and People plus the sender filter build unbounded lists |
| R-EW-18 | P3 | A Read-only person opening a new backup gets a wizard that cannot complete |
| R-EW-19 | P3 | A new deep link remounts the whole shell; `?message=` is not cleared after another message is picked |
| R-EW-20 | P3 | Fake and contract coverage: all 28 routes are blanket-skipped, the fake never produces the generic provider, and no scenario seeds a backup |
| R-EW-21 | P3 | Settings says "Connected" while the last sync failed; "to you", the back label and the storage "space is freed" copy are false |
| R-EW-22 | P3 | An address typed while the previous check is in flight is never checked until the field blurs |
| R-EW-23 | P3 | The reading pane stages a whole conversation with one click, with a singular label and no notice |

---

### R-EW-1: Left your folders - "Delete all" under a filter stages every left message

Severity: P1
Confidence: high
Where: `luna/web/src/components/files/mailbak/views/LeftView.jsx:86,110-118,146-155,225-234` (introduced cbe65151d), `luna/crates/lunad/src/api/mailbak/deletes.rs:64-77` (cbe65151d), `luna/crates/lunad/src/mailbak/store.rs:1899-1904` (cbe65151d)

What: `LeftView` asks `/left` with the current folder and year filters and uses
the first page's `total` for both the header and the delete confirmation. The
"Delete all from backup" button then sends `{ left: true }`, whose server
selector is `WHERE m.left_folder_at IS NOT NULL` with no folder or year
restriction. With a filter on, the dialog says "All 12 messages will be deleted
from this backup when you save" and Save removes all left messages, which can be
many times 12.

Why it matters: this is the one destructive bulk action in the feature, and its
confirmation understates its scope. The person can lose backed-up mail they
never agreed to remove. The `PendingBanner` does show the true staged count after
the stage and before Save, and Save is a second step, so this is a
destructive-scope bug rather than unrequested deletion; that is why it is P1,
not P0.

Evidence: `LeftView.jsx:86` reads `query.data.pages[0].total` from
`useLeft(file, { folder, year })`; `:110-118` calls
`stage.mutate({ left: true })`; `:232-233` prints `All {total} messages`. The
server's `DeleteSelector::Left` arm is:

```rust
"INSERT OR IGNORE INTO pending_deletes (message_id, staged_at)
 SELECT m.id, ?1 FROM messages m
  WHERE m.left_folder_at IS NOT NULL"
```

(`store.rs:1899-1904`). The fake has the same split: `handlers/mailbak.js:744-754`
filters the page by folder/year and `:784-786` sets `staged_left = true`, whose
`pendingIds` adds every left message (`:87-95`).

Repro / test gap: seed 214 left messages in Inbox, Archive and Sent; filter to
Inbox (for example 60 rows); press "Delete all from backup". The dialog names 60
messages; the banner then says 214; Save deletes 214. `LeftView.test.jsx:151-160`
only exercises the unfiltered case, so nothing catches this.

Fix sketch: either pass the active filter to `/deletes` (add `folder`/`year` to
the Left selector) so the count and the action agree, or, while a filter is on,
disable the bulk action and say "Delete all 214 messages from this backup"
instead of the filtered total. A server-side count for the unfiltered set would
let the header be truthful too.

### R-EW-2: Subscriptions - a list's delete removes only its newest sender address

Severity: P2
Confidence: high
Where: `luna/web/src/components/files/mailbak/views/SubscriptionsView.jsx:149-150,171-176,285-287` (cbe65151d), `luna/crates/lunad/src/mailbak/store.rs:1648-1690,1893-1897`, `luna/web/src/dev/fake/mailbak.js:448-454`, `luna/web/src/dev/fake/handlers/mailbak.js:687-704`

What: the server builds a subscription row per `List-ID` (or per sender when
there is no list id). `Subscription.key` is that group key, while
`Subscription.addr` is only the newest message's `from_addr`. The web's delete
button sends `{ sender: row.addr }`; the server's Sender selector matches
`lower(m.from_addr) = lower(?)` exactly. A newsletter sent from
`news@list.example` and `briefs@list.example` therefore has one row, but the
delete removes only the address on the newest message. The row's
`pending_delete` is computed as "every message in the group is staged", so it
stays false, no pending banner appears, and Save still commits the subset.

Why it matters: the confirmation says "All 1,840 messages from The Daily Brief",
but fewer are staged; the view shows nothing pending even though the frame's Save
becomes enabled through the global delete count. Mail later disappears from the
backup without ever appearing struck-through. Clicking the row to "open their
mail" has the same problem: it filters Mail by one address, not the whole list.

Evidence: `SubscriptionsView.jsx:171-176`
(`stage.mutate({ sender: subject.addr })`) and `:285-287`
(`goTo("mail", { from: row.addr, ... })`). The server groups by
`CASE WHEN m.list_id <> '' THEN m.list_id ELSE lower(m.from_addr) END` and takes
`MAX(CASE WHEN rn = 1 THEN from_addr END) AS addr` (`store.rs:1648-1668`), while
staging by sender is `WHERE lower(m.from_addr) = lower(?1)`
(`store.rs:1893-1897`). The fake models every subscription as
`key === addr` (`mailbak.js:449-454`) and marks pending by
`staged_senders.includes(sub.addr)` (`handlers/mailbak.js:695`), so it cannot
reproduce a multi-address list.

Repro / test gap: a list with two sender addresses and a `List-ID`; the row's
count is the whole list, and Delete stages only the newest address's messages.
No test has a subscription whose `key` differs from `addr`.

Fix sketch: give `/deletes` a list selector (or make the Sender selector match
the subscription key as well as the address), send `row.key`, and have the fake
include one list with two addresses. Keep `<addr>` for the row link only if the
view is renamed to "newest sender".

### R-EW-3: A saved sign-in is never tested, so a wrong password is reported as success

Severity: P2
Confidence: high
Where: `luna/web/src/components/files/mailbak/ReconnectView.jsx:84-96` (dfab71209), `luna/web/src/components/files/mailbak/SettingsView.jsx:306-320` (cbe65151d), `luna/crates/lunad/src/api/mailbak/setup.rs:884-950` (`credentials_blocking`), `luna/web/src/dev/fake/handlers/mailbak.js:381-391` (896ae3808)

What: Reconnect's Connect button and Settings' sign-in Save both call
`PUT /setup/credentials` and immediately show "Signed in again." if the request
succeeds. That route stores the credential and clears `last_error_code` without
connecting. For the usual Reconnect case (not paused) the state therefore
becomes `ready` and the shell opens, so a mistyped app password is announced as
a successful sign-in. The next scheduler run fails, stores `needs_reconnect`,
and the person is back at the reconnect card, possibly an hour later. The
Settings path has the same false toast; on a paused file it also stays paused
(see R-EW-4) while the toast still says the sign-in worked.

Why it matters: error recovery lies at the exact moment the person is trying to
fix a sign-in. It also means a moved backup can look healthy until its next
scheduled sync. The wizard does test before finishing; the two post-setup paths
do not.

Evidence: `ReconnectView.jsx:88-90`
(`await setCredentials(...)` then `addToast({ message: "Signed in again." })`);
`SettingsView.jsx:311-313` does the same. `credentials_blocking` in `setup.rs`
saves the password, clears the problem, and returns `{ "ok": true }` without a
connection attempt. The fake hides this: `handlers/mailbak.js:384` refuses
`body.password === "wrong"` with `sign_in_refused`, a check the real route does
not make. `ReconnectView.test.jsx:59-81` only exercises the happy path.

Repro / test gap: stop syncing, open Reconnect, type a wrong app password, press
Connect. In dev the fake refuses; against lunad the toast says "Signed in again.",
the mail list appears, and the next sync returns to Reconnect. No test covers a
wrong password through either path.

Fix sketch: before saving, call `/setup/test` with the typed credential (the
wizard already does); only then call `/setup/credentials`. Alternatively make
`credentials` verify the credential before clearing the problem. Remove the
fake's `"wrong"` special case so the fake matches, and add a wrong-password test
to both components.

### R-EW-4: Settings keeps a stale draft after Stop syncing, and the next change unpauses

Severity: P2
Confidence: high
Where: `luna/web/src/components/files/mailbak/SettingsView.jsx:202,219-257,346-359`, `luna/crates/lunad/src/api/mailbak/settings.rs:236-268`, `luna/crates/lunad/src/mailbak/store.rs:621-632`, `luna/web/src/dev/fake/handlers/mailbak.js:406-431` (896ae3808)

What: `SettingsBody` copies `initialSettings` into local state once
(`useState(initialSettings)`) and every change merges into that copy and PUTs the
whole six-field body, including `paused`. When the person presses "Stop
syncing", the server sets `paused = 1`, but `draft.paused` stays false. From then
on the "Pause syncing" switch shows off while the account pill shows "Paused",
and any other change (a folder, a search switch, the schedule) sends
`paused: false` in the same body. The server merges it and resumes the backup
without a credential; `/status` becomes `ready` (the credential check only runs
on the next sync), then the next run flips to `reconnect`.

Why it matters: "Stop syncing" is a deliberate pause, and a later unrelated
toggle silently undoes it. The settings screen's control state also contradicts
its own status pill at the same moment.

Evidence: `SettingsView.jsx:202` (`const [draft, setDraft] = useState(initialSettings)`),
`:249-257` (`next = { ...draftRef.current, ...patch }`), `:346-359` (`stopNow`),
and `SETTING_KEYS` at `:31` includes `paused`. The real `put_settings` merges the
body over the current settings (`settings.rs:236-268`) and `state()` treats
`paused` as the pause (`store.rs:621-632`). The fake diverges:
`handlers/mailbak.js:414-425` turns an unpause with no credential into
`reconnect`, and `:381-391` unpauses on credentials, so dev never shows the real
intermediate state.

Repro / test gap: in Settings press Stop syncing, then toggle any other setting.
The real server is now unpaused. `SettingsView.test.jsx:162-171` only asserts
that Stop calls the route; no test changes a setting after stopping.

Fix sketch: update the draft in `stopNow` (`setDraft` with `paused: true`) or
re-seed it when `initialSettings` changes; better, PUT only the changed keys so
one control cannot carry a stale `paused`. Make the fake match the server's
state transitions.

### R-EW-5: Generic-provider Reconnect starts with a blank server and port

Severity: P2
Confidence: high
Where: `luna/web/src/components/files/mailbak/ReconnectView.jsx:46-56,67-80,109-113` (dfab71209), `luna/web/src/components/files/mailbak/steps/ServerDetails.jsx:31-59`, `luna/web/src/components/files/mailbak/steps/SignInStep.jsx:31-34`, `luna/crates/lunad/src/api/mailbak/settings.rs:128-145`

What: for a generic provider the stored sign-in method is `password`, and the
reconnect draft hardcodes `host: ""`, `port: ""`, `security: "tls"`,
`username: status?.address`. Reconnect only fetches `check-address` when the
method is `app_password`, so `ServerDetails` has no check answer to seed from
and leaves Server and Port empty. `SignInStep` requires `host && port &&
username && password` for the password method, so Connect is disabled until the
person retypes the saved server and port. The `ServerDetails` copy ("Luna's best
guess from your domain") is also false in that state.

Why it matters: a moved or restored backup of a self-hosted mail server, which is
the one case Reconnect exists for, cannot be reconnected without knowing the
server details from memory. The status route already returns `host`, `port`,
`security` and `username`; the dialog ignores them.

Evidence: `ReconnectView.jsx:52-54` hardcodes the empty fields and
`:69-80` guards the check on `signin === "app_password"`. `ServerDetails.jsx:40-48`
only seeds from `value.*` or `check.server`. `settings.rs:128-145` adds the four
fields to `/status` when the file has them; the fake now does the same
(`handlers/mailbak.js:149-154`, fixed in 8c61f8700).

Repro / test gap: a generic-provider backup with `host` and `port` saved, then a
copy without the credential. Reconnect shows empty Server and Port and a disabled
Connect. `ReconnectView.test.jsx` only covers `app_password`.

Fix sketch: seed `host`, `port`, `security` and `username` from `status`; skip
the address check (there is nothing to look up), and give this form the test and
fingerprint flow that the wizard has.

### R-EW-6: Trusting a certificate from Settings is not persisted

Severity: P2
Confidence: high
Where: `luna/web/src/components/files/mailbak/steps/TestStep.jsx:22-29,88-97` (764a7c7ce, touched 440d161cd), `luna/web/src/components/files/mailbak/SettingsView.jsx:69-82,484-521`, `luna/web/src/components/files/mailbak/ReconnectView.jsx:22-34`

What: when a test fails with `certificate_not_trusted`, TestStep offers "Trust
this certificate". In wizard mode it also writes `trust_fingerprint` into the
draft, so `/setup/finish` saves the pin. In settings mode that branch is
skipped, and Settings' `credentialsBody` never includes `trust_fingerprint`
anyway. Reconnect has no fingerprint path at all. A person can therefore test
successfully with the trusted certificate, press Save, get "Signed in again.",
and the next sync refuses the same certificate again.

Why it matters: this is the recovery path for self-signed and small mail
servers. The UI reports success while the saved state still has the old (or
empty) pin, so the failure repeats with no visible cause.

Evidence: `TestStep.jsx:94-96`
(`if (trustFingerprint && modeRef.current === "wizard") onChangeRef.current?.(...)`).
`SettingsView.jsx:72-79` sends only `password`, `host`, `port`, `security` and
`username`; the server's `CredentialsBody` does accept `trust_fingerprint`
(`setup.rs`, `CredentialsBody`). `ReconnectView` passes no `trust_fingerprint`
anywhere. In the wizard the same flow works (`finishBody` keeps the pin).

Repro / test gap: a server with a changed self-signed certificate; Settings ->
Test connection -> Trust this certificate -> tests pass -> Save -> next sync
fails. No test covers a fingerprint through the Settings dialog.

Fix sketch: carry the trusted fingerprint in the Settings connection draft (write
it on trust in both modes) and include it in `credentialsBody`; add a Test step
and the same trust button to Reconnect. The server already accepts the field.

### R-EW-7: Inline (`cid:`) images never render and are listed as attachments

Severity: P2
Confidence: high
Where: `luna/web/src/components/files/mailbak/views/MessageBody.jsx:1,20-30` (91cac1d74), `luna/crates/lunad/src/mailbak/mime.rs:243-252,1324` (91cac1d74), `luna/crates/lunad/src/api/mailbak/mail.rs:188-205`, `luna/web/src/components/files/mailbak/views/ReadingPane.jsx:155,246-254`

What: the frame's content policy allows images from `data:` only. The server's
sanitizer deliberately keeps `cid:` and relative image sources because, its
comment says, "the frame resolves them from the message's own parts". Nothing
resolves them: a `cid:` URL is not a browser scheme, and there is no attachment
URL rewriting or base URL. Every inline image in an HTML mail is therefore a
broken image. The message route also returns the inline parts as attachments, so
the reading pane lists a signature logo or tracking image as a downloadable
attachment and "Save to Files" copies it into the destination drive. The
attachments view, by contrast, excludes inline parts
(`store.rs:1561`), so the same files are treated two ways. `DESIGN.md:338` says
inline images "are not files and are never listed", which is true of the
virtual tree but contradicted by `/message`.

Why it matters: most marketing and HTML mail carries inline images. The reading
experience is visibly broken and "Save to Files" creates junk image files. The
copy "Images from the web are not loaded" is only half the story: the message's
own images are not loaded either.

Evidence: `MessageBody.jsx:1` sets `img-src data:`; `mime.rs:1324` asserts
`sanitize_html` keeps `cid:logo`, and the module comment at `:246-252` claims the
frame resolves it. `/message` maps every stored attachment with its `inline`
flag (`mail.rs:188-205`), and `ReadingPane` renders them all with no `inline`
filter (`:155`, `:246`). The fake's attachments are all `inline: false`
(`mailbak.js:314-317`), so dev never shows this.

Repro / test gap: a mail with `<img src="cid:logo">` and an inline logo part.
The body shows no image; the logo appears in the attachment buttons and is
saved. `MessageBody.test.jsx` only tests a plain paragraph.

Fix sketch: rewrite `cid:` (and relative) image sources to `data:` URIs in
`sanitize_html` (the parts are already decoded there), or serve a scoped
attachment URL allowed by the frame policy; filter `inline` attachments out of
the reading pane's list, the Save to Files set and `AttachmentLinks`. Add an
inline-image case to the fake and the tests.

### R-EW-8: Attachment tiles have no click, touch or discoverable open action

Severity: P2
Confidence: high
Where: `luna/web/src/components/files/mailbak/views/AttachmentsView.jsx:148-150,245-256,302-325` (dfab71209, touched 440d161cd), test `:71-92`

What: a tile's single click toggles selection; `onDoubleClick` is the only way to
open the file, plus Enter for a hardware keyboard. On a phone a double tap either
zooms or does nothing, and the tile has no visible "Open" label; the selection
bar offers only "Save to Files" and "Show messages". The `aria-pressed` model
makes the tile read as a selectable checkbox, not a file.

Why it matters: opening an attachment is the primary action of the view. On a
phone it is unreachable except by selecting the tile, opening its message, and
using the download link in the reading pane. On a desktop the double-click is
undiscoverable.

Evidence: `:249-250` `onClick={() => toggle(...)}` and
`onDoubleClick={() => openAttachment(...)}`; `:148-150` `window.open`; the
selection bar at `:302-325` has no open action. `AttachmentsView.test.jsx:81-92`
codifies double-click as the open gesture.

Repro / test gap: tap a tile on a phone; nothing opens. No test covers a
single-click open or a touch open.

Fix sketch: open on a single click and move selection to an explicit control
(checkbox, long-press, or an Edit-style mode), or add an "Open" button to the
selection bar and make double-click an extra. Add a single-click test.

### R-EW-9: Read-only people are offered "Save to Files", which always answers 403

Severity: P2
Confidence: high
Where: `luna/web/src/components/files/mailbak/views/AttachmentsView.jsx:93,302-315` (dfab71209), `luna/web/src/components/files/mailbak/views/ReadingPane.jsx:248-254` (dfab71209), `luna/web/src/components/files/mailbak/views/LeftView.jsx:378-384` (cbe65151d), `luna/crates/lunad/src/api/mailbak/mail.rs:292-301` (764a7c7ce)

What: every "Save to Files" button is rendered regardless of `canWrite`.
`AttachmentsView` even names the prop `_canWrite` to show it is deliberately
ignored. The server's `save_attachment` opens the backup with `CAP_EDIT`, so a
person with Read access gets 403 "You need Write access to change this backup."
even when they have upload permission on a destination drive. The same person
can download the attachment directly with their Read access, so the button is a
second export path that fails while the download link beside it works.

Why it matters: a Read-only Member (or a link guest with Read) is offered a
write action that cannot work. The 403 says "You need Write access to change
this backup", which is not the permission the export is about, and the working
download link sits beside it. This is a plain UI/server capability mismatch.

Evidence: `AttachmentsView.jsx:93` (`canWrite: _canWrite`) and `:302-315`;
`ReadingPane.jsx:248-254` (no `canWrite` guard); `LeftView.jsx:378-384`.
`mail.rs:301` uses `open_file(..., CAP_EDIT)` before checking `CAP_UPLOAD` on
the destination. `LeftView.test.jsx:170-181` asserts the button is visible for a
Read-only person.

Repro / test gap: open a shared backup as Read-only, select an attachment, press
"Save to Files", choose a folder you can upload to. The server answers 403. No
test asserts the read-only behavior of the save action.

Fix sketch: hide or disable the buttons without `canWrite`, or relax the server
route to `CAP_VIEW` on the backup plus `CAP_UPLOAD` on the destination (the copy
is an export, not a change to the backup) and keep the fake in step. Add a
Read-only test.

### R-EW-10: Public link guests can open a mailbak but cannot call its API

Severity: P2
Confidence: medium
Where: `luna/web/src/lib/fileKinds.js:299-308` (mailbak feature), `luna/web/src/components/files/FileViewer.jsx:154-156,487-501`, `luna/web/src/components/files/mailbak/api.js:7`, `luna/web/src/lib/api.js:106-126`, `luna/web/src/pages/PublicSharePage.jsx:527-545`

What: `viewerNeedsSession` deliberately leaves `mailbak` out because "the mail
routes resolve by drive and path and need no editor session". That is true for a
signed-in person, but the mailbak API is the ordinary `/api/v1/mailbak/*`
router with a `CurrentUser` extractor; it does not use the share link's scoped
`/s/{token}` source. An anonymous visitor on a public share page whose folder
contains a `.lunamailbak` gets the fullscreen editor, `canWrite=false`, and a 401
from `/status` instead of a readable backup or a plain "sign in" message.

Why it matters: sharing a folder is the normal way to let someone else look at
files. A backup in that folder is the one file that opens into an error page,
and `viewerNeedsSession`'s comment says it should work. The 401 can also
re-trigger the app's unauthorized event.

Evidence: `fileKinds.js:301-308` lists only office/form/diagram/whiteboard as
needing a session; `FileViewer.jsx:487-501` mounts `MailbakEditor` for any
mailbak; `api.js:7` uses `BASE = "/api/v1/mailbak"` and `lib/api.js` fetches it
with the visitor's cookie. `PublicSharePage.jsx` hands the guest the scoped
source, which the mailbak editor ignores.

Repro / test gap: create a public folder link containing a `.lunamailbak`, open
it while signed out, click the file. The editor's status call answers 401. No
guest test covers opening a mailbak.

Fix sketch: either add scoped mailbak routes to the share source (and pass the
source into the editor), or mark mailbak as session-only for guest sources and
show a clear notice in the viewer. Extend the link-share test to a backup.

### R-EW-11: Empty states under a search or filter describe the whole backup

Severity: P2
Confidence: high
Where: `luna/web/src/components/files/mailbak/views/ConversationList.jsx:124-129` (dfab71209), `luna/web/src/components/files/mailbak/views/AttachmentsView.jsx:233-238` (dfab71209), `luna/web/src/components/files/mailbak/views/LeftView.jsx:178-183` (cbe65151d)

What: all three views show their first-run empty state whenever the current
query returns no rows, without looking at whether a search or filter is active.
A search with no hits says "Nothing here yet. Mail shows up after the first
backup finishes." A year or sender filter with no attachments says "No
attachments. Files attached to your mail show up here." A folder/year filter in
Left says "Nothing has left your folders." Each is false for the backup as a
whole and suggests the feature is empty or broken.

Why it matters: the empty state is the only feedback for a search miss, so a
person looking for an old message is told the backup has no mail. That is both
untrue and likely to send them to re-run the backup or ask for support.

Evidence: `ConversationList.jsx:124-129` ignores `filters.q`, `from`, `year` and
the folder; `AttachmentsView.jsx:233-238` ignores `kind`, `from` and `year`;
`LeftView.jsx:178-183` ignores `folder` and `year`. The views already know the
filter values.

Repro / test gap: in a full backup, search for "zzz"; the list says "Nothing
here yet". Filter attachments to PDFs in a mailbox with none. `AttachmentsView.test.jsx:64-69`
only tests the unfiltered empty state.

Fix sketch: branch on the active filters: "No mail matches <query>" / "No
attachments of this type" / "Nothing left this folder in <year>", and keep the
first-backup sentence for the unfiltered zero-row case. Add filter-empty tests.

### R-EW-12: Calendar times are shifted and all-day events can land on the previous day

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/mailbak/mime.rs:339-341,766-812` (764a7c7ce, touched 91cac1d74), `luna/web/src/components/files/mailbak/views/CalendarView.jsx:91-107,151-176` (cbe65151d)

What: `parse_ics_datetime` builds the unix value from the invite's wall-clock
digits as if they were UTC; the parser comment says the wall-clock time is
"kept as written", but the view does not render it that way. The view makes a
`Date` from that value and formats it with
`Intl.DateTimeFormat` in the browser's zone. A `TZID` event at 09:30 in Oslo is
stored as 09:30Z and displays as 10:30 in Oslo. An all-day event on 2026-11-27 is
stored at 00:00Z and, in any negative-offset zone, displays and groups on
November 26 (`eventDayKey` uses local date parts). The timezone is unavailable to
the page, so it cannot tell a floating time from a true `Z` time.

Why it matters: the calendar feature shows the wrong hour for most invites, and
the wrong day for all-day invites in the Americas. The displayed event can also
file under the wrong day group, so the month grid marks the wrong cell.

Evidence: `mime.rs:339-341` states the choice; `parse_ics_datetime:766-812`
calls `timestamp(...)` which is `days_from_civil * 86400 + h*3600 + ...`, that
is, UTC of the digits. `CalendarView.jsx:93-94` and `:99-101` format with
`TIME.format(start)`; `:104-107` and `:151-161` key days with
`getFullYear/getMonth/getDate` (local). The fake's events are built with
`Date.UTC`, so dev and the tests (usually UTC) agree with each other and not with
a non-UTC browser.

Repro / test gap: an all-day `DTSTART;VALUE=DATE:20261127` viewed in New York
shows Nov 26; a `DTSTART;TZID=Europe/Oslo:20261103T093000` viewed in Oslo shows
10:30. No test pins the browser timezone or covers an all-day event.

Fix sketch: carry a `floating`/`utc` flag (and, if possible, the TZID) on events
and render floating times as written (UTC date parts for all-day, UTC time for
timed); or normalize TZID times on the server. At minimum, use UTC date parts for
all-day events so the day is right in every zone.

### R-EW-13: A conversation fetches every older message's body on open

Severity: P2
Confidence: high
Where: `luna/web/src/components/files/mailbak/views/ReadingPane.jsx:71-72,271-273` (dfab71209, touched 440d161cd), `shared/ui/components/common/CollapsibleSection.jsx:59-75`

What: the reading pane maps every id in `thread_ids` except the selected one to
a `ThreadMessage`, and each one calls `useMessage` on mount. `CollapsibleSection`
always renders its children (hidden with `grid-rows-[0fr]` and `inert`), so all
of them mount immediately. Opening a 20-message conversation issues 19 full
`/message` requests and decompresses 19 bodies at once, even though every fold
but the newest is closed and the person may read only one.

Why it matters: a long thread is common, and lunad runs two async workers and
serves each message on the blocking pool; this fan-out competes with every
other request and can take seconds on a large backup. It also wastes the
person's data and memory for messages they never open.

Evidence: `ReadingPane.jsx:271-273` maps all older ids; `ThreadMessage` calls
`useMessage(file, id)` at `:72` before rendering the collapsed section.
`CollapsibleSection` renders `<div ...>{children}</div>` at `:59-75` regardless
of `open`. The fake's threads are at most five messages, so tests and dev do not
show the cost.

Repro / test gap: open a thread with 20 held messages and watch the network
panel. No test asserts that a collapsed thread fetches one body, or that
expanding fetches one more.

Fix sketch: fetch the older body only when its section opens (pass `open` up, or
render a lazy child that calls the hook on expand), or add a thread endpoint
that returns the headers and bodies in one request. Add a test that an unopened
fold does not call `message`.

### R-EW-14: "Test connection" starts a sign-in, and the sign-in form loses the provider help

Severity: P2
Confidence: high
Where: `luna/web/src/components/files/mailbak/SettingsView.jsx:284-299,396-405,484-521` (cbe65151d), `luna/web/src/components/files/mailbak/steps/MicrosoftCode.jsx:48-50` (764a7c7ce), `luna/web/src/components/files/mailbak/steps/SignInStep.jsx:48-50`

What: the Account card has two buttons, "Test connection" and the sign-in action,
and both call the same `openConnection`, which opens one "Sign in" modal
containing the sign-in form above a Test panel. For an app-password provider,
"Test connection" shows a password form, not a test; the actual test is the
second "Test connection" button inside the panel. For a Microsoft provider,
`SignInStep` mounts `MicrosoftCode`, whose effect calls `microsoftStart`
immediately, so pressing "Test connection" starts a new device-code sign-in and
replaces any code already in flight, before the person has chosen to sign in
again.

Why it matters: the one control that should verify the saved sign-in instead
asks for a new password or starts an OAuth flow. A person troubleshooting a
sync can end up approving a new token or invalidating an existing code by
accident.

The same dialog also loses the app-password help that the wizard shows. Its
draft is built from `status` only, with no `check` answer, so `AppPasswordForm`
knows the provider name ("Fastmail needs an app password") but has no help link
and no Gmail warning; the one place a person goes to change a password is the
one place the "how to get one" link is missing.

Evidence: `:396-404` maps both buttons to `openConnection`; `:506-515` renders
`SignInStep` and then `TestStep`. `MicrosoftCode.jsx:48-50`
(`useEffect(() => { begin(); }, [begin])`) fires on mount. `openConnection` at
`:284-299` sets no `check`/`help`/`warning`; `AppPasswordForm.jsx:54-56` then
shows no help or warning.

Repro / test gap: open Settings on a Microsoft backup and press "Test
connection"; a code appears. On a Fastmail backup, press it: the password form
has no "How to get one from Fastmail" link and, for Gmail, no app-password
warning. `SettingsView.test.jsx` never presses "Test connection" and never
asserts the help link.

Fix sketch: separate the two actions: a "Test connection" that mounts only the
Test step with the saved credential (and no sign-in form), and the sign-in
dialog for changing the credential. Fetch the address check (or carry
`help`/`warning` in `/status`) so the dialog's form gets the same help as the
wizard. If the sign-in dialog must stay, mount the Microsoft code only after the
person chooses "Sign in again".

### R-EW-15: `has_thumb` promises a preview only some images have

Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/mailbak/store.rs:1627` (cbe65151d), `luna/crates/lunad/src/api/mailbak/mail.rs:282` (764a7c7ce), `luna/web/src/components/files/mailbak/views/AttachmentsView.jsx:265-274` (dfab71209)

What: `/attachments` sets `has_thumb` when the MIME starts with `image/`, but
`/attachment/thumb` refuses `image/svg+xml` and returns 404 whenever the PNG
decoder cannot read the bytes (for example HEIC, which the image decoder does
not carry). The tile renders an `<img>` with no error handler, so those
attachments show a broken-image icon and lose the type label that the
non-thumb branch would have shown.

Why it matters: SVG attachments are exactly the kind of file a mail signature or
a small chart carries, and HEIC is the default iPhone photo format. The grid
looks broken rather than falling back to "SVG" or "HEIC".

Evidence: `store.rs:1627` (`has_thumb: mime.starts_with("image/")`);
`mail.rs:282` returns `no_preview()` for `image/svg+xml`; `AttachmentsView`
renders the `<img>` at `:265-274` without `onError`. The fake sets `has_thumb`
only on decodable images (`mailbak.js:190-198`), so dev never shows it.

Repro / test gap: attach an SVG or HEIC and open Attachments. No test covers a
failing thumb.

Fix sketch: compute `has_thumb` from the decodable raster formats only, or add an
`onError` that replaces the image with `typeLabel`; keep the server and fake in
step.

### R-EW-16: Two Settings writes can land out of order

Severity: P3
Confidence: medium
Where: `luna/web/src/components/files/mailbak/SettingsView.jsx:219-247` (cbe65151d)

What: `saveLater` clears the previous timer and starts a save 400 ms later, but
nothing waits for a save already in flight. If a PUT is slow (a busy drive, a
slow client, a large invalidate), the next toggle starts a second PUT while the
first is pending; HTTP does not promise that the older body arrives first. The
server writes whole settings, so the last request to arrive wins, even if it is
the older value. `savedRef` only skips an identical body; it cannot order two
different ones. The local draft shows the newer value either way.

Why it matters: a settings change can be silently lost, and the screen shows it
as applied. This is a narrow window (a 400 ms debounce plus an in-flight
request) but the fix is cheap.

Evidence: `saveLater` at `:232-247`; `saveNow` at `:219-230` has no in-flight
promise; `changeSettings` at `:249-257` merges into the latest draft and queues
the whole body.

Repro / test gap: delay `putSettings` by a second, toggle two switches 500 ms
apart, resolve the second request before the first, then GET settings. No test
serializes saves.

Fix sketch: chain saves on a promise (or keep one in-flight body and send the
latest after it resolves), or PUT only the changed keys so the control cannot
carry a stale value. Add a test that resolves two saves out of order.

### R-EW-17: Storage hides sender groups past 50, and People/sender filters build unbounded lists

Severity: P3
Confidence: high (cap), medium (the DOM cost in practice)
Where: `luna/crates/lunad/src/mailbak/store.rs:1756-1773` (cbe65151d), `luna/web/src/components/files/mailbak/views/StorageView.jsx:95-105,227-282` (cbe65151d), `luna/web/src/components/files/mailbak/views/AttachmentsView.jsx:109,124-130` (dfab71209), `luna/web/src/components/files/mailbak/views/PeopleView.jsx:98,126-148` (dfab71209), `shared/ui/components/common/Dropdown.jsx:428-433`

What: `/storage` groups senders with `ORDER BY SUM(size) DESC LIMIT 50` and
returns no total, so a person with more than 50 senders cannot see the rest; the
design note says storage "answer[s] whole results because the contract gives
them no paging". Separately, `/people` is uncapped by design, and the
attachments view pulls the whole list just to fill a sender dropdown whose
component renders every option; PeopleView renders every person row with no
search or paging, even though `/people` accepts `q`.

Why it matters: the tail of a large mailbox is exactly what a storage view is
for, and both the storage rows and the people list grow without a way to reach
or narrow them. The server already has the `q` parameter that the view never
sends.

Evidence: `store.rs:1756-1773` ends every grouping with `LIMIT 50`, and
`StoragePage` has no total (`:368-379`). `Dropdown.jsx:428` maps all `options`.
`PeopleView` never passes `q` to `usePeople`. The fake has 6 people and 6
sender rows, so neither cost shows in dev.

Repro / test gap: a fixture with 60 sender rows and 5,000 people; the 51st
sender is unreachable, and the dropdown inserts 5,000 list items. No large-list
test exists.

Fix sketch: page storage (offset/limit plus a total) and add Load more; give
People a search box and use `q`, or virtualize both lists; cap the sender
dropdown to a filtered search instead of every person. Correct the design note.

### R-EW-18: The Read-only wizard cannot finish

Severity: P3
Confidence: high
Where: `luna/web/src/components/files/mailbak/MailbakEditor.jsx:164-166` (337f1a394), `luna/web/src/components/files/mailbak/Wizard.jsx:102-291` (dfab71209), `luna/crates/lunad/src/api/mailbak/setup.rs` (`check-address` and `finish` use `CAP_EDIT`)

What: `MailbakEditor` renders the setup wizard whenever the state is `setup`,
regardless of `canWrite`. The wizard has no read-only branch; `AccountStep`
still asks for an address and calls `/setup/check-address`, which requires
`CAP_EDIT`. A Read-only Member opening a freshly created backup gets a
six-step-looking wizard and a permission error on the first field. Reconnect
handles the same case with "Ask someone with Write access to sign in again."

Why it matters: the first screen of a new backup is an impossible form, and the
error ("You need Write access to change this backup") only appears after typing.
A read-only person cannot tell whether they are meant to see the backup at all.

Evidence: `MailbakEditor.jsx:164-166` returns
`<Wizard file={file} canWrite={canWrite} />` without a `canWrite` guard, while
`:176` passes the same prop to the shell. `Wizard` only forwards `canWrite` to
the step components (folder/search toggles), not to the navigation or the
Account step. `open_file(..., CAP_EDIT)` guards the check in `setup.rs:94-103`.
The wizard test never renders it with `canWrite={false}`.

Repro / test gap: open a new zero-byte backup as a Read-only Member; type an
address. No test covers the read-only wizard.

Fix sketch: render a read-only notice for `state === "setup" && !canWrite`, as
Reconnect does, or disable the wizard's fields and hide Start with an explanation
that an Admin or Writer must finish setup.

### R-EW-19: A new deep link remounts the shell; the old message stays in the URL

Severity: P3
Confidence: high
Where: `luna/web/src/components/files/mailbak/MailbakEditor.jsx:174` (726066bb1), `luna/web/src/components/files/mailbak/MailbakShell.jsx:45-50` (1c421e5d0), `luna/web/src/hooks/useFileNavigation.js:73-81` (1c421e5d0)

What: the fix for "open a search hit at its message" keys the whole shell by
`initialMessageId`. A second deep link for the same backup therefore remounts
the shell, resetting the active view to Mail, the search text, the selection and
any open Settings. Conversely, when the person picks another message from the
list, nothing clears `?message=`, so a reload or a back navigation reopens the
old message; only a viewer-path change deletes the parameter.

Why it matters: the deep link works but is a sledgehammer, and the URL becomes a
stale second source of truth for the selected message. This is a state/reset bug,
not a crash.

Evidence: `MailbakEditor.jsx:174` (`key={initialMessageId ?? "no-message"}`);
`MailbakShell.jsx:45-50` seeds `view` and `selection` from it; `MailView` seeds
`selectedId` from `params.messageId`; `useFileNavigation.js:78-81` deletes
`message` only in the path-change branch of `onViewerPathChange`. Commit
726066bb1 added the key with no test.

Repro / test gap: open a search hit, switch to People, open another hit for the
same backup; the shell opens Mail and loses People. Select a different message,
reload; the first one opens. No shell/editor test passes `initialMessageId`.

Fix sketch: sync `initialMessageId` into the shell's selection with an effect
keyed by the id (no full remount), or have `MailView` accept an "open this id"
signal; drop the `message` parameter when `onSelect` runs (the shell can call
back into the navigation). Add a test for two deep links and for selecting a
different message.

### R-EW-20: Fake and contract coverage skip all mailbak routes and miss the generic and setup flows

Severity: P3
Confidence: high
Where: `luna/web/src/dev/contract/known-gaps.js:7-36,55-59` (896ae3808), `luna/web/src/dev/fake/mailbak.js:75-82,485-548` (896ae3808), `luna/web/src/dev/fake/handlers/mailbak.js:350-391,406-431` (896ae3808, touched 8c61f8700), `luna/web/src/dev/scenarios/*` (no mailbak), `DESIGN.md:418-425`

What: every one of the 28 mailbak routes is listed in `KNOWN_GAPS` with
`path: "*"`, so the contract checker can never fail on a shape difference in
this feature; any mismatch is filtered as a known gap. The `DESIGN` note says a
full run rewrites the fixture, but as of HEAD the whole route group is still
silenced. The dev fake also differs in ways that hide
the findings above: it maps every unknown domain to Fastmail instead of the
generic provider, it refuses `password === "wrong"` even though lunad never
tests a saved credential, it unpauses on credentials and turns an unpause with
no credential into `reconnect`, and it gives every subscription `key === addr`.
Its world is built lazily at a default `ready` state, no scenario seeds a
`.lunamailbak` file, and `seedMailbak` is exported but unused, so a backup
created in the dev app opens as a finished 48,212-message Fastmail account
instead of the wizard.

Why it matters: the contract is the only automated check that the UI and lunad
agree, and it is switched off for the whole feature. The fake is the only way to
use the feature in dev, and it cannot show setup, a generic server, a wrong
password, a partial subscription delete or a stopped backup's state.

Evidence: `known-gaps.js:55-59` maps every route to `path: "*"` with one reason;
`mailbak.js:75-82` ends `providerForDomain` with `return "fastmail"`;
`handlers/mailbak.js:384` rejects `"wrong"`; `:414-425` turns an unpause without a
credential into `reconnect`; `:388` unpauses on credentials; `mailbak.js:449-454`
has `key: addr`. Grepping `seedMailbak` finds only its definition; no scenario
mentions `mailbak`.

Repro / test gap: create an email backup in the dev app; it opens ready. Type a
custom-domain address; it is "Fastmail". Stop syncing, then sign in again; dev
says Connected, the real server stays Paused. Use a list with two sender
addresses; the fake cannot represent it. The contract run reports the routes as
known gaps, not mismatches.

Fix sketch: add a `files.scenarios.js` entry for a ready backup and one for a
fresh/setup backup (seed the world and a real file node), map unknown domains to
the generic provider (or drive it from a small MX-like table), mirror the server's
credential/state transitions, model one multi-address list and one inline image,
and remove each route from `known-gaps` as the fixture records it.

### R-EW-21: Copy that is false at the moment it is shown

Severity: P3
Confidence: high
Where: `luna/web/src/components/files/mailbak/SettingsView.jsx:279,367-374` (cbe65151d), `luna/web/src/components/files/mailbak/views/ReadingPane.jsx:230-232` (dfab71209), `luna/web/src/components/files/mailbak/views/StorageView.jsx:127-134` (cbe65151d), `luna/crates/lunad/src/mailbak/commit.rs:18-21,36,43-46`, `luna/web/src/components/files/mailbak/SettingsView.jsx:94` (cbe65151d), `luna/web/src/components/files/mailbak/views/FolderPane.jsx:55` (dfab71209)

What: the Settings account pill says "Connected" whenever the state is not
`reconnect` or `paused`, but a non-credential sync failure leaves the state
`ready` and stores a problem; the top strip then says "Needs attention" while
Settings says "Connected". "Last checked" is `last_sync_at`, which is only the
last successful sync, not the last attempt. The reading pane always says "to
you" even for Sent mail (where the account is the sender) and for a message the
account received only through Bcc. The Storage banner says the space "is freed
after that" when a Save only vacuums if the free pages exceed 15 percent of the
file; below that the space stays reclaimable until "Free up space". The Settings
back arrow is labelled "Back to mail" even when Settings was opened from People,
Attachments or another tab. The folder pane says "picked in settings", and the
design's own copy rule uses `Settings` with a capital. In setup, after the person
presses "Not right?" on a detected provider, the account card switches to "We
couldn't tell who hosts this mail" although it did and the person overrode it.

Why it matters: a screen that says a backup is connected while it is failing is
misleading in exactly the place a person goes to fix it. "To you" on Sent mail
is small but plainly untrue, and the storage claim sets an expectation the save
does not meet. These are copy/state bugs, not crashes.

Evidence: `SettingsView.jsx:279` (`needsSignIn = status.state === "reconnect"`)
and `:367-374` (the three pills); `store.rs:621-632` keeps `ready` for any
non-credential problem and `:644-652` stores that problem separately; `SyncPill`
shows it. `ReadingPane.jsx:230-232` prints "to you, {date}, {folder}".
`StorageView.jsx:127-134` promises the space is freed; `commit.rs:18-21,36,43-46`
only vacuums above 15 percent and otherwise returns `freed_bytes: 0`.
`SettingsView.jsx:94` (`aria-label="Back to mail"`). `FolderPane.jsx:55`.
`AccountStep.jsx:111` sets the override and `:155-161` shows the
"couldn't tell" card once `generic` is true.

Repro / test gap: make a sync fail with `cannot_reach_server`; the top pill says
"Needs attention", Settings says "Connected". Open a Sent message; it says "to
you". No test asserts the account pill for a problem state.

Fix sketch: give the account pill a problem branch ("Needs attention" plus the
problem message), rename "Last checked" to "Last successful check" or show both,
compute the recipient line from `to`/`cc` (and use "to {names}" or "from you" for
Sent), and label the back arrow for the view it returns to.

### R-EW-22: An address typed while the previous check is in flight is never checked

Severity: P3
Confidence: high
Where: `luna/web/src/components/files/mailbak/steps/AccountStep.jsx:56-98` (dfab71209)

What: `AccountStep` debounces the address check and guards it with an
`inFlight` ref. If the person types a second address while the first check is
still on the wire, the second debounce calls `runCheck` and returns immediately
because `inFlight.current` is set. The first response then returns early because
`addressRef.current` no longer matches, and clears `inFlight` in `finally`. No
effect re-runs after that (its dependencies are unchanged), so the second
address is not checked until the field loses focus. The person sees no spinner
and a disabled Continue, with no hint that a blur will start the check.

Why it matters: this is a validation race in the first step of setup. A slow DNS
lookup (the rule, not the exception) plus a typo correction is enough to leave
the step looking stuck. The workaround (click away) is not visible.

Evidence: `runCheck` at `:61-89` returns on `inFlight.current`; the success and
failure branches both return early when `addressRef.current !== nextAddress`;
the effect at `:92-98` is keyed on `looksValid, found, trimmed, runCheck`, none
of which change when the first request clears. The blur path at `:132-136` is
the only retry.

Repro / test gap: throttle the check to two seconds, type address A, then
address B 700 ms later. A's response arrives; B has no spinner, no result, and
Continue stays disabled until the field is blurred. No test types during an
in-flight check.

Fix sketch: when `runCheck` is blocked by an in-flight request, remember the
latest requested address and start it when the current one finishes (or abort
the old request with an `AbortController` and start the new one). Add a deferred
promise test for the second address.

### R-EW-23: The reading pane stages a whole conversation with one click and no notice

Severity: P3
Confidence: high
Where: `luna/web/src/components/files/mailbak/views/ReadingPane.jsx:159-171,258-268` (dfab71209)

What: "Delete from backup" in the reading pane stages every id in
`message.thread_ids`, not just the selected message: one click on a 30-message
thread stages all 30. The button label is singular, there is no count, and no
confirmation (the sender and left bulk actions do ask). The only feedback is the
`PendingBanner` in the conversation list, which is behind the reading pane on a
phone and not where the click happened. The staged rows are marked in the list,
but the reading pane shows no struck or pending state.

Why it matters: deleting a conversation is a bulk action that looks like a
single-message action. It is reversible through the list banner and never
commits without Save, which is why this is P3 rather than P2, but the label and
the missing notice misstate what the click does.

Evidence: `:159-171` builds `ids = threadIds.length ? threadIds : [message.id]`
and stages it; `:258-268` renders the button with the text "Delete from
backup". The `thread_ids` list is every held message in the thread
(`mail.rs` message route). `ReadingPane.test.jsx:87-95` asserts the stage call
for a one-message thread only.

Repro / test gap: open a thread with several messages and press "Delete from
backup"; the banner in the list counts them all. The test suite has no
multi-message thread.

Fix sketch: label the action with its scope ("Delete conversation (30
messages)") and either ask once or show the staged state and an Undo in the
reading pane itself. Add a multi-message thread test.

---

## Checked, no issue found

- **Message frame sandbox and sanitizer.** `sandbox=""`, no
  `allow-scripts`, `allow-forms`, `allow-popups` or `allow-same-origin`;
  `referrerPolicy="no-referrer"`; the CSP meta is inserted before the body; the
  server strips scripts, forms, frames, objects, `on*` attributes, remote
  images, stylesheets and `javascript:`/`vbscript:` URLs (`mime.rs:243-360`).
  A link can navigate the sandboxed iframe itself, but the frame is an opaque
  origin with no scripts, so this is a UX/claim issue, not an origin escape.
- **Raw `.eml` and attachment downloads.** They go through the mail API with
  `CAP_VIEW`; the server sets `Content-Disposition: attachment` and a content
  type; attachments are not rendered inline on Luna's origin; the thumbnail
  route serves a PNG only. The `.eml` link is a plain GET, as intended.
- **File-kind wiring.** `mailbak` is classified before `sqlite`/`text`, is not
  in `viewerNeedsSession` for signed-in users, and `createKinds` creates an
  empty file; the multipart upload path accepts a 0-byte file
  (`buffer_field_up_to` returns an empty `Vec`), which is what creates the
  schema on first open. Tests cover classification and creation.
- **Deep-link plumbing.** `?message=` is parsed as digits only, threaded
  through `FilePage -> DriveFileExplorer -> FileViewer -> MailbakEditor ->
  MailbakShell -> MailView`, and a numeric id reaches `/message`. The caveats
  are R-EW-19.
- **Query scoping and invalidation.** Every query key starts with
  `["mailbak", driveId, path]`, so two backups never share a cache; mutations
  invalidate the affected routes plus status/deletes; the conversation and
  attachment paging matches the server's 50/60 defaults and 200 cap; status
  polls at 5 s while running and 60 s when idle.
- **Sync state.** `/sync` marks the one-sync slot before returning 202
  (`scheduler::sync_now` -> `try_begin`), so the 5 s status poll and the disabled
  "Sync now" item are accurate; `commit` and `compact` answer `busy` while a
  sync runs and the frame surfaces the server's sentence.
- **Delete staging and Save.** Save is registered only for `ready`/`paused` and
  `canWrite`; the staged count is the dirty state; Save is disabled when clean;
  a paused backup still stages and commits; the frame's error dialog handles a
  failed commit.
- **Settings writes.** `PUT /settings` merges the fields sent and mirrors the
  schedule/pause into the drive registry; the GET shape matches the fake;
  folder selection writes both the meta list and the folder table.
- **Wizard happy path.** Address check -> provider/server/signin -> test ->
  folders -> schedule -> finish; the flat draft carries the fields, empty
  optional fields are dropped, the port is numeric (440d161cd), the test
  answer's folders seed the folders step, the fingerprint trust works in the
  wizard, and app-password help/warning are shown there. The test suite covers
  this path and the failed-test Back path.
- **Response shapes.** Status, settings, folders, conversations, message,
  people, person, attachments, subscriptions, events, storage, left and deletes
  match the server's structs, with the exceptions in R-EW-2, R-EW-15 and
  R-EW-17. Field names, nullability and error bodies (`{error, code}` plus
  `steps`/`fingerprint` on a failed test) are consistent.
- **Mobile navigation.** The phone bottom bar plus More sheet, the folder
  drawer, Back from a reading pane and Settings' back arrow all work in the
  test suite; no broken layout path was found.
- **Accessibility basics.** The iframe has a title; tabs use
  `role=tab`/`aria-selected` with arrow-key movement; attachment tiles use
  `aria-pressed`; modals carry titles; focus return is handled by the shared
  components. No blocking a11y defect (as opposed to the interaction gaps in
  R-EW-8) was found.
- **Design tokens.** The new views use `surface-primary`/`surface-secondary`
  and `text-primary`/`text-secondary`, set a backdrop with each background, and
  do not use bare `bg-primary`; existing component tests include the contrast
  check. The layout/contrast rules were not exhaustively audited beyond that.

## Test coverage notes

- No test exercises: a filtered Left "Delete all"; a subscription whose `key`
  differs from `addr`; Reconnect with a generic or Microsoft sign-in, or with a
  wrong password; Settings' Stop followed by another change; a certificate
  trust through Settings; a Read-only save-to-Files; a link guest opening a
  mailbak; a filter/search empty state; an all-day or TZID event; a thread with
  more than one older message; a 0-byte/inline-image message; an SVG
  attachment; two deep links for one backup; a settings save that resolves out
  of order; an address typed while a check is in flight; a multi-message thread
  deleted from the reading pane.
- `MailbakEditor.test.jsx` mocks the shell, so the shell's own deep-link and
  Settings-reset behavior is untested; `MailbakShell.test.jsx` mocks every view,
  so cross-view state is only tested at the shell boundary.
- The contract fixture skips all 28 routes (`known-gaps.js`), and the fake has
  no scenario or seeded file, so manual verification of setup, reconnect,
  error recovery and a stopped backup is not possible in the dev app.

## Design-doc claims that do not match the build

- `DESIGN.md:399-408` says the wizard's steps are "account, sign-in, test,
  folders, schedule, search and Photos". The actual `STEPS` are account,
  sign-in, test, folders, schedule, start; `SearchStep` exists and is used only
  in Settings, and the three index switches default on. The Start summary
  honestly says "Mail will show up in search and Photos. Change this in
  Settings", so the UI is not lying; the doc is.
- `DESIGN.md:297-302` says `/storage` answers whole because it has no paging;
  every storage grouping has `LIMIT 50` (`store.rs:1756-1773`).
- The `mime.rs` sanitizer comment (`:246-252`) says `cid:` images stay because
  the frame resolves them from the message's parts; the frame policy only
  allows `data:` and nothing resolves `cid:` (R-EW-7). `DESIGN.md` does not
  repeat the claim, but it also does not warn that inline images do not render.
- `DESIGN.md:418-425` says the fake "supports the setup, ready, reconnect and
  paused scenarios". The knobs exist on the world, but no scenario or seeded
  file uses them; the default world is `ready` (R-EW-20).
- `DESIGN.md:384-391` says the mail routes "need no editor session". That is
  true for a signed-in person and false for an anonymous link guest (R-EW-10).
- The rest of the design note - the file format, pragmas, credential store,
  state order, scheduler slot, provider table, API route list, error codes,
  virtual tree and the list/page defaults - matched the code I read.

# Email backup: implementation plan

Status: plan, 2026-11-29. Nothing below is built yet. The UI sketches are in `ui-sketches.html` next to this file (also published as an artifact). This plan builds the whole feature, not a first slice, in the phases below. Phases are ordered by dependency; each ends in a commit that passes `./ci check -r`.

## 1. What we are building

A `.lunamailbak` file type. One file per email account, a SQLite database that holds a backup of that account's mail, pulled over IMAP. It lives in Files like any other file, opens in the fullscreen editor frame like `.lunaform` does, and is first class everywhere Luna looks at files: global search, Photos, OCR, thumbnails, and permissions.

Decided with the user (see also the memory note `project_luna-email-backup`):

- One SQLite file per account. Messages are whole raw zstd blobs; an attachment index table sits beside them. Drive-backup recopy cost of a growing file is the user's to fix separately.
- Creating the file takes no configuration. First open runs a wizard; Settings later shows the same step components as cards.
- The registry of backup files lives in each drive's own microdb (`drives/drive_db.rs`), not in `luna.db`. Access follows file permissions: Read can view, Write can change settings and delete.
- Passwords and OAuth refresh tokens live in Luna's 0600 secrets store, keyed by the file's id, never in the file. A moved or restored file opens to Reconnect.
- Sync never deletes locally. Deleting from the backup is staged and committed by the editor frame's Save button; a tombstone stops the message coming back.
- Sign-in: app passwords for Gmail (no guarantee), iCloud, Yahoo, Fastmail; Microsoft device-code sign-in for Outlook; a generic provider for everything else. Sign-in is a pluggable layer. Nothing touches Luna Connect.
- Provider is derived from the domain's MX records. A domain with no usable MX records is rejected in setup.
- Views: Mail, People, Attachments, Subscriptions, Calendar, Storage, Gone from your account, plus Settings and the first-open wizard. A phone layout for each.
- Mail is indexed into global search (words and meaning), Photos, and OCR by default, with a toggle to exclude it from all indexing. Indexes live in the drive database. The file layer learns virtual entries so messages and attachments look like files to the indexers.

## 2. Calls still open

These need a decision before or during the phase that touches them. Each has a recommendation.

1. **IMAP client.** Write a small one in-house (about ten commands: `LOGIN`, `AUTHENTICATE XOAUTH2`, `CAPABILITY`, `LIST`, `SELECT`/`EXAMINE`, `UID SEARCH`, `UID FETCH`, `LOGOUT`) over `rustls`, or take a crate. Recommendation: in-house. `lunad` is a static musl binary on small boxes, the command set is tiny, and a crate would add an unreviewed parser for hostile server input. `rustls` and `webpki-roots` are already in `Cargo.lock` through `ureq`; promote them to direct dependencies at the same versions.
2. **MIME parsing.** `mail-parser` (pure Rust, Apache-2.0 or MIT) versus writing our own. Recommendation: use the crate, run it inside the existing sandboxed extractor pattern for untrusted input, and record it wherever the repo lists dependency licences after checking its licence file (`luna/docs/` only has `THIRD_PARTY_EUROOFFICE.md`, so find the right place first).
3. **MX lookups.** The static musl resolver cannot ask for MX records. Options are `hickory-resolver` or a small in-house UDP and TCP client reading `/etc/resolv.conf`. Recommendation: in-house, about 200 lines, because we need exactly one query type and no DNSSEC.
4. **Settings guessing for unknown providers.** Use a built-in provider table first, then the domain's own `autoconfig.<domain>` file and `_imaps._tcp` SRV records, then `imap.<domain>` and `mail.<domain>` on port 993. Do not call Thunderbird's central database: it would send the user's domain to a third party.
5. **Moved versus deleted (needs the user).** If a message disappears from a synced folder, that does not mean it was deleted: it may have been archived into a folder we do not back up. The "Gone from your account" view must be true. Plan: for each message that left a synced folder, search the account's other folders for its Message-ID in batches. Found elsewhere means "moved" and the message stays in Mail with a note; found nowhere means gone. The cost is extra IMAP searches after each sync that sees disappearances. The alternative is renaming the view "No longer in your backed-up folders", which is cheaper and always true. Recommendation: the search.
6. **Staged deletes are per file.** Pending deletions are stored in the file, so a refresh keeps them and Save commits them. Two people with Write access editing the same file see one shared pending list. Recommendation: accept; last Save wins.
7. **Journal mode.** The registry database uses DELETE journal mode to avoid sidecar files on drives. A `.lunamailbak` that is written by sync while read by the viewer needs the same care. Recommendation: rollback journal with short batched transactions, readers on separate read-only connections. Check `backup/scope.rs` (`is_sqlite_scratch`) so a `-journal` file is never backed up as a user file.
8. **Microsoft app registration.** One free Entra registration as a public client with `offline_access` and `https://outlook.office.com/IMAP.AccessAsUser.All`. The client id is compiled in. Check early whether the consent screen needs publisher verification, and test a personal Outlook.com account and an old Hotmail address. This is the one external account LibreLoom must keep alive.
9. **Fastmail Basic and Yahoo eligibility.** Fastmail Basic plans cannot use IMAP or app passwords, and Yahoo only offers app passwords to some accounts. Add a specific failure message for each in the test step.
10. **Out of scope.** The native Android app in `luna/mobile` gets no viewer here; this plan covers the web frame on a phone only.

## 3. Phases

### P1. File format and registry

Backend, no network.

- New module `crates/lunad/src/mailbak/` (grouped by domain like `backup/`, `photos/`). Submodules: `schema` (create and open), `store` (messages, folders, attachments, sync state, tombstones, pending deletes), `mime` (parse, attachment index, export to `.eml`), `registry`.
- Schema, all in the `.lunamailbak` file: `meta` (file id, account address, provider, schema version, model version for embeddings), `folders` (name, special-use role, uidvalidity, last uid, selected), `messages` (id, folder, uid, message-id, thread key, date, sender, recipients, subject, flags, size, gone state, moved-to, raw zstd blob), `attachments` (message, part path, name, type, size, blake3, inline flag), `tombstones` (folder, uid, message-id), `pending_deletes`. Headers and folders stay readable without decompressing blobs.
- A zero-byte `.lunamailbak` is valid. Opening one initialises the schema and registers it, so New -> Email backup creates an empty file and needs no server round trip.
- Registry table `mailbaks` in the drive microdb (`drives/drive_db.rs`): file id, relative path, creating Luna account, schedule, paused, last result, last error. Hooks for move, rename and delete modelled on `backup/drive_backup/ops.rs` (`on_moved`, `delete`), and a rebuild that rescans the drive for `.lunamailbak` files when the table is empty, modelled on `rebuild_from_manifests`.
- Per the repo rule for early development: no migrations, change the schema freely.
- Checks: `./ci check -r`. Unit tests are written but not run (see section 6).

### P2. Providers and sign-in

- `mailbak/provider.rs`: the built-in provider table (Fastmail, Gmail, iCloud Mail, Yahoo Mail, Outlook, Proton Mail marked unsupported) with host, port, sign-in method and help link. The help links are the vendors' own pages, checked 2026-11-29: Fastmail `https://www.fastmail.help/hc/articles/360058752854`, Gmail `https://support.google.com/accounts/answer/185833`, iCloud `https://support.apple.com/102654`, Yahoo `https://help.yahoo.com/kb/sln15241.html`. Unknown providers get a ChatGPT help link whose prompt contains only the provider's domain name, built as `https://chatgpt.com/?prompt=how%20to%20get%20imap%20app%20password%20<name>` and opened only when the person clicks.
- `mailbak/dns.rs`: MX lookup (call 3). Rules: no MX records, or a null MX (`0 .`), rejects the address in setup with a plain message; MX hosts map to providers by suffix (`aspmx.l.google.com` to Gmail, `*.mail.protection.outlook.com` to Microsoft, `messagingengine.com` to Fastmail, and so on); anything else falls to the generic provider. A mail filter in front of a mailbox will look unknown, so "Not right?" always lets the person switch to generic.
- `mailbak/imap/`: the client (call 1), blocking I/O in a worker thread like the other background workers, with connect and read timeouts, a literal size cap, and a response line cap. Certificate trust uses `webpki-roots`; the generic provider can pin a presented certificate fingerprint after the person confirms it.
- `mailbak/auth/`: `password` and `microsoft` (device code against `login.microsoftonline.com/consumers`, polling, hourly refresh, atomic save of every new refresh token). Both return a credential to the IMAP layer; the sync engine does not know which.
- Secrets: extend `secrets.rs` with per-file credentials at `{data_dir}/mail-credentials/<file id>`, mode 0600, atomic write, zeroize on drop. Deleting a registry entry deletes its credential.
- Error taxonomy: every failure maps to one of a fixed set (cannot reach server, certificate not trusted, sign-in refused, provider says app passwords are off, token expired or revoked, no mail servers for domain) with the plain-language text from the sketches. Revoked or expired credentials set the file to Reconnect; they never loop.

### P3. Sync engine

- A job kind in `jobs.rs` plus a scheduler that walks mounted drives' registries and enqueues due syncs. It runs in-process like other jobs, as the registry's recorded creating account. Memory behaviour follows `files/content/indexer.rs`: wait when free memory is low, one message batch at a time, a short pace between batches.
- Per folder: `UIDVALIDITY` check (a change resets that folder's state and re-matches by Message-ID, never deleting), fetch new UIDs in batches, commit per batch. Flags refresh for already-held messages.
- Disappearance handling per call 5: mark, check other folders by Message-ID, then either record `moved-to` or mark gone. Nothing is ever deleted by sync.
- Tombstones are honoured: a message with a tombstone is never downloaded again.
- Save (the commit of pending deletes): remove blobs, write tombstones, remove index rows, and compact the file with an incremental vacuum when a large share is free. A "Free up space" action runs the compaction on its own.
- Status the UI needs: last sync, counts, running state, next run, and a single current problem if any.

### P4. HTTP API, contract and fake lunad

- `api/mailbak.rs` (add to `api/mod.rs`), shaped like `api/forms.rs`. Access: view capability reads everything in the file; edit capability changes settings, stages and commits deletes, and triggers syncs.
- Endpoints, one group each: open and status; setup (address check with MX result, provider detection, test connection, folder list, save settings, Microsoft code start and poll); mail (conversation list, message, raw export); people; attachments (list, download, save to Files); subscriptions; calendar events; storage breakdown; gone; staged deletes (add, undo, list, commit); settings; sync now; stop syncing.
- Update the fake lunad in `web/src/dev/fake/handlers/` for every route, and either regenerate the contract or add a reasoned entry to `web/src/dev/contract/known-gaps.js`. Do not hand-edit `lunad-responses.json`.

### P5. Virtual entries and indexing

The largest phase, because every indexer today is keyed by a real path.

- A container reader in the file layer: a `.lunamailbak` lists virtual children with stable paths such as `Fastmail.lunamailbak/Inbox/<message id>/quote.pdf`, with size and time taken from the file. Reading a child's bytes goes through the reader. Access checks resolve to the container file, so a child is visible exactly to those who can see the file.
- Name index and search: virtual children appear in `files/search.rs` results with the same tiers ("Found in the text", "Close in meaning"), and a message result opens the message in the viewer.
- Content reader (`files/content/indexer.rs`): reads messages after cleaning (strip HTML, quoted reply history and signatures, dedupe threads) and attachment text through the existing sandboxed extractor and OCR. Stores `content_fts` and passage vectors in the drive database keyed by file id, so the file stays lean and rebuilds on a new drive.
- Photos (`photos/photos_indexer.rs`): attachment images enter the gallery from the container reader, with filters: real attachments only (not inline images), above a size floor, deduplicated by hash. Thumbnails come from bytes, not a path.
- Exclusion: generalise the gallery's folder exclusion marker (`photos/mod.rs`, `folder_excluded`) so a folder or a `.lunamailbak` can be excluded from all indexing (name, content, OCR, meaning, photos), while keeping the existing gallery-only toggle. Mail Settings exposes the same switches per file.
- Health check: extend `search_inside` and `meaning_search` rows to report mail indexing state.

### P6. Web UI

Built in `web/src/components/files/mailbak/` with `.jsx` files, JSDoc types, and a render test for every component (the contrast tests only guard what a test renders).

- File kind: add `mailbak` to `web/src/lib/fileKinds.js` and a create kind in `web/src/lib/createKinds.js` ("Email backup", empty initial bytes). Open it from `FileViewer.jsx` inside `FullscreenEditorFrame.jsx` with `canWrite` for people who can edit.
- Extend the frame in place (it is shared code): an optional `menuItems` prop so the phone menu carries Settings and Sync now beside Share, Close and Save, and a dirty state fed by pending deletes so Save turns solid and closing asks first.
- Wizard and Settings share step components (account, sign-in, test, folders, schedule, search and Photos). The wizard sequences them with Back and Continue; Settings shows them as `SettingsCard` and `SettingsRow` so settings search indexes them. The sign-in step has one component per method (app password, Microsoft code, server details) and a failure state for every error in the taxonomy.
- Views: Mail (folders, conversations, reading pane), People, Attachments, Subscriptions, Calendar, Storage, Gone from your account. One shared search bar and filter chips across views; every name links to its filtered view.
- Phone layout under 768px: bottom bar (Mail, People, Attachments, More), stacked list-then-detail, folder drawer, three-dot menu.
- Shortcuts through `useShortcut` only, with plain labels. Haptics come from the shared primitives; call `haptic()` only for custom surfaces.

### P7. Release, licences, docs

- Licence record: `mail-parser` and any other new dependency, in whatever place the repo uses for Rust dependency licences. Confirm the OS image still fits its slot; `rustls` is already present.
- `AGENTS.md` (luna): add the mail backup notes (file format, registry location, credential location, no Connect).
- `docs/email-backup/DESIGN.md`: a short as-built description once the code settles.
- Keep generated files (`results.json`, `fixture.json`, `lunad-responses.json`) out of feature commits.

## 4. Visual structure (non-negotiable for P6)

The UI must read as structure, not text. This follows the repo's design rules and the user's repeated direction.

- Build every screen from existing components before inventing layout: `SettingsCard` and `SettingsRow` for settings and the wizard's body, `CollapsibleSection` for secondary groups, `Toggle` for switches, `Dropdown` for choices, `ModalCard` and `ConfirmModal` for decisions, `PageNotice` for persistent state, `ToastContext` for results. If a shared component almost fits, extend it in `shared/ui`; never fork it.
- Layered surfaces: cards (`surface-secondary`) holding rows and lists (`surface-primary`), each with its own contrast. Every piece of text sits on a named surface.
- One fact per place: label and value rows, icon lists, status pills (`rounded-pill`), tables with a mono header row. No stack of prose paragraphs under a card. Two sentences at most for any copy.
- Identifiers (file id, certificate fingerprint, server address in detail views) go behind `InfoHint`; technical terms (IMAP, MX, app password, OAuth) get `TermHint` or a gloss in the sentence. Names and literals inside sentences use `InlinePill`. Navigation hints use `PathTrail`, for example `Settings -> Search and Photos`.
- Staged deletes, errors and Reconnect are states of the structure (a banner card, a row status, a disabled Continue), not extra sentences.
- Plain language per the repo's rules and its wall-of-shame table (use "Admin", "Read" and "Write" as listed); sentence case; no Unicode arrows; accent only for caution and danger; never bold mono.

## 5. Order and commits

P1 to P4 can be built bottom-up and tested through the fake lunad. P5 depends on P1 (container reader needs the file format) and is the riskiest, so start its spike (a virtual child listed in search and Photos) right after P1. P6 starts against the fake lunad once P4's contract is drafted. Commit at each phase boundary with conventional messages (`feat(luna): ...`), staging files explicitly because other sessions edit this checkout.

## 6. Verification

- After each edit, `./ci check -r` (format, vet, lint, typecheck, colour scan) is the whole loop. Tests are written alongside the code, but nobody starts a test run (`./ci run`, `cargo test`, `vitest`, `npm test`) unless the user asks or the release process requires it.
- Real-account checks the user will want to run before release: a Fastmail address on a custom domain, Gmail with an app password, iCloud, Yahoo, an Outlook.com and an old Hotmail address, a self-hosted server with a self-signed certificate, and a domain with no MX records.
- Wyse 3040 timing and memory for the first sync, the content reader and the meaning index are unmeasured; add them to `luna/perf/` when the engine exists.

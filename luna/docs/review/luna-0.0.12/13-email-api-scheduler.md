# Email backup: HTTP API, scheduler, registry, Files/search/Photos

Unit E4. Range `luna/v0.0.12` (5e8119744) to HEAD (0850cd91b), branch
`review/luna-0.0.12`. Read-only review: no builds, no tests, no source edits.

Files read in full or by targeted search: `api/mailbak/{mod,settings,setup,mail,views,deletes}.rs`,
`mailbak/{scheduler,registry,sync,commit,schema}.rs`, `jobs.rs` (mailbak sync),
`drives/drive_db.rs` (mailbaks table), `files/{mod,container,index,dav_fs,search}.rs`,
`files/content/indexer.rs`, `photos/{mod,photos_indexer}.rs`, `api/{files,photos,jobs}.rs`,
`auth.rs` (caps), `secrets.rs`, and the web side `components/files/mailbak/queries.js`.

The recon map `01-email-map.md` did not exist when this review started, so the map
below is from the code and `docs/email-backup/DESIGN.md`.

Worktree note: while this was being written, other agents had uncommitted edits
in `api/mailbak/setup.rs`, `files/container.rs`, `files/mod.rs`,
`mailbak/mime.rs`, `secrets.rs`, `db.rs` and `forms.rs`. All findings are stated
against `0850cd91b`; line numbers for `setup.rs` follow the current worktree.
The setup edit reworks which saved target a re-test uses but does not move the
blocking work off the worker (see R-EML-6); the container/files edits add
symlink refusal, which fixes the container half of R-EML-19 but not
`open_file`, and do not touch the scheduler or registry findings.

## Ranked findings

### R-EML-1: An email backup inside a private folder can never sync, and the next start deletes its credential
Severity: P1
Confidence: high
Where: `luna/crates/lunad/src/mailbak/scheduler.rs:202-205, 274, 361-366` and `luna/crates/lunad/src/mailbak/registry.rs:290-329` (introduced by `dfab71209`, registry by `aea4845e3`; cleanup hardened by `1933d320a`)
What: Registry rows store the drive-relative path the API was called with (the
logical path). Every Files/Photos/DAV reader resolves that path through
`private::disk_rel` (so `Private/Mail/x.lunamailbak` becomes
`.luna-<uuid>-<id>/Mail/x.lunamailbak`), but the scheduler and `sync_now` do a
plain `root.join(rel_path)`. For a backup inside a private folder that path does
not exist on disk, so `inspect` clears the plan and never starts a sync, and
`sync_now` fails to open the file. Worse, `rebuild_inner`'s cleanup loop does
`symlink_metadata(root.join(rel_path))`, gets `NotFound` for the same logical
path, and calls `delete`, which removes the row **and the saved credential**.
`scan` also skips private disk names (`Layout::is_luna_name`), so the row is
never rebuilt.
Why it matters: A user who keeps a sensitive mail backup in a private folder
(the natural place for it) gets no scheduled sync at all, "Sync now" fails, and
on the first restart after setup the backup is silently disconnected ("This
backup needs to sign in again") because the credential file was deleted from
`{data_dir}/mail-credentials/`. The same happens when an existing folder that
holds a backup is made private, or when a backup is moved into one.
Evidence:
- `Due::path()` is `self.root.join(&self.rel_path)` (scheduler.rs:203-205).
- `inspect` is `if !root.join(&entry.rel_path).is_file()` (scheduler.rs:363).
- `sync_now` is `Store::open_readonly(&root.join(rel_path))` (scheduler.rs:274).
- `rebuild_inner` deletes on `NotFound` (registry.rs:310-315) via `delete`, which
  calls `remove_credential` (registry.rs:231-235, 313).
- `scan` skips `Layout::is_luna_name(&name)` (registry.rs:345-347); a private
  disk name is `.luna-<uuid>-<26-char-id>`, which `marker::is_namespace_name`
  matches (luna-core/src/marker.rs:70-83).
- The rest of the code does map before touching the disk:
  `Container::open_in_drive` uses `crate::private::disk_rel` at HEAD
  (container.rs:164-167; the worktree edit uses `resolve_child_nofollow`, whose
  `walk_nofollow` applies the same rel mapper), and `resolve_child` applies the
  daemon's rel mapper (luna-core/src/path.rs:34-37, 58-96, 139-145).
Repro / test gap: Make a folder private, create `Private/Mail/Fastmail.lunamailbak`,
finish setup (the row and credential exist), then run one scheduler tick and one
`rebuild_from_scan`. Expected: the tick sees the file and the scan keeps the row.
Actual: the tick skips it and the scan deletes the row and credential. No test
covers a private folder: the scheduler tests (scheduler.rs:564-856) and registry
tests (registry.rs:420-675) only use ordinary paths.
Fix sketch: resolve the path with `crate::private::disk_rel(&root, &rel_path)`
(or `resolve_child`) in `Due::path`, `inspect`, `sync_now`, and the
`rebuild_inner` cleanup before touching the filesystem; keep the logical path in
the row for display. Better still, have the API hand `sync_now` the
already-resolved `abs_path` (see R-EML-11).

### R-EML-2: A folder larger than the per-run search window fails forever after a UIDVALIDITY change or an interrupted first sync
Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/mailbak/sync.rs:376-385` (introduced by `2e3ea95d6`), with `luna/crates/lunad/src/mailbak/store.rs:816-819`
What: `search_new_uids` searches at most `SEARCH_PER_RUN` = 200,000 UID numbers
per folder per run (sync.rs:67, 462-513). When the pass is incomplete and the
folder must be re-matched (`changed || previous.last_uid == 0`) and it already
holds messages, `sync_folder` returns an error **before** fetching anything.
But `set_folder_uidvalidity` has already persisted `last_uid = 0`, and
`set_last_uid` is never reached. On the next run `changed` is false, yet
`previous.last_uid == 0` is still true, so the same guard fires again. The run
always fails, `last_sync_at` is never written, and the scheduler retries every
15 minutes forever.
Why it matters: Gmail's All Mail commonly holds more than 200,000 messages. After
a provider migration that changes UIDVALIDITY, or after a crash during that
folder's first sync, the backup can never complete: every retry re-issues ~200
`UID SEARCH` commands and logs in again, the file's problem stays, and the
person sees an endless failure with no way forward except deleting the backup.
Evidence: the guard is `if !scan.complete && (changed || previous.last_uid == 0) && previous.held > 0 { return Err(Internal(...)) }`
(sync.rs:381-385); `set_folder_uidvalidity` writes `last_uid = 0`
(store.rs:816-819); `set_last_uid` is only called after the guard
(sync.rs:427-431). The comment claims "the next run picks up where this one
stopped", which cannot happen because nothing records `scanned_to`.
Repro / test gap: Seed a store with `held > 0`, `last_uid = 0`, and a scripted
IMAP server whose `UIDNEXT` is 300,001, then run `sync_file` twice. Both runs
return the same error and never fetch. The sync tests (sync.rs:855+) never use a
UID space wider than one window.
Fix sketch: on the incomplete pass, still fetch the UIDs already found and move
`last_uid` to `scan.scanned_to` (the comment's stated intent), or record the
partial scan in the folder row and let the next run continue from it without
re-arming the guard. Only refuse when re-matching would park live rows before
the pass has covered them; a partial fetch is safe.

### R-EML-3: A copied backup fights the original for one registry row and one credential; the scanner picks by path order and either copy's removal deletes the shared sign-in
Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/mailbak/registry.rs:84-101, 231-235, 263-269, 290-329` (introduced by `aea4845e3`; scan by `dfab71209`)
What: `mailbaks.file_id` is the primary key and `register` does
`ON CONFLICT(file_id) DO UPDATE SET rel_path = excluded.rel_path`, so two files
that share a `file_id` (any copy of a backup, on the same drive or another)
cannot both have a row. `rebuild_from_scan` walks files sorted by path and calls
`register` for each, so the lexicographically last path wins on every daemon
start; the comment's "the newest path owns the row" is not what happens. The
credential store is keyed by `file_id` too, and `delete`/`forget` remove the
credential by id, so deleting or trashing one copy disconnects the other.
Why it matters: A member who can read a backup and copy it (Files copy, DAV copy,
a filesystem copy made elsewhere) obtains a file with the same id and the same
saved sign-in. After a restart the scanner may bind the scheduled sync to their
copy, and that copy keeps pulling new mail from the original account with the
original password/token, into a file whose access is controlled by the copier,
even after the original owner revokes their access to the original. Trashing
either copy deletes the one credential, so the other opens to Reconnect. The
design acknowledges shared ids but not this consequence.
Evidence: the upsert at registry.rs:95-98; the sorted scan and register loop at
registry.rs:293-301 and 363; `delete` at 231-235; `forget` iterating ids at
263-269; the scheduler scans on the first tick of each process
(scheduler.rs:510-537).
Repro / test gap: Register `id-a` at `Mail/A.lunamailbak`, copy the file to
`Z/A.lunamailbak`, run `rebuild_from_scan`, then `forget("Mail")` and load the
credential for `id-a`. The row moves to `Z/`, and the credential is gone. No test
covers two files with one id; registry tests only use unique ids.
Fix sketch: key the registry by `(file_id, rel_path)`, or have the copy and
restore paths mint a fresh `file_id` in the copy's meta (which also forces a
reconnect on the copy, the safe outcome), and make a credential removal check
that no other live row for the id remains.
At minimum, make `rebuild_from_scan` preserve an existing row's path when the
file still exists, instead of letting sort order decide.

### R-EML-4: The scheduler keeps trying backups on read-only/full drives, logging in to IMAP before failing on the first write
Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/mailbak/scheduler.rs:542-555` (introduced by `dfab71209`)
What: `usable_drives` accepts `state == "as_is" || state == "readonly"`. A
`readonly` drive is one the health probe found unmounted read-only or one whose
write probe failed (drives/mod.rs:1042-1052), i.e. a full disk or a
remount-ro filesystem. A due backup on it still starts: `sync_file` opens the
store, reads settings and connects and signs in before its first write
(sync.rs:148-177, then `upsert_folder` at 374). The write fails, the run is
recorded as `error`, and `finish` schedules a 15-minute retry, forever. The
registry write that records the result also fails on the read-only microdb, so
the registry copy never reflects it.
Why it matters: A full drive produces an IMAP login and a `LIST` every 15
minutes for every registered backup, with no progress, plus a failed job row and
log noise. Providers rate-limit repeated logins. The person sees a backup that
is "checking" forever instead of a clear "this drive is full" message.
Evidence: the drive filter at scheduler.rs:549-553; `sync_file`'s order at
sync.rs:151-177; the retry at scheduler.rs:496-502; `finish` warning when the
registry write fails at 480-484.
Repro / test gap: Mark a test drive `readonly`, register a due backup, tick, and
count the IMAP connections; the current tests never set a drive state.
Fix sketch: exclude `readonly` from `usable_drives` (the read paths still work
because they do not use this list), or have `sync_file` return a distinct
"drive is read-only" error and have `finish` pause/plan-none for it instead of a
retry.

### R-EML-5: "Stop" and the pause setting do not stop a running sync, and a mailbak job cannot be cancelled
Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/mailbak/settings.rs:394-422`, `luna/crates/lunad/src/mailbak/sync.rs:157-165`, `luna/crates/lunad/src/jobs.rs:297-365` (introduced by `cbe65151d`, `dfab71209`; blocking-pool rewrite `146b60b05`)
What: `POST /stop` removes the credential and sets `paused`, but the sync only
reads `settings.paused` once at the start (sync.rs:159-165) and never checks a
cancel flag in the folder loop. `spawn_mailbak_sync` does not register a cancel
flag, so `DELETE /api/v1/jobs/{id}` returns 404 ("This copy or move is no longer
running") for a `mailbak_sync` job. A first sync of a large mailbox can run for
hours; there is no way for anyone, including an Admin, to stop it short of
restarting lunad.
Why it matters: The one control the UI offers, "Stop", does not do what its name
says: the run keeps writing to the file after the password is deleted (the
credential is already in memory) and keeps the drive and network busy. On a
metered or rate-limited provider that is a real cost, and on a laptop it is
unexpected I/O long after the person stopped the backup.
Evidence: `stop` at settings.rs:400-419 has no scheduler/job interaction;
`sync_file`'s only pause check at sync.rs:157-165; the folder loop 305-324 has
no cancellation; `JobManager::cancel` at jobs.rs:258-265 needs an entry that
`spawn_mailbak_sync` never inserts (jobs.rs:297-365).
Repro / test gap: Start a sync against a scripted server that stalls in
`UID FETCH`, call `POST /stop`, and observe the run continue. Scheduler tests
cover a backup that was paused before the run, never one paused during it.
Fix sketch: register a cancel flag with the job manager (or a per-file atomic
flag in the scheduler's `Shared`), check it between folders and between batches
in `sync_file`/`fetch_and_store`, and have `stop` set it. Return `busy` or a
clear "stopping" state from `/status` until the run exits.

### R-EML-6: Two wizard routes still block an async worker: SQLite in both, DNS and an HTTPS fetch in the test
Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/mailbak/setup.rs:98, 222, 249, 269` (commit `146b60b05` moved the other handlers; this one was missed), with `luna/crates/lunad/src/mailbak/dns.rs:50-51, 155-194`
What: `check_address` calls `open_file` directly in the async handler, and
`test_server` calls `open_file` and then `provider_for_test` (an MX lookup up to
5 s) and `host_and_port` -> `server_for` (the domain's autoconfig HTTPS fetch,
up to 10 s, plus `_imaps._tcp` SRV, up to 5 s) before it reaches
`spawn_blocking`. `open_file` can wait the store's 10 s busy timeout behind a
sync commit, and for a zero-byte file it writes the schema.
Why it matters: lunad runs two async workers (api/mailbak/mod.rs:31-36). A
generic-domain test with unresponsive DNS/HTTP parks one worker for up to ~20 s;
two concurrent requests make the whole daemon unresponsive, including health and
login. Any member with Write on any drive can create a `.lunamailbak` and call
`POST /setup/test` with a domain that never answers, repeatedly. This is exactly
the class of stall `146b60b05` set out to remove.
Evidence: `let _ = open_file(...)` at setup.rs:98; `open_file` at 222;
`provider_for_test(&domain, ...)` at 249; `host_and_port(...)` at 269;
`server_for` at 143-164; timeouts at dns.rs:50-51 and 163-164. The handler's
comment says "the file is not touched while the server is tested", but the
DNS/HTTP work is on the worker either way. (A concurrent, uncommitted edit in
this worktree reworks which host is tested; it still calls `open_file`,
`provider_for_test` and `host_and_port` on the async worker, so the stall
remains.)
Repro / test gap: `POST /api/v1/mailbak/setup/test` with `address=a@invalid.test`
and no host, and time a concurrent `/api/v1/health`. No test measures worker
blocking; unit tests only call the pure helpers.
Fix sketch: wrap the whole body of both handlers in `off_thread`, like the rest
of the feature, or move the provider/DNS resolution into the existing
`spawn_blocking` closure.

### R-EML-7: `rel_path` from the drive microdb is trusted on read, so a `..` row escapes the drive
Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/mailbak/scheduler.rs:202-205, 361-366` and `luna/crates/lunad/src/mailbak/registry.rs:52-69, 412-418` (introduced by `aea4845e3` / `dfab71209`)
What: `clean_rel` rejects `..` and is applied in `register` and in the rebuild's
cleanup, but `list` returns `rel_path` unchanged and the scheduler joins it
straight onto the mount point. A microdb row with
`rel_path = "../../other-drive/Mail/Fastmail.lunamailbak"` (or a leading `/`,
which `PathBuf::join` treats as absolute) makes `inspect`, `sync_now` and
`sync_file` open and **write** a backup outside the drive. The credential used
is the target file's own `meta.file_id`, so this is not credential theft, but it
breaks the jail the code explicitly documents.
Why it matters: The drive microdb lives on the drive and is writable by anything
that has the drive: another computer, a used USB disk, a restored backup. The
`clean_rel` comment says exactly this ("a row read from a microdb anyone can
write must never leave the drive"), and the read path does not enforce it. The
scheduler would sync the foreign file, record results under the row's id, and
show it in `/status` when opened by path. The `../` row is also never pruned by
the rebuild, because `clean_rel` returns `None` and the loop `continue`s
(registry.rs:307-309), so it persists.
Evidence: `list` at registry.rs:52-69 has no validation; `Due::path` at
scheduler.rs:203-205; `sync_now` at 274; `clean_rel` at registry.rs:412-418;
the cleanup skip at 307-309. The path passed to `registry::register` is also
the raw query value at scheduler.rs:283-285.
Repro / test gap: Insert a `mailbaks` row with `rel_path = "../outside/x.lunamailbak"`
next to a valid backup outside the mount point, tick, and watch the sync run.
`rebuild_drops_rows_whose_file_left_the_drive` only covers a plain missing file.
Fix sketch: apply `clean_rel` in `list` (or at every join) and skip/delete rows
that fail it, logging the path. Use `resolve_child` so symlinks and private
mappings are handled in one place.

### R-EML-8: Save/Free up space can race a scheduler-started sync; the busy gate only works one way
Severity: P2
Confidence: medium
Where: `luna/crates/lunad/src/api/mailbak/deletes.rs:202-208` and `luna/crates/lunad/src/mailbak/scheduler.rs:319-356` (introduced by `cbe65151d` / `dfab71209`)
What: `require_idle` checks `scheduler::running(file_id)` and then
`commit_pending`/`compact` run. Nothing stops the scheduler from calling
`inspect` and `start` in the gap between the check and the write, and a
`compact` (incremental vacuum) or a large commit can hold the write lock for a
long time. The sync's next batch waits the store's 10 s busy timeout and then
fails with "database is locked"; the run records an error and retries in 15
minutes. The same applies to `/deletes` staging (allowed during a sync by
design) which can hit the sync's transaction and return a 500.
Why it matters: Save is the frame's main action. A Save that starts just as the
minute tick fires can make the backup fail its next folder and produce a
misleading error, and "Free up space" on a multi-gigabyte file can make
`/status` and every conversation read wait 10 s and then answer 500 while the
vacuum holds the lock. Neither the design nor the tests cover the reverse
direction.
Evidence: `require_idle` at deletes.rs:202-208; commit/compact at 157-187;
`commit.rs:54-102`; the tick's start path at scheduler.rs:319-356, which has no
knowledge of an in-progress commit.
Repro / test gap: Hold a write transaction on the store (a long `compact`), then
run a scheduler tick; the started sync's first write fails. No test overlaps the
two.
Fix sketch: give the file a mutually exclusive "working" mark (the scheduler's
`Shared` slot is per file but only the scheduler knows it). Either take the
scheduler slot for commit/compact (they already run on the blocking pool) and
have the scheduler skip files with the mark, or set a `busy` meta row before
committing and check it in `inspect`. Make the sync retry the batch a few times
before recording a failure.

### R-EML-9: `/status` recomputes every count (including all recipients) every 5 s while a sync runs, and long list reads can starve the writer
Severity: P2
Confidence: medium
Where: `luna/crates/lunad/src/api/mailbak/settings.rs:73-143`, `luna/crates/lunad/src/mailbak/store.rs:681-691, 480-493, 2102-2121`, web poll `luna/web/src/components/files/mailbak/queries.js:24, 111`
What: `status_json` calls `store.counts()`, which runs six `COUNT(*)` queries
and `people_count()`. `people_count` builds the `appearances` CTE (union of
every message's `from`, and `json_each` of `to_json` and `cc_json`) and
de-duplicates in Rust, so its cost grows with every recipient on every message,
not with the number of people. The web polls `/status` every 5 seconds while
`running` is true, i.e. during the busiest period for the file. Separately, the
whole-result views (`/people` does the same CTE plus window functions over all
messages, store.rs:1296-1327) hold a SQLite read transaction for their duration;
with `journal_mode=DELETE` a reader blocks the writer's next commit, and the
sync's 10 s busy timeout is what it has.
Why it matters: A 200k-message backup makes each poll a multi-hundred-thousand
row scan, and the poll competes with the sync the pill is reporting on. Opening
People during a sync can block a commit past 10 s and turn a healthy sync into
an error, which then retries in 15 minutes. This is the "a list never waits on
a sync's write transaction" promise reversed, and nothing in the design or tests
covers it.
Evidence: `counts` at store.rs:681-691; `people_count` at 2102-2121;
`APPEARANCES` at 480-493; the status handler at settings.rs:73-93 and
`status_json` at 101-143; the web intervals at queries.js:24 and 111.
Repro / test gap: Time `/status` on a seeded 100k-message store with 5
recipients per message, with and without a concurrent writer. No performance
test exists.
Fix sketch: cache the counts in the file (a `counts` meta row updated at the end
of a sync) or count only `messages`/`pending_deletes` during a run and fill the
rest when it ends; compute `people_count` with a SQL `COUNT(DISTINCT ...)` over a
normalized recipient table instead of a Rust set. For the list routes, keep the
read short or accept that a large People query is a deliberate stall and gate
the sync on it (R-EML-8).

### R-EML-10: A `CAP_VIEW` read of a zero-byte backup opens it for writing
Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/api/mailbak/mod.rs:133-139` (introduced by `764a7c7ce`)
What: `open_file` treats a zero-byte file as a new backup and calls
`Store::open` (writable) even when the caller only holds `CAP_VIEW`, so
`GET /status`, `/settings`, `/conversations` and the views create the schema,
set the journal mode and change the file. On a read-only or full drive this
fails at open and comes back as the generic 500 "Luna ran into a problem"
instead of a clean "this backup has not been set up" or "this drive is full".
Two concurrent first readers also race on `CREATE TABLE`.
Why it matters: A reader mutates a shared file, which is contrary to the
Read/Write split the rest of the feature enforces, and a Read-only member (or a
drive that just filled up) gets an opaque 500 for an ordinary new file. The
design documents the behaviour, so this may be a deliberate trade; if it is,
the failure path still needs a sentence.
Evidence: the `empty || cap & CAP_EDIT` branch at mod.rs:133-138; `schema::open`
creates the schema and sets pragmas (schema.rs:140-155, 178-185).
Repro / test gap: `chmod` the drive read-only after creating a zero-byte
`.lunamailbak`, then `GET /status` as a Read member; expect 500 and an attempted
write. No route test covers a zero-byte file (unit tests call `status_json`
directly).
Fix sketch: create the schema in the create-kind/upload path (the web create
kind already knows it is making a backup), and make `open_file` return
`not_set_up` for a zero-byte read instead of opening writable. If the writing
open stays, map the open error to a plain "this drive is read-only" sentence.

### R-EML-11: `sync_now` uses the raw query path instead of the resolved file
Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/api/mailbak/settings.rs:382` and `luna/crates/lunad/src/mailbak/scheduler.rs:274, 283-285` (introduced by `dfab71209`)
What: The handler resolves the path, checks the capability and gets
`opened.abs_path`, then drops the file and passes `file.path` (the raw query
string) to `sync_now`, which joins it onto the mount point. `open_file` accepts
paths that `canonical_rel` normalizes (a leading slash, `//`, `./`); the join
does not, and `root.join("/Mail/x.lunamailbak")` discards the drive root. A
manual sync of a valid backup at `/Mail/x` therefore fails with a 500. The same
raw value is stored in the registry and in the job row.
Why it matters: A client that spells the path differently from the resolver gets
a sync that cannot start, a 500, and a registry row with a path the scheduler
also cannot open. It is the second half of R-EML-1's root cause: the API and the
scheduler do not agree on what a path is.
Evidence: settings.rs:360-383; `opened.abs_path` is available but unused for the
sync; scheduler.rs:259-274 re-resolves only the drive, not the file.
Repro / test gap: `POST /api/v1/mailbak/sync?drive_id=d1&path=/Mail/Fastmail.lunamailbak`
with a valid file. The route tests do not exist.
Fix sketch: pass `opened.abs_path` (and the canonical logical path) into
`sync_now`, and use the resolved path in the registry row too. Apply R-EML-1's
`disk_rel` at the same point.

### R-EML-12: A panicking sync skips `finish`, so it retries every minute instead of after 15
Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/mailbak/scheduler.rs:430-440, 456-505` and `luna/crates/lunad/src/jobs.rs:343-347` (guard added by `a3c30c6ea`)
What: `scheduler.finish(&due, &result)` is inside the closure handed to
`spawn_mailbak_sync`, and `SlotGuard` is created before it. On a panic the
guard releases the slot and `catch_unwind` records the job row, but `finish` is
never reached: no retry plan is stored and the file's registry result is not
updated. The stale plan (`at` already in the past) makes the next 60-second tick
start the same backup again. A deterministic panic therefore loops every
minute, each time with a full IMAP login, rather than the documented 15-minute
retry.
Why it matters: The sync is mostly free of `unwrap`s, so this is defensive, but
the code already pays for the panic path (the guard and `catch_unwind` exist
because a panic must not wedge the slot). The retry cadence should survive the
same failure.
Evidence: `start` at scheduler.rs:421-451; `finish` at 456-505; the panic
handler at jobs.rs:346-347; the plan is only updated in `finish`.
Repro / test gap: Make the runner panic in the scheduler test harness and tick
twice; the second tick starts it again immediately. No panic test exists.
Fix sketch: call `finish` from a drop guard or from the job closure after
`catch_unwind`, with a synthetic `Internal("the sync stopped unexpectedly")`, so
the retry plan is always set.

### R-EML-13: An attachment whose name is all digits maps an index hit to the wrong message
Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/api/mailbak/mail.rs:487-498` (introduced by `337f1a394`)
What: `message_id_under` takes the **last** numeric path segment of
`parent` + `name`. For a message hit that is the message id. For an attachment
hit, `name` is the attachment's file name; an attachment named `2024` (a
plausible name for a scanned document or a year folder exported as a file)
parses and wins over the message id in `parent`, so the hit is attributed to
message `2024`. A message with id 2024 then appears in a search it does not
match, or the real message is dropped.
Why it matters: It is a silently wrong search result: the conversation list
shows a message the person did not search for, and the real one may not appear.
It is cheap to trigger by mailing a file named with digits, and the mapping is
also used to decide the `message` kind for attachments.
Evidence: the `filter_map(part.parse::<i64>().ok()).next_back()` at
mail.rs:493-497; the test at 913-940 only uses `quote.pdf` and `x`.
Repro / test gap: `message_id_under("Fastmail.lunamailbak/Inbox/981", "2024", "Fastmail.lunamailbak")`
returns `Some(2024)`, not `Some(981)`.
Fix sketch: if `name` parses as an id, use it (a message hit); otherwise take
the last segment of `parent` and require it to parse. Keep the prefix check.

### R-EML-14: Statting a virtual folder loads its whole message list twice and ignores the no-count flag
Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/files/mod.rs:708-756` and `luna/crates/lunad/src/files/container.rs:335-369` (introduced by `cbe65151d`)
What: `virtual_stat` calls `container.stat(inner)`; for a folder, `stat` runs
`store.folder_messages(&folder.name)?.len()` to fill `children`, which loads
every message row in the folder. Then `virtual_stat` calls `container.list(inner)`
to count directories and files, which runs `folder_messages` again and builds
every entry. `stat_kind_at(drive, rel)` passes `count_children = false`, but the
virtual branch (`stat_at_ex`, files/mod.rs:807-809) dispatches to `virtual_stat`
before that flag is consulted, so the listing route pays the full cost for
counts it discards.
Why it matters: A stat of a 50,000-message folder allocates two full message
vectors just to say "dir, 50,000 files". Files/DAV clients stat folders
routinely; a PROPFIND or the Files API's own listing of a backup therefore costs
O(messages) in memory and time per call.
Evidence: `children: store.folder_messages(&folder.name)?.len()` at
container.rs:364; `store.folder_messages` builds `StoredMessage` rows
(store.rs, used by `list_messages`); the second listing at files/mod.rs:720-733;
the ignored flag at files/mod.rs:799-808.
Repro / test gap: Time `stat` on a folder with 100k messages. The container
tests use one message.
Fix sketch: add a `count_children` argument (or a `count` method) to the
container that uses `SELECT COUNT(*)`; make `stat_kind_at` pass it through.

### R-EML-15: The indexed-match merge decompresses and parses up to 200 raw messages per search
Severity: P3
Confidence: medium
Where: `luna/crates/lunad/src/api/mailbak/mail.rs:383-394, 400-429, 531-571, 592-597` (introduced by `337f1a394`)
What: On a `q` search, after the store's page, `merge_indexed_matches` first
re-runs the full conversation query with `limit = 200` (`word_matches`) to know
what is already shown, then for each content-index hit (up to
`INDEX_MATCH_LIMIT = 200`) calls `store.message(id)` and, for `flat` rows and
new threads, `snippet_of`, which reads the compressed raw message, decompresses
it and parses the whole MIME tree to produce a two-line snippet using bytes the
store already has in its `snippet` column.
Why it matters: One debounced keystroke can decompress and parse hundreds of
messages, each up to 64 MiB, on the blocking pool, with no memory guard like the
sync's. On a large backup the search box becomes multi-second and can spike
memory. The stored `snippet` column exists for exactly this row.
Evidence: `word_matches` at mail.rs:383-394; `merge_ids` at 400-429;
`snippet_of` at 592-597; `ConversationItem.snippet` is otherwise the stored
column.
Repro / test gap: Search a common word on a 100k-message backup and measure the
request. No performance test exists; the merge tests use three messages.
Fix sketch: pass the already-fetched page's ids into the merge instead of
re-querying, use `hit.snippet` for merged rows, and cap the number of merged
hits to the space left on the page.

### R-EML-16: There is no HTTP-level test for any mailbak route
Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/api/mailbak/*.rs` (no `tower::ServiceExt`/router test; introduced across `764a7c7ce`..`146b60b05`)
What: None of the 31 route handlers is tested at the router level. The module tests call
in-memory stores and pure helpers (`status_json`, `merge_ids`,
`message_id_under`, `selector_of`), so nothing exercises the auth guard, the
path jail, the `CAP_VIEW`/`CAP_EDIT` split, the zero-byte branch, a read-only
drive, a private folder, a cross-drive move, or the scheduler/commit overlap.
The tests that do exist cannot catch R-EML-1, 3, 4, 5, 7, 8, 10 or 11: each
requires a real drive row, a real file and a request.
Why it matters: The feature is the largest new surface in this range and its
failure modes are path/permission/race modes, which unit tests of the store
cannot reach. The design's known limits also hide the WebDAV delete and
copied-file cases, so a test suite is the only place these would surface.
Evidence: no `oneshot`/`ServiceExt` in `api/mailbak/`; the scheduler and
registry tests mount a drive but never a private folder, a read-only state or a
second copy of a file.
Repro / test gap: Add one request test per route group with `tower::ServiceExt`
against `api::router()`: 403 with no cap, 403 with view on a write, 404 on
`..`, 409 on a setup-less file, 202 on sync, 409 on a second sync, and a
read-only drive.
Fix sketch: a small fixture (temp drive, one user, one admin, one backup) and a
handful of `oneshot` tests; the store tests stay as they are.

### R-EML-17: The registry rebuild walks the entire drive on every start and is marked done even when it fails
Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/mailbak/scheduler.rs:510-537` and `luna/crates/lunad/src/mailbak/registry.rs:280-334` (introduced by `dfab71209` / `aea4845e3`)
What: On the first tick of each process, `rebuild_new` runs for every usable
drive. `rebuild_from_scan` walks every directory on the drive (skipping Luna's
names and symlinks) to find `*.lunamailbak`, opening each candidate read-only to
read its `file_id`. On a drive with a large media library that is a full-tree
walk per drive per restart for a feature most drives do not use. `rebuilt`
inserts the drive id **before** the scan, and `rebuild_from_scan` swallows an
error and returns 0, so a scan that fails because the medium is not ready is
never retried until the next restart.
Why it matters: Startup I/O on a slow USB disk delays the first syncs and
competes with drive detection. A transient failure leaves a lost registry
unrepaired for the process lifetime, which is the exact case the rebuild exists
for.
Evidence: `rebuild_new` at scheduler.rs:510-537; the `insert` before
`rebuild_from_scan` at 521-528; the error swallow at registry.rs:280-288.
Repro / test gap: Make `read_dir` fail on a subdirectory and tick twice; the
second tick does not rescan. No test covers a failing scan.
Fix sketch: insert into `rebuilt` only after a successful scan (make
`rebuild_from_scan` return `Result`), and consider reading `index_entries` for
the extension before walking, so a drive whose index already knows the files
does not need a full walk.

### R-EML-18: Deleting a backup does drive I/O and an fsync while holding the central database lock
Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/api/files.rs:1556-1558` and `luna/crates/lunad/src/mailbak/registry.rs:243-272, 389-393` (introduced by `aea4845e3`)
What: The Files delete route holds the `state.db` mutex across
`registry::forget`, which opens the drive's microdb, lists and deletes rows, and
for each row calls `remove_mail_credential` -> `fsync` of the data directory.
Every API request locks `state.db`, so a delete of a folder containing backups on
a slow drive stalls all requests for the duration.
Why it matters: It is the established pattern in this codebase to drop the
central lock before drive I/O (`mirror_registry` and `register_backup` both do
it). A delete of a large folder or a slow USB drive is a visible freeze of the
whole UI, and the mailbak hook is the new part that adds the second microdb open
under the lock.
Evidence: the hook at api/files.rs:1556-1558; `forget_inner` at
registry.rs:249-272; `delete` at 231-235; `remove_credential` at 389-393.
Repro / test gap: No test measures lock hold time; a delete test with a
blocking filesystem would show it.
Fix sketch: copy the drive row and drop the lock, like `mirror_registry`; run
`forget` on the blocking pool.

### R-EML-19: The container and mail readers follow a symlinked `.lunamailbak`, and access is checked on the link path, not the private target
Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/files/container.rs:164-167`, `luna/crates/lunad/src/files/mod.rs:674-687`, `luna/crates/lunad/src/files/mod.rs:1081-1110`, `luna/crates/lunad/src/api/mailbak/mod.rs:107-139` (introduced by `cbe65151d` / `a5050d0c6`). Ranked here rather than with the other P2s because it was confirmed late and the worktree already patches the container half.
What: At HEAD `mailbak_virtual_at`, `mailbak_listable_at` and
`Container::open_in_drive` resolve the container with `private::disk_rel` and
then `std::fs::metadata(root.join(...))` / `Container::open`'s `fs::metadata`,
all of which follow a symlink. `open_file` uses `files::file_path` ->
`resolve_child`, which also follows a link whose target is inside the drive.
Capabilities are checked on the **link path** (`has_cap` -> `caps_on_path`), and
`private_wall` is evaluated on that path too, never on the canonical target. For
a member holding a grant on the drive root (or a folder above the link),
`grant_covers_canonical` resolves the request to the target, finds it inside
the root and under the grant, and returns view, so the private item's owner
check is skipped. The Files content route, the Photos preview and every
`/api/v1/mailbak/*` route then serve the private backup's mail.
Why it matters: Private folders are the product's promise that even another
Admin cannot read a member's files over REST. A housemate with brief physical
access to a USB drive (or anyone who can prepare a drive that is later plugged
in) can place `Shared/Family.lunamailbak` as a link to another member's private
backup under the drive's private disk name; any member with a drive-root grant
can then open or download it through the mail API or Files, and the private
wall never sees the target. The name and content indexers do **not** ingest it
(a symlink entry has `kind = "symlink"`, and `container_files` filters
`kind == "file"`), and the Photos walk skips non-file entries, so search and
the gallery stay clean; this is a read-path bypass, not an indexing leak.
Evidence: `Container::open_in_drive` at container.rs:164-167 (HEAD);
`mailbak_virtual_at`/`mailbak_listable_at` at files/mod.rs:674-687 (HEAD);
`file_path`/`resolve_any_at` following links at files/mod.rs:1081-1094 and
645-664; `caps_on_path` mapping the virtual child to the link path and calling
`member_row_caps` on it at auth.rs:1332-1338 and 1592-1621;
`grant_covers_canonical` at 1657-1695. The worktree edit replaces the three
container helpers with `resolve_child_nofollow` and adds
`a_symlinked_backup_is_not_opened_from_a_drive`, but `open_file`'s
`files::file_path` still follows links, so the mail API remains reachable
through a link.
Repro / test gap: On one drive, make a private folder with a backup, symlink
`Shared/x.lunamailbak` to the private backup's disk path
(`.luna-<uuid>-<id>/Mail/x.lunamailbak`), grant a non-admin member the drive
root, and call `GET /api/v1/mailbak/status?path=Shared/x.lunamailbak`. At HEAD it
answers instead of 403. No symlink test exists at HEAD; the worktree adds one for
the container only.
Fix sketch: resolve the container (and `open_file`'s file) with a no-follow walk
and check the private wall on the canonical path, or forbid symlinked backups by
rejecting any symlink component in the mailbak/virtual paths. Keep the worktree's
`resolve_child_nofollow` change and extend it to `files::file_path` for
`.lunamailbak` targets, or make `caps_on_path` canonicalize the path *before*
`private_wall` so a link cannot stand for a private target.

## Checked, no issue found

- **Route auth and caps.** `api::router()` is entirely under `auth::guard`
  (main.rs:802-814, api/mod.rs:45-75). Every mailbak handler goes through
  `open_file`, which checks the extension, `has_cap` for `CAP_VIEW`/`CAP_EDIT`,
  then resolves the file; a write route cannot be reached with view alone.
  `caps_on_path` maps a virtual child to its container before the private and
  trash rules (auth.rs:1332-1338, 1544-1554), so a message or attachment answers
  exactly to the backup's grants.
- **Path jail.** `open_file` uses `files::file_path` -> `resolve_any` ->
  `canonical_rel` (rejects `..`, backslashes, absolute) and `resolve_child`
  (canonicalizes, requires the result under the root, applies the private
  mapper). The returned `abs_path` is canonical, so a symlink swap after the
  check cannot redirect the open. Following a link to a private target is the
  exception at HEAD, tracked as R-EML-19; the worktree patches the container
  half, not `open_file`.
- **Credential store.** `mail_credentials_path` restricts the id to ASCII
  alphanumerics, `-`, `_`, length <= 64, before joining it to the data dir, and
  rejects a malformed id (secrets.rs:446-452); files are written atomically with
  mode 0600 and zeroized on drop. The file id comes from the file, but this
  check makes `../` impossible.
- **Download/attachment safety.** `download` and `inline_image` set
  `nosniff`, `Content-Disposition: attachment` for any non-inline-safe MIME and
  `private, no-store`/`max-age=60`; `inline_safe` (files/mod.rs:1485-1493)
  refuses `text/html` and SVG, so a hostile attachment cannot execute on the
  Luna origin. `content_type` rejects control characters and `;`.
  `serve_virtual_bytes` follows the same rule for the Files content and Photos
  preview routes.
- **`save_attachment`.** Requires `CAP_UPLOAD` at the destination (not just view),
  canonicalizes `dest_dir` through `dest_dir_create`, sanitizes the file name
  (strips separators, control characters, leading dots, 180-char cap), writes a
  temp then installs with no-overwrite, and uses the drive's own temp name. The
  name clash path can return a 500 instead of retrying with ` (2)`, but that is
  a race, not a permission hole.
- **One-sync slot.** `Shared::try_begin` and the `JobManager` mailbak slot are
  both taken before a run, `SlotGuard` releases the shared slot on the unwind
  path (jobs.rs:343-362, 1481-1489), and `/status` asks `running(file_id)` per
  file. A second manual sync while another backup runs gets `Busy` -> 409.
- **Due-time math.** `next_run_after` returns now for a never-synced backup,
  `None` for `manual`/unknown, and the scheduler re-reads the file's own
  schedule each tick, so a settings change applies without a restart. A retry
  plan beats a shorter schedule until it passes. `/status` falls back to the
  file's schedule before the first tick (`next_run_for`).
- **Registry move/rename.** `on_moved` filters with `path_contains`, which is
  component-aware (`Mail` does not match `Mailer`), follows a folder and a file
  on the same drive and across drives, and copies `created_by`, schedule, pause
  and last result to the target row. `repathed` slices only after that check.
- **Search and the backup's switches.** `mail_pass` results are filtered by
  `excluded_from_search` (files/search.rs:180-184, 379-389), which calls
  `photos::excluded_from`; that reads the backup's `index_search` and any
  `.noindex` above it, so the in-backup switch is honoured for the name pass as
  well as the content pass. A hidden backup file is excluded by `e.hidden = 0`.
- **Photos.** Only real (non-inline) attachments, still-image formats and files
  >= 32 KiB become photos; blake3 dedupe keeps one row per picture;
  `index_photos` and `.nomedia` keep a backup out; deleting a backup removes its
  rows; a per-file refresh is debounced by `MAILBAK_SETTLE`.
- **Content indexing.** `excluded_from` is consulted per file and per container
  (`backup_indexing` caches the switches by size+mtime), the message body is
  capped at 64 MiB, and the same `Container` is reused for the pass. The
  indexer does not open SQLite for writing inside the backup.
- **DAV read-only.** `open` rejects write options inside a container,
  `create_dir`/`remove_*`/`rename`/`copy` reject a path inside one, and every
  virtual node resolves its capability on the container file.
- **`/status` state machine.** The order (reconnect, paused, setup, ready) and
  the exposed fields match the design; `can_edit` is the second `has_cap` on the
  same path; a zero-byte file answers `setup` with no server fields.

## Lower-confidence observations (not ranked as findings)

- **Cache headers.** The byte routes set `Cache-Control`; `/message` (which
  returns the full text and sanitized HTML), `/conversations` and `/status` set
  none. A browser normally will not heuristically cache a response without a
  validator, so this is a hardening note, not a leak I could demonstrate.
- **A folder named `x.lunamailbak`.** `dav_fs`'s container branch tests only
  `container::split_ref` (dav_fs.rs:1035, 1081, 1130), not `is_file`, so a
  directory whose name ends in the extension cannot be listed over WebDAV (the
  container open fails and the route answers a general failure). The Files API
  is fine because `mailbak_listable_at` checks `metadata.is_file()`.
- **Virtual listing before the trash check.** `list_dir_unstamped` returns the
  virtual listing before `is_internal_temp`/trash checks (files/mod.rs:418-429).
  A backup sitting in the real trash directory can be listed through its hidden
  `.luna-<uuid>-trash` name by anyone with view on that path, without the trash
  origin check. The name is returned to the person who deleted the item, so the
  audience is limited; it is still a second route around the trash rules.
- **`/setup/test` as a network probe.** The route connects to any host and port
  from the daemon and reports `cannot_reach_server` vs
  `certificate_not_trusted` (with the fingerprint), so a member with Write can
  map the LAN and identify internal TLS services. This is inherent to the
  generic-provider feature; it deserves a deliberate decision, not a silent
  pass.
- **Jobs wording.** A mailbak job cannot be cancelled (R-EML-5), and the 404
  sentence says "This copy or move is no longer running" for an email backup.
  The web does not render `mailbak_sync` rows at all, so the wording is only in
  the API.

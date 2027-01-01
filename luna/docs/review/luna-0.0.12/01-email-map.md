# Email backup: end-to-end map, threat model, review units

Scope: `luna/v0.0.12` (5e8119744) through HEAD 0850cd91b, branch `review/luna-0.0.12`. Read-only recon; design docs are claims to verify. Paths are repo-relative.

## 1. Data flow

1. Web: `createKinds.js:182-193` creates an empty file (no bytes); `FileViewer.jsx:35,46,490` lazy-loads `MailbakEditor`; `api.js:22-30` sends `drive_id`/`path`; `queries.js:108-111` polls `/status` every 5 s while running, else 60 s.
2. API: `api/mod.rs:60` merges the router; `main.rs:802-806` puts it behind `auth::guard`. `api/mailbak/mod.rs:94-147` (`open_file`) checks the `.lunamailbak` extension, resolves through the path jail (`files/mod.rs:1081`), checks `CAP_VIEW`/`CAP_EDIT` (`auth.rs:1625`; virtual paths map to the container at `auth.rs:1340`), then opens `Store` read-only or writable (`schema.rs:140,159`).
3. Setup: `setup.rs:589` (`finish`) writes meta (`store.rs:555`), saves the credential (`secrets.rs:379`), registers the drive row (`registry.rs:84`). `setup.rs:216` (`test_server`) connects via `Client`/`TlsStream`; `setup.rs:88` resolves MX (`dns.rs:113`).
4. Sync: `scheduler.rs:319` tick -> `:421` start -> `jobs.rs:297` blocking job -> `sync.rs:112` (`sync_file`) -> `read_config` (`:199`, loads credential) -> `tls.rs:59` -> `client.rs:97` -> per folder `sync.rs:362` -> `mime.rs:124` parse -> `store.rs:858,2205` insert -> SQLite built by `schema.rs:41`.
5. Read: `mail.rs:140,170` -> `store.rs:949,1109` -> `mime.rs:195` export, `mime.rs:254` sanitize -> JSON; the browser renders HTML in a sandboxed iframe with `default-src 'none'` (`views/MessageBody.jsx:1-35`).
6. Virtual/index: `files/index.rs:722,748` -> `container.rs:314,428`; content text `content/indexer.rs:569,605,648`; photos `photos_indexer.rs:457,549,598`; search `search.rs:450,556` and `mail.rs:356`.
7. Credential: `meta.file_id` (`mod.rs:76-80`) keys `{data_dir}/mail-credentials/<file id>` (`secrets.rs:446-456`). The file never holds a password or token (`schema.rs:1-20`).

## 2. Endpoints

All routes require an authenticated `CurrentUser` via the guard; none is public or link-authenticated. `drive_id`/`path` are query parameters. Reads need `CAP_VIEW`, writes `CAP_EDIT`; `open_file` rechecks both and the extension. A zero-byte file opens for write even on a read (`mod.rs:133-139`).

| Method/path | Handler | Cap | Validation / result |
|---|---|---|---|
| GET `/status` | `settings.rs:68` | VIEW | No paging; `status_json` from meta+scheduler (`:101-143`); exposes host/port/username to any viewer |
| GET `/settings` | `settings.rs:175` | VIEW | Six `Settings` fields (`store.rs:568`) |
| PUT `/settings` | `settings.rs:239` | EDIT | Optional fields; schedule whitelisted (`registry::SCHEDULES`); folder names not checked; mirrors schedule/pause to registry (`:272`) |
| GET `/folders` | `settings.rs:316` | VIEW | Whole list |
| POST `/sync` | `settings.rs:354` | EDIT | Refuses setup/reconnect; needs file id + credential; drops store, calls `sync_now`; `202 {}` |
| POST `/stop` | `settings.rs:394` | EDIT | Refuses setup; deletes credential, pauses, clears problem; does not cancel a running sync |
| POST `/setup/check-address` | `setup.rs:88` | EDIT | Address split at last `@`, domain non-empty/no whitespace; MX and optional autoconfig; returns provider/server/help; stores nothing except zero-byte schema |
| POST `/setup/test` | `setup.rs:216` | EDIT | address/signin/password/username/host/port/security/fingerprint; only tls (`:937`); arbitrary host/port; password optional and falls back to saved credential (`:390-425`); returns steps/folders or failure+fingerprint |
| POST `/setup/microsoft/start` | `setup.rs:477` | EDIT | Ensures file id, calls Microsoft, stores device code in a process map keyed by file id; returns user code/URL/expiry |
| POST `/setup/microsoft/poll` | `setup.rs:508` | EDIT | Looks up code by file id; saves refresh token on success; returns waiting/done/expired/denied |
| PUT `/setup/finish` | `setup.rs:589` | EDIT | Validates provider id/support, signin, non-empty folders, schedule; no host/port/folder-existence check and no provider/address match; saves meta+credential and registers |
| PUT `/setup/credentials` | `setup.rs:729` | EDIT | Requires saved address+signin; optional password; accepts host/port/username/security/fingerprint and clears the problem without re-auth (`:774-793`) |
| GET `/conversations` | `mail.rs:140` | VIEW | folder/q/from/year/flat/offset/limit; `q` unbounded (4 LIKE binds per word, `store.rs:980`); limit capped 50/200 |
| GET `/message` | `mail.rs:170` | VIEW | `id>0`; headers, text, sanitized HTML, attachment index, thread, left/pending |
| GET `/message/raw` | `mail.rs:225` | VIEW | `id>0`; `.eml` download, `message/rfc822`, no-store |
| GET `/attachment` | `mail.rs:255` | VIEW | `id>0`; decodes by stored part path; MIME filtered for CRLF/`;` (`:759`), attachment+nosniff |
| GET `/attachment/thumb` | `mail.rs:272` | VIEW | image/* only, SVG refused; 320 px PNG; image budget (`:816-834`) |
| POST `/attachment/save` | `mail.rs:294` | EDIT src + UPLOAD dst | id/dest_drive_id/dest_dir; sanitized leaf name, " (2)" clash; temp+rename; returns saved_path |
| GET `/people` | `views.rs:173` | VIEW | q/sort (unknown falls back); whole list |
| GET `/people/detail` | `views.rs:190` | VIEW | non-empty key; 404; whole detail |
| POST `/people/merge` | `views.rs:225` | EDIT | >=2 non-empty keys; writes `meta.people_merges` |
| GET `/attachments` | `views.rs:255` | VIEW | kind/from/year/sort/offset/limit; 60 default, 200 cap |
| GET `/subscriptions` | `views.rs:275` | VIEW | sort; whole list |
| GET `/events` | `views.rs:293` | VIEW | optional from/to; whole list |
| GET `/storage` | `views.rs:314` | VIEW | by sender/year/folder/largest; grouped rows LIMIT 50 each |
| GET `/left` | `views.rs:332` | VIEW | folder/year/offset/limit; page |
| GET `/deletes` | `deletes.rs:100` | VIEW | pending ids/count/bytes |
| POST `/deletes` | `deletes.rs:114` | EDIT | ids > sender > left; requires not setup; stages |
| POST `/deletes/remove` | `deletes.rs:134` | EDIT | same selector; unstages |
| POST `/deletes/commit` | `deletes.rs:157` | EDIT | requires started + scheduler-idle; tombstones then deletes; removed/freed |
| POST `/compact` | `deletes.rs:174` | EDIT | requires started + idle; incremental vacuum; freed_bytes |

## 3. Credentials and identity

- Kinds `password` and `microsoft_refresh` (`password.rs:19-22`); `Credential` zeroizes on drop and hides both Debug (`:29-44`). Writes go through `write_private_file` (`secrets.rs:379-398`): 0600 temp, rename, folder 0700 (`:461-476`), so a crash leaves old or new, not a mix. Empty/unknown-kind credentials are errors (`:403-426`); a missing file is `None` (moved/copied case). Crash-left `.tmp-*` files are not cleaned.
- `file_id` is created on first write (`setup.rs:898-924`) and copied with the file. It is the only key to the credential and registry. Copies share it; the newest registry path wins (`registry.rs:84-100`). Files-API deletion removes the credential (`registry.rs:231-235`); WebDAV deletion does not until a restart rebuild (`:243-272`, `api/files.rs:1557`).
- High-value concern: the credential is bound to a value inside a user-writable file, not to host, TLS identity, registered path or owner. `/setup/test` and `/setup/credentials` accept a new host while reusing the saved secret; a copied/planted `file_id` resolves to the same secret. A member with Read can copy a backup, gain Edit on the copy, and have Luna send the saved password or Microsoft access token to an attacker host; `/stop` on the copy can delete the original's credential. This is F1/F2.
- Microsoft: each rotated refresh token is written before the access token is used (`microsoft.rs:237-282`), but a sync in flight when `/stop` deletes the file can recreate it afterwards (`:277`, `settings.rs:408`).
- `state()` reads only `last_error_code`, `paused`, and address (`store.rs:621-633`). A moved file with no credential and no prior error reports `ready`, not `reconnect`; only a sync sets `needs_reconnect` (`sync.rs:815-829`), contradicting DESIGN.md:84-86 and delaying the reconnect card.
- Credential-class errors collapse to `needs_reconnect` (`sync.rs:798-829`); others keep their code. `Internal.message()` hides detail (`errors.rs:103-108`), but the version-refusal detail contains the path and is only logged/Displayed (`schema.rs:192-197`). Server reply text reaches logs via `protocol()` (`client.rs:605-610`), not the user contract.

## 4. Sync, scheduler, jobs

- One sync per process, held twice: `scheduler::Shared.running` (`scheduler.rs:126`) and `JobManager.mailbak` (`jobs.rs:368`). `SlotGuard` releases on panic (`scheduler.rs:106`) and the job catches unwind (`jobs.rs:346`); the second start is `busy`.
- The scheduler ticks every 60 s on the blocking pool, one tick at a time (`scheduler.rs:227-242`); a tick rebuilds a drive registry once per process (`:510-537`), then starts the earliest due ready backup (`:319-357`). Never-finished is due now; `manual` never; paused/reconnect/setup skipped.
- Failure: retry after 15 min (`scheduler.rs:42,456-503`); credential failures wait for the person. A run keeps earlier folders' commits, records only the last problem, and never retries inside the run; `last_sync_at` moves only on full success (`sync.rs:178-193`). `sync_now` (`:252-301`) shares the slot, re-registers a lost row, and does not require ready (a paused `sync_file` returns early).
- Registry: add/repath (`registry.rs:84`), follow moves on/off a drive (`:144-218`, hooked at `access.rs:361-363`), forget a path that left Files (`:243-272`), drop rows whose file is missing on rebuild (`:290-327`). Copy has no hook; it appears at the next open/manual sync/rebuild. `rebuild_inner` deletes the credential on `NotFound`; a transient USB mount miss is treated as proof (P2, verify).
- `inspect` joins `entry.rel_path` without `clean_rel` (`scheduler.rs:361-366`); only writes validate it (`registry.rs:412`). A crafted microdb can point the scheduler outside the drive (`sync_now` uses the API path, not the row).
- Limits: `SEARCH_CHUNK=1000`, `SEARCH_PER_RUN=200_000`, `BATCH=50`, `INSERT_BATCH=200`, `MAX_LINE=64 KiB`, `MAX_LITERAL=64 MiB`, `MAX_REPLY_BYTES=256 MiB`, 10 s SQLite busy timeout. The 50-message batch and 256 MiB reply cap conflict: 50 x 6 MB exceeds the cap (`sync.rs:43,606-644`; `client.rs:40-45,397-447`), that folder never advances `last_uid`, and each 15-min retry repeats it (F3).
- No cancellation for a running sync; `logout` is best effort (`client.rs:302`); `/stop` does not stop it (F5). Blocking jobs are not aborted by dropping the runtime.
- UIDVALIDITY: a change resets `last_uid` (`store.rs:797`) and triggers a Message-ID rebase that parks every held row above the old/new UID space (`sync.rs:524-603`); a partial scan is refused when it would leave live rows parked (`:381-385`). Tombstones match `(folder,uid,uidvalidity)` or `message_id` (`store.rs:2282-2296`); the Message-ID arm is not folder/epoch-scoped (F8).
- `mark_left` compares held UIDs with the server's FETCH answer and never deletes (`store.rs:907-932`). `commit_pending` writes tombstones before deleting rows (`commit.rs:54-72`); a crash leaves a hidden but staged message, the intended safe direction.

## 5. File format

- One SQLite file; `PRAGMA user_version` 3 (`schema.rs:30`). No migration: any other version is refused on read and write (`:150-153,168-171`) as an `Internal` 500 whose path detail is hidden. A missing/zero-byte file is created; read-only open never creates (`:159-173`).
- Tables: `meta`, `folders`, `messages` (raw mail in `raw_zstd`), `attachments` (blake3 per decoded part), `events`, `tombstones`, `pending_deletes`, `skipped_large` (`schema.rs:41-123`). zstd level 3; if compression fails, raw bytes are stored and detected by magic on export (`mime.rs:184-217`).
- Pragmas: `journal_mode=DELETE`, `synchronous=FULL`, `auto_vacuum=INCREMENTAL` (`schema.rs:178-185,41-42`). Writers commit per 200 (`store.rs:858-870`); readers use a separate read-only connection (`schema.rs:159`). The file is not encrypted: mail, headers, settings, account address, host, username, attachment bytes and events are plaintext (`schema.rs:44-122`). No password/token is in the file.
- Crash safety: per-batch transactions, `synchronous=FULL`, 10 s busy timeout. `commit` vacuums only above 15 percent free (`commit.rs:84-108`); `incremental_vacuum` with no argument can hold the write lock a long time.
- Sidecars `-journal`/`-wal`/`-shm` are hidden from Files/index/DAV (`files/mod.rs:1485,1521-1531`) and excluded from drive/offsite backup (`backup/scope.rs:114-135,454`). That makes a raw copy taken during a sync unable to roll back its hot journal; "a plain copy is complete" is true only when no writer is active (F4, verify snapshot semantics).
- A crafted file is trusted beyond `user_version`: table shapes, row counts, triggers/views, BLOB/text sizes are not validated. `raw_message` loads a BLOB whole (`store.rs:1158-1170`); `export_eml` caps decompressed output at 64 MiB but not the compressed blob. A read-only open does not force `journal_mode=DELETE`, so a crafted WAL-mode file can create sidecars or fail (F13). A `CAP_VIEW` read of a zero-byte file still writes the schema (`mod.rs:133-139`).

## 6. MIME, IMAP, TLS

- `mail-parser 1.0.3` (pinned, unmodified, MIT; `mime.rs:21`, `docs/THIRD_PARTY_MAIL_PARSER.md`). Its defaults are depth 64, 10,000 parts, encoded nesting 3 (not overridden here); a 64 MiB message can allocate a large tree and decoded parts. Attachments are decoded again for hashing (`mime.rs:530-553`) and again per `/attachment` (`:225-231`).
- HTML: `sanitize_html` strips comments, script/style bodies (style is scrubbed), forms, frames, objects, remote images/URL attributes, `on*`, `srcdoc`, `srcset`, `formaction` (`mime.rs:254-335,1046-1123`); a scan budget prevents quadratic unterminated-tag scans (`:878-920`). Test CSS escapes, `data:` hrefs, rebuilt-tag mutation XSS, and the absent output-size cap (F14); the iframe CSP is the second wall (`MessageBody.jsx:1,24-33`).
- ICS: `extract_ics` accepts unlimited VEVENTs per part and inserts a row each (`mime.rs:343-413`; `store.rs:2205+`); a hostile sender can inflate the file/view beyond message size, with no event count cap.
- IMAP: line cap 64 KiB, literal cap 64 MiB (`wire.rs:13,15`); an oversized literal is skipped and reported (`client.rs:443-445,583-603`) into `skipped_large`. Reply cap 256 MiB/10,000 lines (`:40-45,397-447`) aborts the whole command. Mailbox quoting rejects CR/LF/NUL (`:676-695`); `uid_search` accepts only alphanumerics, space, colon, star (`:224-233`); header fields are validated (`:633-645`).
- TLS: WebPki via `webpki-roots` or a pinned SHA-256 fingerprint (`tls.rs:37-43,59-83`); a failed chain records the fingerprint for the wizard (`:253-312`). Pinning bypasses hostname/expiry by design (TOFU). Read timeout 60 s, connect 15 s (`tls.rs:33`, `client.rs:36`). Microsoft 30/10 s with 64 KiB reply (`microsoft.rs:57-64`); autoconfig 10/5 s with 512 KiB (`dns.rs:50-52`).
- DNS: in-house MX/SRV, `/etc/resolv.conf`, UDP then TCP, pointer-hop cap 16 (`dns.rs:24-52,404-458`). `fetch_autoconfig` requests `https://autoconfig.<user domain>/mail/config-v1.1.xml` (`:155-194`) with default `ureq` redirects; a member with Edit can use Luna as a LAN HTTPS prober, and `/setup/test` dials any host:port with the saved credential (F10).

## 7. Virtual files, search, Photos/OCR

- `container.rs` maps to `Backup.lunamailbak/<folder>/<message id>/<attachment>` (`:314-455`). Folder/attachment names are one safe segment with control chars/slashes removed and " (2)" duplicates (`:564-619`); inline images are not files; read-only. Access maps to the container (`auth.rs:1340`); the Files page now lists a backup as a folder (`files/mod.rs:420,683-688,759-774`), despite DESIGN's "no way to enter" note. DAV reads virtual children and refuses writes/rename/copy into them (`dav_fs.rs:1028-1055,1074-1096,1154-1238`).
- Path jail: `file_path` uses `resolve_child`, which canonicalizes and requires the result under the drive root (`luna-core/path.rs:58-96`). An in-drive symlink to another backup passes the jail and is authorized on the symlink path, not the target; whether a member can create one through the API was not established (inherited behavior; U2).
- Global search: `mail_pass` reads every indexed `.lunamailbak` on the drive (`search.rs:450-509,513-589`) before permission filtering; `api/search.rs:204-212` hides unviewable hits and reads snippets only after that (`:269-280`). This is a timing/existence side channel and wasted work, but no row leak was found. `excluded_from_search` drops `.noindex` folders and backups whose `index_search` is off (`search.rs:379-389`).
- Indexing: `indexer.rs:380-446` skips hidden/internal paths, `.noindex`, and `index_search=off`; messages become cleaned text (`:605-643`) and attachments go through the sandboxed extractor (`:648-703`). The `index_ocr` switch is checked only for `Format::Image` (`:666-670`); PDFs/Office text are still indexed when "Read text in attachments" is off (F6).
- Photos: real (non-inline) attachment images >=32 KiB, still formats, deduped by blake3 (`photos_indexer.rs:749-753`); thumbnails decode from bytes with image limits (`:598-635,840-876`). A backup with `index_photos=off`, or a `.nomedia` folder above it, is skipped and its rows pruned (`photos/mod.rs:592-613`; `photos_indexer.rs:549-594`); a 60 s watcher debounce waits for sync batches (`:943-953`).
- Derived copies outlive the backup's permissions: content text/vectors live in the drive microdb, thumbnails in the drive thumb dir, both copied by drive/offsite backup. A `.noindex`/`.nomedia` sweep deletes text/gallery rows but not thumbnails already copied off.

## 8. Tests and gaps

- Unit tests: store 19, dns 17, provider 15, microsoft 15, mime 14, setup 14, wire 12, sync 9, registry 9, mail 9, schema 7, scheduler 7, client 7, settings 7, tls 4, errors 4, password 4, views 4, deletes 4, commit 3; container 7, secrets 19, search 28, content indexer 12, photos indexer 10, DAV 16. Web: one render test per component plus `api.test.js`, `queries.test.js`, `format.test.js`; fake lunad implements every route (`web/src/dev/fake/handlers/mailbak.js`).
- Missing by inspection: no API-level authz test per route; no test for virtual-child caps or a symlinked backup; no test that a copied/planted `file_id` cannot reach, overwrite or delete a credential; no test for host change via `/setup/test` or `/setup/credentials`; no test for `/stop` racing sync/refresh; no test for batch vs reply cap; no test for a live drive/offsite copy during sync; no fuzz/corpus for sanitizer/ICS/mail-parser; no test for `index_ocr` gating non-images; no crafted-v3-DB test (BLOB/rows/triggers/WAL); no `rel_path` traversal test; no test that a moved file reports reconnect before a sync; no contract fixture for any mailbak route (`known-gaps.js` skips all; raw/attachment are in `cases.js`).
- The fake/contract is the only end-to-end shape check; scheduler tests inject a runner and do not exercise real IMAP or drive files.

## 9. Threat model

Assets: (a) mail bodies, headers, attachments, events and addresses in `.lunamailbak`; (b) password / Microsoft refresh token in `mail-credentials/<id>`, and access tokens in memory; (c) `file_id`, registry rows (path, created_by, schedule); (d) derived copies: content index text/vectors, photo thumbs, extraction temp files, job rows, logs; (e) integrity of the file and of "deleted" state.

Trust boundaries: (1) public mail server and DNS: untrusted, controls message bytes, folder names, counts, UIDVALIDITY/UIDNEXT, flags, timing; (2) sender: controls content only; (3) authenticated browser/member: untrusted input, possibly stolen session; (4) other members: capability-separated but same process; (5) local OS accounts, physical drive, microdb and thumbs; (6) Luna Connect: off the mail path (no `mailbak` reference under `luna/connect`), but can tunnel/update; (7) third-party code and image/archive decoders in-process; (8) process memory and temp files.

Adversary paths:
- Member with Upload: create an empty `.lunamailbak`; use `/setup/test` to dial any LAN host:port; use `check-address` to resolve arbitrary domains and fetch arbitrary autoconfig URLs; plant a crafted v3 file the scheduler/indexer will open.
- Member with Read: copy a backup (same `file_id`); with Edit on the copy, `/setup/test` or `/setup/credentials` redirects the saved password or Microsoft access token to an attacker host; `/stop` deletes the original credential. The largest Read-to-mailbox escalation.
- Member with Edit on a shared folder: plant `.lunamailbak` carrying a victim `file_id` and attacker host; rebuild/manual sync makes the scheduler use the victim credential there; a Microsoft poll or `finish` can overwrite the victim credential.
- Malicious mail server: oversized/malformed responses (caps), huge literals (skipped but re-fetched forever after a failed batch), CA renumbering (park/rebase), forged Message-ID (tombstone suppression), hostile names (sanitized), server text in logs; cannot read the credential, but can fail sync or waste work.
- Malicious sender: sanitizer/CSS/HTML, oversized bodies and attachment counts, 10k MIME parts, unbounded ICS events, forged Message-ID/Date; remote images are blocked by sanitizer+CSP. Disk/CPU/DB growth remains.
- Another local account or stolen/moved drive: mail and derived index/thumbs are plaintext; the credential is not on the drive, but `file_id` and registry are. A crafted microdb/backup can redirect a credential or point the scheduler outside the drive. Drive backup copies a live DB while its journal is excluded.
- Compromised Connect: no mail route or credential custody; it can reach the daemon API only as an authenticated client; its tunnel/update power is outside this feature.

## 10. Candidate findings for deep review

| # | Sev | Conf | Where | Claim |
|---|---|---|---|---|
| F1 | P0 | high | `setup.rs:236,390-425,744-795`; `mod.rs:76`; `secrets.rs:379` | A saved credential can be sent to an attacker-chosen host via `/setup/test` or `/setup/credentials`; a copy keeps `file_id`, so Read on a backup escalates to password/access-token theft. |
| F2 | P0/P1 | high | `registry.rs:290-327`; `setup.rs:477-543,898-924`; `secrets.rs:446` | A crafted/copied `.lunamailbak` can name another backup's `file_id`; scheduler/rebuild registers and syncs it, and `/stop` or a Microsoft poll can delete/overwrite the victim credential. |
| F3 | P1 | high | `sync.rs:43,606-644`; `client.rs:40-45,397-447` | `BATCH=50` with a 256 MiB reply cap: ~6 MB average messages fail every batch, never advance `last_uid`, and retry forever; peak memory is 256 MiB plus parse/compressed copies. |
| F4 | P1 | medium | `backup/scope.rs:114-135,454`; `schema.rs:178-185`; `sync.rs:606` | Drive/offsite backup copies a live DB while its `-journal` is excluded, so a copy taken during sync may be torn and unrecoverable. Verify whether backup quiesces mailbak sync. |
| F5 | P2 | high | `settings.rs:394-422`; `microsoft.rs:277`; `sync.rs:112` | `/stop` has no cancellation; an in-flight sync keeps writing and a Microsoft refresh can recreate the credential after removal. Commit/compact `require_idle` is TOCTOU. |
| F6 | P2 | high | `content/indexer.rs:648-670`; `steps/SearchStep.jsx:11`; `DESIGN.md:358-365` | "Read text in attachments" gates only image OCR; PDF/Office text is still read and indexed when off. |
| F7 | P2 | high | `store.rs:621-633`; `settings.rs:68-95` | A moved/copied file with no credential and no stored error reports `ready`, not `reconnect`, until a sync runs; manual backups may never show the card. |
| F8 | P2 | medium | `store.rs:2282-2296`; `sync.rs:524-603` | A tombstone's Message-ID matches every folder and epoch; a deleted or forged ID silently suppresses the same ID elsewhere. |
| F9 | P2 | medium | `scheduler.rs:361-366`; `registry.rs:412` | The scheduler joins `entry.rel_path` without `clean_rel`; a crafted microdb can point reads outside the drive. |
| F10 | P2 | high | `dns.rs:155-194`; `setup.rs:216-273`; `microsoft.rs:457-467` | Any member with Edit can use Luna as a DNS/HTTPS prober and dial arbitrary hosts; `ureq` follows redirects on the autoconfig fetch. |
| F11 | P2 | medium | `store.rs:980-991,1529-1547`; `mail.rs:100-112` | Unbounded `q` creates 4 SQL binds per word (variable limit/CPU); `people/merge` takes an unbounded key list and grows `meta` without limit. |
| F12 | P2 | medium | `mime.rs:343-413,530-553` | One 64 MiB message can contain 10,000 parts and unlimited VEVENTs; every part is decoded/hashed and every event inserted, with no count cap. |
| F13 | P2 | medium | `schema.rs:140-173`; `store.rs:1158`; `mime.rs:195` | Only `user_version` is validated; a crafted v3 DB can carry huge BLOBs/rows/triggers or WAL mode; `raw_message` has no BLOB cap. |
| F14 | P3 | medium | `mime.rs:1126-1205`; `views/MessageBody.jsx` | CSS escapes and `data:` hrefs survive the sanitizer; the iframe CSP mitigates network/script impact. No output-size cap. |
| F15 | P3 | medium | `store.rs:681-690`; `queries.js:108-111` | `/status` runs full-table counts and the people CTE every 5 s during a sync, contending with the sync's short writes. |
| F16 | P3 | high | `registry.rs:243`; `api/files.rs:1557` | WebDAV/background deletion leaves the credential/row until restart; deleting one of two copies removes the shared credential. Known in DESIGN. |

## Uncertainty

- F4 depends on whether drive/offsite backup snapshots or quiesces a live mailbak; the scope walk is confirmed, writer concurrency was not read end to end.
- The symlink/cap question follows from `resolve_child` canonicalizing under the drive root and caps being checked on the API path; whether an in-drive symlink can be created through a supported path was not established.
- F1/F2 assume a member can obtain Read on a backup and then Edit on a copy; `access.rs:116-122` allows a file grant of `CAP_VIEW` and a folder grant of `CAP_ALL` (the normal share shape), but the UI grant matrix was not audited.
- The 10,000-part/depth-64 figures are `mail-parser 1.0.3` defaults; `mime.rs` does not override them. Peak memory was not measured.
- No test, build or CI command was run, per the task constraint.

## 11. Proposed deep-review units

**U1 - Credential custody and identity binding.** Files: `api/mailbak/setup.rs`, `api/mailbak/mod.rs`, `mailbak/auth/{password,microsoft}.rs`, `secrets.rs`, `mailbak/sync.rs`, `mailbak/registry.rs`, `api/mailbak/settings.rs`. Answer: can any caller with Edit redirect a saved password/refresh/access token to a chosen host via `/setup/test`, `/setup/credentials`, `finish`, a copied `file_id`, or a crafted file? Is there any binding to host, certificate, registered path or owner? Can `/stop`, a Microsoft poll, or `finish` overwrite/delete another backup's credential? Do zeroize, Debug, atomic write and temp cleanup hold on every path, including refresh-before-access and the missing-credential state?

**U2 - HTTP authorization and cross-user/cross-drive paths.** Files: all `api/mailbak/*.rs`, `auth.rs`, `files/mod.rs`, `files/dav_fs.rs`, `api/files.rs`, `api/photos.rs`, `api/search.rs`, `files/container.rs`, `luna-core/src/path.rs`. Answer: for every route, is the cap checked on the right subject and the path jailed? Can a virtual child, in-drive symlink, guest/link session, or cross-drive `attachment/save` reach a backup the caller cannot view/edit? Does search leak existence/content before the `CAP_VIEW` filter? Is any route reachable without the guard?

**U3 - Scheduler, jobs, state machine and registry.** Files: `mailbak/scheduler.rs`, `jobs.rs`, `mailbak/registry.rs`, `api/mailbak/settings.rs`, `api/mailbak/deletes.rs`, `main.rs`, `access.rs`, `api/files.rs`. Answer: are the two single-slot mechanisms consistent under panic, busy, shutdown and manual/scheduled overlap? Do retries, `next_run`, pause/reconnect and `/stop` behave as documented? Can a copy, move, WebDAV delete, microdb edit or `rel_path` traversal misroute a credential or sync? Is `created_by` right after copy/rebuild? Is `require_idle` race-free?

**U4 - Sync engine, IMAP and TLS under a hostile server.** Files: `mailbak/sync.rs`, `mailbak/imap/{client,wire,tls}.rs`, `mailbak/store.rs` (folder/tombstone methods), `mailbak/commit.rs`. Answer: do the batch, literal and reply caps compose (F3)? Are UIDVALIDITY, renumbering, parked UIDs, tombstones and `mark_left` correct under partial runs, duplicate Message-IDs and server lies? Can a server cause unbounded memory/CPU or permanent retry? Are timeouts, pinning, quoting and XOAUTH2 payloads safe? What does shutdown leave behind?

**U5 - File format, crash safety, drive/offsite backup interaction.** Files: `mailbak/schema.rs`, `mailbak/store.rs`, `mailbak/commit.rs`, `secrets.rs`, `backup/scope.rs`, `backup/drive_backup.rs`, `backup/drive_backup/ops.rs`, `system/system_health.rs`. Answer: is every writer's transaction bounded and durable? Can a crafted v3 file make Luna allocate, spin, write sidecars or run triggers? What happens to a copy taken during a sync, and is excluding `-journal` safe? Does version refusal preserve the file? Do vacuum/compact and batch inserts hold under power loss?

**U6 - MIME, HTML and calendar parsing.** Files: `mailbak/mime.rs`, `files/content/indexer.rs` (attachment extraction), `photos/photos_indexer.rs` (thumbs), `docs/THIRD_PARTY_MAIL_PARSER.md`. Answer: find sanitizer bypasses and mutation-XSS in rebuilt tags/CSS; are scan and output sizes bounded? What do 10,000 parts, nested `message/rfc822`, huge headers and unlimited VEVENTs cost? Is `attachment_bytes`/`part_path` correct for every shape? Are parser/image limits configured, and what happens on malformed input (F12/F14)?

**U7 - Virtual files, global search, Photos/OCR privacy.** Files: `files/container.rs`, `files/mod.rs`, `files/index.rs`, `files/search.rs`, `files/content/indexer.rs`, `photos/{mod,photos_indexer}.rs`, `api/search.rs`, `api/photos.rs`, `auth.rs`. Answer: does every virtual path map to the right container/capability? Are `.nomedia`/`.noindex` and the three backup switches applied to the documented rows (F6)? Do tombstones/left messages show or index when they should not? Can the content index or photo thumbs expose a backup after a permission change/deletion? What does search over many backups cost?

**U8 - Web editor, contract and error surface.** Files: `web/src/components/files/mailbak/*` (especially `MailbakEditor.jsx`, `MailbakShell.jsx`, `Wizard.jsx`, `SettingsView.jsx`, `ReconnectView.jsx`, `views/MessageBody.jsx`, `api.js`, `queries.js`), `web/src/lib/{fileKinds,createKinds}.js`, `FileViewer.jsx`, `web/src/dev/fake/{mailbak.js,handlers/mailbak.js}`, `dev/contract/known-gaps.js`. Answer: does the UI render unstored/unsanitized server text, send a credential to a changed host without re-entry, or hide a required warning? Do Save/dirty, poll, `can_edit`, `initialMessageId`, path encoding and fake routes match the server? Which contract cases are skipped, and which user states are untested?

**U9 - Test harness and adversarial fixtures.** Files: every `#[cfg(test)]` block under `mailbak/`, `files/container.rs`, `files/search.rs`, `files/content/indexer.rs`, `photos/`, plus web tests and fake. Answer: which of F1-F16 have no test, and can existing tests catch a regression in authorization, credential redirection, batch caps, parser limits, tombstone epochs, cancellation or crash recovery? Propose the smallest hostile fixtures (crafted v3 DB, 10k-part message, oversized batch, copied file with another id) without running them.

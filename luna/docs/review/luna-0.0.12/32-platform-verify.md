# Platform verification: F1, F2, F6

Verifies `04-platform-map.md` sections F1, F2 and F6 against the code at
`efd08d106` (HEAD of `review/luna-0.0.12`, the commit the report reviews).
Read-only: no builds, tests or source edits. Every claim below comes from the
call paths named.

The worktree also contained uncommitted changes at verification time (not made
by this agent) in `db.rs`, `secrets.rs`, `files/container.rs`, `files/mod.rs`,
`mailbak/mime.rs`, `api/forms.rs` and `api/mailbak/setup.rs`. Verdicts are for
HEAD unless a paragraph is explicitly marked **worktree**. The worktree
changes, if they land, close F1 and the factory-reset half of F2; they do not
close the user-deletion half of F2. None of them was run.

| Finding | Report | Verified | Confidence |
|---|---|---|---|
| F1 virtual `.lunamailbak` escape | P1 | Real jail bypass for reads; indexing/search claim is wrong; creation only by a prepared drive or host-level write. **P2** (P1 only under the prepared-drive threat model). | high (code), medium-low (exploitability) |
| F2 credentials/master key survive reset and user deletion | P1 | Confirmed at HEAD. Reset half fixed in the worktree; `delete_user` half remains. | high |
| F6 hostile `.lunamailbak` parsed as SQLite | P2 | Confirmed, with two corrections: the version gate already exists, and the zstd 64 MiB cap already exists. Still P2 (DoS, plus an unsandboxed SQLite C surface). | high (code), medium (impact) |

---

## F1: Virtual `.lunamailbak` paths bypass the drive path jail

**Verdict: confirmed for read/list/stat/Photos; overstated for the indexers
and search; creation vector is wrong.**

Severity: P2 as a code defect (reported P1). P1 only if the report's own
prepared-drive adversary (`04-platform-map.md` §4.1) is treated as primary.
Confidence: high for the code path, medium-low for a Luna-only attack.

Where:
- `luna/crates/lunad/src/files/mod.rs:674-679` (`mailbak_virtual_at`) and
  `:683-688` (`mailbak_listable_at`): `std::fs::metadata(root.join(disk))`
  follows a symlink, then `meta.is_file()` accepts the target.
- `luna/crates/lunad/src/files/container.rs:164-167` (`open_in_drive`) joins
  and opens the path with no jail; `:140-153` (`open`) calls
  `Store::open_readonly(path)` directly.
- `luna/crates/lunad/src/api/files.rs:1005` (ACL check on the string path),
  `:1010-1034` (content route), `:863` (`stat_entry_sync`).
- `luna/crates/lunad/src/api/photos.rs:111-125` (`can_view_photos_path`),
  `:1630-1654` (preview).
- The ACL check is string-only: `luna/crates/lunad/src/auth.rs:1332-1341`
  (`caps_on_path` maps `container_of`, then `private_wall` on that string) and
  `:1981-1986` (`can_inspect_path_in`). The private-target check
  (`luna/crates/lunad/src/private.rs:401-421`, `resolved_ok`) is only invoked
  by `luna_core::path::resolve_child` (`luna-core/src/path.rs:90`), which this
  path never calls.
- Safe comparison: `luna/crates/lunad/src/files/dav_fs.rs:283-293`
  (`virtual_tree` calls `resolve_child_nofollow`) and
  `luna-core/src/path.rs:128-188`.
- A second member surface: `luna/crates/lunad/src/api/mailbak/mod.rs:94-139`
  (`open_file`) checks `has_cap` on the link path, then `files::file_path`
  (`files/mod.rs:1085-1098`) -> `resolve_any` -> `resolve_child`. That rejects
  escapes from the drive but allows a same-drive symlink outside the caller's
  grant.

What happens:
A file named `notes.lunamailbak` that is a symlink to a real backup is treated
as a backup. `files::list_dir` (`files/mod.rs:420-422`) lists its folders,
`stat_at_ex` (`files/mod.rs:807-808`) stats its messages, the content route
(`api/files.rs:1010-1034`) serves their bytes, and Photos preview
(`api/photos.rs:1630-1654`) serves attachment images. In every case the ACL
and private-wall check ran on `.../notes.lunamailbak`, not on the symlink
target. A link on drive A can point at a backup on drive B, or at a private
backup on the same drive, and the reader answers to the link's folder.

Create vector: **not through Luna.**
- Uploads install a regular file: `files/uploads.rs:400-527` (temp file,
  `install_temp`, rename), no symlink.
- WebDAV never creates symlinks and resolves every path with
  `resolve_child_nofollow` (`files/dav_fs.rs:1-5, 283-293, 1035-1100`).
- Share-link upload is the same resumable-upload path
  (`files/uploads.rs:544-590`, `install_rights`), a regular file.
- There is no archive-extraction feature: a search for tar/zip extraction in
  `crates/lunad/src` finds only the content extractor (reads into sandboxed
  tools) and folder-zip *writing*, which skips symlinks
  (`files/tests.rs:1089-1103`).
- Drive backup/restore copies regular files only (`backup/scope.rs:99`,
  `backup/drive_store.rs:258-330`).

So the link must come from a prepared drive (or another host process writing
to the mounted drive). The report's "or any write that can place a symlink in
a shared folder" has no Luna API behind it.

Realistic exploit: a household Member (or former Member) prepares an ext4 USB
drive containing `Photos/notes.lunamailbak -> <target>`, gets it plugged in
and adopted, and then reads a backup their grant does not cover. The target
must be a path they know:
- another drive's backup needs that drive's id (visible to anyone with a grant
  on it) and the folder path;
- a non-private folder on the same drive needs only the folder path;
- a private folder on the same drive needs its on-disk `.luna-<uuid>-<id>`
  name, which the API never exposes, so that variant needs physical/disk
  knowledge.
A pure outsider with no drive id and no household grant has no path.

Indexers/search: **not affected in the normal flow**, contrary to the report.
`read_dir_entries_in` records a symlink as kind `"symlink"`
(`files/mod.rs:525-537`). `container_files` only takes `kind == "file"`
(`files/index.rs:406-420`), content search takes `kind = 'file'`
(`files/search.rs:513-543`), the content indexer's pending query filters
`kind = 'file'` (`files/content/store.rs:113-145`), and the Photos walker
skips entries that are neither dir nor file (`photos/photos_indexer.rs:769-775`).
A fresh prepared drive therefore does not get its virtual tree indexed, and
the mail search pass never opens it. The `Container::open_in_drive` calls at
`files/index.rs:764`, `files/content/indexer.rs:99-106` and
`photos/photos_indexer.rs:550` are latent: they follow a symlink if one ever
reaches them, but discovery filters it out today.

DAV is safe as reported (`files/dav_fs.rs:286-289`). Public share links are
also not affected: they resolve with `files::resolve_any_including_trash` and
`open_verified` and have no virtual-file branch
(`api/access/access_public.rs:1045-1058`,
`api/access/access_stream.rs:511-537`).

Impact: a member with CAP_VIEW on a shared folder can read the mail of a
backup outside their grant, including another drive's household mailbox, if a
symlinked `.lunamailbak` is present. Not a remote escalation from nothing, but
a real ACL/private-wall bypass once the file is planted.

Test gap: no test creates a `.lunamailbak` symlink. `files/tests.rs:25-83`
covers a real container; the DAV container test
(`files/dav_fs.rs:1900-1946`) has no symlink case.

Smallest safe fix: resolve the container with
`luna_core::path::resolve_child_nofollow` (which applies the private
`REL_MAPPER`) in `mailbak_virtual_at`, `mailbak_listable_at` and
`Container::open_in_drive`; keep `Container::open` for callers that already
resolved. Reject a link whose target is not the exact file the path names.
The worktree has an uncommitted change doing exactly this, plus a unit test
(`files/container.rs` `a_symlinked_backup_is_not_opened_from_a_drive`); it
was not run here.

---

## F2: Mail credentials and the master key survive reset and user deletion

**Verdict: confirmed at HEAD. Factory-reset half is fixed in the uncommitted
worktree; the user-deletion half is still present.**

Severity: P1 (cross-user mailbox access). Confidence: high.

Where (HEAD):
- `luna/crates/lunad/src/db.rs:634-673` (`factory_reset`): deletes the table
  rows and `meta`, then calls `remove_all_cloud_secrets` at `:669-670`.
- `luna/crates/lunad/src/secrets.rs:281-289` (`remove_all_cloud_secrets`):
  removes only `cloud-signing-seed` and `backup-keys/`. It never touches
  `MAIL_CREDENTIALS_DIR` (`secrets.rs:35`) or `MASTER_FILE`
  (`secrets.rs:28`).
- `luna/crates/lunad/src/db.rs:869-891` (`delete_user`): deletes
  `access_members`, `notice_dismissals`, the user row, and queues a share
  revoke. No credential or registry cleanup.
- `luna/crates/lunad/src/mailbak/registry.rs:280-329` (`rebuild_from_scan`)
  registers every backup found on a drive; `:80-102` (`register`) stores
  `created_by` but `ON CONFLICT` only updates `rel_path`.
- `luna/crates/lunad/src/mailbak/scheduler.rs:510-537` (`rebuild_new`) passes
  `first_admin` as `created_by` for every backup on a newly seen drive.
- `luna/crates/lunad/src/mailbak/scheduler.rs:317-357` (`tick`): iterates
  registry rows with no user check.
- `luna/crates/lunad/src/mailbak/sync.rs:196-253` (`read_config`): reads
  `file_id` from the file's `meta`, then
  `secrets::load_mail_credential(&ctx.data_dir, &file_id)`.
- `luna/crates/lunad/src/secrets.rs:418-444` (`load_mail_credential`): the
  path is `{data_dir}/mail-credentials/<file_id>`; no owner, user or path
  check.
- `luna/crates/lunad/src/api/mailbak/mod.rs:94-139` (`open_file`): checks
  CAP_VIEW/CAP_EDIT on the file path only; `created_by` is never consulted.
- `created_by` for mail backups is only stored and copied for jobs-list
  display (`registry.rs:41,54-61,199-210`; `scheduler.rs:191-200,246-257,413`).
  Compare `api/backups.rs:364` and `api/cloud_backups.rs:341`, which do gate
  their backup types on `created_by`.
- Test gap at HEAD: `db.rs:3972-3997` (`factory_reset_clears_cloud_tables`)
  checks only the cloud tables and files. No test checks credentials, the
  master key, or a deleted user's backups.

Exact sequence, factory reset (HEAD):
1. An Admin confirms the password and `POST /api/v1/system/factory-reset`
   (`api/search.rs:330-403`). The route ejects and un-marks every drive
   (`:369-378`), calls `db::factory_reset` (`:379`), then rotates the JWT
   secret (`:393`).
2. `factory_reset` wipes `users`, `drives`, etc. and calls
   `remove_all_cloud_secrets`; `{data_dir}/mail-credentials/*` and
   `{data_dir}/master_key` stay.
3. The new Admin sets up. The old drive is added again; its `.lunamailbak`
   files and their `file_id`s are unchanged.
4. `scheduler::rebuild_new` registers each backup with the new first Admin
   (or the existing drive-microdb row keeps the old `created_by`). `sync`'s
   `read_config` finds the old credential by `file_id`; the file's state is
   still `ready`, so the next tick authenticates to the provider. New mail
   arrives. No reconnect prompt.
5. Any Admin (and any Member with a grant on the file's folder) can open the
   backup through `api/mailbak`; `open_file` never looks at `created_by`.
6. The surviving master key also opens old `.stripe-key` blobs:
   `api/forms/stripe_key.rs:127-151` calls `secrets::open`, which derives from
   the same `master_key` (`secrets.rs:320-342, 369-390`). The next Admin gets
   the previous form's Stripe setup back without the key ever being displayed.

Exact sequence, user deletion (HEAD **and worktree**):
1. The Admin removes user A: `api/users.rs:331-373` -> `db::delete_user`
   (`db.rs:869-891`). A's account and grants go; A's mail credential files
   stay.
2. The drive stays mounted. The scheduler's `tick` reads the registry row
   (`created_by = A`), `inspect` sees state `ready`, and `start` runs
   `sync_file`. `read_config` loads A's IMAP password or Microsoft refresh
   token by `file_id` and keeps syncing.
3. A remaining Admin or Member with CAP_VIEW on the folder opens the backup
   and reads the new mail. Nothing asks for A's password and nothing requires
   A to still exist.

Other reset paths: none. `remove_mail_credential` is called only from
`registry.rs:386-393` (delete/forget a backup) and
`api/mailbak/settings.rs:389-422` (the person presses Stop). The master key
has no removal or rotation call at HEAD outside the worktree.

Worktree note (**not mine, not run**): `db.rs` now calls a new
`secrets::remove_all_local_secrets`, which removes `mail-credentials/` and
`master_key` in addition to the cloud secrets, and `secrets.rs` adds
`factory_reset_erases_mail_credentials_and_the_master_key`. That closes the
reset-adopt path. `delete_user` is unchanged, so the deletion path above is
still live.

Smallest safe fix:
- Reset: remove `mail-credentials/` and `master_key` (worktree does this).
- Deletion: before or after removing the user, scan every mounted drive's
  `mailbaks` rows and delete credentials whose `created_by` is the deleted
  id, or key credentials to `(file_id, created_by)` and return
  `NeedsReconnect` when the row's owner differs from the opener. A registry
  sweep is the smallest change; the tuple key is the more robust one.
- Keep `created_by` as display metadata only for backups that should stay
  shared, but never let it be the only thing that could stop a sync.

Regression tests:
- `factory_reset` leaves no `mail-credentials/` and no `master_key` (worktree
  has the unit test; add the route-level re-adopt test).
- `delete_user(A)` removes A's credential and marks A's registry rows so the
  next `sync_file` returns `NeedsReconnect`.
- Adopt a drive from a reset box and assert the scheduler does not call the
  provider, and the editor shows Reconnect.
- A deleted user's `.stripe-key` is unreadable after reset (the worktree fix
  covers this only if the master key is gone; add the test).

---

## F6: Any file named `.lunamailbak` is parsed as SQLite by the root daemon

**Verdict: confirmed as P2. Two of the report's implied gaps are already
closed (format version, per-message decompression cap); the real gaps are
row/attachment budgets and the unsandboxed SQLite C surface.**

Severity: P2. Confidence: high for the code, medium for impact (no RCE path
demonstrated; the SQLite C parser is a latent surface).

Where:
- `luna/crates/lunad/src/files/container.rs:140-153` (`Container::open`):
  `metadata` + `Store::open_readonly` for any non-zero file.
- `luna/crates/lunad/src/mailbak/schema.rs:29-30, 140-173`: `user_version`
  is checked on every open; `:199-333` has `another_format_version_is_refused`.
  A crafted file passes by declaring version 3; table shape is not validated
  beyond the queries failing.
- `luna/crates/lunad/src/files/index.rs:748-817` (`read_container`): walks
  every virtual folder and message, builds an unbounded `entries` vec and an
  unbounded queue, and writes every virtual row. The `BATCH_DIRS`/`BATCH_ROWS`
  bounds at `:539-541` limit one transaction, not one pass; `MAX_DIRS` at
  `:278` is only in `folder_totals_indexed`.
- `luna/crates/lunad/src/mailbak/store.rs:727-767` (`folders`, a GROUP BY over
  all messages), `:1210-1232` (`folder_messages`, no LIMIT),
  `:1247-1254` (`attachments_of`, no LIMIT).
- `luna/crates/lunad/src/files/content/indexer.rs:50, 618-624`,
  `:648-693`: the per-message cap uses `entry.size`, which is the attacker's
  `messages.size` column; `read_attachment` does the same at `:671-677`.
- `luna/crates/lunad/src/files/container.rs:440-452`: every attachment read
  calls `mime::export_eml(&raw)` and then `mime::attachment_bytes`, reparsing
  the whole message once per attachment.
- `luna/crates/lunad/src/mailbak/mime.rs:188-217`: zstd decompression is
  capped at 64 MiB (`MAX_EML_BYTES`), but a blob that does not start with the
  zstd magic is returned whole at `:196-198`; `attachment_bytes` at `:219-231`
  parses the full EML.
- `luna/crates/lunad/src/photos/photos_indexer.rs:549-596`: collects every
  attachment into a `Vec` before filtering; `:638-641` caps a single image by
  `source_max_bytes`; `:840-876` applies image dimension/allocation limits.
- Upload trigger: `luna/crates/lunad/src/files/uploads.rs:502-506` calls
  `note_write` after install; `files/mod.rs:580-600` forgets the folder and
  nudges the indexer (`files/index.rs:36-45`); `files/search_indexer.rs:337-352`
  (`refresh_dir`) runs `sync_dir`, which calls `read_container`; the content
  indexer then picks the virtual rows from `index_entries`
  (`files/content/store.rs:113-145`).
- The daemon is root: `luna/os/lib/build-rootfs.d/01.frag:21-37` installs the
  OpenRC service with no `command_user`. `rusqlite` is the bundled SQLite
  (`luna/Cargo.toml:29`), opened read-only and `NO_MUTEX`
  (`mailbak/schema.rs:159-163`).

What a crafted file can do:
- **CPU**: millions of folders/messages make `read_container` walk and index
  them; `folder_messages`/`folders`/`attachments_of` return every row.
- **Memory**: those row vectors, the `entries` vec and the queue are
  unbounded; a `raw_zstd` blob that is not a zstd frame is returned at its
  full size (the 64 MiB cap applies only to zstd frames).
- **Disk**: every virtual entry becomes an `index_entries`/`index_fts` row in
  the drive's `.luna` microdb, and Photos can write a thumbnail per image
  attachment. This is persistent bloat on the user's drive, not just a
  transient spike. Deleting the file drops the rows (`forget_dir_tree`), but
  the attacker controls the file.
- **Amplification**: one message with N attachment rows causes N full
  re-exports/reparses of the same EML; the content indexer and Photos both do
  this.
- **What it cannot do (verified)**: no path traversal from the DB (virtual
  names go through `safe_segment`/`content_disposition_filename`,
  `container.rs:593-600`; no DB value names a file to open); the extractors
  run sandboxed (`files/content/worker.rs`, per the report; the temp file is
  private); image decode is limited (`photos_indexer.rs:858-865`); a
  wrong-version file is refused before table queries.
- **Beyond DoS**: the only credible route is a memory-safety bug in the
  bundled SQLite C parser (or in `mail-parser`), running as root. No specific
  bug or CVE was identified, the connection is read-only, and the crate is
  current (`rusqlite 0.41`). This is a latent surface, not a demonstrated
  code-execution path.

Trigger: any user with CAP_UPLOAD, or an unauthenticated holder of a write
share link, can upload `x.lunamailbak` into a folder (`files/uploads.rs:544-590`
re-authorizes the link principal and installs a regular file; nothing rejects
the extension). The indexer opens it within seconds of `note_write`. This is
the report's "writer who can upload a file (including through a write share
link)" and it is correct.

Corrections to the report:
- "validate `user_version` before querying" is already done
  (`schema.rs:168-171`) and tested. The missing control is not the version
  but a table/row/attachment budget and a total-work cap.
- "huge `raw_zstd` blobs" are capped at 64 MiB **when they are zstd frames**;
  a non-zstd blob bypasses the cap. State it that way.
- The 64 MiB cap is per message, yes, but `entry.size` is attacker-controlled,
  so the size gate does not enforce it; `export_eml` does, for zstd.

Test gap: no hostile-database test, no entry/row-count or attachment-count
test, no upload-to-index test. `schema.rs:286-321` covers only a wrong
version.

Smallest safe fix: cap entries per container, messages per folder,
attachments per message, and total rows/bytes per pass; add `LIMIT` to
`folder_messages`/`attachments_of`; reject or cap a non-zstd `raw_zstd` at
the declared message size; read only the selected MIME part instead of
re-exporting the EML per attachment; report a partial pass as `incomplete`.
A sandboxed reader is the durable fix for the SQLite surface, but it is a
larger change than the budgets.

Regression tests:
- A crafted file with version 3 and 100k messages/attachments: the index pass
  stops at the cap, reports incomplete, and memory stays bounded.
- A message with 10k attachment rows: the content pass reads the EML once,
  not once per attachment.
- A non-zstd `raw_zstd` larger than the cap is refused, not copied whole.

### F6-adjacent: quadratic entity decode on a crafted HTML body

Found while tracing the same hostile-message path; it is not in the report's
F6 text but it changes the DoS answer from "CPU and memory" to "one crafted
message can pin a core for hours".

Where: `luna/crates/lunad/src/mailbak/mime.rs:1205-1222` at HEAD
(`decode_entities`: `value[i..].find(';')` inside a loop over every `&`).
It is called by `is_remote_url`/`is_script_url` (`:1177-1202`) on every URL
attribute that `sanitize_html` sees, and `sanitize_html` runs inside
`mime::parse` (`:124-142`). The content indexer calls `mail::parse`
(`files/content/indexer.rs:625`) on every message, so an uploaded or synced
message with an attribute value made of `&` characters stalls the indexer
thread (and the API read that renders the body). Severity P2 (CPU only).
The worktree has an uncommitted 64-byte window fix and a 100k-`&` test; not
run here.

---

## Refuted / lower than reported

1. **F1, "search indexing and content indexing then read that mail under the
   symlink path's ACL"**: refuted for the normal flow. A symlink is indexed
   as kind `"symlink"` (`files/mod.rs:529-537`), and every backup discovery
   path filters for regular files (`files/index.rs:411-415`,
   `files/search.rs:518`, `files/content/store.rs:124`,
   `photos/photos_indexer.rs:770-775`). The `open_in_drive` calls in the
   indexers are latent, not reachable from a fresh drive. The real readers
   are the files API, Photos preview, and (same-drive only) the mailbak API.
2. **F1, "or any write that can place a symlink in a shared folder"**: no
   Luna write surface creates a symlink. Uploads, DAV, share-link uploads and
   restore all write regular files; DAV rejects symlink paths; there is no
   archive extraction. The link must come from a prepared drive or another
   host process.
3. **F1, "including a private folder on the same drive"**: possible only if
   the attacker knows the private item's on-disk `.luna-<uuid>-<id>` name,
   which the API does not expose. Without that, the private variant needs
   physical/disk-level knowledge. The cross-drive and same-drive non-private
   variants are the reachable ones.
4. **F1, P1**: lowered to P2 as a code defect. The impact is cross-user data
   exposure, but it needs a planted symlink and target-path knowledge; it is
   not reachable from upload, DAV, a share link or an archive. P1 is fair only
   if the prepared-drive adversary is treated as primary.
5. **F1, public share links**: not affected. `public_file`/`public_media` use
   `resolve_any_including_trash` + `open_verified` and have no virtual branch
   (`api/access/access_public.rs:1045-1058`,
   `api/access/access_stream.rs:511-537`).
6. **F2, factory reset**: the report is correct at HEAD (`db.rs:668-671`
   removes only cloud secrets). The uncommitted worktree replaces this with
   `remove_all_local_secrets`, which removes `mail-credentials/` and
   `master_key`; that half of F2 should be marked fixed once the change lands
   and its test runs. The `delete_user` half is not fixed by that change.
7. **F6, "validate `user_version` before querying"**: already implemented at
   `schema.rs:159-172` and tested at `schema.rs:288-322`. The report's fix
   list should drop this item; the gap is budgets, not the version check.
8. **F6, "huge `raw_zstd` blobs"**: only true for non-zstd blobs. Zstd frames
   are capped at 64 MiB in `export_eml` (`mime.rs:195-217`). The report's
   "64 MiB cap is per message" is accurate, but the cap is enforced at export,
   not by the attacker-controlled `entry.size`.
9. **F6, P2**: confirmed, not raised to P1. No code-execution path was
   demonstrated; the SQLite C surface is real but the connection is
   read-only and the bundled version is current. The persistent index/disk
   bloat is the part the report understates.

---

## Minimal regression test plan (not run)

### F1

Unit test in `luna/crates/lunad/src/files/tests.rs`, reusing `drive_dir()`
(`:3-23`) and the message builder in
`email_backup_children_list_and_stat_through_the_container` (`:25-83`):

1. Create drive A with `drive_dir()`. Create a second `tempfile::tempdir()`
   outside it and build `Target.lunamailbak` there with one folder and one
   message (`Store::open` + `upsert_folder` + `insert_message`, same as the
   existing test).
2. `std::os::unix::fs::symlink(&target, root.join("Sneak.lunamailbak"))`.
3. Assert `list_dir(&conn, "drive-1", "Sneak.lunamailbak")`,
   `list_dir(..., "Sneak.lunamailbak/Inbox")` and
   `stat(..., "Sneak.lunamailbak/Inbox/<id>")` return an error or empty, and
   `Container::open_in_drive(&root, "Sneak.lunamailbak")` is `Err`.
4. Keep a positive control: `list_dir(..., "Fastmail.lunamailbak")` still
   lists its folders.
5. Add the same-drive private variant: make `Target.lunamailbak` a real
   backup inside a private item A cannot read (the `private` fixtures in
   `crates/lunad/src/private.rs` tests show the shape), symlink it from a
   shared folder, and assert the private wall still refuses.
6. HTTP-level test in `api/files/http_tests.rs`: a Member with CAP_VIEW on
   `Shared` only; `GET /api/v1/files/{id}/content?path=Shared/Sneak.lunamailbak/Inbox/1`
   must be 403/404. Today the route returns the target bytes.
7. DAV already refuses; add `read_dir("Sneak.lunamailbak")` to the existing
   DAV container test as a guard.

The worktree's `a_symlinked_backup_is_not_opened_from_a_drive` covers step 3
at the container level; the ACL and content-route assertions are still
missing.

### F2

1. `factory_reset` unit test: save a mail credential, create `master_key`,
   save a cloud seed/key, call `db::factory_reset`, assert the credential
   directory and `master_key` are gone. (The worktree adds this in
   `secrets.rs`.)
2. Route test: after `POST /api/v1/system/factory-reset`, re-adopt the same
   drive and run one scheduler tick; assert the provider was never contacted
   and the backup reports Reconnect.
3. `delete_user` test: user A creates a backup, saves a credential, Admin
   removes A; run one tick and assert `NeedsReconnect` and no credential
   file for that `file_id`.
4. Forms: save a `.stripe-key` in a form folder, reset, reopen the form;
   assert `load_key` returns `None` (this follows from the master-key removal,
   but no test asserts it today).

### F6

1. Craft a SQLite file with `PRAGMA user_version = 3`, the real schema, and
   100k messages with one attachment each; point a drive at it; run
   `index::sync_dir` and the content pass; assert a configured entry/row cap
   stops the pass, reports `incomplete`, and peak memory stays under the
   budget.
2. Craft one message with 10k attachment rows; assert the content pass reads
   the EML once, not once per attachment (instrument the read count or assert
   elapsed work under a bound).
3. Put a 100 MiB non-zstd blob in `raw_zstd`; assert `Container::read` refuses
   it rather than returning it whole.
4. Keep the wrong-version test (`schema.rs:286-321`) and add a
   right-version/wrong-table test to show the failure is an error, not a
   panic.

---

## Verification limits

- No builds, tests or runtime checks were run (per the review rules); all
  statements are from reading the code at `efd08d106`.
- The worktree changed while this verification ran. The uncommitted fixes in
  `files/container.rs`, `files/mod.rs`, `db.rs`, `secrets.rs` and
  `mailbak/mime.rs` were read for context but not executed or reviewed for
  completeness. The line numbers above are HEAD's unless marked worktree.
- The exploitability of F1 was reasoned from the code paths that create files
  (upload, DAV, share link, restore). A creation path outside those (a
  filesystem-level write while the drive is mounted) remains possible and is
  the assumed prepared-drive vector.

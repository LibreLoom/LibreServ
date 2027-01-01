# Platform verification: F1, F2, F6

Verifies `04-platform-map.md` sections F1, F2 and F6 against the code at
`efd08d106`, the commit the report reviews. Read-only: no builds, tests or
source edits. Every claim below comes from the call paths named.

The branch moved while this verification ran. Fixes for F1 and both halves of
F2 landed afterwards: `1f9d55663` (F1), `9956006dc` (F2 reset),
`469a5d0cc` (F2 delete user), `ed84f3026`/`cb600f03d` (scheduler paths),
`131f58beb` (the mail entity scan). The verdicts describe `efd08d106`; each
finding names its fix commit. None of the fixes was run here.

| Finding | Report | Verified | Confidence |
|---|---|---|---|
| F1 virtual `.lunamailbak` escape | P1 | Container layer follows the link, but the member ACL canonicalizes the container path against the grant and the private boundary; the reported cross-user read is blocked. Remaining: Admin-only (or private-owner) private-target with the on-disk name, a dangling-link race, and a scheduler write-through if a registered file is replaced. **P3** for the reported read claim; the scheduler write-through is a separate P2. | high |
| F2 credentials/master key survive reset and user deletion | P1 | Confirmed at `efd08d106`; both halves fixed afterwards in `9956006dc` (reset) and `469a5d0cc` (delete user). | high |
| F6 hostile `.lunamailbak` parsed as SQLite | P2 | Confirmed, with two corrections: the version gate already exists, and the zstd 64 MiB cap already exists. Still P2 (DoS, plus an unsandboxed SQLite C surface). | high (code), medium (impact) |

---

## F1: Virtual `.lunamailbak` paths bypass the drive path jail

**Verdict: confirmed at the container layer, refuted as an end-to-end member
ACL bypass.** `Container::open_in_drive` and `mailbak_virtual_at` do follow a
symlink named `X.lunamailbak`. The member ACL, however, resolves the
container path with `resolve_child` and requires the canonical target to stay
under the grant and inside the same private boundary, so a target outside the
grant or private is refused. Only an Admin, or a Member whose link sits inside
a private item they own, can follow the link (the scheduler follows with no
ACL at all); non-private targets are already readable by an Admin, and a
private target needs its on-disk `.luna-<uuid>-<id>` name. The report's P1 is
not supported; the reported read claim is P3 (defense-in-depth), with a narrow
Admin-only private-target variant and a separate P2 scheduler write-through.

Severity: P3 (reported P1). Confidence: high (code), high (member ACL
refutation).

Where:
- Container layer follows: `luna/crates/lunad/src/files/mod.rs:674-679`
  (`mailbak_virtual_at`) and `:683-688` (`mailbak_listable_at`) use
  `std::fs::metadata(root.join(disk))`, which follows a symlink, then
  `meta.is_file()`. `luna/crates/lunad/src/files/container.rs:164-167`
  (`open_in_drive`) joins and opens with no jail; `:140-153` (`open`) calls
  `Store::open_readonly(path)` directly.
- Member ACL gate: `luna/crates/lunad/src/auth.rs:1332-1341` (`caps_on_path`
  maps `container_of`), `:1544-1567` (`caps_on_path_rows_at`: the private wall
  runs on the **link** path and an Admin gets `CAP_MANAGE` at `:1563-1565`
  without the canonical check), `:1592-1621` (`member_row_caps_rows`), and
  `:1657-1698` (`grant_covers_canonical`). The last function resolves both the
  grant and the request with `resolve_child` and requires
  `is_under_prefix(grant_canon, request_canon)`.
- `resolve_child` rejects a target outside the drive and a target that crosses
  a private boundary: `luna-core/src/path.rs:80-95` and
  `luna/crates/lunad/src/private.rs:401-421` (`resolved_ok`).
- Readers that call the container after the ACL: `api/files.rs:1005, 1010-1034`
  (content), `:863` (`stat_entry_sync`), `api/photos.rs:111-125, 1630-1654`
  (preview), `api/mailbak/mod.rs:94-139` (open_file, via `files::file_path` at
  `files/mod.rs:1085-1098`). The indexers at `files/index.rs:764`,
  `files/content/indexer.rs:99-106` and `photos/photos_indexer.rs:550` are
  latent (discovery filters symlinks; see below).
- A background writer also follows: `mailbak/scheduler.rs:202-213`
  (`Due::path` = `backup_path` = `root.join(private::disk_rel(...))`, no
  symlink resolution) and `mailbak/sync.rs:151-157` (`path.is_file()` then
  `Store::open(path)`, read-write). A registry row whose file was replaced by
  a symlink makes the scheduler read and write the target with the target's
  `file_id` credential. It requires an external write to the drive.
  `ed84f3026` adds `clean_rel` (rejects `..` and a leading slash) and
  `cb600f03d` adds `disk_rel` for private paths, but neither rejects a
  symlink; `1f9d55663` does not touch this caller.
- Safe comparison: `files/dav_fs.rs:283-293` (`virtual_tree` uses
  `resolve_child_nofollow`) and `luna-core/src/path.rs:128-188`.

What happens for a Member: `check_access`/`check_inspect` on
`Shared/Sneak.lunamailbak/Inbox/1` maps to the container path, then
`grant_covers_canonical(root, "Shared", "Shared/Sneak.lunamailbak")` runs
`resolve_child` on the container:
- target on another drive -> `PathError::Escape` (`path.rs:87-89`) ->
  `covers = false` -> no CAP_VIEW -> 403;
- target outside `Shared` on the same drive -> canonical target not under the
  grant -> `is_under_prefix` false -> 403;
- target private -> `resolved_ok` false -> `Escape` -> 403;
- target inside `Shared` -> allowed, but the member can read that target
  directly.

So the report's "the ACL only uses the string path" is wrong for Members:
`grant_covers_canonical` canonicalizes the string path against the grant.
A cross-drive or cross-grant symlinked backup is refused with 403 today.

What happens for an Admin: `caps_on_path_rows_at` checks the private wall on
the **link** path (`:1554-1562`). A link in a non-private folder is Clear, so
the Admin gets `CAP_MANAGE` and the container follows. A non-private target
is already readable by the Admin directly. The only new read is a **private**
target, whose boundary was never checked because the canonicalization was
skipped. That needs the target's on-disk `.luna-<uuid>-<id>` name, which the
API does not expose; an Admin who can plant the link (prepared drive or shell)
normally has the means to read the drive directly. Narrow, not P1.

The scheduler is the one caller with no ACL at all: a registered row whose
file was replaced by a symlink is opened read-write at the link path, so the
target is read and synced. This needs the external write that the link itself
needs; it is not reachable from the API.

A Member with a link inside a private item they own is the same private-name
variant: `private_caps` grants them the link (they own the boundary), the
container follows, and the target's on-disk `.luna-...` name is still not
exposed by the API.

Dangling-link TOCTOU: `grant_covers_canonical` handles `PathError::NotFound`
by resolving the nearest existing ancestor (`auth.rs:1676-1694`). A link whose
target is missing at ACL time but exists at read time can therefore get caps.
The ACL check and the container stat are separate filesystem calls; this is a
race, not a stable read.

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

The link must come from a prepared drive or another host process writing to
the mounted drive. The report's "or any write that can place a symlink in a
shared folder" has no Luna API behind it.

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

Trigger: a drive that already contains a symlink named `X.lunamailbak`, plus
an Admin caller (the narrow private-target case), a Member whose target
happens to sit inside their grant (no bypass), or a registered backup that
was replaced by a symlink (the scheduler). No Luna request creates the link.

Impact: a latent container-layer bug for the reported read claim. It becomes
a cross-user read if a future caller trusts `mailbak_virtual_at`/
`open_in_drive` without the ACL, or if `grant_covers_canonical` is relaxed or
bypassed. The Admin private-target variant is a real but narrow private-wall
bypass. The scheduler write-through is a separate P2 data-integrity issue on
a prepared drive: it writes into the symlink target with the target's
credential. This is not the P1 cross-user read the report describes.

Test gap: no test creates a `.lunamailbak` symlink. `files/tests.rs:25-83`
covers a real container; the DAV container test
(`files/dav_fs.rs:1900-1946`) has no symlink case. No test asserts that the
member ACL refuses a symlinked backup, and no test covers the Admin
private-target case.

Smallest safe fix: resolve the container with
`luna_core::path::resolve_child_nofollow` (which applies the private
`REL_MAPPER`) in `mailbak_virtual_at`, `mailbak_listable_at` and
`Container::open_in_drive`; keep `Container::open` for callers that already
resolved. This is defense-in-depth: it makes the container layer agree with
DAV and removes the Admin private-target variant and the TOCTOU. Commit
`1f9d55663` does this, plus a unit test (`files/container.rs`
`a_symlinked_backup_is_not_opened_from_a_drive`); it was not run here. The
scheduler caller needs the same `resolve_child_nofollow` (or a `symlink_metadata`
rejection) on `Due::path`/`inspect`; `clean_rel` alone does not stop a symlink.

---

## F2: Mail credentials and the master key survive reset and user deletion

**Verdict: confirmed at `efd08d106`. Both halves are fixed on the branch
afterwards: `9956006dc` (reset) and `469a5d0cc` (delete user).**

Severity: P1 (cross-user mailbox access). Confidence: high.

Where (at `efd08d106`):
- `luna/crates/lunad/src/db.rs:634-673` (`factory_reset`): deletes the table
  rows and `meta`, then calls `remove_all_offsite_secrets` at `:669-670`.
- `luna/crates/lunad/src/secrets.rs:281-289` (`remove_all_offsite_secrets`):
  removes only `offsite-signing-seed` and `backup-keys/`. It never touches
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
  Compare `api/backups.rs:364` and `api/offsite_backups.rs:341`, which do gate
  their backup types on `created_by`.
- Test gap at `efd08d106`: `db.rs:3972-3997` (`factory_reset_clears_offsite_tables`)
  checks only offsite tables and files. No test checks credentials, the
  master key, or a deleted user's backups.

Exact sequence, factory reset (at `efd08d106`):
1. An Admin confirms the password and `POST /api/v1/system/factory-reset`
   (`api/search.rs:330-403`). The route ejects and un-marks every drive
   (`:369-378`), calls `db::factory_reset` (`:379`), then rotates the JWT
   secret (`:393`).
2. `factory_reset` wipes `users`, `drives`, etc. and calls
   `remove_all_offsite_secrets`; `{data_dir}/mail-credentials/*` and
   `{data_dir}/master_key` stay.
3. The new Admin sets up. The old drive is added again; its `.lunamailbak`
   files and their `file_id`s are unchanged.
4. `scheduler::rebuild_new` registers each backup with the new first Admin
   (or the existing drive-microdb row keeps the old `created_by`). `sync`'s
   `read_config` finds the old credential by `file_id`; the file's state is
   still `ready` (unless the backup was paused), so the next tick
   authenticates to the provider. New mail arrives. No reconnect prompt.
5. Any Admin (for a backup outside a private item) and any Member with a grant
   on the file's folder can open the backup through `api/mailbak`; `open_file`
   never looks at `created_by`.
6. The surviving master key also opens old `.stripe-key` blobs:
   `api/forms/stripe_key.rs:127-151` calls `secrets::open`, which derives from
   the same `master_key` (`secrets.rs:320-342, 369-390`). The next Admin gets
   the previous form's Stripe setup back without the key ever being displayed.

Exact sequence, user deletion (at `efd08d106`; fixed in `469a5d0cc`):
1. The Admin removes user A: `api/users.rs:331-373` -> `db::delete_user`
   (`db.rs:869-891`). A's account and grants go; A's mail credential files
   stay.
2. For a backup in a normal folder, the drive stays mounted. The scheduler's
   `tick` reads the registry row (`created_by = A`), `inspect` sees state
   `ready`, and `start` runs `sync_file`. `read_config` loads A's IMAP
   password or Microsoft refresh token by `file_id` and keeps syncing. (A
   backup inside A's private item is not scheduled: the registry stores the
   logical path, which no longer resolves on disk; that is a separate
   issue.)
3. A remaining Admin or Member with CAP_VIEW on the folder opens the backup
   and reads the new mail. Nothing asks for A's password and nothing requires
   A to still exist.

Other reset paths: none. `remove_mail_credential` is called only from
`registry.rs:386-393` (delete/forget a backup) and
`api/mailbak/settings.rs:389-422` (the person presses Stop). The master key
has no removal or rotation call at `efd08d106`; `9956006dc` adds it to the
reset path.

Trigger: either `POST /api/v1/system/factory-reset` followed by adopting the
old drive, or deleting the user who set up the backup. In both cases the
scheduler and `api/mailbak` do the rest without a password.

Impact: after a reset, the next Admin can read the previous household's mail
and use its form Stripe setup; after a user deletion, a removed person's
mailbox keeps syncing into a file other users can open. The credential itself
is never displayed, but it is used on their behalf.

Fix landed (`9956006dc`, `469a5d0cc`; not run here): `db.rs` calls
`secrets::remove_all_local_secrets`, which removes `mail-credentials/` and
`master_key` in addition offsite secrets, and `secrets.rs` adds
`factory_reset_erases_mail_credentials_and_the_master_key`. `delete_user` now
calls `registry::remove_credentials_created_by` for the deleted account. That
closes both paths; an unmounted drive is handled on the next reset (the
commit says so).

Smallest safe fix:
- Reset: remove `mail-credentials/` and `master_key` (`9956006dc` does this).
- Deletion: before or after removing the user, scan every mounted drive's
  `mailbaks` rows and delete credentials whose `created_by` is the deleted
  id (what `469a5d0cc` does), or key credentials to `(file_id, created_by)`
  and return `NeedsReconnect` when the row's owner differs from the opener.
  The sweep is the smallest change; the tuple key is the more robust one and
  would also cover a drive that is away at deletion time.
- Keep `created_by` as display metadata only for backups that should stay
  shared, but never let it be the only thing that could stop a sync.

Regression tests:
- `factory_reset` leaves no `mail-credentials/` and no `master_key`
  (`9956006dc` has the unit test; add the route-level re-adopt test).
- `delete_user(A)` removes A's credential and marks A's registry rows so the
  next `sync_file` returns `NeedsReconnect`.
- Adopt a drive from a reset box and assert the scheduler does not call the
  provider, and the editor shows Reconnect.
- A deleted user's `.stripe-key` is unreadable after reset (`9956006dc`
  covers this by removing the master key; add the test).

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

Impact (what a crafted file can do):
- **CPU**: millions of folders/messages make `read_container` walk and index
  them; `folder_messages`/`folders`/`attachments_of` return every row.- **Memory**: those row vectors, the `entries` vec and the queue are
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
  `container.rs:593-600`; no DB value names a file to open); document
  extraction runs in a separate `nobody` child with memory and CPU caps and
  inherited descriptors (`files/content/worker.rs:1-8, 90-120`); image decode
  is limited (`photos_indexer.rs:858-865`); a wrong-version file is refused
  before table queries.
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
test, no upload-to-index test. `schema.rs:288-322` covers only a wrong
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

Where: `luna/crates/lunad/src/mailbak/mime.rs:1205-1222` at `efd08d106`
(`decode_entities`: `value[i..].find(';')` inside a loop over every `&`).
It is called by `is_remote_url`/`is_script_url` (`:1177-1202`) on every URL
attribute that `sanitize_html` sees, and `sanitize_html` runs inside
`mime::parse` (`:124-142`). The content indexer calls `mail::parse`
(`files/content/indexer.rs:625`) on every message, so an uploaded or synced
message with an attribute value made of `&` characters stalls the indexer
thread (and the API read that renders the body). Severity P2 (CPU only).
Commit `131f58beb` adds the 64-byte window and a 100k-`&` test; not run
here.

---

## Refuted / lower than reported

1. **F1, "search indexing and content indexing then read that mail under the
   symlink path's ACL"**: refuted for the normal flow. A symlink is indexed
   as kind `"symlink"` (`files/mod.rs:529-537`), and every backup discovery
   path filters for regular files (`files/index.rs:411-415`,
   `files/search.rs:518`, `files/content/store.rs:124`,
   `photos/photos_indexer.rs:770-775`). The `open_in_drive` calls in the
   indexers are latent, not reachable from a fresh drive. The readers that
   reach the container (files API, Photos preview, mailbak API) are gated by
   the member ACL's canonical grant check; only an Admin (and the scheduler)
   follows the link.
2. **F1, "or any write that can place a symlink in a shared folder"**: no
   Luna write surface creates a symlink. Uploads, DAV, share-link uploads and
   restore all write regular files; DAV rejects symlink paths; there is no
   archive extraction. The link must come from a prepared drive or another
   host process.
3. **F1, "including a private folder on the same drive"**: for a Member using
   a link in a non-private folder, refuted: `grant_covers_canonical` calls
   `resolve_child`, whose `resolved_ok` check compares private boundaries
   (`private.rs:401-421`), so a link to a private target is refused before the
   read. A link inside the Member's own private item, or an Admin's link in a
   non-private folder, skips that check (the Admin caps path skips the whole
   canonical check; `private_caps` grants the owner); either needs the
   target's on-disk `.luna-<uuid>-<id>` name, which the API does not expose.
4. **F1, P1**: lowered to P3 for the reported read claim.
   `grant_covers_canonical` (`auth.rs:1657-1698`) resolves the container path
   and requires the canonical target to stay under the member's grant; a
   cross-drive target returns `Escape` and gets no caps. The ACL claim "only
   uses the string path" is wrong for Members. The container-layer nofollow
   is still the right defense-in-depth fix, and it removes the Admin
   private-target and dangling-link variants. The scheduler write-through
   (above) is a separate P2 that `1f9d55663` does not cover.
5. **F1, public share links**: not affected. `public_file`/`public_media` use
   `resolve_any_including_trash` + `open_verified` and have no virtual branch
   (`api/access/access_public.rs:1045-1058`,
   `api/access/access_stream.rs:511-537`).
6. **F2, factory reset**: the report is correct at `efd08d106` (`db.rs:668-671`
   removes only offsite secrets). `9956006dc` replaces this with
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
   `Container::open_in_drive(&root, "Sneak.lunamailbak")` is `Err`. These
   calls take no ACL; today they follow the link.
4. Keep a positive control: `list_dir(..., "Fastmail.lunamailbak")` still
   lists its folders.
5. HTTP-level member guard in `api/files/http_tests.rs`: a Member with
   CAP_VIEW on `Shared` only;
   `GET /api/v1/files/{id}/content?path=Shared/Sneak.lunamailbak/Inbox/1`
   must be 403/404. This already passes today because
   `grant_covers_canonical` resolves the link; keep it as a regression guard.
6. Admin + private target: put a real backup in a private item the Admin does
   not own (the `private` fixtures in `crates/lunad/src/private.rs` show the
   shape), symlink it from a shared folder, and request it as the Admin. It
   passes today (the Admin caps path skips the canonical check); after the
   nofollow fix it must be 404/403.
7. DAV already refuses; add `read_dir("Sneak.lunamailbak")` to the existing
   DAV container test as a guard.

Commit `1f9d55663` adds `a_symlinked_backup_is_not_opened_from_a_drive` for
step 3 at the container level; the member guard (step 5) and the Admin
private target (step 6) are still missing from that commit.

### F2

1. `factory_reset` unit test: save a mail credential, create `master_key`,
   save an offsite seed/key, call `db::factory_reset`, assert the credential
   directory and `master_key` are gone. (`9956006dc` adds this in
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
4. Keep the wrong-version test (`schema.rs:288-322`) and add a
   right-version/wrong-table test to show the failure is an error, not a
   panic.

---

## Verification limits

- No builds, tests or runtime checks were run (per the review rules); all
  statements are from reading the code at `efd08d106`.
- The branch moved while this verification ran. The fixes in
  `files/container.rs`, `files/mod.rs`, `db.rs`, `secrets.rs`,
  `mailbak/mime.rs` and `mailbak/registry.rs` were read for context but not
  executed or reviewed for completeness. The line numbers above are
  `efd08d106`'s.
- The exploitability of F1 was reasoned from the code paths that create files
  (upload, DAV, share link, restore) and from the ACL's canonical grant check
  (`auth.rs:1657-1698`). No runtime test was run to observe the 403; the
  member refusal is a code reading. A creation path outside those (a
  filesystem-level write while the drive is mounted) remains possible and is
  the assumed prepared-drive vector.

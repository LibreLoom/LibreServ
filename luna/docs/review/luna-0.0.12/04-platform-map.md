# Platform/cross-cutting recon: Luna 0.0.12 -> HEAD

Scope: non-email/non-forms parts of `5e8119744..0850cd91b`, plus the secrets,
virtual-file, rendering and release code those depend on. Read-only: no tests,
builds, or source edits. Findings are ranked by impact, not by review order.

## 1. Area map

### 1.1 Secrets store (`crates/lunad/src/secrets.rs`)
- Writer: `stage_private_file` (`secrets.rs:78`) makes a sibling temp with `create_new`, mode 0600 from creation, fsyncs; `StagedFile::commit` (`:52`) renames and re-sets 0600; `write_private_file` (`:111`) is now the one writer for JWT, master key, mail credentials, offsite seed/keys, Connect credentials/state (`net/connect_auth.rs:1702`) and the factory device token (`system/factory_mag.rs:117`). The data dir itself is 0700 and ownership-checked (`datadir.rs:prepare`).
- Master key: `master_key` (`secrets.rs:302`) lazily creates `{data_dir}/master_key` (32 random bytes, 0600). `purpose_key` (`:317`) HKDF-SHA256 derives a per-purpose key with no salt. `seal` (`:328`) is XChaCha20-Poly1305, random 24-byte nonce, AAD = purpose, output = version 1 || nonce || body. `open` (`:351`) fails closed (returns `None`) on wrong version, purpose, Luna or tamper.
- Mail credentials: `save/load/remove_mail_credential` (`secrets.rs:379/403/431`); path `{data_dir}/mail-credentials/<file id>`, folder 0700 (`ensure_private_dir`, `:461`). Contents are plaintext JSON `{kind, secret}`. File id is restricted to `[A-Za-z0-9_-]{1,64}` (`:446`) because it comes from a file's meta. No route or log statement prints the secret; errors name only the file id/kind (`secrets.rs:403-429`), and the Stripe-key error test asserts the key never appears (`stripe_key.rs:353-358`). Callers: setup `api/mailbak/setup.rs:891`, sync `mailbak/sync.rs:245`, Microsoft refresh `mailbak/auth/microsoft.rs:278`, pause `api/mailbak/settings.rs:408`, delete/forget/rebuild `mailbak/registry.rs:231,280,389`.
- Offsite secrets: seed `{data_dir}/offsite-signing-seed` (`secrets.rs:176-192`); DB row keeps only `luna_id`/`created_at` (`db.rs:165-171,1677-1713`). Backup keys `{data_dir}/backup-keys/<protection>.v<version>` (`secrets.rs:194-255`), two u32-BE length-prefixed blobs (key, dedup key); versions rotate per protection (`backup/offsite/keys.rs`), but the master key has no rotation path. Drive and offsite backups may copy `.stripe-key` (ciphertext); they do not include `mail-credentials`, `offsite-signing-seed` or `backup-keys`. `db::insert_backup_key` (`db.rs:1805`) inserts the row then writes the file; readers error when a row has no file.
- Form Stripe key: `api/forms/stripe_key.rs`. Sealed for purpose `form-stripe-key`; payload `form_tag\nkey`; stored as `.stripe-key` in the form's `.files` folder (`:91-151`), 0600 via the shared writer. The API returns only `{saved, mode}` (`api/forms.rs:4072-4099`); the key never reaches the browser. Copy jobs skip it (`jobs.rs:1410`).
- Trust boundaries: root daemon vs. removable/untrusted drives; ACL-checked API vs. secret files; this Luna vs. a copied drive (sealed key must not open elsewhere); local data dir vs. offsite backups (seed/keys are not offsite-backed); reset/user deletion vs. residual secrets.

### 1.2 Rendering (`luna/web/src/components/files/`)
- Read mode: `MarkdownPreview.jsx` uses `react-markdown` + `remark-gfm` + `rehype-sanitize` (`:103-108`); links are `target=_blank rel=noreferrer noopener` (`:39-41`); images are plain `<img>` (`:66`); a ```mermaid fence is replaced by `MermaidDiagram`.
- Write/live mode: `markdownLivePreview.js` walks the CodeMirror tree, hides marks, renders images through `ImageWidget` (`:70-103`) and Mermaid through a React root (`:135-197`). It never renders HTML, but sets `img.src` from `resolveImage` (`:345-357`). `MarkdownEditor.jsx:101-110` allows `http:`, `https:`, `data:` and `blob:` sources, and maps relative paths to the drive.
- Mermaid: `mermaidSvg.js` lazy-loads Mermaid 11.17.2, configures `securityLevel: "strict"`, `theme: "base"` (`:211-224`), caches up to 200 SVGs by theme+chart (`:199-260`), and serializes renders (`:24-35,268-286`). `MermaidDiagram.jsx:107-116` inserts the SVG with `dangerouslySetInnerHTML`. No CSP, iframe or second sanitizer at the sink.

### 1.3 Search, index, virtual mail files
- Entry: `api/search.rs:search` -> `files/search.rs:search_all_with` (`:134`), one worker per drive; ACLs are applied after ranking in `visible_hits` (`api/search.rs:242-320`). `mail_pass` (`search.rs:450`) runs immediately after the name pass and before `names_suffice` (`:183-188`). It finds backups via `index_fts` (`container_files`, `:513`), opens each read-only, calls `Store::conversations` (`mailbak/store.rs:949`) with `flat:true`, limit 200, then `store.message` (`:1109`) and ranks subject/from/to/cc in Rust (`:618`). `api/search.rs:61-64` rejects queries shorter than 2 characters and clamps `limit` to 1-200, but puts no bound on query length or word count. `.noindex`/`index_search` filtering happens after the scan (`excluded_from_search`, `:379`; `photos::excluded_from`, `photos/mod.rs:600-637`).
- Index: `files/index.rs:scan_drive`/`sync_dir` (`:352`) also writes each backup's virtual tree into `index_entries`/`index_fts` (`read_container`, `:748`). Virtual paths are `<backup>.lunamailbak/<Folder>/<message id>[/<attachment>]` (`files/container.rs:1-40`). The content indexer (`files/content/indexer.rs`) indexes subject/people/clean body (`read_message`, `:605`) and attachments through the sandboxed extractors (`read_attachment`, `:648`); `sweep_excluded` (`:461`) drops text/vectors for excluded folders/backups. Photos indexes attachment images (`photos/photos_indexer.rs:457`) and honors `.nomedia`/`.noindex`/`index_photos`.
- Virtual reads: member content `api/files.rs:988-1034`; photo preview `api/photos.rs:1630-1654`; WebDAV `files/dav_fs.rs:1035-1145`. `files/mod.rs:674-688` resolves with `fs::metadata` and `Container::open_in_drive` (`container.rs:164`); DAV uses `resolve_child_nofollow` (`dav_fs.rs:285-292`). Markers: `.noindex` (`photos/mod.rs:497-510`), created by `api/photos.rs:1640-1665`; backup switches live in the backup's `meta` (`mailbak/store.rs:73-86,576-599`).

### 1.4 Web shell, recents, drives, notices
- Editor shell: `FullscreenEditorFrame.jsx` owns save/close/Escape/menu; `FileViewer.jsx` mounts `MailbakEditor` for `kind: mailbak` and passes `initialMessageId` from `useFileNavigation.js:27` (digits only).
- Recents: `files/recents.rs:40-67` drops drive roots and migrates old rows; `api/files.rs:629-710` returns up to 15 and prunes stale rows; `web/src/lib/recentItems.js` mirrors the rule in localStorage.
- Drives: `FilesPage.jsx:401,664-668` groups locked drives; `FilePage.jsx:59` uses `isWaitingForPassword`; `drives/crypt/vault.rs:237-306` retries a failed read-only identity check read-write.
- Notices: `notices.rs` schema/TTL/publish; `api/notices.rs:39-110` lists only notices for drives the caller can see and dismisses per user; `HomePage`/`NoticesCard` render known kinds only. EuroOffice maps dark/light to `theme-night`/`theme-white` (`EuroOfficeHost.jsx:151-155`).

### 1.5 Mobile, desktop, OS, release, CI
- Android: `BackupConfig.kt` (photo/video/picked-only), `SetupActivity.kt` (one launcher, `Asking` state, battery fallback), `FolderPickerActivity.kt` + `LunaApi.mkdir` (private folders), `PhotoBackupWorker.kt`/`BackupNotifications.kt` (media wording, stop notice), `ShellActivity.kt` (display name). Manifest adds `READ_MEDIA_VISUAL_USER_SELECTED`.
- Desktop: only `desktop/README.md` changed in this range.
- OS: `os/build/kernel-build.sh` prunes Kconfig trees, asserts DRM/SOUND/MEDIA_SUPPORT/INFINIBAND/BT/CFG80211 are off, reuses `KERNEL_BUILD_DIR`, and only `mrproper`s when `cc`/`ld.bfd` change (`:58-169`). `lib/host-podman.sh:15-45` mounts `~/.cache/luna-kernel-build` at `/build` with `label=disable`; `Containerfile.os:28-46` sets `KERNEL_BUILD_DIR=/build`.
- Release engine: `images.go:31-38,135-174` adds optional `build-mounts`; `engine.go:152-177` creates cache dirs and adds `--volume` + `label=disable`; `infra/release/images/luna-os/build-mounts` requests `kernel-build:/build`. No other CI/desktop code changed.

### 1.6 Shared UI
`LinearProgress.jsx:60-80` adds a determinate bar (`value` clamped 0-100, `aria-valuenow`, fill uses surface tokens). `ProgressStatusChip.jsx:30-53` adds a status chip (`role=status`, pulsing dot, container-query collapse). Neither handles untrusted content or secrets; many chips create many live `role=status` regions (a11y correctness only). No shared theme code changed.

## 2. Findings

### F1: Virtual `.lunamailbak` paths bypass the drive path jail
Severity: P1. Confidence: high (code), medium (exploitability).
Where: `files/mod.rs:674-688`; `files/container.rs:164-169`; `api/files.rs:1011-1034`; `api/photos.rs:1630-1654`; `files/index.rs:764`; `files/content/indexer.rs:99-106,406`.
What: `mailbak_virtual_at` joins the container path and `Container::open_in_drive` joins it again and opens it; neither calls `luna_core::path::resolve_child`/`resolve_child_nofollow`. A symlink named `notes.lunamailbak` on a drive is followed out of the drive. DAV is safe because it uses `resolve_child_nofollow` (`dav_fs.rs:285-292`).
Why: A prepared USB drive, or any write that can place a symlink in a shared folder, can point at another drive's/user's backup, including a private folder on the same drive. Files, Photos, search indexing and content indexing then read that mail under the symlink path's ACL. This breaks the "symlink escape is impossible by construction" invariant (`luna-core/src/path.rs:1-5`).
Evidence: `mailbak_virtual_at` checks only `meta.is_file()`; `Container::open` calls `Store::open_readonly(path)` with no jail; `stat_entry_sync` and the content route both use it before serving bytes.
Fix: resolve the container with `resolve_child_nofollow` (or reject any symlink component) in `mailbak_virtual_at`/`open_in_drive`, and use the same helper from the indexer.
Test gap: no symlinked `.lunamailbak` test; `files/tests.rs` covers vanished children, not link escapes.

### F2: Mail credentials and the master key survive factory reset and user deletion
Severity: P1. Confidence: high.
Where: `db.rs:634-669`; `api/search.rs:330-397`; `db.rs:867`; `mailbak/registry.rs:280-330`; `mailbak/scheduler.rs:510-530`; `mailbak/sync.rs:199-260`; `secrets.rs:379-459`.
What: `factory_reset` removes offsite seed/keys but not `{data_dir}/mail-credentials/*` or `master_key`. `delete_user` removes the user but not credentials for backups they created. `rebuild_from_scan` registers every backup found on an adopted drive with the first Admin as `created_by`, and sync loads the credential by `file_id` alone, with no owner check.
Why: After a factory reset, or after removing the person who set up a backup, the next Admin who adopts the old drive opens the backup and it syncs with the previous household's IMAP password or Microsoft refresh token without asking to reconnect. This is cross-user mailbox access and contradicts the email design that a moved/restored file opens to Reconnect. The retained master key also leaves old `.stripe-key` blobs usable by the next Admin through the form (the key itself is never displayed), so the previous owner's payment setup survives.
Evidence: the reset test (`db.rs:3971-3992`) checks only offsite tables/secrets; `remove_mail_credential` is called only from registry delete/forget and pause, never reset or user deletion.
Fix: on reset remove `mail-credentials` and rotate/remove `master_key`; on user deletion remove or quarantine credentials for backups whose `created_by` is that user; otherwise key credentials to `(file_id, created_by)` and force reconnect when the owner changes.
Test gap: reset-then-adopt and delete-then-open flows.

### F3: Mail search scans every backup on every query, before the cheap answer check
Severity: P2 (P1 with large mailboxes). Confidence: high.
Where: `files/search.rs:183-188,450-590`; `mailbak/store.rs:949-1040`; `files/search.rs:270-285`.
What: `mail_pass` opens every backup found by FTS, runs `Store::conversations` (a `COUNT(*)` plus per-word `LIKE` scans over subject, snippet, from name/address), then up to 200 `store.message` calls per backup. It runs before `names_suffice` decides filename hits already fill the answer, and its connections get no progress-handler deadline (the 2 s `SEARCH_TIMEOUT` is set only on the drive index connection). There is no cap on backup count; many-word queries create thousands of LIKE parameters.
Why: One keystroke in a household with several mail backups can spend seconds to minutes opening and scanning SQLite files on a small Luna. Any user who can read a drive can trigger it. It also reads mail from backups with `index_search` off before the filter drops it.
Evidence: `search.rs:180-188` calls `mail_pass` unconditionally; `read_mail` (`:556-590`) opens the store a second time and lists folders before the scan; `conversations` (`store.rs:987-1024`) adds four LIKEs per word.
Fix: run the mail pass only when name hits do not fill the answer; pass the remaining request deadline; check `backup_indexing` before opening; cache subject/people per backup; cap backups examined and report `incomplete`.
Test gap: no timing/limit test with 10+ backups or 50k messages; none asserts `index_search=0` prevents opening the file.

### F4: Mermaid SVG is inserted with `dangerouslySetInnerHTML`; only Mermaid's sanitizer stands between
Severity: P1 if a Mermaid bypass exists, otherwise P2. Confidence: medium.
Where: `MermaidDiagram.jsx:107-116`; `mermaidSvg.js:211-224,268-286`; `MarkdownPreview.jsx:103-108`; `markdownLivePreview.js:135-197,372-376`.
What: Diagram text from a user file is rendered by Mermaid 11.17.2 under `securityLevel: "strict"` and the returned string is written into the DOM as HTML. There is no CSP, iframe sandbox or second sanitizer at the sink. The October audit recorded no `dangerouslySetInnerHTML` in shipped code; this is a new sink, and strict mode depends on Mermaid's own DOMPurify use and per-diagram-type escaping.
Why: A Markdown file on a shared drive can carry a diagram crafted against a Mermaid sanitizer gap. Opening it in another member's browser gives stored XSS on the Luna origin with the user's same-origin API access (the session cookie is HttpOnly, but the CSRF cookie and same-origin requests are available).
Evidence: `MermaidDiagram.test.jsx:23-35` only asserts that `securityLevel` is passed to a mocked Mermaid; it never feeds a payload or checks the SVG.
Fix: add a CSP without `unsafe-inline` (larger job) or render in a sandboxed iframe; at minimum sanitize the returned SVG with a pinned DOMPurify and add payload tests (`click`, `href`, `foreignObject`, `%%{init}%%`).
Test gap: no XSS corpus; no CSP test.

### F5: Remote images in Markdown leak the reader's address and open event
Severity: P2. Confidence: high.
Where: `MarkdownEditor.jsx:101-110`; `markdownLivePreview.js:70-103,345-357`; `MarkdownPreview.jsx:66,103-108`.
What: Both read mode and live preview fetch absolute remote images. A shared Markdown file can embed a unique `https://attacker/...` image; opening the file loads it immediately.
Why: Same class as the October EPUB finding L4: a file beacons the viewer's IP and the time the file was opened, and the image can be swapped later. Any user who can put a Markdown file where another person can read it can do this.
Evidence: `resolveImageSrc` returns any `https?:` URL unchanged; `rehype-sanitize`'s default `img src` protocol allowlist includes http/https.
Fix: allow only same-origin content URLs and `data:` image types by default; make remote images click-to-load; set a strict referrer policy.
Test gap: tests cover relative images only; no test asserts remote images are blocked.

### F6: Any file named `.lunamailbak` is parsed as SQLite by the root daemon
Severity: P2. Confidence: medium.
Where: `files/container.rs:140-177`; `mailbak/schema.rs:140-173`; `files/index.rs:748-820`; `files/content/indexer.rs:402-416,648-706`; `photos/photos_indexer.rs:457-505`.
What: `Container::open` opens the file as SQLite read-only based only on the extension. The indexers then walk every virtual folder/message and copy attachment bytes to temp files for the sandboxed extractors. A crafted database can define the expected tables with millions of compact rows, huge `raw_zstd` blobs, or many attachments; there is no row-count or total-work budget (the 64 MiB cap is per message, and `attachment_bytes` reparses the full message per attachment).
Why: A writer who can upload a file (including through a write share link) can make scan/index/photo passes spend large CPU/memory on a small appliance, and SQLite's C parser is a new in-process attack surface for the root daemon. The October M1 model sandboxed media parsers; this path is not sandboxed.
Evidence: `sync_containers`/`read_container` walk every virtual folder; `read_attachment` calls `tree.read`, which calls `mime::attachment_bytes(&export_eml(raw), ...)` (`mailbak/mime.rs:225`) per attachment.
Fix: cap entries, total bytes, messages and attachments per pass; validate `user_version` before querying; consider a sandboxed reader; read only the selected MIME part instead of reparsing the full message per attachment.
Test gap: no hostile-database or entry-count test; no upload-to-index DoS test.

### F7: Offsite secret migration and row/file consistency
Severity: P2. Confidence: high (schema), medium (real deployment).
Where: `db.rs:165-182,1677-1713,1805-1822`; commit `3f8b41b53`.
What: (a) The 0.0.12 schema had `offsite_identity.signing_seed` and `backup_keys.key/dedup_key` as `NOT NULL` columns. `CREATE TABLE IF NOT EXISTS` never alters an existing DB; new inserts omit those columns, so an upgraded box hits a NOT NULL failure, and `get_offsite_identity` cannot find a seed file that was never migrated. The commit says "No migration ... no existing users"; the review range is exactly 0.0.12 -> HEAD. (b) `insert_backup_key` writes the row before the file; a failed file write or crash leaves a row with no key file, and every later `latest_backup_key` for that protection errors. `delete_backup_keys` deletes rows before files, so a failure leaves an unreferenced key file.
Why: Existing boxes lose offsite backup with an error after upgrade; a disk-full or permission failure can permanently break a protection or leave old key material on disk.
Evidence: current `db.rs:165-182` shows the reduced schema and no ALTER/backfill; `insert_backup_key` (`1805-1822`) has no transaction covering the file; `secrets::load_backup_key` (`:228`) treats a missing file as an error.
Fix: drop/recreate the two tables once (allowed by the repo's early-dev rule) or add a one-time migration that moves BLOBs to files; stage the key file and commit it with the row; on delete remove the file first, then the row.
Test gap: no upgrade-from-0.0.12 test; no crash-between-row-and-file test.

### F8: Kernel cache is a shared, unverified, uncoordinated host directory
Severity: P2. Confidence: medium.
Where: `os/build/kernel-build.sh:58-169`; `os/lib/host-podman.sh:35-45`; `infra/ci-source/internal/release/engine/engine.go:152-177`; `infra/ci-source/internal/release/engine/images.go:180-195`; `infra/release/images/luna-os/build-mounts`.
What: The tarball is SHA-256 verified every time, but the unpacked source tree, `.config` and object tree in `~/.cache/.../kernel-build` are trusted and reused; only a change in the first lines of `cc --version`/`ld.bfd --version` forces `mrproper`. Two release cuts (or a dev build and a release) on one host can run `make` in the same tree concurrently; there is no lock. The build container gets the host directory read-write with SELinux labels disabled. Stale-tree cleanup uses `rm -rf` on `"$BUILD"/linux-*/`; a symlink with a trailing slash in a writable cache directory can make that follow outside the cache.
Why: A corrupted/poisoned cache changes the kernel and modules that ship, and a race can produce a broken release artifact. The cache is a new supply-chain trust boundary compared with the previous fresh-download build.
Evidence: `kernel-build.sh:85-90` checks only `cc` and `ld.bfd`; `engine.go:163-175` mounts the host dir; `host-podman.sh:43` adds `--security-opt label=disable`; `images.go:180-195` accepts `src="."`, which mounts the whole cache root.
Fix: add an `flock` around the kernel build; key the cache by kernel version + recipe hash + compiler tuple; verify or discard a cache with no stamp; refuse symlinked cache entries; avoid disabling labels.
Test gap: `rootfs_test.sh` only greps the script text; it does not run `KERNEL_CONFIG_ONLY=1`, so a future Alpine config change that re-selects a pruned tree fails at release time, not CI.

### F9: Mobile setup permission state is lost across recreation; partial media is treated as full access
Severity: P2 (setup dead end) / P3 (privacy wording). Confidence: medium.
Where: `SetupActivity.kt:31-62,232-267,316-318`; `BackupConfig.kt:29-90`; `PhotoBackupWorker.kt:92`; `BackupNotifications.kt:51-60`.
What: `asking`/`reasked`/`finishingSetup` are plain fields with no saved state. Rotation or process recreation while an OS permission prompt is up loses which prompt the result belongs to; `asking` becomes `NOTHING`, the callback is dropped, and setup does not advance without another tap. Separately, `hasPhotoAccess` is true if either `READ_MEDIA_IMAGES` or `READ_MEDIA_VISUAL_USER_SELECTED` is granted; a videos-only grant does not count as photo access, but `missingMediaPermissions` never lists `READ_MEDIA_IMAGES`, so the in-app fix cannot ask for photos. A selected-only grant does count as full photo access for the worker. The in-app progress detail carries the current media file name (not currently in the notification text; stop messages come from server/exception text).
Why: Setup does not advance after rotating the phone until the person taps again; users may believe all media is backed up when only part is; a stop notice shows server/exception text, which can include a file name.
Evidence: `requestPermissions` dispatches on `asking` (`SetupActivity.kt:51-62`); `hasSelectedPhotosOnly` covers only the selected-only case; `BackupProgress.set(..., name)` is in-app state, and `showStopped` displays whatever server/exception text it is given.
Fix: persist `asking`/`reasked` or derive the next step from current grants on resume; treat photos and videos separately in `hasPhotoAccess`/`missingMediaPermissions`; keep file names out of lock-screen text or mark the notification `VISIBILITY_PRIVATE`.
Test gap: no rotation/config-change test; permission tests use only the all-granted path.

### F10: Virtual content is fully buffered and advertises range support it does not implement
Severity: P3. Confidence: high.
Where: `api/files.rs:1239-1295`; `files/container.rs:428-460`.
What: A virtual message/attachment is read into a `Vec<u8>` (up to the 64 MiB EML cap) and served with `Accept-Ranges: bytes`, but the handler ignores `Range` and always returns 200 with the full body. Attachments also require decompressing and reparsing the whole message per file.
Why: Large mail cannot resume or stream; a client that retries with a range gets the whole body again, multiplying memory/network on a small box. Not a security issue alone.
Fix: implement single-range responses or drop `Accept-Ranges`; stream through the container reader where practical.
Test gap: no range request test for a virtual file; no large-message test.

### F11: Read-write retry on encrypted-drive inspection
Severity: P3. Confidence: medium.
Where: `drives/crypt/vault.rs:237-306`.
What: If the read-only identity mount fails, `inspect_identity` mounts the same untrusted ext4 filesystem read-write and retries, before the drive is added. A malicious or damaged USB filesystem can cause journal replay/writes before adoption, and the write path is a larger kernel attack surface.
Why: Data loss is possible if the journal replay changes the drive and the add is then abandoned; a crafted filesystem exercises a different mount path.
Fix: keep the retry but tell the user Luna needs to repair the drive, or read the marker through a temporary overlay; document/log the write.
Test gap: the new test only covers a mock read-only mount failure; no test for a read-write retry that then fails identity.

## 3. Existing tests and gaps

Useful coverage:
- `secrets.rs`: writer leftovers, 0600 modes, 0700 folder, seal/open cross-directory/purpose/tamper, backup key versions and id traversal, mail credential kind/empty/corrupt/id traversal.
- `files/index.rs`: `email_backups_index_their_mail_as_virtual_files`; `files/content/indexer.rs` subject/people/body, quoted history/signature, duplicate message, attachments, `.noindex`, search-off backup, exclusion sweep; `files/search.rs` subject/sender, thread order, unreadable backup, kind mapping.
- `MermaidDiagram.test.jsx`, `markdownLivePreview.test.jsx`, `MarkdownPreview.test.jsx`: rendering/loading/parse failure/theme flip; no hostile payload.
- `mailbak/registry.rs` move/rebuild/credential-removal tests; scheduler/sync use temp data dirs.
- Android: `BackupNotificationsTest`, `BackupPrefsTest`, `LunaApiParseTest`/`WriteTest` (private mkdir), `PhotoBackupWorkerTest` (retry/refusal/locked drive/token revocation).
- Release engine `TestLoadImage`, `TestBuildArgs`, `TestHashDir`; OS `rootfs_test.sh` text assertions.

Gaps tied to findings: symlinked backup path; reset/user-deletion credential lifecycle; upgrade from the 0.0.12 schema; mail search cost and silent skips; actual Mermaid sanitizer behavior; remote-image policy; hostile/crafted `.lunamailbak`; concurrent kernel cache builds; Android configuration change; virtual range requests. No test checks that a member cannot learn another user's mail folder names/dates through a backup's virtual tree, and no test combines `.noindex` with name search plus the mail pass in one request.

## 4. Threat models

### 4.1 Secrets
Assets: mail passwords/Microsoft refresh tokens; Stripe restricted/live keys; offsite signing seed; every backup key version plus dedup keys; JWT secret; master key; Connect credential and device token.
At rest: under `{data_dir}` (0700), mostly 0600 files; mail credentials plaintext JSON in a 0700 folder; Stripe key ciphertext in a user drive folder.
Adversaries: a LAN session thief (audit M2); a household Member with drive access; anyone who copies or steals a drive; physical/root access (audit M3); a malicious prepared drive (F1/F6); a new Admin after reset (F2).
Trust boundaries: root daemon vs. drive contents; ACL-checked API vs. secret files; this Luna vs. another Luna; local data dir vs. offsite backups; live process memory vs. core dumps (disabled in `AppState::new`).
Residual risks: no master-key rotation/escrow; losing the master key makes `.stripe-key` unrecoverable (re-enter path); `OffsiteIdentity` copies the seed into a plain `Vec<u8>` (`db.rs:1677-1695`) and `BackupKey` values are plain `Vec`s unless callers zeroize; factory reset and user deletion leave mail credentials/master key; SQLite pages of an upgraded DB may retain old seed/key BLOBs even after a future migration; physical access reads all of it.

### 4.2 Rendering
Assets: the signed-in user's session and API access; contents visible to them; the fact and time a file was opened.
Adversaries: another household member or share-link writer who can put a Markdown file in a readable folder; a restored USB file; a compromised remote-image host.
Trust boundary: Markdown and Mermaid text are untrusted; React Markdown content is sanitized by `rehype-sanitize`; the Mermaid SVG is trusted after the renderer; images are fetched directly by the browser.
Residual risks: a Mermaid sanitizer bypass yields stored XSS on the Luna origin; remote images beacon the viewer; large/many diagrams consume CPU and the 200-entry SVG cache is bounded by count, not bytes; no CSP. Mail HTML is separately sandboxed (`MessageBody`), Markdown is not.

## 5. Proposed deep-review units

1. Secrets lifecycle: factory reset/user deletion, mail-credential ownership, master-key disposition, and the 0.0.12 -> HEAD offsite seed/key migration.
2. Virtual `.lunamailbak` confinement: symlink/jail bypass across Files, Photos, search, indexers and WebDAV; compare the DAV-safe path.
3. Mail search/index cost and exclusions: `mail_pass` before `names_suffice`, per-word LIKE scans, missing deadline, backup caps, `index_search`/`.noindex` enforcement and `incomplete` reporting.
4. Mermaid/Markdown security: sink audit, sanitizer version and payload corpus, CSP/sandbox options, remote-image policy, cache/resource limits.
5. Untrusted container parsing: SQLite schema validation, entry/message/attachment budgets, sandboxing options, `attachment_bytes` cost.
6. Offsite secret store correctness: row/file ordering, crash windows, delete semantics, zeroization, migration and operator recovery.
7. OS/release supply chain: kernel-cache locking, cache keying, symlink and `rm -rf` safety, SELinux-off mount, CI coverage of `KERNEL_CONFIG_ONLY`.
8. Mobile media permission and backup correctness: configuration-change state, photos-vs-videos semantics, picked-only UX, notification visibility.
9. Web virtual-file API semantics: range/streaming, byte limits, content disposition, share-link/public routes, write-refusal consistency.
10. Drives/recents/notices correctness: locked-drive grouping, read-write inspect retry, per-user notice dismissal and reset interactions.

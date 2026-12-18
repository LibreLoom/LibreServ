# Performance analysis: Luna, Sol, and shared UI (2026-12-12)

Scope: static source review of Luna (`lunad`, `luna-core`, `luna/web`, `luna/desktop`, `luna/mobile`, `luna/connect`, `luna/os`), Sol (`sol/server/backend`, `sol/server/frontend`, `sol/connect`), and `shared/ui` at commit `aa4c7fb01`. Target hardware for both on-premise boxes is the Dell Wyse 3040 (4-core Atom x5-Z8350, 2 GiB RAM, USB/eMMC storage) accessed over LAN and Cloudflare tunnels.

This report covers only bottlenecks still present at `aa4c7fb01`. Optimizations already landed in `luna/perf/RESULTS.md` (Rounds 1 through 15 and the 100-item backend pass) and `sol/perf/RESULTS.md` (WOFF2 fonts in Luna/Sol main web apps, `IsComplete` cache, DB health probe, catalog search pre-indexing, and container-listing consolidation) are excluded.

## Summary and top priorities

Earlier performance passes removed a lot of obvious waste, especially on Luna's main file and photo journeys. What remains is nastier and more structural. Several findings are not just slow, they freeze whole servers under light concurrency, trip cloud API rate limits, or leak memory until the OOM killer steps in on 2 GiB RAM.

Five patterns repeat across both products:

1. **Locks and single connections held across slow work.** `lunad` runs Argon2id and USB filesystem walks while holding the global `state.db.lock()`, and executes heavy blocking SQLite/file work directly on its 2-thread Tokio runtime. `sol/server/backend` pins `MaxOpenConns(1)` across subprocesses and nested writes (causing real deadlocks in `CheckRevocations` and `migrate.go`). `luna/connect` holds database write locks across 64 MiB Backblaze B2 network uploads and full-account purges.
2. **Missing HTTP compression and broken 304 caching.** Neither `lunad`, `sol/server/backend` (for API JSON), nor `sol/connect` compresses API responses. `lunad` still serves 727 KiB of embedded SPA JS/CSS uncompressed, and both `sol/connect/web/customer` and `luna/connect/web` still preload the 571 KiB raw `FreeMono.ttf` instead of the 186 KiB WOFF2 face already in the repo.
3. **Subprocess and polling storms on idle hardware.** Sol forks roughly 250 `podman` CLI processes per minute on an idle 20-app server despite already initializing a Unix-socket Moby client it never calls. `luna-console` wakes the Atom CPU 4 times per second 24/7. `luna/desktop` runs 17.2 Hz of idle tray timers and tears down GTK widgets every 1 to 2 seconds under software rendering. `luna/mobile` never pauses 1-second main-thread `EncryptedSharedPreferences` polling in hidden tabs.
4. **Unbounded RAM and `/tmp` buffers on 2 GiB targets.** `lunad` buffers up to 256 MiB in heap RAM before authenticating `x-office-token` and materializes full zip archives into `/tmp` (tmpfs). Sol restores and re-tars backups in `/tmp` (2x backup size in RAM) and runs scheduled `restic` backups with no concurrency or `GOMEMLIMIT` cap. Luna OS ships with no zram or VM dirty-writeback tuning at all.
5. **Avoidable frontend double-mounting and bundle leaks.** `HeaderCard` in `shared/ui` mounts every header child twice in React and tears down `ResizeObserver` on every parent render. Sol's `SettingsPage` mounts both desktop and mobile trees simultaneously, doubling every mount-time API call. Luna's `DashboardPage` eagerly pulls in the entire post-quantum crypto stack (`@noble/post-quantum` + BIP-39 wordlist), and `PublicSharePage` unconditionally mounts `FileOpsDock` and `motion/react`.

### Highest-leverage fixes first

| Priority | Area | Finding | Why fix it first |
| --- | --- | --- | --- |
| 1 | `lunad` | Argon2id under `state.db.lock()` and on 2 Tokio workers | Any login freezes the whole daemon; 2 concurrent `/s/` password checks stall HTTP completely |
| 2 | `sol/server/backend` | Podman CLI subprocess storm (~250 forks/min idle) | Biggest continuous CPU/RAM waste on Sol; socket client is already initialized |
| 3 | `sol/connect` | `GetBalance()` inserts a duplicate zero-balance row on every read | Read traffic corrupts balances and grows `account_credits` forever |
| 4 | `luna/connect` | DB write locks held across B2 uploads/purges + unindexed `previous_auth_token_hash` | Uploads freeze all writes on SQLite and pin all Postgres conns; every device call full-scans `devices` |
| 5 | `sol/server/backend` | SQLite `MaxOpenConns(1)` deadlocks, missing `synchronous=NORMAL`, startup table rebuild | Revoking an app deadlocks; every write fsyncs; `revoked_tokens` rebuilds on every boot |
| 6 | `lunad` | Unauthenticated 256 MiB heap buffering + `/tmp` zip materialization + missing HTTP compression | OOM vector on 2 GiB RAM; 3x to 5x excess wire bytes over remote Cloudflare tunnels |
| 7 | `sol/connect` | Scheduler `Reconcile()` revokes/re-provisions every subdomain device every cycle | Trips Cloudflare 1,200 req/5min rate limit at a few hundred devices |
| 8 | `luna/os` | Zero zram/swap, zero VM sysctl tuning, 250 ms `luna-console` polling | Prevents abrupt OOM kills on 2 GiB boxes and cuts 345k idle wakeups/day |
| 9 | `shared/ui` | `HeaderCard` double-mounts children + `useSmoothResize` + `Card` default height animation | Affects every page in both Luna and Sol |
| 10 | `luna/web` | Cold-load auth waterfall + eager PQ crypto in `DashboardPage` + `FileOpsDock` in `PublicSharePage` | Directly cuts cold-load latency and remote bytes on W1, W2, and W15 |
| 11 | `sol/server/frontend` | `SettingsPage` double-mounting + `AppIcon` `?v=${Date.now()}` + 1.5s `html` theme transition | Cuts Settings API calls in half, restores icon caching, eliminates 1.5s theme freeze |
| 12 | `luna/mobile` + `luna/desktop` | Android double full-file reads + hidden-tab crypto polling; desktop 17.2 Hz tray timers | Major battery, storage I/O, and CPU wins on companion devices |

---

## 1. Shared UI (`shared/ui`, affects both Luna and Sol)

Fixes here ship to both products at once. Several primitives currently trade away steady-state frame rate and initial-paint speed for micro-animations that fire even when nothing is moving.

### Critical

#### 1.1 `HeaderCard` double-mounts every header child and rebuilds observers on every parent render
Files: `shared/ui/components/cards/HeaderCard.jsx:116-177, 195-225, 234, 272`.

`HeaderCard` renders `leftContent`, `title`, `rightContent`, and `children` twice at the same time: once inside the hidden `data-slot="header-card-probe"` container (lines 195-225) and once in the visible header. Every header widget (`TipPill`, `SoftwareUpdatePill`, `SystemHealthPill`, `FileSearchButton`, `DriveMenu`, Sol header controls) mounts two React subtrees, runs its hooks and React Query subscriptions twice, and creates duplicate `useSmoothResize` probes.

On top of that, the `useEffect` at lines 149-177 puts raw JSX props (`title`, `leftContent`, `rightContent`, `children`) into its dependency array. Whenever a parent page re-renders with inline JSX, `HeaderCard` disconnects and recreates its `ResizeObserver`, re-registers `window.resize`, schedules a 50 ms `setTimeout(remeasure)`, and calls `slideToNewLayout()`, which forces layout via `getBoundingClientRect()` on the container and every `[data-header-item]`.

Fix: Drop the JSX props from the `ResizeObserver` dependency array (the observer already watches `probe`), drop the redundant `window.resize` listener, coalesce `remeasure` and `slideToNewLayout` into one `requestAnimationFrame`, and measure live slots or use CSS container queries instead of mounting a duplicate React tree.

### High

#### 1.2 `useSmoothResize` runs a dependency-less `useLayoutEffect` on every `<Button>` and re-probes hidden buttons forever
Files: `shared/ui/hooks/useSmoothResize.js:79-190`, `shared/ui/components/ui/Button.jsx:189-192`, `shared/ui/components/ui/RowActionMenu.jsx:111-122`.

`Button` enables `smoothResize` by default, even for fixed-width `size="icon"` and `size="iconSm"` buttons (including `RowActionMenu`). Inside `useSmoothResize`, a dependency-less `useLayoutEffect` runs on every render and reads `el.textContent`. When a button sits inside a responsive-hidden container (`hidden`, `sm:hidden`, `lg:hidden`), `nextW0 === 0 && nextH0 === 0` resets `init.current = false` and `lastContentSig.current = null` (lines 112-117). Every subsequent parent render then queues another microtask that sets `style.width = "max-content"` and forces two synchronous full-document layout passes. Live label updates also perform two unbatched `offsetWidth` reads (lines 142, 173).

Fix: Default `smoothResize` to `false` for `icon` and `iconSm` buttons (or make it opt-in for buttons whose label actually mutates), pass explicit dependencies instead of running on every render, and stop re-queuing probes while an element is `0x0`.

#### 1.3 `Card` defaults `noHeightAnim = false`, attaching observers and non-composited height animations to static cards
Files: `shared/ui/components/cards/Card.jsx:28, 38`, `shared/ui/hooks/useAnimatedHeight.jsx:74-237`, `shared/ui/components/settings/SettingsCard.jsx:17`.

Every `<Card>` and `<SettingsCard>` that does not explicitly pass `noHeightAnim` registers its own `ResizeObserver` and `window.resize` listener. On initial measurement, `applyHeight()` reads `getComputedStyle(inner)` and `getComputedStyle(outer).maxHeight`, then writes `outer.style.height`, interleaving style reads and layout writes across every card on the screen. When height changes, WAAPI animates CSS `height` on the main thread, forcing layout and paint of the card and all siblings below it every frame.

Fix: Flip the default to `noHeightAnim = true` on `Card` and opt in only for cards that genuinely transition height (`ModalCard`, `SetupCard`). Share one `window.resize` listener across active height-animated cards.

#### 1.4 `ShortcutsProvider` re-renders closed modals on every registration and runs `checkVisibility()` on every keystroke
Files: `shared/ui/context/ShortcutsContext.jsx:23-27, 105-116, 122-145, 160`.

Every `useShortcut` mount or unmount unconditionally calls `setVersion((v) => v + 1)` even while `sheetOpen` is `false`, re-rendering `ShortcutsProvider` and its permanently mounted `<ShortcutsSheet open={false}>` (`ModalCard` + `usePresence` + `useAnimatedHeight`) 10 or more times per route switch. Worse, `onKeyDown` calls `isDialogOpen()` before checking whether `event.key` matches any registered shortcut. `isDialogOpen()` runs `document.querySelectorAll('[aria-modal="true"]')` and calls `el.checkVisibility({ visibilityProperty: true })` (a style/layout query) on every single keystroke app-wide, including normal typing.

Fix: Bump `version` only while `sheetOpenRef.current` is true, and mount `<ShortcutsSheet>` lazily when opened. In `onKeyDown`, match the key combo first and call `isDialogOpen()` only when a matching shortcut has `!reg.allowInModal`.

### Medium

#### 1.5 `haptic()` reads `localStorage` and runs `JSON.parse()` on every click on unsupported browsers
Files: `shared/ui/utils/haptics.js:152-159, 204-215`.

`haptic()` calls `isHapticsEnabled()` before checking `isHapticsSupported`. On desktop browsers and iOS Safari, every button click, toggle, dropdown selection, and toast synchronously reads up to two `localStorage` keys and runs `JSON.parse()`, then immediately returns without vibrating.

Fix: Check `if (!isHapticsSupported) return;` first, and cache the parsed boolean in memory, updating it in `setHapticsEnabled` and on `storage` events.

#### 1.6 `ThemeProvider` exposes an unmemoized context value and forces `getComputedStyle` on initial paint
Files: `shared/ui/context/ThemeContext.jsx:76-88, 246, 278-294, 304-360`.

`ThemeProvider` passes an inline `value={{ ... }}` object with freshly created setter functions on every render, re-rendering every `useTheme()` and `useTimeFormat()` consumer whenever any parent state changes (including auth transitions in Sol, where `ThemeProvider` sits inside `AuthProvider`). Initial `useLayoutEffect` also calls `readFadeTokens(root)` (`getComputedStyle`) even though those tokens are needed only on a future theme toggle, and writes all 5 `localStorage` keys on mount.

Fix: Wrap handlers in `useCallback` and context `value` in `useMemo`, defer `readFadeTokens` until `schemeChanged` is true, and skip redundant `localStorage` writes on mount.

#### 1.7 `AnimatedCheckbox` keeps an inline `<svg>` in every unchecked row
Files: `shared/ui/components/ui/AnimatedCheckbox.jsx:52-65`.

`FileRow` replaced its lucide icons with CSS background images specifically to fix W6 scroll FPS, yet every unchecked `AnimatedCheckbox` still mounts an inline `<svg><path .../></svg>` hidden by opacity, keeping 60 to 114 inline SVGs in the DOM during large-folder scrolls.

Fix: Render the tick `<svg>` only when `checked` is true, or render it as a cached CSS background SVG data URI.

#### 1.8 `Table` runs synchronous `useFlipList` on mount and attaches `matchMedia` when unused
Files: `shared/ui/components/common/Table.jsx:81-97, 119, 123-124`, `shared/ui/motion/useFlip.js:28-71`.

Every `<Table>` runs `querySelectorAll("[data-flip-key]")` and `getBoundingClientRect()` on every row during initial `useLayoutEffect` (when nothing animates), and subscribes to `matchMedia` even when `mobileCards={false}`.

Fix: Skip `matchMedia` when `!mobileCards`, and allow opting out of FLIP (or auto-disabling above 50 rows).

### Low

- **`sharedFonts` copies 1.53 MiB of unused `.ttf` files into `dist/fonts`** (`shared/ui/vite/sharedFonts.js:33`, `luna/web/src/index.css:20-55`). Every browser supporting `@layer`, `:has()`, and `@starting-style` already supports WOFF2. Copy only `.woff2` files to cut ~1.5 MiB from `lunad`'s embedded binary and Sol's dist folder.
- **`LoadingBar` leaks timers and keeps permanent `will-change: transform`** (`shared/ui/components/common/LoadingBar.jsx:16, 35-67, 75-76`, `shared/ui/motion/motion.css:481-484`). Clear all three timers on unmount, trigger on `location.pathname` rather than `location.key`, and set `will-change` only while animating.
- **`Toaster` runs continuous main-thread `stroke-dashoffset` repaints** (`shared/ui/components/common/Toaster.jsx:290-304`, `shared/ui/motion/motion.css:451-453, 685-692`). Consider a composited `transform: scaleX(...)` timer bar if paint cost matters on low-power GPUs.

---

## 2. Luna

### 2.1 Luna daemon (`luna/crates/lunad` and `luna/crates/luna-core`)

`lunad` runs with 2 Tokio async worker threads (`main.rs:31`) and one `std::sync::Mutex<Connection>` protecting `luna.db`. That architecture works cleanly only when the mutex is held for microseconds and blocking work stays on `spawn_blocking`. Right now, both rules are violated in multiple hot paths.

#### Critical

##### 2.1.1 Argon2id runs while holding global `state.db.lock()` and directly on the 2-thread Tokio runtime
Files: `luna/crates/lunad/src/auth.rs:280-332, 562-574, 2233-2288`, `luna/crates/lunad/src/api/access/access_public.rs:102-112, 169`.

`login()`, `register_authorized()`, and `verify_password_for_user()` all acquire `self.db.lock()` and then execute Argon2id (`m=19456, t=2, p=1`, ~19 MiB RAM and hundreds of milliseconds on an Atom x5-Z8350), including the dummy-user timing path, without dropping the mutex first. Because `auth::guard` locks `state.db` on every authenticated API call, any login or password check stalls the entire daemon. Worse, `resolve_public_link()` runs `auth::verify_password_hash()` synchronously on a Tokio async worker with no `spawn_blocking`. Two concurrent password requests to `/s/{token}` occupy both worker threads and halt every HTTP and WebSocket route.

Fix: Read the user row, drop `conn`, then verify the hash. In `register_authorized()`, compute `hash_password()` before locking `db` (re-checking username uniqueness under the lock). Offload `verify_password_hash()` in `resolve_public_link()` to `spawn_blocking` and cap concurrent Argon2id operations with a 1- or 2-permit semaphore so RAM stays bounded on 2 GiB boxes.

##### 2.1.2 `state.db.lock()` held across USB I/O and drive DB opens, plus blocking I/O on async workers
Files:
- Holding `state.db.lock()` across USB/drive I/O: `api/files.rs:423-459` (`visible_entries` -> `auth.rs:1650-1741` `grant_covers_canonical`, 2x `canonicalize` per entry = 4,000 USB syscalls for a 2,000-entry non-admin folder), `api/search.rs:107-108, 242-311` (`visible_hits` opening drive microdbs and running FTS5 snippets under `state.db.lock()`), `api/files.rs:520-544, 578-698, 1558-1573` (`resolve_entry_sync`, `get_recents_sync`, `delete_entry` purging album/mailbak refs on every mounted drive), `files/uploads.rs:321-339, 382-391` (`write_chunk` opening drive DB and fsyncing on USB under `state.db.lock()`), `api/drives.rs:159-189` (`drives/mount.rs:103-118` reading `/proc/mounts` + `canonicalize`), `main.rs:717-731` (monthly `VACUUM` of `luna.db`).
- Blocking SQLite/filesystem I/O directly on the 2 async workers: `api/photos.rs:789-857, 957-974, 1151-1178, 1323-1398, 1680-1705`, `api/forms.rs:1391-1650, 3341-4595` (all form queries, recursive directory walks, CSV/XLSX builds, 16 MiB `VACUUM INTO`, and 16 MiB DB upload + fsync under `form_write_lock`), `api/files.rs:727-793, 1000-1012, 1381-1398, 1870, 1963-2180` (including synchronous `f.sync_all()` on USB at line 2135), `api/uploads.rs:53-123`, `api/access/access_stream.rs:109-281`, `main.rs:478-512` (flusher task), and `auth.rs:992-997, 1044-1163` (`pre_setup_gate` and `guard` hitting `state.db.lock()` on every request).

With only 2 async workers, a slow USB drive spin-up, upload fsync, form `VACUUM INTO`, or non-admin directory listing stalls unrelated downloads, thumbnails, and WebSockets across the entire appliance.

Fix: Snapshot only the needed `luna.db` rows under `state.db.lock()`, drop the lock, and perform all USB `canonicalize`/`stat`/drive-DB work unlocked. Wrap the blocking handlers above in `spawn_blocking`. Cache `user_count > 0` in an `AtomicBool` and short-TTL `(user_id -> role, token_version)` in memory (invalidated on user changes and factory reset) so `pre_setup_gate` and `auth::guard` stop contending on `state.db.lock()` on every request.

##### 2.1.3 Unauthenticated 256 MiB heap buffering, `/tmp` zip materialization, and unthrottled public thumbnail decodes
Files: `luna/crates/lunad/src/api/office.rs:36, 59-64, 635-687`, `api/files.rs:1098-1201`, `files/mod.rs:1151`, `api/photos.rs:1545-1590`, `api/access/access_stream.rs:233-248`.

- `scoped_bundle_put` sets `DefaultBodyLimit::max(256 MiB)` and uses Axum's `body: Bytes` extractor, buffering up to 256 MiB in heap RAM before checking `x-office-token`. Two or three concurrent requests can OOM-kill a 2 GiB Wyse 3040 without credentials.
- `serve_folder_zip` (up to 50,000 files) and `stream_zip_response` (up to 200 full-res photos/videos) write the entire archive to `NamedTempFile::new()` in `/tmp` (tmpfs in RAM on minimal Linux images) with no total-byte limit before sending the first byte.
- `public_media` (`access_stream.rs:233-248`) spawns on-demand thumbnail decodes without acquiring `thumb_build_slot()` (`api/photos.rs:1108-1123`), letting a public album page run 16+ full-res image decodes at once.

Fix: Accept a streaming `Body` in `scoped_bundle_put`, authenticate `x-office-token` first, and stream chunks to disk under a byte cap. Stream zip responses directly via a bounded async pipe using ZIP data descriptors (or place temp zips on the target drive with a byte cap). Acquire `thumb_build_slot()` in `access_stream.rs`.

##### 2.1.4 Zero HTTP compression for 727 KiB embedded SPA assets and JSON APIs, plus no `ETag`/`304` on unhashed static files
Files: `luna/crates/lunad/src/system/staticweb.rs:72-127`, `main.rs:892-903`, `luna/Cargo.toml:42`.

`tower-http` enables only `["fs", "trace", "set-header"]`. Unlike EuroOffice packs, `staticweb.rs` embeds and serves raw uncompressed `web/dist` (727+ KiB JS/CSS on W1) and serves `index.html` and unhashed files with `Cache-Control: no-cache` and no `ETag`/`If-None-Match` handling. JSON API responses (including 2,000-row folder listings, search results, mailbak threads, and the ~11 MiB `/api/v1/photos/places` response) also transfer uncompressed. Over a 20 Mbit/s remote Cloudflare tunnel, this inflates payload bytes 3x to 5x.

Fix: Precompress `web/dist` JS/CSS/SVG/HTML into `.br` and `.gz` at build time and negotiate `Accept-Encoding` + `Vary: Accept-Encoding` in `staticweb.rs` (zero Atom CPU cost), alongside a compile-time `ETag` returning `304`. Mount `tower_http::compression::CompressionLayer` at fast level 1 to 3 for JSON API responses only, skipping images, video, and downloads.

#### High

##### 2.1.5 `drive_db::open` bypasses `Layout::detect`'s cache and re-scans USB roots on every call
Files: `luna/crates/lunad/src/drives/drive_db.rs:23-25, 55-79, 424-433`, `luna/crates/luna-core/src/marker.rs:112-118`.

`drive_db::open(root)` calls `marker::first_marker(root)`, running a full `std::fs::read_dir(root)` on USB on every call and ignoring the 60-second `DETECT_CACHE` added to `Layout::detect` in Round 15. It then opens a fresh SQLite connection, runs 5 PRAGMAs and a `user_version` check, allocates a cold 4 MiB cache, runs one or two queries, and drops the connection. Roughly 40 call sites (`photos`, `files`, `uploads`, `mailbak`, `private`, `api/search`) repeat this on every request.

Fix: Resolve the marker via `Layout::detect(root)` and share a small per-drive connection pool with a 3- to 5-second idle timeout (preserving clean drive eject) across `photos`, `files`, `uploads`, and `search`.

##### 2.1.6 Cloud backup: unbatched chunk inserts under `state.db.lock()`, full 6-hour re-reads, and 3x pack buffering
Files: `luna/crates/lunad/src/backup/cloud/run.rs:124-183, 455-523, 552-618`, `backup/cloud/format.rs:90-113`.

`CopyState::flush` runs `db::insert_chunk` in an autocommit loop without a transaction while holding `state.db.lock()`. `CopyState::chunk` locks `state.db` per chunk for `db::find_chunk`. Every 6 hours, `copy_and_commit` re-reads and re-chunks every byte of every file and `previous_tree` re-downloads the prior `tree_pack` over WAN. `PackBuilder::finish` holds `self.plain`, encrypted `body`, and final `bytes` at the same time (3x pack size, 24 to 36 MiB per pack) on top of `CopyState`'s four full-backup maps.

Fix: Wrap `flush()` inserts in one `unchecked_transaction()`. Batch or cache known chunk IDs per scope. Cache the latest tree locally and skip re-reading files whose `(path, size, mtime)` match (with periodic full verification). Encrypt in place or drop `self.plain` before assembling `bytes` in `PackBuilder::finish`.

##### 2.1.7 Mailbak scheduler wakes every 60 seconds forever and opens every drive DB and `.lunamailbak` file
Files: `luna/crates/lunad/src/mailbak/scheduler.rs:38, 249-258, 344-448`.

Even with zero email backups configured, `mailbak::scheduler` ticks every 60 seconds, spawns blocking work, runs `drive_db::open` on every mounted drive, and opens every `.lunamailbak` file via `Store::open_readonly` on every minute tick, ignoring `entry.paused`, `entry.schedule == "manual"`, and already-known `Plan` next-run times. This regresses D3 idle wakeups and keeps USB disks from spinning down.

Fix: Compute the earliest due timestamp across enabled schedules and sleep until that deadline, waking on a `Notify` when mailbak settings change or drives mount. Check `paused`/`schedule`/cached next-run time before opening `.lunamailbak` files.

##### 2.1.8 Gallery `filter_facets` does 5 full table scans with N+1 `state.db.lock()`, and `list_duplicates` materializes every photo
Files: `luna/crates/lunad/src/photos/mod.rs:2265-2345, 3046-3224`, `api/photos.rs:765-857`.

`list_filter_facets` calls `list_cameras` (scan 1), then re-opens every drive DB for 4 more full scans of `photos` (lenses, formats, ISO, focal length). For non-admins, `visible()` acquires `state.db.lock()` and runs uncached `has_cap()` per row across all 5 scans (up to 250,000 lock acquisitions on a 50,000-photo library), all on an async worker. `list_duplicates` loads every `Photo` struct across all drives into a `HashMap` before filtering `len() > 1`.

Fix: Collapse `list_filter_facets` into one pass over `photos` per drive on `spawn_blocking` with a prebuilt `InspectCtx`. Offload `list_duplicates` to `spawn_blocking` and collect lightweight `(size, name_lower, drive_idx, path)` keys (or SQL `GROUP BY` for single-drive matches) before hydrating full `Photo` rows.

##### 2.1.9 Public `/s/` rate limiter and WebDAV auth write to `luna.db` on every request on async workers
Files: `luna/crates/lunad/src/api/public_limits.rs:98-139`, `rate_limit.rs:20-26`, `files/dav.rs:188-198`.

Every `/s/...` request, including every thumbnail in a public album, executes two synchronous SQLite write transactions to `rate_limit_buckets` under `state.db.lock()` on an async worker (40 album thumbnails = 80 eMMC commits). WebDAV calls `db::note_device_token_activity_rich` under `state.db.lock()` on every request without the 10-second throttle and `spawn_blocking` already used in `auth::guard`.

Fix: Move high-frequency rolling-window public limiters to a bounded in-memory map (keeping SQLite only for persistent auth failure lockouts), and reuse `auth.rs`'s 10-second throttle + `spawn_blocking` in `files/dav.rs`.

##### 2.1.10 Unindexed SQLite queries and unbatched background indexer commits
Files: `files/content/store.rs:113-166`, `files/content/photos.rs:148-156, 218-245`, `photos/mod.rs:1664-1671`, `mailbak/schema.rs:61-101, 159-193`, `mailbak/store.rs:780, 990-1015, 1688`, `db.rs:56-138, 447, 798`, `files/index.rs:224`.

- `content::store::pending` scans `index_entries` with ~30 `LIKE '%.ext'` clauses plus a `LEFT JOIN` and temp sort every 32 files.
- `content::photos::pending` and `pending_thumb_upgrades` query `WHERE has_thumb = 1/2 ... ORDER BY taken_at DESC LIMIT N` with no `photos(has_thumb, taken_at DESC)` index, and `content::photos::backfill` commits a separate `DELETE`-journal transaction (fsync + journal unlink on USB) per photo instead of batching all 8 rows.
- `mailbak/schema.rs` stores multi-MiB `raw_zstd` BLOBs inline inside `messages`, forcing folder unread counts to step past overflow pages, and lacks composite indexes `messages(folder_id, left_folder_at, date DESC)` and `attachments(inline, mime)` plus `cache_size`/`temp_store=MEMORY`.
- `luna.db` lacks indexes on `jobs(created_at DESC)`, `jobs(user_id, created_at DESC)`, and `device_tokens(user_id)`.
- `files/index.rs:224` (`fresh_entries`) sorts by `(kind = 'dir') DESC, name COLLATE NOCASE`, missing the binary PK `(drive_id, parent, name)`.

Fix: Add the missing indexes, batch `content::photos::backfill` and `content::store::record` per step, keep a larger in-memory pending worklist during content backfill, move `raw_zstd` to `message_bodies(message_id PRIMARY KEY, raw_zstd BLOB)`, and set `temp_store = MEMORY` + `cache_size = -4096` in `mailbak/schema.rs`.

#### Medium and Low

- **Zip creation deflates already-compressed media and repeats `db.lock()` per file** (`photos/mod.rs:3830`, `files/mod.rs:1296, 1353`, `api/files.rs:1132-1167`). Use `CompressionMethod::Stored` for `write_items_zip` and compressed media extensions, hoist the 64 KiB read buffer out of the file loop, and preload `InspectCtx` once in `serve_folder_zip`.
- **Linear vector scans, scalar `sqrt()` per row, cleared photo-search deadline, slow CLIP resize, and permanent model/gazetteer RAM** (`files/content/meaning.rs:34, 253-283`, `m2v.rs:49, 307-319`, `files/content/photos.rs:283-304, 358-386`, `files/search.rs:238-241`, `clip.rs:101`, `photos/places.rs:25-27, 87, 210-250`). Keep the SQLite deadline active across `photo_pass`, filter `photos_matches` to photo paths before scanning `content_vecs`, use unit-norm `i32` dot products without per-row `sqrt()`, switch `clip::image_tensor` from `imageops::resize(..., CatmullRom)` to `fast_image_resize`, and evict `meaning::MODEL` (~12 MiB) when idle.
- **Unmemoized `.noindex` ancestor `lstat` walks per search candidate** (`files/search.rs:183, 379-389`, `photos/mod.rs:567-613`). Memoize `(drive_id, dir_rel) -> bool` per search so 2,000 hits in 5 folders do not run 8,000 `symlink_metadata` calls on USB.
- **Zero outbound HTTP keep-alive pooling** (`backup/cloud/store.rs:679-1013`, `net/connect.rs:111-203`, `net/connect_auth.rs:1480-1793`, `api/forms/stripe.rs:163-182`, `hibp.rs:101`, `system/updates.rs:250-280`). Top-level `ureq::get`/`put`/`post` calls create a fresh `Agent` and TLS 1.3 handshake per request. Share a configured `ureq::Agent` on `ConnectStore` and `ConnectService`.
- **Thumbnail serving friction** (`photos/mod.rs:315-339`, `api/photos/small_thumb.rs:126-151, 235-262`, `api/photos.rs:964-974, 1151-1178`, `api/access/access_public.rs:152`). `thumbs_dir_is_real` runs 3 USB syscalls on every thumb request; `size=s` WebP timeline thumbs skip `RamCache`; public `serve_thumb` uses 4 KiB `ReaderStream` chunks, ignores `If-None-Match`, and gets `Cache-Control: no-store`. Cache `thumbs_dir` in `Layout::detect`, cache `size=s` in `RamCache`, and serve public thumbs with `ETag` + `STREAM_CHUNK` + `private, no-cache`.
- **Drive scrub holds an open read cursor across the entire hash walk** (`drives/scrub.rs:89, 218-265`). Keyset-paginate `file_hashes` in batches of 500 so the read cursor drops before writes, and reuse a single 1 MiB read buffer instead of allocating per file.
- **Hot-path allocations and dead query** (`auth.rs:142-186, 204-206, 1053`, `api/photos.rs:904-908, 1680-1705`, `api/files.rs:953-961`). `auth::guard` clones the `HeaderMap`, clones the signing key `Vec<u8>`, and double-parses JWT JSON via `serde_json::Value`; `api/photos.rs:904-908` runs `photos::pending_count` against `luna.db` (which has no `photos` table and always errors); `stat_entry_sync` and `download_zip` repeat `state.db.lock()` per directory/item instead of prebuilding `InspectCtx`.

---

### 2.2 Luna web (`luna/web`)

Because `lunad` serves `web/dist` without HTTP compression today, every unneeded kilobyte pulled into a route chunk hits remote Cloudflare tunnel users at full uncompressed size.

#### Critical

##### 2.2.1 Cold-load auth waterfall blocks route chunks and wastes 3 requests on guest `/s/:token` links
Files: `luna/web/src/context/AuthContext.jsx:46-60, 87-118`, `App.jsx:70-82, 252-259`, `main.jsx:14`.

`AuthProvider.refresh()` awaits `/api/v1/auth/me` sequentially before calling `Promise.all([/api/v1/setup, /api/v1/auth/status])`, burning 2 serial RTTs (160 ms+ over an 80 ms tunnel). While `loading` is true, `RequireAuth` returns `null`, blocking the active route's lazy chunk download until both RTTs finish, followed by page queries and then secondary per-drive `summary`/`health` calls (a 5-RTT chain). On `/s/:token` public shares (W15), `AuthProvider` still fires all 3 auth/setup requests, competing for tunnel sockets against share metadata and listings.

Fix: Run `/auth/me`, `/setup`, and `/auth/status` in parallel (or return setup/admin flags from a single bootstrap endpoint), kick off auth bootstrap and target-route chunk preload from `main.jsx` before React mounts, and skip `AuthProvider.refresh()` on `/s/` paths.

##### 2.2.2 Post-quantum crypto (`@noble/post-quantum`) and the 2048-word BIP-39 wordlist load eagerly with `DashboardPage`
Files: `luna/web/src/pages/DashboardPage.jsx:20`, `hooks/useBackupRows.js:5`, `lib/cloudPhrase.js:2-6, 456`, `shared/ui/lib/cloud/backupCrypto.js:6-15`.

`DashboardPage` and `useBackupRows` statically import small status helpers from `cloudPhrase.js`. Because `cloudPhrase.js` statically imports `backupCrypto.js` (`ml_dsa65`, `ml_kem768`, `ed25519`, `x25519`, `xchacha20poly1305`, `hkdf`, `hmac`, `sha256`, and `@scure/bip39`'s English wordlist) and builds `WORD_SET = new Set(wordlist)` at module evaluation time, every Dashboard load downloads (uncompressed) and parses the entire recovery-phrase crypto stack.

Fix: Move `PHRASE_PATH`, `PHRASE_QUERY_KEY`, `PHRASE_CHECKED_TOAST`, `normalizePhraseStatus`, and `getPhraseStatus` into a zero-dependency `cloudPhraseStatus.js`, and dynamically import `cloudPhrase.js` only inside the lazy `RecoveryPhraseCheck` modal.

##### 2.2.3 `PublicSharePage` eagerly bundles `FileOpsDock` (`motion/react`) and every share view type
Files: `luna/web/src/pages/PublicSharePage.jsx:17-27, 491`.

`PublicSharePage` statically imports and unconditionally mounts `<FileOpsDock />` (pulling in `motion/react`), even on read-only file, folder, album, and form links where no upload can ever run. It also statically bundles `DriveFileExplorer`, `UploadFilesPanel`, `PhotoThumb`, and `PhotoLightbox` into one chunk regardless of `meta.kind`, inflating W15 (2,231 ms vs 2,500 ms remote budget).

Fix: Switch to the lazy `FileOpsDockSlot` used in `App.jsx`, and lazy-load `DriveFileExplorer`, `UploadFilesPanel`, and `PhotoLightbox` per `meta.kind`.

#### High

##### 2.2.4 `motion/react` is pulled into `PhotosPage`, `SharedPage`, `SetupPage`, and background idle preloads for minor effects
Files: `pages/PhotosPage.jsx:4, 55`, `pages/SharedPage.jsx:2, 19, 368`, `pages/SetupPage.jsx:4`, `components/common/SlidePages.jsx:3`, `App.jsx:143-165`.

`PhotosPage` and `SetupPage` import `motion/react` just for `useReducedMotion`, and `SlidePages` imports it just to slide `translateX(+-100%) -> 0%` over 400 ms. `PreloadPages` in `App.jsx` idly preloads all 5 nav pages, so every signed-in session downloads uncompressed `motion/react` (~100 KiB+).

Fix: Add a lightweight `useReducedMotion()` hook to `shared/ui/lib/motionPreference.js`, remove `MotionConfig` from `SharedPage`, and implement `SlidePages` with WAAPI + `usePresence`.

##### 2.2.5 `VirtualRowWindow` mounts up to ~114 rows at once, observes `document.body`, and `FileBrowser` double-mounts folder chrome
Files: `luna/web/src/components/files/FileBrowser.jsx:169, 178, 353-390, 994-1016, 1979-2019`.

`ROW_OVERSCAN = 12` with `ROW_AHEAD_FACTOR = 4` mounts 48 rows ahead while scrolling, and on the initial frame when `scrollDirection` is null, both `before` and `after` receive 48 rows (~114 mounted rows at once). `measureElement: measureRow` attaches a `ResizeObserver` to every `<li>` even though standard `FileRow` heights are fixed. Lines 1008-1009 observe `document.body`, so virtualizer height tweaks re-trigger `getBoundingClientRect()`. Lines 1979-2017 also double-mount `folderActions` and `crumbActions` in `folderChromeProbeRef`, and the breadcrumb `<Card>` omits `noHeightAnim`.

Fix: Cut `ROW_AHEAD_FACTOR` to `1.5` or `2`, cap symmetric overscan when `direction === null`, skip `measureElement` on fixed-height rows, observe only the chrome header container instead of `document.body`, add `noHeightAnim` to the breadcrumb card, and remove duplicate React mounting in the chrome probe.

##### 2.2.6 `nearViewport.js` `fastLink()` misfires on cache hits and unleashes unbounded (`free = Infinity`) thumbnail floods
Files: `luna/web/src/components/photos/nearViewport.js:34-43, 100-110, 126-158`.

`track()` measures elapsed wall time from `img.src` assignment to `load`. Three disk-cache hits (<5 ms even on an 80 ms tunnel) flip `fastLink()` to `true`, which sets `free = Infinity` and `reach = 8 * window.innerHeight`. Scrubbing to an uncached date range then fires unthrottled parallel requests across 8 screens, saturating the Cloudflare tunnel and starving on-screen cells (W8 remote: 360 to 1,899 ms vs 300 ms LAN budget). Every single `load` event also runs `queuePump()`, calling `getBoundingClientRect()` on every day group and sorting the whole waiting pool.

Fix: Cap concurrency at 6 to 8 and `reach` at 2 to 3 screens even on fast links, ignore cached hits via `PerformanceResourceTiming.transferSize > 0`, and avoid re-measuring and sorting the entire pool on every image load.

##### 2.2.7 `PhotoTimeline` never virtualizes offscreen days and mounts an inline `<Check>` SVG in every cell
Files: `components/photos/PhotoTimeline.jsx:618-644`, `components/photos/PhotoThumb.jsx:255-262`.

All loaded day sections stay mounted in React and the DOM indefinitely, and every `PhotoThumb` unconditionally renders `<Check size={14} strokeWidth={3} />` even when unselected and outside select mode.

Fix: Mount `<Check>` only when `selected` or `selectMode` is active, and window day sections with `@tanstack/react-virtual` once loaded photos exceed ~400 to 500.

##### 2.2.8 `useRecentItemsTracker` re-posts `POST /api/v1/recents` on every 15-second `drives` poll
Files: `luna/web/src/hooks/useRecentItemsTracker.js:13-37`.

The effect depends on `driveList`, which gets a new array reference on every 15-second `drives` poll. Every poll fires a redundant `POST /api/v1/recents`, writes `localStorage`, and invalidates `["recents"]`. Initial open of `/files/:id` also fires twice.

Fix: Read `drives` via `queryClient.getQueryData(["drives"])` or a ref, depend only on `[location.pathname, location.search, username]`, and deduplicate against the last recorded item key.

##### 2.2.9 `TextFileEditor` and `FormBuilder` serialize the full Yjs document 4 times per second while idle
Files: `components/files/TextFileEditor.jsx:22, 211-238`, `components/files/forms/FormBuilder.jsx:112, 557-584`.

Unlike `WhiteboardEditor`, `DiagramEditor`, and `SqliteEditor`, both editors run `session.serialize() !== baselineRef.current` every 250 ms unconditionally, burning CPU and GC even when untouched or mid-keystroke.

Fix: Track a `dirtyRef` from Yjs `update` events and return early when `!dirtyRef.current`.

#### Medium and Low

- **`DashboardPage` passes unmemoized header JSX and gates first reveal on secondary `drives -> summary/health` waterfalls** (`pages/DashboardPage.jsx:133-146, 177, 230-250`, `hooks/useNeedsYou.js:72-90, 123-131`). Memoize header slots and render Drives/Recents/Backups as soon as `drives` and `recents` resolve instead of holding behind `initialLoading` for up to 1,200 ms.
- **`PhotosPage` bulk mutations (`trashMany`, `removeFromAlbum`, `bulkFavorite`, `applyAlbumPick`) await one item per RTT** (`pages/PhotosPage.jsx:1184-1192, 1301-1367`). 50 items over an 80 ms tunnel take 4+ seconds serially; run with concurrency 4 to 6 or add batch endpoints.
- **`euroOfficeApi.js` never clears its 500 ms `watchEuroOfficeSocket` pollers after attaching** (`components/files/office/euroOfficeApi.js:1075, 1207-1255`), leaving two 500 ms intervals plus a 150 ms focus interval running for the life of every open document. Clear `poll` inside `attach()` once attached.
- **Settings search downloads `react-dom/server` and every lazy Settings category on input focus** (`components/settings/useSettingsSearch.jsx:42-62`, `pages/SettingsPage.jsx:193`, `shared/ui/lib/settingsSearch.js:95-124`), including PQ crypto and `react-markdown`. Defer until the first typed character, split heavy sub-dependencies out of category roots, and move toward a build-time search index.
- **Idle polling in `AccessAddressesCard` (5 s) and `PhotosPage` `photos-status` (8 s)** (`AccessAddressesCard.jsx:24-29`, `PhotosPage.jsx:703-710`), plus `PhotosPage` indexing `setInterval` ticking in hidden tabs (`PhotosPage.jsx:980-997`). Relax idle intervals to 30 to 60 s and check `document.hidden`.
- **Minor bundle and render fixes**: `App.jsx:3, 246` statically imports `agentation` (listed in `dependencies`); `PublicSharePage.jsx:543` passes an inline `drives={[{ ... }]}` literal every render; `SystemUpdatesCard.jsx:2-3` statically imports `react-markdown` + `rehype-sanitize` for an optional modal.

---

### 2.3 Luna desktop (`luna/desktop`, Rust + GTK4 / libadwaita)

#### High

- **Three always-on GTK polling timers produce ~17.2 idle wakeups/sec (1.48M/day) in the tray** (`tray.rs:234-252` at 100 ms, `ui/mod.rs:264-282` at 150 ms, `ui/notices.rs:83-108` at 2 s plus a 30 s `refresh_compat` loop that runs even while signed out). Replace `mpsc` polling with `glib::MainContext::default().invoke(...)` or `async_channel` + `spawn_future_local` for zero idle wakeups, and disable compat rechecks while signed out.
- **Full GTK widget teardown/recreation, disk JSON re-reads, and main-thread `stat()` every 1 to 2 seconds** (`ui/status_page.rs:72-270`, `ui/backup_page.rs:81-84, 144-205`, `ui/sync_page.rs:97-162, 281-283`). Every mapped tick re-reads `backup-jobs.json`/`sync-pairs.json` from disk, destroys every `ListBoxRow`, and constructs fresh widgets under forced Cairo CPU rendering (`ui/mod.rs:77`), while `sync_page.rs:282` calls `Path::is_dir()` on the GTK main thread. Cache config in `AppState`, diff by version/ID in place, move `trash_dir` off the UI thread, and drop the duplicate initial `do_refresh()` before `tick_while_mapped`.
- **Unconditional 8 MiB buffer allocation per `upload_file`** (`luna.rs:599, 667-689`). Every file upload, including 0-byte or 1 KiB files, allocates and zeroes `vec![0u8; 8 * 1024 * 1024]`, causing 8 GiB of allocation churn per 1,000 small files. `backup.rs` also never calls `trim_heap()`. Size the buffer to `size.min(CHUNK)` or reuse one worker buffer, and call `trim_heap()` after backup batches.
- **O(N^2) non-atomic JSON ledger rewrites during initial folder backups** (`backup.rs:21-22, 106-130, 567-568`, `sync.rs:91-102`). Rewriting the entire flat JSON map every 64 files writes ~1.17 GiB for a 50,000-file initial backup and risks truncating the ledger on crash. Switch to an append-only log or WAL SQLite (or atomic temp+rename with less frequent full compaction).

#### Medium

- **Idle sync walks the entire remote tree (serial HTTP GET per folder) and local tree every 30 s, cloning all keys 3x** (`sync.rs:17, 294-323, 632-661`, `luna.rs:391-400, 432-459, 472-481`). Iterate borrowed `&str` keys across the maps, deserialize `Raw` into typed fields instead of `serde_json::Value`, reuse `lenient_agent()`, and back off idle remote polls.
- **`bind_narrow` leaks a duplicate `notify::width` signal handler on every widget map** (`ui/adaptive.rs:205-217`). Store the `SignalHandlerId` and disconnect it on `unmap`.

---

### 2.4 Luna mobile (`luna/mobile`, Kotlin / Android)

#### Critical

- **Double full-file flash read and full SHA-256 pass on every photo and multi-GB video before upload** (`PhotoBackupWorker.kt:106-128, 232-242`). `PhotoBackupWorker` opens `source`, holds the FD open, opens a second stream in `sourceDigest` to read and SHA-256 hash every byte of the file, and then streams the entire file again from byte 0. On 1 to 4 GiB 4K videos, this doubles flash I/O and stalls upload start for tens of seconds. Open `source` only after hashing, hoist `SimpleDateFormat` out of the loop, and move toward a bounded fingerprint or server-side streaming hash/rename protocol for large videos.

#### High

- **8 MiB chunk allocation plus full `copyOf(read)` per photo upload** (`LunaApi.kt:18, 587-612`, `ContactsBackupWorker.kt:148`). Every upload allocates an 8 MiB `ByteArray` and, whenever `read < 8 MiB` (nearly every photo and every 500-byte sidecar), allocates a second `ByteArray(read)` and copies it (~6 GiB of large-object-space GC churn per 500 photos). Reuse a single buffer sized to `minOf(size, CHUNK_SIZE)` and pass `(data, length)` into `putChunk`/`exchange`/`socketHttp`.
- **Raw `Socket()` with `Connection: close` and hardcoded 15 s `soTimeout` for all LAN HTTP** (`LunaApi.kt:664-666, 695-720`). Every chunk on home Wi-Fi pays a fresh TCP handshake, TCP slow-start, and `TIME_WAIT` buildup, and times out after 15 s (vs 60 s for `HttpURLConnection`) when writing 8 MiB to a slow USB drive on Luna. Allow private-LAN cleartext in `network_security_config.xml` (or use pooled keep-alive sockets) and raise the LAN upload timeout to 60 s+.
- **Hidden tabs keep 1-second main-thread `EncryptedSharedPreferences` polling alive** (`ShellActivity.kt:32, 168-184`, `MediaFragment.kt:27-32, 71-147`, `ContactsFragment.kt:38-45, 97-156, 192-288`, `BackupPrefs.kt:57-97`). Because `ShellActivity` hides tabs with `hide()`/`show()`, hidden fragments stay `RESUMED` and run 1-second UI timers doing `findViewById`, `PowerManager` Binder IPC, and 6 to 10 Tink AES decryptions per second on the main thread, plus a 10-second background `ContactsContract` count. `ShellActivity.onCreate` also initializes `MasterKey` synchronously on the main thread. Pause ticks in `onHiddenChanged` (or push progress via `StateFlow`), keep only the auth token in `EncryptedSharedPreferences`, and cache non-secret UI prefs in plain `SharedPreferences`.
- **Per-photo `EncryptedSharedPreferences` XML rewrite and `RandomAccessFile` open/seek/close** (`PhotoBackupWorker.kt:126`, `BackupPrefs.kt:407-414`, `UploadedLog.kt:27-47`). Backing up 2,000 photos triggers 4,000 file opens on `uploaded-items.txt` and 2,000 encrypted XML rewrites. Keep one append stream open per worker run and throttle `markBackedUp` writes.

#### Medium and Low

- **Uncached `Regex` compilation inside `JsonFields`** (`JsonFields.kt:8-30`, `LunaApi.kt:534-552`): listing 5,000 files compiles 30,000 `Pattern` objects. Use `org.json.JSONArray`/`JSONObject` (already used at `LunaApi.kt:271`).
- **Full MediaStore scan (`since = 0L`) and full `uploaded-items.txt` load every 6 hours** (`PhotoBackupWorker.kt:55-161`, `UploadedLog.kt:16-24`). Track a high-water `DATE_ADDED` cursor or move uploaded keys to indexed SQLite.
- **Contacts Restore N+1 `RawContacts` queries, duplicate `rawId` tracking, and O(B^2) E.164 normalization** (`ContactsRestore.kt:211-221, 267-276, 447-458, 799-801`). Batch `contactIdOf` with `IN (...)`, use a `LinkedHashSet` for `index.raws`, and pre-normalize match keys once per card.
- **Release APK disables R8 shrinking (`isMinifyEnabled = false`)** (`luna/mobile/app/build.gradle.kts:28-36`), shipping full unshrunk bytecode of `ez-vcard`, `zxing`, `material`, `work-runtime`, and Tink.

---

### 2.5 Luna Connect (`luna/connect` and `luna/connect/web`)

#### Critical

##### 2.5.1 Database write locks held across multi-second Backblaze B2 uploads and full-account purges
Files: `luna/connect/internal/api/handlers/storage.go:81-123, 444-497, 623-713`, `internal/accounts/storage_purge.go:86-331, 564-618`, `internal/database/device.go:7-24`, `internal/database/storage_inventory.go:11-42`, `internal/providers/buckets.go:103-107, 177-190`.

`PutPack` and `PutRecord` open a DB transaction, acquire `LockDevice` and `LockStorageAccount` (`UPDATE ... SET id = id` on SQLite / `FOR UPDATE` on Postgres), and then run `h.Store.Put(...)` streaming up to 64 MiB to Backblaze B2 (plus `b2_list_buckets` + `b2_update_bucket` on first upload after restart) while still holding the open transaction. `purgeStorage` holds `LockStorageAccount` while serially deleting every pack and record of an account over B2 HTTP. On SQLite this freezes every write server-wide past the 5-second `busy_timeout`; on Postgres (`MaxOpenConns(25)`) 25 concurrent uploads exhaust the entire pool.

Fix: Upload immutable content-addressed packs to B2 outside any DB transaction, then commit metadata in a millisecond-scale transaction. Move `ensureKeepLast` to a background task. For purges, mark rows deleting in a short tx, run bounded parallel B2 deletes unlocked, then remove DB rows.

##### 2.5.2 Double 64 MiB disk spooling and hardcoded 15-second `http.Client.Timeout` breaking B2 transfers
Files: `handlers/storage.go:379-418`, `store/b2.go:33, 63-96`, `providers/b2.go:46-51`, `providers/b2_files.go:32-102`, `providers/http.go:18-25`, `cmd/server/main.go:161-162`.

`spoolPack` writes up to 64 MiB to temp file #1 to hash SHA-256, and `B2.Put` copies all 64 MiB into temp file #2 to hash SHA-1 (128 MiB written per 64 MiB pack). Meanwhile, `B2Client` uses `defaultHTTPClient()` with `Timeout: 15 * time.Second`, which in Go caps the entire request and response body transfer (requiring >35 Mbps sustained for 64 MiB). `httpServer.WriteTimeout = 60s` also aborts 64 MiB downloads below ~8.5 Mbps. `UploadFile` also calls `b2_get_upload_url` on every single upload without caching upload URLs per bucket.

Fix: Compute SHA-256 and SHA-1 in one pass inside `spoolPack` (and hash seekable files in place in `B2.Put`), use a dedicated B2 data `http.Client` with `Timeout: 0` plus transport timeouts, clear write deadlines on streaming pack routes via `http.ResponseController`, and cache/pool `b2_get_upload_url` per bucket.

##### 2.5.3 Full table scan of `devices` on every authenticated device request
Files: `luna/connect/internal/api/handlers/device_auth.go:78-84, 289-292`, `internal/database/schema.go:59-60, 291-292`.

`loadDeviceByAuthToken` and `refreshDeviceToken` run `WHERE auth_token_hash = ? OR previous_auth_token_hash = ? LIMIT 1`. Only `auth_token_hash` is indexed; `previous_auth_token_hash` has no index, forcing a sequential scan of `devices` on every heartbeat, pack PUT/GET, record PUT/GET, and token refresh.

Fix: Add `idx_devices_prev_auth_token ON devices(previous_auth_token_hash)` in both SQLite and Postgres schemas (or query `auth_token_hash = ?` first and check `previous_auth_token_hash` only on miss).

#### High

- **Unconditional `UPDATE devices` on every device request and 5x auth queries / 3 writes on `GetPack`/`GetRecord`** (`handlers/device_auth.go:67, 224-237`, `handlers/storage.go:81-123, 515-537, 730-752`). Skip `observeDeviceActivity` in Go when `now - last_seen_at < 60` and IP is unchanged, and validate read-only pack/record GETs in one read query without write locks.
- **Missing DB indexes on webhooks, retention, pending deletes, cleanup, and private unlock** (`database/schema.go:4-465`, `billing.go:88-179`, `retention.go:115, 150-153`, `storage_purge.go:536-537`, `cleanup.go:94-98`, `private_open.go:221-230`, `buckets.go:264-265`). Add indexes on `accounts(stripe_subscription_id)`, `accounts(backup_purge_after)`, `storage_pending_deletes(delete_after)`, `sessions(expires_at)`, `sessions(account_id)`, `admin_sessions(expires_at)`, `email_tokens(expires_at)`, `guess_attempts(last)`, `register_attempts(start)`, `private_challenges(expires_at)`, `private_challenges(account_id, luna_id, link_id)`, `private_sessions(expires_at)`, and `domain_reservations(device_id)`. Replace `substr(device_id, 1, ?) = ?` in `buckets.go:264` with a prefix range scan.
- **SQLite pool runs 8 concurrent `BEGIN DEFERRED` read-then-write transactions and `synchronous=FULL`** (`database/open.go:61-66`, `handlers/limits.go:18-67, 101-150`, `device_auth.go:277-349`). Deferred lock upgrades fail with `SQLITE_BUSY` immediately without waiting for `busy_timeout`. Set `synchronous(NORMAL)` and use `BEGIN IMMEDIATE` (or single-statement upserts).
- **Serial 100-object B2 fetches and ~133 MiB base64 JSON buffering in `CloudReadHandler.loadRecordPage`** (`handlers/cloud_read.go:200-346`). Fetch with an 8-worker pool and cap accumulated page payload bytes (e.g., 8 to 16 MiB) using `next_offset`.
- **`luna/connect/web` preloads 571 KiB `FreeMono.ttf` even though `FreeMono.woff2` (186 KiB) is already copied to `dist/fonts/`** (`luna/connect/web/index.html:8`, `src/index.css:7-37`, `shared/ui/vite/sharedFonts.js:5-7, 33`). Switch `index.html` and `index.css` to WOFF2 to cut critical-path font bytes by 385 KiB (3.1x).
- **`luna/connect/web` folder ZIP buffers up to 4 GiB in RAM and runs synchronous main-thread CRC-32** (`src/lib/cloudDownload.js:58-85`, `src/lib/zip.js:45-51, 89-166`). Stream CRC-32 in 1 to 4 MiB chunks in a Web Worker and stream to disk via File System Access API where supported.

#### Medium

- **Unbounded in-memory caches** in `B2Client.cache` (`providers/b2.go:37, 161-180`) and `BucketProvisioner.keepLast` (`providers/buckets.go:29, 193-209, 254-322`). Evict expired B2 auth entries and delete keys in `ReleaseBuckets`.
- **`billing.SampleStorage` runs unbatched writes inside `for rows.Next()`, and Admin list endpoints AEAD-decrypt every token row** (`billing/usage.go:137-170`, `handlers/admin_console.go:46-78, 126, 345-452`). Drain `rows` before batching updates in one transaction, cap `?all=1`, check `sealed != ""` instead of decrypting on list views, and replace correlated subqueries in `estimatedMonthlyRevenue` with grouped joins.
- **`luna/connect/web` unvirtualized `CloudBrowser`, background-tab polling, eager `/account/me` on public/admin routes, missing immutable `Cache-Control`, and undrained `reachability.go` bodies** (`CloudBrowser.jsx:115-116, 185-237`, `LunaPage.jsx:300-308`, `useStepUp.js:51`, `AuthContext.jsx:23-25`, `api/server.go:228-267`, `deploy/Caddyfile.conf:30-40`, `handlers/reachability.go:38-45`).

---

### 2.6 Luna OS (`luna/os`)

#### Critical

- **Zero zram/swap and zero VM `sysctl` tuning on a 2 GiB RAM appliance** (`luna/os/lib/build-rootfs.d/02.frag:96, 105-109`, `build/kernel-build.sh`). Running `lunad`, `cloudflared`, `luna-clip` (ONNX), `ffmpeg`, `tesseract`, and `heif-dec` on 2 GiB RAM with no swap cushion, an uncapped `/run` tmpfs (defaults to 1 GiB), and stock 20% dirty-writeback thresholds (~400 MiB) leads to abrupt OOM kills and multi-second USB flush stalls. Add an OpenRC `luna-zram` service (512 to 1024 MiB `zstd` zram swap), cap `/run` to `size=32M`, and ship `/etc/sysctl.d/99-luna.conf` (`vm.swappiness=100`, `vm.page-cluster=0`, `vm.vfs_cache_pressure=150`, `vm.dirty_background_bytes=16777216`, `vm.dirty_bytes=67108864`, `vm.min_free_kbytes=32768`).

#### High

- **`luna-console` wakes the CPU 4 times per second 24/7 on a headless box** (`01.frag:5`, `lunad/src/bin/luna-console.rs:24, 52-64, 167-174`, `system/console.rs:102-121`). Every 250 ms (345,600 wakeups/day), it stats and reads `/var/lib/luna/issue` and `flock()`s `lunad.lock` for a status file that updates at most every 30 minutes. Add an `inotify` fd on `/var/lib/luna` into the existing `poll()` loop and raise the timeout to 30 to 60 seconds.
- **`luna-network-up` and `luna-input-up` block `lunad` startup synchronously on boot** (`02.frag:1-13, 18-78`, `01.frag:93-155`). `luna-network-up` runs `udhcpc` serially on every NIC without checking `/sys/class/net/$iface/carrier` (~3 s+ wasted per unplugged Ethernet port), and `luna-input` has `before luna` while probing 22 modules (some already built into the kernel) and re-triggering USB uevents. Remove `before luna` from `luna-input`, drop built-in modules from `luna-input.conf`, run `udhcpc` in parallel (prioritizing `carrier == 1`), and let `lunad` start once loopback is up.

#### Medium and Low

- **`drawio` pack (~150 MiB) is skipped by precompression in `06.frag:107-116`** even though `lunad` serves it via `precompressed_gzip()` (`main.rs:949`). Include `$ROOTFS/usr/share/luna/drawio` and parallelize `gzip -9` with `xargs -P "$(nproc)"`.
- **`luna-boot-ok` sleeps 2 s per health check and mounts/writes GRUB `grubenv` 3 times on every normal boot** (`03.frag:41-78`). Read `grubenv` first and skip writes when `luna_boot_ok=1`, `luna_slot`, and `luna_tries=3` already match; otherwise batch all 3 keys into one `grub-editenv set` call.
- **BusyBox `syslog` writes to 32 MiB `/var/log` tmpfs with no size cap or logrotate rule** (`01.frag:57-72`, `02.frag:96, 107`). Configure `syslogd -s 2048 -b 1` in `/etc/conf.d/syslog`.

---

## 3. Sol

### 3.1 Sol Go backend (`sol/server/backend`)

#### Critical

##### 3.1.1 Podman CLI subprocess storm (~250 forks/min idle) despite an initialized socket client
Files: `internal/podman/client.go:18-90, 141-184, 245-251`, `internal/podman/containers.go:75-256`, `internal/monitoring/metrics.go:110-151`, `internal/monitoring/monitor.go:70, 166, 198, 384-462, 532-570`, `internal/monitoring/health_checks.go:119-163`, `internal/apps/metrics_cache.go:72, 89-118`, `internal/api/handlers/system/monitoring.go:169-181, 563`.

`podman.Client` opens a Moby Unix-socket API client (`c.cli`) in `NewClient`, then never calls it anywhere except `Close()`. Every single container operation forks a `podman` subprocess via `exec.CommandContext`, driven by four separate background loops:

1. `AppMetricsCache` ticks every 10 s: 1 `podman ps -a` + 1 `podman stats --no-stream` per running container, sequentially.
2. `Monitor.collectMetricsLoop` ticks every 30 s: 1 `podman ps -a` + 1 `podman stats --no-stream` per container, including stopped containers (because `includeSystem == true` sets `system != nil`, bypassing the running-only skip at `metrics.go:136`).
3. `Monitor.runHealthChecker` spawns a 30 s goroutine per app; each `ContainerCheck.Run` forks `podman ps -a` and `podman inspect <id>`, even though `podman/containers.go:184` hardcodes `HealthState: ""` and discards the inspect result.
4. `MonitoringHandlers.backgroundRefresh` runs `podman --version` and `podman ps` every 30 s.

On an idle 20-app box, Sol forks ~250 `podman` CLI processes per minute (over 4 forks/sec).

Fix: Use `c.cli` / Podman's libpod Unix-socket HTTP API (`/libpod/containers/json`, `/libpod/containers/stats?stream=false`) instead of shelling out. If CLI fallback remains, batch stats into one `podman stats --no-stream --format json` call for running containers only. Merge `AppMetricsCache` and `Monitor.collectMetricsLoop` into one sampler, share one container listing across all `ContainerCheck`s per tick, and drop the dead `InspectContainer` call.

##### 3.1.2 SQLite `MaxOpenConns(1)` deadlocks, missing `synchronous=NORMAL`, startup table rebuild, and unbatched writes
Files: `internal/database/db.go:136-166`, `internal/apps/manager.go:1698-1785`, `internal/database/migrate.go:486-497, 585-616, 709-751`, `internal/monitoring/monitor.go:458-490, 558-590`, `internal/settings/repository.go:119-196`.

- `database.Open` enables WAL and `SetMaxOpenConns(1)` but omits `PRAGMA synchronous=NORMAL` (defaulting to `FULL`, fsyncing every auto-commit), `temp_store=MEMORY`, `cache_size`, and `journal_size_limit`.
- **Deadlock in `CheckRevocations` (`manager.go:1699-1759`)**: keeps `rows` open (holding the sole connection) across a 30-second `ComposeStop` and then calls `m.db.Exec("UPDATE apps ...")` inside `for rows.Next()`, deadlocking forever on `MaxOpenConns(1)`.
- **Nested query bug and every-boot table rebuild in `migrate.go`**: `hasUniqueIndex` (`migrate.go:586-601`) binds a parameter to `PRAGMA index_list(?)`, scans 4 columns instead of 5, and nests `d.db.Query("PRAGMA index_info(?)", ...)` inside `rows.Next()`. It always fails and returns `false`, causing `recreateRevokedTokensTable()` (`migrate.go:486-491`) to copy, drop, and rebuild `revoked_tokens` on every server startup. `migrateCloudBackupConfig` (`migrate.go:709-751`) also nests `d.db.Exec` inside `rows.Next()`.
- **Unbatched commits**: `Monitor.collectAllMetrics` executes one auto-commit `INSERT INTO metrics` per app; `runCheck` inserts `health_checks` and unconditionally updates `apps.health_status` every 30 s per app even when unchanged; `SeedFromConfig` runs ~40 separate `SELECT`+`INSERT` auto-commits at startup.

Fix: Set `synchronous=NORMAL`, `temp_store=MEMORY`, `cache_size=-8000`, and `journal_size_limit=33554432`. Drain and close `rows` before subprocesses or writes in `CheckRevocations` and `migrateCloudBackupConfig`. Rewrite `hasUniqueIndex` against `pragma_index_list`/`pragma_index_info` in one query. Batch metrics, health checks, and `SeedFromConfig` in transactions, and update `apps.health_status` only on state change.

##### 3.1.3 Unbounded concurrent `restic` backups, 2x `/tmp` download buffering, per-snapshot prunes, and stderr pipe deadlock
Files: `internal/jobs/scheduler.go:216-292`, `internal/storage/backup_ops.go:20-34, 85-142`, `internal/api/handlers/backups/backups.go:167-203`, `internal/storage/backup.go:282-327, 345-394`, `internal/storage/restic/engine.go:443-471, 605-662, 765-776`.

- `Scheduler.runBackupSchedules` spawns an untracked goroutine per due schedule simultaneously with no concurrency cap and no `GOMEMLIMIT`/`GOGC` on `restic`.
- `CreateDownloadArchive` restores a snapshot into `/tmp`, then tars and gzips it into a second file in `/tmp` before serving, consuming 2x backup size in tmpfs RAM.
- `CleanupOldBackups` runs `restic forget <id> --prune` once per expired snapshot instead of forgetting all IDs and pruning once.
- `restic/engine.go:627-660` reads `stdout` to EOF before reading `stderr`, deadlocking `restic` if warnings exceed the 64 KiB pipe buffer.
- `BackupDatabase` runs `VACUUM INTO` on the sole DB connection and then backs up the whole `database/` directory, re-processing older `.db.gz` files.

Fix: Cap concurrent backups to 1 with a semaphore and pass `GOMEMLIMIT`/`GOGC=25` to `restic`. Stream `restic dump <id> / --archive tar` through gzip directly to `http.ResponseWriter`. Batch `restic forget <ids...> --prune`. Drain `stderr` concurrently in a goroutine, and pass only the single `backupPath` file to `backupDatabaseWithRestic`.

#### High

- **No compression for API JSON or `/metrics`, and broken 304 caching for embedded static files** (`api/server.go:167-197, 477-536`, `static_embed.go:11-17`, `handlers/apps/catalog.go:184-236`). Mount `chimiddleware.Compress(5)` on JSON/metrics routes (excluding SSE). Under `embedfront`, `embed.FS` returns zero `ModTime()`, so `http.ServeContent` emits neither `Last-Modified` nor `ETag`, re-sending `index.html` and fonts on every revalidation. Add a startup-cached strong `ETag` (`If-None-Match` -> 304) to `serveStaticPath` and `GetAppIcon`.
- **Per-request SQLite query on every JWT and 4 sequential queries per Caddy `ForwardAuth` request** (`auth/service.go:382-398`, `auth/token_store.go:65-81`, `middleware/auth.go:57-76`, `handlers/auth/oidc.go:286-363`). Keep active `revoked_tokens` in memory (loaded at startup, updated on revoke, pruned periodically), check `auth.IsAPIToken` before parsing JWTs, and serve `ForwardAuth` routes from `CaddyManager`'s in-memory map with a short-TTL invalidated cache for `app_access` and `user.Email`.
- **Timeout-free SMTP dials, synchronous health checks on request path, 30 s eMMC write wear, and cache race** (`email/email.go:94-210, 276-324`, `handlers/system/monitoring.go:111, 169-181, 441-518, 574-610, 709-756`, `api/router.go:142-143`). Add 5 s dial / 10 s connection deadlines in `email.go`. Read `healthCache` in `SystemHealth`, replace the unsynchronized `refreshing` bool with `singleflight.Group`, authenticate/rate-limit `POST /api/v1/system/health/check/refresh`, and stop creating and deleting temp directories and files in 5 to 9 paths every 30 seconds (28,800 to 51,840 flash write cycles/day).
- **Missing SQLite indexes, 4 duplicate indexes, unpruned tables, and unbounded `SELECT` queries** (`001_schema.sql:163, 403, 439, 450, 522-612`, `monitor.go:661-677`, `auth/service.go:220, 286, 740-752`, `handlers/system/audit.go:23-38`, `apps/manager.go:1518, 1561-1606`, `storage/backup.go:201-251`, `storage/restore.go:394`, `agent/conversation/store.go:179-217`, `tool_call_store.go:64`, `security/service_events.go:121-128`). Add indexes on `health_checks(checked_at)`, `metrics(timestamp)`, `backups(repo_id)`, `backups(app_id, created_at)`, `updates(started_at)`, `agent_conversations(trigger_type, trigger_app_id, status)`, `failed_login_attempts(username, timestamp)`, `account_lockouts(username, locked_until)`, and composite `security_events` indexes. Drop 4 duplicate `UNIQUE` indexes. Schedule chunked cleanup for `revoked_tokens`, `account_lockouts`, `failed_login_attempts`, `password_reset_tokens`, `invite_tokens`, `audit_log`, `acme_jobs`, and `conversation_events` (`CleanupExpiredRevocations`/`CleanupExpiredLockouts` are currently dead code). Cap `audit` `limit`, drop the dead `LEFT JOIN apps` in `ListBackups`, and paginate unbounded list queries.
- **Global 60 s `chimiddleware.Timeout` and 15 s `WriteTimeout` kill SSE/long ops; `ContainerLogs` pipe deadlock** (`api/server.go:196, 371-374`, `handlers/apps/scripts.go:278-373`, `logs.go:64-146`, `agent_chat.go:411-592`, `podman/containers.go:191-225`). Scope `chimiddleware.Timeout` to non-streaming API groups, clear write deadlines on streaming/download handlers via `http.ResponseController`, and drain `stdout`/`stderr` concurrently in `ContainerLogs`.

#### Medium and Low

- **Unbounded WAN in-memory maps and misplaced `ByUser` rate limit** (`middleware/rate_limit.go:84, 129, 236-253`, `router.go:26`, `auth/service.go:38, 242, 264-272`, `security/service.go:67-68`, `oidc/storage.go:64-70, 99-250`). Add hard caps and TTL eviction to `limiter.data`, `auth.Service.failed`, security attempt maps, and OIDC token maps (also fixing the unguarded `s.refreshTokens` write race at `oidc/storage.go:203, 239`). Move `/api/v1/` per-user rate limiting inside the authenticated group.
- **Per-request `http.Transport` allocations and N+1 Caddy certificate fetches** (`agent/provider_url.go:151-202`, `agent/provider.go:26-33, 134`, `network/renewal_scheduler.go:148-156, 222-253`, `monitoring/health_checks.go:63-69`, `system/update.go:527`). Share SSRF-safe transports, fetch Caddy `/certificates` once per renewal sweep, and drain `resp.Body` in `HTTPCheck.Run` to keep HTTP/1.1 keep-alive working.
- **`EntitlementChecker` holds exclusive `e.mu.Lock()` across a 30 s WAN HTTP call and has a map race in `Status()`** (`connect/entitlement.go:21-34, 106-152`). Run `e.client.Status` unlocked and deep-copy `status.Services`.
- **Goroutine/ticker leaks and leaked `activeLoops[convID]` slot** (`handlers/system/monitoring.go:165-181`, `settings_handler.go:39-52`, `api/server.go:200, 389-405`, `security/service.go:118, 129-133`, `monitor.go:198`, `agent_chat.go:251, 381-385`). Wire shutdown contexts/WaitGroups and clean up `activeLoops[convID]` via `defer`.
- **Redundant 10 s availability queries, uncached manifest disk reads, and sequential boot** (`apps/metrics_cache.go:72, 115-117, 148-150`, `apps/manager.go:405-420, 647-694, 715-732, 1609-1675`, `network/caddy.go:308, 333, 978-1008`). Update availability only when 30 s health checks write, cache manifests in `Catalog`, bulk-reload Caddy once in `RebuildBackends`, and parallelize `StartInstalledApps` with 2 to 3 workers.
- **AI support agent and minor idle work** (`agent/agent.go:64`, `agent_chat.go:464-591`, `conversation/store.go:88-95`, `jobqueue/queue.go:277-294`, `handlers/apps/catalog.go:47-55, 191-196`, `jobs/scheduler.go:69, 97`). Switch `Agent.Call` to `ChatStream`, persist conversation `title` on first message, notify `jobqueue.pollLoop` on enqueue instead of polling every 10 s, read `iconCache` under `RLock`, and demote per-minute scheduler INFO logs to `Debug`.

---

### 3.2 Sol web frontend (`sol/server/frontend`)

#### High

##### 3.2.1 `SettingsPage` double-mounts `SettingsContent` and `SettingsSidebar` via CSS display toggling
Files: `sol/server/frontend/src/pages/SettingsPage.jsx:79, 304-307, 347-464`.

Desktop (`hidden md:flex`) and mobile (`md:hidden`) branches both render `<SettingsContent>` and `<SettingsSidebar>` unconditionally. As soon as a desktop user selects any category (`setShowMobileContent(true)` at line 306) or visits a `#category` hash, two instances of the active category mount simultaneously. That doubles every mount-time API call: `NetworkCategory` (`NetworkCategory.jsx:480-534`) fires 18 concurrent requests including live STUN/UPnP probes, `BackupsCategory` fires 8, and `GeneralCategory` doubles update checks and settings fetches.

Fix: Gate desktop vs mobile rendering with a single `matchMedia("(min-width: 768px)")` hook so only one `<SettingsContent>` and `<SettingsSidebar>` ever mount.

##### 3.2.2 `AppIcon` busts HTTP cache with `?v=${Date.now()}` and runs `DOMPurify.sanitize()` synchronously on every mount
Files: `sol/server/frontend/src/components/common/AppIcon.jsx:4, 18-27, 45-60`, `components/dashboard/AppCards.jsx:7`.

Every `AppIcon` mount fetches `/api/v1/catalog/${appId}/icon?v=${Date.now()}` with no in-memory cache and sanitizes the SVG synchronously on the main thread, pulling `dompurify` into the initial Dashboard chunk. Every navigation or filter remount re-downloads and re-sanitizes every visible icon.

Fix: Remove `?v=${Date.now()}`, cache sanitized SVGs and in-flight promises in a module-level `Map` keyed by `appId`, and size via CSS (`w-full h-full`). Long-term, sanitize SVGs server-side with strong `ETag`s so `dompurify` leaves the Dashboard hot path.

##### 3.2.3 1.5-second inherited `@property` CSS transition on `html` stalls theme switches across the whole DOM
Files: `sol/server/frontend/src/index.css:64-80, 123-143`, `shared/ui/context/ThemeContext.jsx:76-94, 256-264`.

Unlike Luna (which removed this), Sol still registers `@property --primary`, `--secondary`, and `--accent` with `inherits: true` and transitions them for 1,500 ms on `html`. `ThemeContext` detects `rootFades` and skips its composited veil fade, forcing ~90 frames of full-document style recalculation and repaint across every DOM node whenever dark mode toggles.

Fix: Remove the `transition` rule from `html` (and the unused `html[data-theme-transitioning] *` rule at lines 141-143) so `ThemeContext`'s single-layer veil fade activates automatically.

##### 3.2.4 Unbatched per-chunk SSE array copying, full joins, and forced reflows in log and script streams
Files: `components/app/LogsViewer.jsx:60-71, 124-127, 135-148, 309-315`, `components/app/wizard/ProgressStep.jsx:132-135, 168-172, 524-560`, `hooks/useScriptStream.jsx:62`, `components/common/ProgressFeedback.jsx:50-54, 67, 182`.

Every SSE chunk copies the entire lines array (`[...prev, ...newLines]`), re-scans all lines (`line.toLowerCase().includes("error")` on every row in `LogsViewer`, `streamLines.join("")` even when `detailsOpen === false` in `ProgressStep`, and full friendly-message scanning in `ProgressFeedback`), and writes `scrollTop = scrollHeight` forcing synchronous layout on every chunk even while collapsed.

Fix: Buffer incoming chunks in a ref and flush on `requestAnimationFrame` (or 50 to 100 ms intervals), bound total stored lines, pre-compute `isError` on ingest, skip joining/scrolling when collapsed, and virtualize `LogsViewer`.

#### Medium and Low

- **Startup auth waterfall and duplicate `GET /api/v1/auth/me` on Dashboard** (`context/AuthContext.jsx:20-55`, `App.jsx:8-35`, `TimeFormatSync.jsx:15-28`, `DashboardPage.jsx:92`, `hooks/useUser.jsx:4-13`). Parallelize `/setup/status`, `/auth/me`, and `/auth/csrf`, prefetch `MainLayout` + `DashboardPage` while auth initializes, and replace `useUser()` on Dashboard with `useAuth().me`.
- **Eager bundling of all 8 Settings categories and `react-markdown`/`rehype-sanitize`** (`SettingsContent.jsx:2-9`, `SystemUpdatesCard.jsx:2-3, 287-379`, `SettingsPage.jsx:31`). Lazy-load each category and the release-notes markdown modal, and remove the unused `NotificationsCategory` import in `SettingsPage.jsx:31`.
- **Request waterfalls and broken cache sharing** (`AppDetailPage.jsx:144-152, 555-561`, `AccessControlSection.jsx:111-116`, `SystemUpdatesCard.jsx:73-89`, `useSettingsStatus.jsx:8-25`, `useAppUpdates.jsx:7-13`). Pass `instanceId` from `useParams()` directly into `useAppMetrics`/`useAppUpdates`/`useAppActions`, pass `settings` through `GeneralCategory` into `SystemUpdatesCard`, parallelize `useSettingsStatus` (reusing `["system-health-check"]` with `allowNonOk: true`), and share one `["apps", "updates"]` query key with `select`.
- **Blanket permanent `will-change` layer promotion** (`sol/server/frontend/src/index.css:325-328, 342-346, 360-363, 403-406, 552-559`). Remove `.motion-safe:transition*` `will-change` and drop permanent `will-change` from one-shot entrance animations.
- **Minor React and cleanup fixes**: memoize `AppsPage` filter/sort and `AppCatalogCard` (`AppsPage.jsx:128-152, 249`); deduplicate `BackupsCategory` O(B*A) scans (`BackupsCategory.jsx:564, 572`); abort `while` polling loops on unmount (`SettingsPage.jsx:238-256`, `TroubleshootPage.jsx:194-208`); slow `UptimeTicker` to 60 s once uptime >= 1 hour and pause when hidden (`DashboardPage.jsx:59-88`); move `agentation` to `devDependencies` with dynamic import (`App.jsx:3, 46`, `package.json:21`).

---

### 3.3 Sol Connect (`sol/connect` and `sol/connect/web`)

Sol Connect runs on PostgreSQL (`pgx/v5/stdlib`).

#### Critical

##### 3.3.1 `GetBalance()` inserts a duplicate zero-balance row into `account_credits` on every single read
Files: `sol/connect/internal/billing/billing.go:28-44, 56`, `internal/database/db.go:140-146, 347`.

Every `GET /api/v1/usage`, `GET /portal/usage`, and `GET /portal/billing` calls `GetBalance(deviceID)` -> `EnsureAccountCredits(deviceID)`, which runs `INSERT INTO account_credits (id, device_id, balance_cents) VALUES ($1, $2, 0) ON CONFLICT DO NOTHING` with a fresh random `id`. Because `idx_credits_device` on `account_credits(device_id)` is non-unique, `ON CONFLICT DO NOTHING` never triggers. Every read inserts another 0-balance duplicate row, growing the table unboundedly and making `SELECT balance_cents FROM account_credits WHERE device_id = $1` (no `ORDER BY`) return arbitrary rows.

Fix: Make `idx_credits_device` a `UNIQUE` index on `account_credits(device_id)`, change `EnsureAccountCredits` to `ON CONFLICT (device_id) DO NOTHING`, remove `EnsureAccountCredits` from `GetBalance` (return `0, nil` on `sql.ErrNoRows`), and add `FOR UPDATE` in `DeductCredit`.

##### 3.3.2 Unbounded SMTP `DATA` buffering, recipient list, connection spawning, and `authLimiter` map leak
Files: `sol/connect/internal/smtp/server.go:108-118, 401-413, 425-440, 515`, `internal/smtp/guard.go:87-127`.

`handleData` appends unlimited lines into `sess.data` (then copies the whole body again via `io.ReadAll`), `handleRcptTo` accepts unlimited recipients without checking monthly quota first, `acceptLoop` spawns unbounded goroutines with no connection cap, and `authLimiter.failures` never evicts IPs unless that exact IP reconnects.

Fix: Enforce a hard `DATA` cap (e.g., 10 MiB returning `552`), cap recipients (e.g., 50) and check quota before sending, bound concurrent SMTP connections with a semaphore, and add periodic sweep + max-size eviction to `authLimiter`.

##### 3.3.3 Unbounded `io.ReadAll(r.Body)` on public `/webhooks/stripe`
Files: `sol/connect/internal/api/handlers/billing.go:42`.

`StripeWebhook` reads the entire request body into RAM before verifying the Stripe signature with no `http.MaxBytesReader`, giving any unauthenticated internet caller a trivial OOM vector.

Fix: Wrap `r.Body = http.MaxBytesReader(w, r.Body, 1<<20)` before `io.ReadAll`.

#### High

##### 3.3.4 Scheduler `Reconcile()` revokes and re-provisions every subdomain device every cycle, triggering Cloudflare API storms
Files: `sol/connect/internal/scheduler/scheduler.go:112-138`, `internal/services/domains.go:73-112, 153-197`, `internal/providers/cloudflare.go:75, 128, 177, 208-228, 242`.

Every scheduler cycle serially iterates all active devices. For every subdomain device (the majority), `domains.go:99` unconditionally revokes the active domain credential (`is_active = FALSE`), forcing line 106's `Provision` to miss its active-credential short-circuit and call `CreateCustomHostname` and `CreateCNAME`/`CreateRecord` against Cloudflare. Every Cloudflare DNS call also performs an uncached `GET /zones?name=<zone>` for the same static zone: 4 sequential Cloudflare HTTP calls and 2 DB writes per active subdomain device on every run. A few hundred devices will trip Cloudflare's 1,200 req/5min limit.

Fix: Inspect the active `domain` credential in `Reconcile()` and return early when it already matches the desired domain with `dns_managed == true`. Cache `zoneName -> zoneID` in `CloudflareClient`, and bound concurrency + rate-limit external Cloudflare calls in the scheduler.

##### 3.3.5 `sol/connect/web/customer` ships 1.53 MiB of uncompressed TTF fonts and preloads 571 KiB `FreeMono.ttf`
Files: `sol/connect/web/customer/index.html:8`, `src/index.css:6-36`, `public/fonts/*.ttf`.

Copy the 4 WOFF2 faces from `sol/server/frontend/public/fonts/`, prefer WOFF2 in `@font-face`, and preload `/fonts/FreeMono.woff2` (186 KiB vs 571 KiB).

##### 3.3.6 Zero HTTP compression, missing static `Cache-Control`, and FD leak in `serveStatic`
Files: `sol/connect/internal/api/server.go:70-88, 332-368`, `deploy/Caddyfile.conf:17-32`.

Neither `server.go` nor `Caddyfile.conf` compresses API JSON or static assets, `serveStatic` sets no immutable `Cache-Control` on `/assets/*` or `/fonts/*`, and `server.go:340` opens `fsys.Open(rel)` without closing the returned `http.File`.

Fix: Add `encode zstd gzip` in `Caddyfile.conf` (and/or `chi/middleware.Compress(5)` in `server.go`), set `Cache-Control: public, max-age=31536000, immutable` on `/assets/` and `/fonts/`, and close the probe file handle.

#### Medium and Low

- **Postgres pool settings, missing indexes, 8 duplicate indexes, and unpruned sessions** (`database/db.go:18-19, 46, 67, 72, 100, 268, 278, 300-314, 330-388`, `billing.go:413, 431`). Set `SetMaxIdleConns(15)`, `SetConnMaxLifetime(30*time.Minute)`, `SetConnMaxIdleTime(5*time.Minute)`. Add indexes on `subscriptions(stripe_subscription_id)`, `UNIQUE(stripe_invoice_id)` on `invoices` (also preventing duplicate invoice inserts on Stripe webhook retries), `consent_requests(device_id, status)`, `service_credentials(service_type, provisioned_at)`, `connect_keys(subdomain)`, `usage_events(device_id, service_type, metric, timestamp)`, `billing_cycles(device_id)`, `admin_sessions(admin_id)`, and `expires_at` on session tables. Drop the 8 duplicate indexes and schedule periodic session/token pruning.
- **Unbounded admin queries, N+1 in `GetDevices`, and 2-query customer auth** (`handlers/admin.go:28-29, 104-109, 181-183`, `admin_customers.go:17-23`, `web/admin/src/pages/Dashboard.jsx:9`, `portal.go:932-976`, `middleware/customer_auth.go:32-34, 72-73`). Paginate admin lists, add `/admin/stats` so Admin Dashboard stops downloading the entire `devices` table to count rows, join `custom_domains` in `GetDevices`, and join `customer_accounts` in `CustomerAuth`.
- **Per-route handler duplication, 2-conn `http.DefaultTransport`, and blocking activation reconcile** (`api/server.go:98-119`, `providers/http.go:18-58`, `handlers/device.go:184-192`, `billing.go:266, 483`). Construct each handler and provider service once with a shared tuned `http.Transport` (`MaxIdleConnsPerHost: 20`), propagate `ctx` and `io.LimitReader` into `doJSON`, and move post-response `coord.Activation` to a bounded background goroutine.
- **Unbounded rate-limiter maps, `emailRateLimit` `sync.Map` race/leak, and unstoppable cleanup goroutines** (`middleware/rate_limit.go:32-35, 83-96, 143-147, 172-185`, `handlers/portal.go:41, 57-75`).
- **Missing `manualChunks` and unmemoized Context providers in `sol/connect/web/customer` and `web/admin`** (`vite.config.js`, `AuthContext.jsx`, `ThemeContext.jsx`), background-tab polling in `Onboarding.jsx:467-483`, unused Radix packages, and `?v=6` favicon query strings.
- **Low reliability/noise fixes**: nil-pointer panics when `QueryContext` errors are ignored (`device.go:270-273`, `admin.go:244-246`); `/healthz` emitting 43,200 INFO log lines/day per instance (`middleware/logger.go:9-18`).

---

## 4. Suggested implementation sequence

Grouping fixes by blast radius and coupling gives five clean, independent workstreams:

1. **Emergency correctness and OOM/DoS hardening (Connect + Daemons).** Fix `sol/connect` `GetBalance()` duplicate inserts, `/webhooks/stripe` body limit, SMTP limits, and scheduler `Reconcile()` storm; fix `lunad` Argon2id mutex/async blocking and `scoped_bundle_put` pre-auth buffering; fix `sol/server/backend` `CheckRevocations`/`migrate.go` `MaxOpenConns(1)` deadlocks and `restic` concurrency/stderr deadlock; fix `luna/connect` `previous_auth_token_hash` index and DB locks across B2 I/O.
2. **Appliance CPU, RAM, and flash wear (Sol backend + `lunad` + `luna/os`).** Switch Sol from Podman CLI forks to `c.cli` socket API and add missing SQLite pragmas/indexes; move `lunad` blocking I/O and USB walks off `state.db.lock()` and async workers, fix `drive_db::open` + `mailbak` 60 s wakeups + `filter_facets`; add `luna-zram`, VM `sysctl`, and `inotify` for `luna-console` in `luna/os`.
3. **Wire bytes and cold-load speed (HTTP compression + fonts + bundle splits).** Precompress `lunad` embedded assets and `drawio`, add JSON compression and `ETag`/`304` to `lunad`, Sol backend, and `sol/connect`; switch `luna/connect/web` and `sol/connect/web/customer` to WOFF2; fix auth waterfalls in both web apps, split PQ crypto out of Luna `DashboardPage`, and lazy-load `PublicSharePage` / Sol `SettingsContent`.
4. **UI responsiveness (`shared/ui` + Luna web + Sol web).** Fix `HeaderCard` double-mounting, `useSmoothResize` hidden-button loops, `Card` default height animation, and `ShortcutsProvider` per-keystroke DOM queries; fix Sol `SettingsPage` double-mount, `AppIcon` cache-busting, `html` 1.5 s theme transition, and SSE batching; fix Luna `FileBrowser` overscan, `nearViewport.js` `fastLink()` misfire, `useRecentItemsTracker`, and Yjs 250 ms polling.
5. **Companion apps (`luna/desktop` and `luna/mobile`).** Eliminate desktop 17.2 Hz tray timers, per-tick widget rebuilds, 8 MiB upload allocations, and O(N^2) JSON ledger rewrites; eliminate Android double full-file reads, 8 MiB+copy GC churn, LAN `Connection: close` sockets, and hidden-fragment `EncryptedSharedPreferences` polling, and enable R8 on release builds.

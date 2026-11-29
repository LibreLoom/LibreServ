# Email backup: build instructions (OpenCode)

You are the orchestrator, running in OpenCode in this checkout (branch `worktree-email-backup`). Do NOT use the `implement-plan` skill, a workflow tool, or any dynamic workflow: there is none here, and this file replaces them. You drive the build yourself with OpenCode's `task` tool, which starts one subagent per call. Do not create worktrees or branches.

What to build is in the spec further down this file (sections 0 to 6: rules, file schema, API contract, task table). Screen details are in `UI-SPEC.md`. Read this whole file once before you start.

## Runbook

1. **Wave 0 is yours.** Do it with your own tools (section 4, "Wave 0", below), run `./ci check -r`, and commit. Then stop and tell the person it is done.
2. **One wave at a time.** Make one `task` call per task in the wave, all in the same message so they run in parallel, then wait for every result. Tasks in a wave never share a file, so parallel is safe. If a wave has more than 6 tasks, send them in batches of 6. The UI tasks U1 to U10 may run beside waves B to D; U11 waits for U1 to U10.
3. **The `task` prompt is fixed**, with only the id changed (general subagent):

```
You are building task <ID> of the email backup in the repo at <repo path>.
Read luna/docs/email-backup/ORCHESTRATE.md sections 0 to 3, then your row in section 4
and your note in section 5 (backend tasks), or all of luna/docs/email-backup/UI-SPEC.md
(UI tasks; also open luna/docs/email-backup/ui-sketches.html for your screen).
Touch only the files your task owns. Do not commit. Do not run tests.
Run ./ci check -r once at the end. Reply with the five-line report from
ORCHESTRATE.md section 0, rule 9.
```

4. **Between waves, verify; do not trust reports.** `git status --short` must list only files that wave's tasks own, and every promised file must exist and be non-empty. Run `./ci check -r` once. A failed or off-scope task goes back to a fresh `task` call with the failure text appended (at most twice); after that, fix it yourself. Then commit the wave with explicit paths (`git add <paths>`, never `-A`), message `feat(luna): <summary>`.
5. **Review UI tasks before accepting them.** Open each component and walk `UI-SPEC.md` section 9 line by line. The usual failures: a `Button` without `surface`, a hand-written class where a shared component exists, a `SettingsRow` inside an inset, a hex colour, text longer than two sentences. Send it back with the failing line quoted.
6. **Never start a test run** (`cargo test`, `vitest`, `npm test`, `./ci run`). The person decides when tests run.
7. **Stop and report** after Wave 0, after every wave, and at the end: what landed, what is blocked, what is in `NEEDS.md`. Wait for the person's go before the next wave.

---

# Spec

Read this first if you are an agent building a piece of the email backup feature. `PLAN.md` explains why; this file says exactly what to build, where, and how to know you are done. UI work also needs `UI-SPEC.md`. The visual reference for every screen is `ui-sketches.html` (open it in a browser, use the tabs). The sketch shows what a screen contains and how it is arranged. It is NOT code to copy: its CSS is throwaway, and the real screens are built from the shared components named in `UI-SPEC.md`.

## 0. Rules that apply to every task

1. **Touch only the files your task lists.** Other agents are editing the same checkout at the same time. If you need a change in a file you do not own, write the need in `luna/docs/email-backup/NEEDS.md` (append one line: your task id, the file, the change) and carry on with the closest thing that works.
2. **Do not commit, stash, branch, rebase or reset.** The lead commits once per wave with explicit paths. Never run `git add -A` or `git add .`.
3. **Never start a test run.** No `cargo test`, `npx vitest`, `npm test`, `go test`, `./ci run`. You still WRITE tests (every task below says which); they are run later by a person. The only command you run to check your work is `./ci check -r` from the repo root, once, when you are done. If it reports problems in your files, fix them; if it reports problems in files you do not own, say so in your report and do not touch them.
4. **The contract in section 3 is law.** Names, field spellings, error codes and status values are copied exactly. If the contract looks wrong, build to it anyway and add a line to `NEEDS.md`.
5. **No Unicode arrows anywhere** (code, comments, tests, copy). Use `->` in strings and comments, a lucide icon in JSX.
6. **No new dependencies** except `mail-parser` (task B2) and promoting `rustls`/`webpki-roots` to direct dependencies (task B4). Everything else uses what is already in `Cargo.toml` and `package.json`.
7. **No SQL migrations.** Change the schema in section 2 freely; nobody has data.
8. **User-facing copy** is plain language, sentence case, at most two sentences per element, copied from the copy deck in `UI-SPEC.md` section 6 when the string is listed there. Never write "Couldn't do that"; name the action that failed.
9. **Your report** (final message) is five lines: task id, files created or changed, whether `./ci check -r` passed, anything you could not do, anything you added to `NEEDS.md`.

## 1. Fixed names

| Thing | Value |
|---|---|
| File extension | `.lunamailbak` |
| Rust module | `crates/lunad/src/mailbak/` |
| API prefix | `/api/v1/mailbak/` |
| Web folder | `luna/web/src/components/files/mailbak/` |
| Fake lunad | `luna/web/src/dev/fake/handlers/mailbak.js` plus data in `luna/web/src/dev/fake/mailbak.js` |
| File kind id (web) | `mailbak` |
| Credential path | `{data_dir}/mail-credentials/<file id>` (mode 0600) |
| Registry table | `mailbaks` in the drive microdb (`crates/lunad/src/drives/drive_db.rs`) |
| Frame editor kind | `"mailbak"` (the `editorKind` prop of `FullscreenEditorFrame`) |
| Providers | `fastmail`, `gmail`, `icloud`, `yahoo`, `outlook`, `generic`, `proton` |
| Sign-in methods | `app_password`, `microsoft`, `password` (generic: server details plus password) |
| Folder roles | `inbox`, `sent`, `drafts`, `trash`, `junk`, `archive`, `other` |
| Setup states | `setup`, `ready`, `reconnect`, `paused` |
| View ids | `mail`, `people`, `attachments`, `subscriptions`, `calendar`, `storage`, `left`, `settings` |
| View labels | Mail, People, Attachments, Subscriptions, Calendar, Storage, Left your folders, Settings |

## 2. File format (the SQLite schema, verbatim)

Create exactly these tables in `mailbak/schema.rs`. `PRAGMA journal_mode=DELETE`, `PRAGMA synchronous=FULL`, `PRAGMA auto_vacuum=INCREMENTAL` (set before the first table is created), `PRAGMA user_version=1`.

```sql
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
-- keys: file_id, address, provider, signin, host, port, security, username,
--       folders_selected (json array of names), schedule ("15m","1h","6h","1d","manual"),
--       paused ("0"/"1"), index_search ("0"/"1"), index_ocr, index_photos,
--       cert_fingerprint, last_sync_at (unix s), last_error_code, last_error_text,
--       embed_model (for the meaning index), created_at

CREATE TABLE folders (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'other',
  uidvalidity INTEGER NOT NULL DEFAULT 0,
  last_uid INTEGER NOT NULL DEFAULT 0,
  selected INTEGER NOT NULL DEFAULT 0,
  server_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  folder_id INTEGER NOT NULL REFERENCES folders(id),
  uid INTEGER NOT NULL,
  message_id TEXT NOT NULL DEFAULT '',
  thread_key TEXT NOT NULL,
  date INTEGER NOT NULL,            -- unix seconds, from the Date header, falls back to INTERNALDATE
  from_name TEXT NOT NULL DEFAULT '',
  from_addr TEXT NOT NULL DEFAULT '',
  to_json TEXT NOT NULL DEFAULT '[]',   -- [{"name","addr"}]
  cc_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',     -- first 160 chars of cleaned text
  flags INTEGER NOT NULL DEFAULT 0,     -- bit 1 seen, bit 2 flagged, bit 4 answered
  size INTEGER NOT NULL DEFAULT 0,      -- raw bytes before compression
  has_attachments INTEGER NOT NULL DEFAULT 0,
  list_id TEXT NOT NULL DEFAULT '',
  list_unsubscribe TEXT NOT NULL DEFAULT '',
  left_folder_at INTEGER,               -- NULL = still in its folder; else unix s when sync noticed it left
  raw_zstd BLOB NOT NULL,
  UNIQUE (folder_id, uid)
);
CREATE INDEX messages_date ON messages(date DESC);
CREATE INDEX messages_thread ON messages(thread_key, date);
CREATE INDEX messages_from ON messages(from_addr);
CREATE INDEX messages_msgid ON messages(message_id);
CREATE INDEX messages_left ON messages(left_folder_at) WHERE left_folder_at IS NOT NULL;
CREATE INDEX messages_list ON messages(list_id) WHERE list_id <> '';

CREATE TABLE attachments (
  id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  part_path TEXT NOT NULL,              -- MIME part path such as "1.2"
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  blake3 TEXT NOT NULL,                 -- hex
  inline INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX attachments_msg ON attachments(message_id);
CREATE INDEX attachments_hash ON attachments(blake3);

CREATE TABLE events (                   -- from .ics attachments
  id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  title TEXT NOT NULL, starts INTEGER NOT NULL, ends INTEGER,
  all_day INTEGER NOT NULL DEFAULT 0, location TEXT NOT NULL DEFAULT ''
);
CREATE INDEX events_start ON events(starts);

CREATE TABLE tombstones (folder_id INTEGER NOT NULL, uid INTEGER NOT NULL, message_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (folder_id, uid)) WITHOUT ROWID;
CREATE TABLE pending_deletes (message_id INTEGER PRIMARY KEY, staged_at INTEGER NOT NULL);
```

Nothing else is stored in the file: no password, no token, no search index.

## 3. API contract

All routes are under `/api/v1/mailbak/`. Every route takes the query parameters `drive_id` and `path` (the file's relative path), like `/api/v1/forms/*`. Access: `GET` routes need view (Read); every `POST`, `PUT`, `DELETE` needs edit (Write). Errors are `{ "error": "<plain sentence>", "code": "<code>" }` with the HTTP status shown. A route that lists things never returns more than 200 items per call; paging is `offset` and `limit` (default 50).

### 3.1 Error codes

| code | HTTP | Meaning | Plain text (the `error` string) |
|---|---|---|---|
| `no_mail_servers` | 422 | domain has no usable MX records | `No mail servers found for {domain}. Check the address for typos.` |
| `provider_unsupported` | 422 | Proton Mail | `Proton Mail can't be backed up here. Proton only lets email apps in through its own Bridge app.` |
| `cannot_reach_server` | 502 | connect or timeout failure | `Could not reach {host}. Check the server address and port, and that this Luna is online.` |
| `certificate_not_trusted` | 502 | TLS chain not trusted | `This server's certificate isn't from a company Luna trusts. If it is your own server, you can trust it.` |
| `sign_in_refused` | 401 | server said NO to LOGIN | `The server said no. Check the password, and that it is an app password, not your usual one.` |
| `app_passwords_off` | 401 | provider-specific refusal (Fastmail Basic) | `Fastmail said no. Check the app password; Fastmail Basic plans cannot use email apps at all.` |
| `yahoo_use_app_password` | 401 | Yahoo refusal | `Yahoo said no. Use an app password, not your usual one; Yahoo's help page shows how.` |
| `token_expired` | 401 | Microsoft token revoked or expired | `Microsoft did not approve the sign-in. Go back and try a new code.` |
| `not_set_up` | 409 | action needs a finished setup | `Finish setting up this backup first.` |
| `needs_reconnect` | 409 | credential missing (moved or restored file) | `This backup needs to sign in again.` |
| `busy` | 409 | a sync or commit is already running | `Luna is already working on this backup. Try again in a moment.` |

The text for the provider-specific codes is picked in `errors.rs` by provider; the client only shows `error`.

### 3.2 Routes

`GET /status` returns:

```json
{ "state": "ready", "address": "maria@chenfamily.example", "provider": "fastmail", "provider_name": "Fastmail",
  "signin": "app_password", "last_sync_at": 1764400000, "running": false, "next_run_at": 1764403600,
  "counts": { "messages": 48212, "attachments": 9730, "folders": 9, "people": 412, "left": 214, "events": 31 },
  "problem": null, "pending_deletes": 0, "can_edit": true }
```

`problem` is `null` or `{ "code": "<code from 3.1>", "message": "<plain text>" }`. `state` is `setup` until the wizard finishes, `reconnect` when the credential is missing or revoked, `paused` when paused.

`POST /setup/check-address` body `{ "address": "maria@chenfamily.example" }` returns 200:

```json
{ "domain": "chenfamily.example", "provider": "fastmail", "provider_name": "Fastmail", "mx_host": "in1-smtp.messagingengine.com",
  "signin": "app_password", "server": { "host": "imap.fastmail.com", "port": 993, "security": "tls" },
  "help": { "kind": "vendor", "url": "https://www.fastmail.help/hc/articles/360058752854" },
  "warning": null }
```

`help.kind` is `vendor` (link to the provider's page), `chatgpt` (the fallback link, domain only) or `null` (Outlook needs none). `warning` is `null` or a short string (Gmail: `App passwords need 2-step verification, and Google can stop allowing them. New mail then stops syncing, but everything already backed up stays.`). Errors: `no_mail_servers`, `provider_unsupported`. For `generic`, `server` is Luna's best guess and `signin` is `password`.

`POST /setup/test` body `{ "address", "signin", "password"?: string, "host"?: string, "port"?: number, "security"?: "tls", "trust_fingerprint"?: string }` returns 200 `{ "steps": [{ "label": "Reached the server", "ok": true }, { "label": "Signed in", "ok": true }, { "label": "Found 9 folders", "ok": true }], "folders": [{ "name": "Inbox", "role": "inbox", "count": 12408 }] }`, or an error with extra field `"steps"` listing the steps reached and the failing step with `"ok": false`, and for `certificate_not_trusted` an extra `"fingerprint": "4F:A1:9C:E2:..."`. Testing stores nothing.

`POST /setup/microsoft/start` returns `{ "user_code": "K7QP-M2XD", "verify_url": "https://microsoft.com/devicelogin", "expires_in": 900, "interval": 5 }`. `POST /setup/microsoft/poll` returns `{ "status": "waiting" | "done" | "expired" | "denied" }`; when `done` the refresh token is already saved.

`PUT /setup/finish` body `{ "address", "provider", "signin", "password"?, "host"?, "port"?, "security"?, "trust_fingerprint"?, "folders": ["Inbox","Sent"], "schedule": "1h", "index_search": true, "index_ocr": true, "index_photos": true }` saves credentials and settings, flips `state` to `ready`, starts the first sync, returns `{ "ok": true }`. `PUT /setup/credentials` body `{ "password" }` or `{}` (Microsoft: runs after a `done` poll) replaces the credential and clears `reconnect`.

`GET /settings` and `PUT /settings` use `{ "folders": ["Inbox","Sent"], "schedule": "1h", "paused": false, "index_search": true, "index_ocr": true, "index_photos": true }`. `GET /folders` returns `[{ "name": "Inbox", "role": "inbox", "selected": true, "count": 12408, "unread": 12 }]` (all folders on the account as last seen, selected or not).

`POST /sync` returns 202 `{}`. `POST /stop` (forget the credential, stop syncing, keep the file) returns `{ "ok": true }`.

Mail:

`GET /conversations?folder=Inbox&q=&from=&year=&flat=0&offset=0&limit=50` returns `{ "total": 12408, "items": [{ "id": 981, "thread": "t_ab12", "subject": "Kitchen quote and timeline", "snippet": "Thanks for the call...", "people": [{ "name": "Maria Chen", "addr": "maria@chenbuilds.example" }], "count": 3, "date": 1764229000, "unread": true, "has_attachments": true, "folder": "Inbox", "pending_delete": false }] }`. `id` is the newest message in the conversation; `flat=1` returns one item per message with `count: 1`. `q` is a words-and-meaning search inside this file.

`GET /message?id=981` returns `{ "id": 981, "thread": "t_ab12", "subject", "from": { "name", "addr" }, "to": [{ "name", "addr" }], "cc": [], "date": 1764229000, "folder": "Inbox", "text": "plain text body", "html": "<sanitized html or null>", "attachments": [{ "id": 55, "name": "quote-v2.pdf", "mime": "application/pdf", "size": 217088, "inline": false }], "left_folder": null, "pending_delete": false, "thread_ids": [981, 940, 912] }`. `left_folder` is `null` or `{ "folder": "Inbox", "at": 1759500000 }`. `html` is sanitized on the server (scripts, remote images and remote styles stripped) so the client may render it inside a sandboxed iframe.

`GET /message/raw?id=981` returns the `.eml` bytes with `Content-Disposition: attachment`. `GET /attachment?id=55` returns the bytes. `GET /attachment/thumb?id=55` returns a small image or 404. `POST /attachment/save` body `{ "id": 55, "dest_drive_id": "d1", "dest_dir": "Documents" }` returns `{ "saved_path": "Documents/quote-v2.pdf" }` (adds " (2)" on a name clash).

Views:

`GET /people?q=&sort=count|recent|name` returns `[{ "key": "maria@chenbuilds.example", "name": "Maria Chen", "addrs": ["maria@chenbuilds.example","maria.chen@example.com"], "count": 412, "attachments": 38, "first": 1552000000, "last": 1764229000 }]`. `GET /people/detail?key=...` returns the same object plus `"per_year": [{ "year": 2019, "count": 31 }]` and `"often_with": [{ "key", "name" }]`. `POST /people/merge` body `{ "keys": ["a@x","b@y"] }` returns `{ "ok": true }` (stored in `meta` as a JSON map; not part of the staged-delete flow).

`GET /attachments?kind=all|pdf|image|document|other&from=&year=&sort=newest|oldest|size&offset=0&limit=60` returns `{ "total": 9730, "items": [{ "id": 55, "name": "quote-v2.pdf", "mime": "application/pdf", "size": 217088, "message_id": 981, "from_name": "Maria Chen", "date": 1764229000, "has_thumb": true }] }`. Inline images are never listed.

`GET /subscriptions?sort=space|count|recent` returns `[{ "key": "news@dailybrief.example", "name": "The Daily Brief", "addr": "news@dailybrief.example", "count": 1840, "bytes": 222298112, "last": 1764374400, "unsubscribe_url": "https://example/unsub" | null, "pending_delete": false }]`. The `unsubscribe_url` is only an `http(s)` URL from `List-Unsubscribe`, never a `mailto:`.

`GET /events?from=1761955200&to=1764547200` returns `[{ "id": 7, "title": "Flight to Oslo", "starts": 1762411200, "ends": 1762418400, "all_day": false, "location": "Gate B12, Terminal 2", "message_id": 981, "source": "Rail Co and Air Nord mail" }]`.

`GET /storage?by=sender|year|folder|largest` returns `{ "file_bytes": 13314398208, "reclaimable_bytes": 1181116006, "messages": 48212, "attachments": 9730, "rows": [{ "key": "news@shopright.example", "label": "ShopRight Deals", "count": 1203, "bytes": 406847488, "pending_delete": false }] }`. For `largest`, `key` is a message id as a string and `label` is its subject.

`GET /left?folder=&year=&offset=0&limit=50` returns `{ "total": 214, "items": [{ "id": 700, "from_name": "Landlord", "from_addr": "...", "subject": "Notice of rent change", "folder": "Inbox", "left_at": 1759500000, "pending_delete": false }] }`.

Staged deletes (the frame's Save commits them):

`GET /deletes` returns `{ "message_ids": [981, 982], "count": 2, "bytes": 123456 }`. `POST /deletes` body `{ "message_ids": [..] }` or `{ "sender": "news@dailybrief.example" }` or `{ "left": true }` (everything in Left your folders) stages them and returns `{ "added": 311, "count": 312, "bytes": 24117248 }`. `POST /deletes/remove` with the same bodies unstages. `POST /deletes/commit` removes blobs, writes tombstones, compacts when worthwhile and returns `{ "removed": 312, "freed_bytes": 24117248 }`. `POST /compact` ("Free up space") returns `{ "freed_bytes": 1181116006 }`.

## 4. Tasks

Waves run in order; tasks inside a wave run in parallel. A task starts only when everything in its "needs" column is committed. Sizes: S under 150 lines, M under 500, L over.

### Wave 0: scaffolding (the lead does this, one commit, before any agent starts)

Rust ignores a file nobody declares, so without this wave an agent's code is never compiled and `./ci check -r` passes on nothing. The lead:

1. Adds `pub mod mailbak;` to `crates/lunad/src/lib.rs` (after `pub mod jobs;`), `pub mod container;` to `crates/lunad/src/files/mod.rs`, and `pub mod mailbak;` plus `.merge(mailbak::router())` (next to `forms::router()`) to `crates/lunad/src/api/mod.rs`.
2. Creates every file below as a stub whose first line is `// Owned by task <id>.`, and writes every `mod` declaration, so no two agents ever edit the same `mod.rs`: `mailbak/mod.rs` (declares `schema errors provider dns imap store mime registry auth sync commit scheduler`), `mailbak/imap/mod.rs` (declares `wire client tls`), `mailbak/auth/mod.rs` (declares `password microsoft`), `api/mailbak/mod.rs` (declares `setup mail views deletes settings` and has `pub fn router() -> Router<AppState> { Router::new() }`), and empty files for every module those declare, plus `files/container.rs`. Stubs may use `#![allow(dead_code)]` until their task lands.
3. Adds to `luna/Cargo.toml` `[workspace.dependencies]` and to `crates/lunad/Cargo.toml`: `mail-parser`, and `rustls` and `webpki-roots` pinned to the versions already in `Cargo.lock` (look them up there).
4. Creates empty `NEEDS.md` beside this file and empty stubs for the web files named in the UI tasks (`components/files/mailbak/**`, so imports resolve).
5. Runs `./ci check -r` and commits as `chore(luna): scaffold the email backup modules`.

After this, each task owns only the files it names. If a task needs another `mod`, it goes in `NEEDS.md` and the lead adds it.

### Wave A: foundations (no dependencies)

| Id | Task | Files you own | Size |
|---|---|---|---|
| A1 | Schema module | `crates/lunad/src/mailbak/schema.rs` | S |
| A2 | Error taxonomy | `crates/lunad/src/mailbak/errors.rs` | S |
| A3 | Provider table | `crates/lunad/src/mailbak/provider.rs` | M |
| A4 | DNS MX client | `crates/lunad/src/mailbak/dns.rs` | M |
| A5 | IMAP wire parser | `crates/lunad/src/mailbak/imap/wire.rs` | M |
| A6 | File kind and create kind | `luna/web/src/lib/fileKinds.js`, `lib/createKinds.js`, their `.test.js` files | S |
| A7 | Web data layer | `components/files/mailbak/api.js`, `queries.js`, `format.js` (+ tests) | M |
| A8 | Fake lunad | `dev/fake/mailbak.js`, `dev/fake/handlers/mailbak.js`, one line in `dev/fake/handlers/index.js`, one entry in `dev/contract/known-gaps.js` | L |
| A9 | Frame extension | `components/files/FullscreenEditorFrame.jsx`, its test file | S |

### Wave B: backend core

| Id | Task | Needs | Files | Size |
|---|---|---|---|---|
| B1 | Store | A1 | `mailbak/store.rs` | L |
| B2 | MIME | A1 | `mailbak/mime.rs` | L |
| B3 | Registry | A1 | `mailbak/registry.rs`, `drives/drive_db.rs` (the one table), and the call sites of the move and delete hooks (grep `drive_backup::ops` for `on_moved` and `delete` and add the mailbak call beside each) | M |
| B4 | IMAP client | A2, A5 | `mailbak/imap/client.rs`, `imap/tls.rs` | L |
| B5 | Credentials | A2 | `mailbak/auth/password.rs`, `secrets.rs` (extend) | M |
| B6 | Microsoft sign-in | A2, B5 | `mailbak/auth/microsoft.rs` | M |

### Wave C: engine and API

| Id | Task | Needs | Files | Size |
|---|---|---|---|---|
| C1 | Sync engine | B1, B2, B4, B5 | `mailbak/sync.rs` | L |
| C2 | Job and scheduler | C1, B3 | `jobs.rs` (new job kind), `mailbak/scheduler.rs` | M |
| C3 | Commit and compact | B1 | `mailbak/commit.rs` | M |
| C4 | API: setup routes | A3, A4, B4, B5, B6, B3 | `api/mailbak/setup.rs` | L |
| C5 | API: mail and views routes | B1, B2 | `api/mailbak/mail.rs`, `api/mailbak/views.rs` | L |
| C6 | API: deletes, settings, status | B1, B3, C3 | `api/mailbak/deletes.rs`, `api/mailbak/settings.rs` | M |

### Wave D: virtual entries and indexing

| Id | Task | Needs | Files | Size |
|---|---|---|---|---|
| D1 | Container reader | B1, B2 | `files/container.rs`, and the minimum call sites in `files/index.rs` and `files/dav_fs.rs` where directory listings and file reads happen | L |
| D2 | Name and text search | D1 | `files/search.rs` | M |
| D3 | Content indexer | D1 | `files/content/indexer.rs` | L |
| D4 | Photos from attachments | D1 | `photos/photos_indexer.rs` | M |
| D5 | Exclusion marker | D1 | `photos/mod.rs` (`folder_excluded`) and the code that writes and reads that marker (grep `folder_excluded`) | M |
| D6 | Health check rows | D3 | `system/system_health.rs` | S |

### UI waves (run beside waves B to D, against the fake lunad)

Component-level specs are in `UI-SPEC.md` section 5. Needs: A6, A7, A8, A9 for all of them.

| Id | Components | Spec |
|---|---|---|
| U1 | shared bits: `Avatar`, `SyncPill`, `PendingBanner`, `FilterChips`, `ViewHeader`, `DeleteConfirm` | UI-SPEC 5.1 |
| U2 | step components: `AccountStep`, `SignInStep` (+ `AppPasswordForm`, `MicrosoftCode`, `ServerDetails`, `SignInFailure`), `TestStep`, `FoldersStep`, `ScheduleStep`, `SearchStep` | UI-SPEC 5.2 |
| U3 | `Wizard`, `SettingsView`, `ReconnectView` | UI-SPEC 5.3 |
| U4 | `MailView` (`FolderPane`, `ConversationList`, `ReadingPane`, `MessageBody`) | UI-SPEC 5.4 |
| U5 | `PeopleView` | UI-SPEC 5.5 |
| U6 | `AttachmentsView` | UI-SPEC 5.6 |
| U7 | `SubscriptionsView` | UI-SPEC 5.7 |
| U8 | `CalendarView` | UI-SPEC 5.8 |
| U9 | `StorageView` | UI-SPEC 5.9 |
| U10 | `LeftView` | UI-SPEC 5.10 |
| U11 | `MailbakShell` (`TopStrip`, `ViewTabs`, `PhoneNav`, `MoreSheet`) and `MailbakEditor`, plus the `FileViewer.jsx` wiring | UI-SPEC 5.11 (needs U1 to U10 merged) |

### Wave E: release

| Id | Task | Files |
|---|---|---|
| E1 | Licences and AGENTS notes | `luna/AGENTS.md` (add a short "Email backup" bullet), the licence record for `mail-parser` |
| E2 | As-built design note | `luna/docs/email-backup/DESIGN.md` |

## 5. Backend task notes

Each note lists what a reviewer will look for. Every Rust task ends with unit tests inside the module (`#[cfg(test)] mod tests`).

**A1.** `schema.rs` (the module is declared for you in Wave 0) has `pub fn create(conn: &Connection) -> rusqlite::Result<()>`, `pub fn open(path: &Path) -> Result<Connection, MailbakError>` (zero-byte or missing file: create the schema; wrong `user_version`: error) and `pub fn open_readonly(path)`. Tests: zero-byte file initialises; second open does not recreate.

**A2.** `pub enum MailbakError` with one variant per code in 3.1 (`NoMailServers { domain }`, `CannotReachServer { host }`, and so on) plus `Internal(String)`. `fn code(&self) -> &'static str`, `fn status(&self) -> StatusCode`, `fn message(&self) -> String` using the exact strings in 3.1. `impl From<rusqlite::Error>` maps to `Internal`. Tests: every variant has a non-empty message with no placeholder braces left.

**A3.** `pub struct Provider { id, name, imap_host, imap_port, signin, help_url, warning, unsupported }`. `pub fn for_mx_host(host: &str) -> Provider` matches by suffix: `aspmx.l.google.com` and `*.googlemail.com` and `*.google.com` to gmail; `*.mail.protection.outlook.com` to outlook; `*.messagingengine.com` to fastmail; `*.mail.icloud.com` and `mx*.mail.icloud.com` to icloud; `*.yahoodns.net` and `*.yahoo.com` to yahoo; `*.protonmail.ch` and `mail.protonmail.ch` to proton (unsupported); anything else to generic. `pub fn chatgpt_help(provider_name: &str) -> String` returns `https://chatgpt.com/?prompt=how%20to%20get%20imap%20app%20password%20<percent-encoded name>` and takes only the provider's domain, never the user's address. Help links exactly as in PLAN.md section 3 (P2). Hosts: Fastmail `imap.fastmail.com:993`, Gmail `imap.gmail.com:993`, iCloud `imap.mail.me.com:993`, Yahoo `imap.mail.yahoo.com:993`, Outlook `outlook.office365.com:993`. Tests: each suffix; unknown suffix is generic; chatgpt link has no `@`.

**A4.** `pub fn lookup_mx(domain: &str, timeout: Duration) -> Result<Vec<Mx>, MailbakError>`. Read `/etc/resolv.conf` `nameserver` lines (fallback `1.1.1.1`). Build a DNS query by hand (header, one question, type 15 class 1), UDP first, retry over TCP if the TC bit is set. Parse answers including name compression pointers (cap pointer hops at 16). `Mx { preference: u16, host: String }`. No records, NXDOMAIN, or a single `0 .` record gives `NoMailServers`. Also `lookup_srv(name)` (type 33) and `fetch_autoconfig(domain)` (HTTPS GET of `https://autoconfig.<domain>/mail/config-v1.1.xml`, parse `incomingServer type="imap"` hostname, port, socketType) for the generic provider. Tests: parse captured response bytes (embed hex in the test); compression pointer loop is rejected.

**A5.** Pure functions, no I/O: `parse_line(&[u8]) -> Response` handling tagged and untagged responses, `parse_list(line) -> Folder { name, delimiter, attrs }` (modified UTF-7 folder names decoded), `parse_fetch_header(...)`, `parse_search(line) -> Vec<u32>`, and a literal reader state machine (`{1234}\r\n` then 1234 bytes). Caps: line 64 KiB, literal 64 MiB (a bigger message is skipped with a logged reason, never an allocation). Tests with real transcripts including a folder name with non-ASCII characters and a literal containing `\r\n`.

**A6.** Add `mailbak` to `fileKinds.js` the same way `FORM_EXT` is done (`MAILBAK_EXT = new Set(["lunamailbak"])`, `isMailbakFile(name)`, kind `"mailbak"`, include it in the `OpenableKind` typedef; do NOT add it to `viewerNeedsSession` (the mail routes resolve by `drive_id` and `path`, they need no editor session)). Add a create kind in `createKinds.js`: id `mailbak`, label `Email backup`, group `Files`, icon `Mail` from lucide, `action: "create-file"`, `openAfter: "viewer"`, title `New email backup`, nameLabel `Name for this email backup`, placeholder `e.g. Fastmail.lunamailbak`, confirmLabel `Create email backup`, defaultName `Email backup.lunamailbak`, defaultExt `.lunamailbak`, `initialContent: () => new Uint8Array(0)` (check how other kinds return bytes; empty must be allowed). Extend both test files with a case each.

**A7.** `api.js`: one exported async function per route in section 3.2, using `getJson`, `postJson`, `putJson` from `../../../lib/api.js`, building the query string `drive_id` plus `path` (helper `qs(file, extra)` where `file = { driveId, path }`). The first argument of every function is `file`. These export names are fixed, because the UI tasks import them:

| `api.js` function | Route |
|---|---|
| `status(file)` | GET /status |
| `checkAddress(file, address)` | POST /setup/check-address |
| `setupTest(file, draft)` | POST /setup/test |
| `microsoftStart(file)`, `microsoftPoll(file)` | POST /setup/microsoft/start, /poll |
| `setupFinish(file, draft)` | PUT /setup/finish |
| `setCredentials(file, body)` | PUT /setup/credentials |
| `getSettings(file)`, `putSettings(file, body)` | GET and PUT /settings |
| `folders(file)` | GET /folders |
| `conversations(file, params)`, `message(file, id)` | GET /conversations, /message |
| `rawUrl(file, id)`, `attachmentUrl(file, id)`, `thumbUrl(file, id)` | return a URL string for `/message/raw`, `/attachment`, `/attachment/thumb` |
| `saveAttachment(file, body)` | POST /attachment/save |
| `people(file, params)`, `person(file, key)`, `mergePeople(file, keys)` | GET /people, /people/detail, POST /people/merge |
| `attachments(file, params)` | GET /attachments |
| `subscriptions(file, params)` | GET /subscriptions |
| `events(file, from, to)` | GET /events |
| `storage(file, by)` | GET /storage |
| `left(file, params)` | GET /left |
| `deletes(file)`, `stageDeletes(file, body)`, `unstageDeletes(file, body)`, `commitDeletes(file)` | GET /deletes, POST /deletes, POST /deletes/remove, POST /deletes/commit |
| `compact(file)`, `syncNow(file)`, `stopSyncing(file)` | POST /compact, /sync, /stop |

`queries.js` export names (fixed): `useStatus`, `useFolders`, `useSettings`, `useConversations` (infinite query, 50 per page), `useMessage`, `usePeople`, `usePerson`, `useAttachments` (infinite, 60 per page), `useSubscriptions`, `useEvents`, `useStorage`, `useLeft` (infinite, 50 per page), `useDeletes`, and the mutation hooks `useStageDeletes`, `useUnstageDeletes`, `useSyncNow`, `useCompact`. Each hook takes `file` first. Every mutation invalidates the affected queries and the `status` and `deletes` queries. `queries.js`: hooks from `@tanstack/react-query` with the keys `["mailbak", driveId, path, "<route>", params]` and an `invalidateAll(queryClient, file)` helper; the status query polls every 5 seconds while `running` is true and every 60 seconds otherwise. `format.js`: `formatBytes(n)` (`212 KB`, `1.2 MB`, `12.4 GB`, base 1024, one decimal above 1 MB), `formatWhen(unix, now)` (`Today`, `Yesterday`, `Nov 27`, `Nov 27, 2025` when not this year), `formatAgo(unix, now)` (`4 min ago`, `2 hours ago`, `Yesterday`), `initials(name)` (two letters). Tests for all three format helpers.

**A8.** `dev/fake/mailbak.js` builds a believable world for ONE account: 60 conversations across Inbox, Sent, Projects and Receipts, the six people and eight attachments from the sketches, five subscription senders, 7 calendar events in November 2026, 214 left-your-folders rows (generate), storage rows from the sketches. `handlers/mailbak.js` registers every route in 3.2 with `get/post/put/del` from `../engine.js`, mutating `world.mailbak` so staged deletes, settings, and sync state actually change. Support the scenario switch `world.mailbak.state` (`setup`, `ready`, `reconnect`) and provider simulation by address: `@gmail.com` gives gmail with the warning, `@outlook.com` gives outlook, `@proton.me` gives `provider_unsupported`, `@notarealdomain.invalid` gives `no_mail_servers`, anything else gives fastmail; the password `wrong` fails with `sign_in_refused`; host `bad.example` fails with `cannot_reach_server`. Add one line to `known-gaps.js` for each new route key with the reason `New route; the contract fixture is rewritten by a full luna run.` (follow the existing `skip` entries in `dev/contract/cases.js` if that is where routes are skipped; read both files first). Do not edit `lunad-responses.json`.

**A9.** Add an optional prop `menuItems` to `FullscreenEditorFrame`: `Array<{ value, label, icon?, note?, sub?, disabled?, onSelect: () => void }>`. In the mobile `menuOptions`, insert them after Save and before Share; in `onMenuPick`, call the matching `onSelect`. Desktop rail ignores them (editors put desktop actions in their own chrome). Update the JSDoc and `propTypes`. Add one test: opening the phone menu shows the extra items and picking one calls `onSelect`. Do not change any other behaviour.

**B1.** `Store` wraps a `Connection`. Methods: `settings()/set_setting`, `folders()`, `upsert_folder`, `insert_message(&NewMessage) -> i64` (skip if tombstoned), `mark_left(folder_id, uids_present)` (sets `left_folder_at` for held messages of that folder that are no longer on the server, never deletes; clears it again if the message reappears), `update_flags`, queries behind every GET in 3.2 (conversations grouped by `thread_key`, people derived from header columns, subscriptions grouped by `list_id` or `from_addr`, storage groupings, left list), `stage_deletes`, `unstage`, `pending()`. Writes happen in short transactions of at most 200 messages. Readers use `open_readonly`. Tests with an in-memory file for each grouping query.

**B2.** `parse(raw: &[u8]) -> ParsedMessage { headers, text, html, attachments: Vec<AttachmentMeta>, events: Vec<Event>, thread_key }`. `thread_key` is the root of `References`/`In-Reply-To` else the normalised subject plus the participants. `clean_text(parsed) -> String` strips HTML, quoted reply lines and signatures. `sanitize_html(html) -> String` removes scripts, forms, remote images and remote styles. `export_eml(raw_zstd) -> Vec<u8>`. `extract_ics(bytes) -> Vec<Event>`. Compression is `zstd` at level 3 (already in the workspace: check `Cargo.toml` and reuse). Tests: a multipart/alternative message, an attachment with a non-ASCII filename, an `.ics` invite.

**B3.** The registry table in the drive microdb: `mailbaks(file_id TEXT PRIMARY KEY, rel_path TEXT NOT NULL, created_by TEXT NOT NULL, schedule TEXT NOT NULL DEFAULT '1h', paused INTEGER NOT NULL DEFAULT 0, last_result TEXT, last_error TEXT)`. Functions: `register`, `on_moved(old, new)`, `delete(file_id)`, `list()`, `rebuild_from_scan(drive_root)` (finds `*.lunamailbak`, reads `meta.file_id`). Model the hooks on `backup/drive_backup/ops.rs` and the rebuild on `rebuild_from_manifests`. Deleting an entry also deletes its credential file (call B5's `remove`).

**B4.** `Client::connect(host, port, tls_policy, timeout)` where `tls_policy` is `WebPki` or `PinnedFingerprint(String)`; blocking I/O. Methods `login`, `authenticate_xoauth2`, `capability`, `list`, `examine`, `uid_search`, `uid_fetch_headers`, `uid_fetch_body`, `logout`. Timeouts: connect 15 s, read 60 s. Map I/O and TLS errors to `MailbakError` (`CannotReachServer`, `CertificateNotTrusted { fingerprint }`, `SignInRefused`). Tests use a scripted fake server on a local TCP socket without TLS behind a `Transport` trait.

**B5.** `Credential` enum `{ Password(Zeroizing<String>), MicrosoftRefresh(Zeroizing<String>) }`. `secrets.rs` gets `save_mail_credential(data_dir, file_id, &Credential)`, `load_mail_credential`, `remove_mail_credential`, with the atomic-write pattern and mode 0600 already used in that file. Tests: file mode is 0600; a second save replaces atomically.

**B6.** Device-code flow against `https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode` and `.../token`, scope `offline_access https://outlook.office.com/IMAP.AccessAsUser.All`, client id in one `const MS_CLIENT_ID: &str` with a `// TODO(register-entra-app)` comment and a placeholder GUID. Functions `start() -> DeviceCode`, `poll(&DeviceCode) -> PollResult`, `refresh(token) -> AccessToken`, and `xoauth2_string(user, access_token)`. Every new refresh token is saved before use. Tests parse recorded JSON bodies.

**C1.** `sync_file(ctx, file) -> SyncResult`: open store; load credential (missing: set `needs_reconnect`); connect; for each selected folder: `EXAMINE`, compare `UIDVALIDITY` (changed: reset that folder's `last_uid` and re-match by Message-ID, never delete), `UID SEARCH` for new UIDs above `last_uid`, fetch in batches of 50 under the 64 MiB literal cap, parse (B2), insert (B1), commit per batch, refresh flags, then `mark_left`. Pause when free memory is low and sleep 50 ms between batches (copy the pattern in `files/content/indexer.rs`). Honour tombstones. On a credential-class error set the file to `reconnect` and stop; never loop. Tests with the scripted server from B4.

**C2.** A new job kind in `jobs.rs` named `mailbak_sync`; a scheduler tick (every 60 s) that walks mounted drives' registries and enqueues any file whose schedule is due and which is not paused or in `reconnect`; at most one sync at a time on this Luna; runs as the registry's `created_by` account. Expose `running(file_id)` and `next_run(file_id)` for `/status`.

**C3.** `commit_pending(store) -> CommitResult { removed, freed_bytes }`: in batches of 200, write tombstones, delete message rows (attachments and events cascade), clear `pending_deletes`; afterwards `PRAGMA incremental_vacuum` when free pages exceed 15 percent of the file. `compact(store) -> freed_bytes` does the vacuum alone. Tests: tombstoned message is not re-inserted; file shrinks.

**C4 to C6.** One route file per group, shaped like `api/forms.rs` (`Query` structs with `drive_id` and `path`, permission checks through `auth::has_cap` with `CAP_VIEW` or `CAP_EDIT`, errors through `json_error_code` using `MailbakError`). Each handler is thin: it opens the store through a shared helper `open_file(state, user, drive_id, path, cap)` that resolves and checks access once. Register everything in `api/mailbak/mod.rs` as `pub fn router() -> Router<AppState>` and merge it in `api/mod.rs` next to `forms::router()`. The sync state, `running`, `next_run_at` and `pending_deletes` in `/status` come from C2 and B1.

**D1 to D6.** The detailed approach is PLAN.md P5. Hard rules: the container reader's paths look like `Fastmail.lunamailbak/Inbox/<message id>/quote.pdf`; access resolves to the container file; nothing in the file layer may assume a virtual entry exists on disk; a `-journal` file next to a `.lunamailbak` is never indexed or backed up as a user file (check `backup/scope.rs`, `is_sqlite_scratch`). Do D1 first and have its author write the trait the others use into `files/container.rs` before D2 to D6 start.

## 6. When you are blocked

Do not ask the person. Finish the part you can, leave a `// BLOCKED(<task id>): <what is missing>` comment where the missing piece goes, add a line to `NEEDS.md`, and say so in your report.

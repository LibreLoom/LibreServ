# Inventory and review map: Luna 0.0.12 to HEAD

Worktree root: `/home/plainskill/.local/share/opencode/worktree/d1a723/calm-harbor`
Range: `luna/v0.0.12` (5e8119744, 2026-11-29) .. `0850cd91b` (2026-12-01).
145 commits (129 non-merge), 488 files: 224 added, 259 modified, 5 deleted, +77,812 / -3,871.
Authors: 133 `Max "plainskill" Luecke`, 7 `Max Luecke` (merges), 3 `lock-bot`, 2 `docs-bot`.
Read/grep only; no build or test was run. Counts below are from `git diff --shortstat` scoped by path,
so clusters overlap where one file serves two features.

## 1. Feature clusters

| # | Cluster | Representative commits | Commits | Files | Lines (approx) | Dates |
|---|---|---|---|---|---|---|
| 1 | Email backup, daemon (`mailbak/*`, `api/mailbak/*`) | 600cbd94e, 62beb027f, aea4845e3, 764a7c7ce, a5050d0c6, dfab71209, cbe65151d, b03530b10; fixes 91cac1d74, 146b60b05, a3c30c6ea, cf6f832e2, 2e3ea95d6, 8fbbcabf7, e13cdedb9 | ~15 | 24 modules (18 `mailbak/`, 6 `api/mailbak/`) | +18,200 / -730 | 11-29..12-01 |
| 2 | Email backup, web + fake (`web/src/components/files/mailbak/`, `dev/fake/mailbak.js`) | 896ae3808, dfab71209, cbe65151d, 337f1a394, 1c421e5d0; fixes 726066bb1, 440d161cd, 8c61f8700, e245197ee, 7d949414a | ~11 | 84 (42 of them new tests) | +11,050 / -1,550 | 11-29..12-01 |
| 3 | Forms parity, daemon (`api/forms.rs`, `api/forms/*`) | 49f5ed4f9, 04bb62ae1, fd7b2fb1c, 472eea550, e56675afd, 578fa9a2c, a7f8856c3, fd6597718, 84b0143ca, 086998bed, c00291ec6, da1a8e3ca, a0d455fd7, f6e7e1042, 454fa6600, 56f789c75, 49637889a, ad1a40980, d2f733f93, 93063cc61, 34e915211, 37a6008d6, c0d318894, fa82a5ded, ec83e4b0e, 6a41d3be8, f33978ebf | ~34 | 11 | +11,100 / -280 | 11-29..11-30 |
| 4 | Forms parity, web (`components/files/forms/`, `lib/form*`) | same waves plus 323c86fc6, 631ca3fb4, 369a32d33, df8717d4d, c0046e1bb, 9cacd7987 | (same) | 59 (30 new tests) | +13,860 / -580 | 11-29..12-01 |
| 5 | Forms payments (subset of 3/4) | e56675afd, 086998bed, c0d318894, fa82a5ded, ec83e4b0e, 6a41d3be8, 6eacd7f96, df8717d4d | ~8 | ~10 | +3,200 / -120 | 11-29..12-01 |
| 6 | Mail search/index, virtual mail files, virtual photos | 337f1a394, 1c421e5d0, 2707f83bf, 2e3ea95d6, 91cac1d74, b03530b10 | 6 | 9 core (`files/search.rs`, `files/content/*`, `photos/*`, `api/search.rs`) | +2,540 / -25 | 11-29..11-30 |
| 7 | Luna Connect: per-Luna share links, step-up, Nightmail | 887ebe9be, 28fba9eea, 11b7ba098, 423209c77, b423a5d2c, f13817f4c, 2fcb5e846, 67c123226, 0f41469dd | ~9 | 60 `connect/` + 7 `sol/connect/` | +2,390 / -1,390 | 11-29..12-01 |
| 8 | Secrets store (mail creds, Stripe key seal, offsite seed, backup keys) | 6eacd7f96, 94aca73c0, 3f8b41b53 | 3 | 10 | +1,400 / -160 | 12-01 |
| 9 | Mermaid in Markdown | b14df0742 (+ merge fbeab72df) | 2 | 14 | +980 / -8 | 11-29 |
| 10 | Recents / drives fixes | f6e2c31c6, a29d4490c, b83306ae0, 1dbc61947, 51fc4ce87, 0a373d60e, a97ef51af, bcfa98b8d, 20cdc0ee5 | ~9 | ~12 | +600 / -450 | 11-29..11-30 |
| 11 | Drive-check notices | 64002b9f5 | 1 | 12 | +828 / -75 | 11-29 |
| 12 | Mobile (Android) | 466d04ce8, 8505e70e5, ed249a55d, 2004f27a2, 6d10eca87, 91a7190f1 | 6 (+1 merge) | 29 | +604 / -128 | 11-29..11-30 |
| 13 | Desktop | b070da1d3 (docs-bot, README only) | 1 | 1 | +1 / -1 | 11-29 |
| 14 | OS build perf + release engine | 68c6c9abb | 1 | 10 | +276 / -15 | 11-29 |
| 15 | Release / CI / deps | b423a5d2c (connect 0.0.8), lock-bot 4613a9034, abccb191f, cbeaaa745; merges b3ecd15ce, 0ffc290a3, ec3b800e8 | ~6 | 20+ lockfiles | +90 / -70 | 11-29..12-01 |
| 16 | EuroOffice modern themes | 0d0f29268 (+ merge 5bfe18525) | 2 | 2 | +19 / -2 | 11-30 |
| 17 | Connect UI: one pairing card | d7498ca8a (+ merge bc92cb715) | 2 | 8 | +208 / -387 | 11-29..11-30 |
| 18 | Docs / plans / bot docs | 2b22bf65f, 48d6f4835, bba6bc832, 1ab923382, 4985edc7c, 33fffc615, 864573499, dbe890bcc, 35b993357, ce12e4544, 427f3ab56, 891b04446, cdb2f838f, be2a76899..dbf383832, 3b292a15a, 129133147, 3dbfb9a11, 06bca7414, 11c54901c, cb4ff6bda, 537f8bcd5, b070da1d3 | ~22 | 13 (+ moved planning files) | +650 / -40 | 11-29..12-01 |

Biggest single drops: 49f5ed4f9 (59 files, +9,704), aea4845e3 (12 files, +8,481), 764a7c7ce (44 files, +7,002),
cbe65151d (19 files, +4,695), dfab71209 (23 files, +4,635), 04bb62ae1 (+4,050), 337f1a394 (+3,861),
62beb027f (+3,455), fd7b2fb1c (+3,321), 887ebe9be (50 files, +1,742/-1,152), f33978ebf (38 files, +2,585/-986).

## 2. History hygiene and suspicious commits

- **H1. Two merges carry real feature code, not just integration.** `5e9166ae7` (merge `worktree-email-backup`,
  165 files) is where `files/mod.rs` virtual listing, `auth.rs` container cap mapping, `system_health.rs` mail
  indexing, `api/mod.rs` and the fake handlers actually landed. `6a1e35424` (merge main into forms-parity,
  368 files) contains the `jobs.rs` mailbak sync slot, `MAILBAK_SYNC` job kind, and the mail-credentials half of
  `secrets.rs`. A per-commit review that skips merges will miss both. Merge messages document conflicts:
  `6a1e35424` names conflicts in `secrets.rs`, `dev/contract/known-gaps.js`, `createKinds.test.js`.
- **H2. Other merges with resolved conflicts**: `1332c8a15` (recents: `api/files.rs`, `files/recents.rs`,
  `RecentsCard.jsx`, the dev fake and two tests differ from *both* parents, so the resolution is real work),
  `bc92cb715` (pairing card), `cb11f5665` (index status pill), `a81941bb9` (mobile private folders),
  `fbeab72df` (Mermaid), `5bfe18525` (EuroOffice). `0850cd91b` is a plain merge of `origin/main` (17 files);
  I found no file there that differs from both sides. The other six merges differ from both parents only on
  files one side deleted.
- **H3. "Tests were red on main" repairs that also change product code** (all authored 12-01, after the
  feature work):
  - `7d949414a` `test(luna)` — changes `MailView.jsx` (adds a spinner; fixes real "every folder's mail shows"
    bug) and `RemoteCategory.jsx` (hides a duplicate Device-token link for a revoked Luna), not just tests.
  - `e13cdedb9` `fix(luna)` — real fixes in `files/index.rs`, `files/mod.rs`, `mailbak/mime.rs`,
    `mailbak/store.rs`, `mailbak/schema.rs`, `container.rs` (autoconfig `sockettype` spelling, `export_eml`
    on plain blobs, 4-vs-5-column readers, `NotADirectory` on the backup file itself).
  - `df8717d4d` `test(luna)` — reorders production validation in `payment_intent_inner`
    (`api/forms.rs:4407`) and adjusts expectations (`logic.rs` reachable ids, `shape.rs` maxFiles,
    `tests.rs` refusal text). I checked `logic.rs:1129`: adding `q2` is correct, `q2` sits on the
    same page as `s1`; the old expectation was wrong. Still: a `test:` commit changing request ordering.
  - `c0046e1bb` `test(luna)` — 10 production JSX files changed (`FormBuilder`, `FormResponder`,
    `ResponderBlocks`, `PaymentInput`, `WhenInputs`, `formYDoc`, `formDocument`, ...). Mixed test-and-product.
  - `11b7ba098` `fix(luna-connect)` — three release-gate failures; `useStepUp.js` behaviour changed.
- **H4. No reverts.** `git log --grep=revert` is empty; the five deletes are renames/replacements
  (`resend.go` to Nightmail, `ShareLinkButton*` to `ShareLinksCard`, `PairingCard*` folded into
  `RemoteCategory`).
- **H5. Commits touching unrelated products**: `28fba9eea` edits `luna/`, `luna/connect/`, `sol/connect/`,
  `luna/AGENTS.md` and `docs/security-audit.md`; `887ebe9be` also edits `luna/crates/lunad` (private-open
  client) and three backup design docs; `68c6c9abb` edits `infra/release` together with `luna/os`;
  `cbeaaa745` (lock-bot) touches Sol, Luna and shared/ui lockfiles. `b070da1d3` (docs-bot) edits
  `luna/desktop/README.md`.
- **H6. Giant files (new or heavily grown)**: `api/forms.rs` 4,881; `api/forms/http_tests.rs` 3,905
  (+2,391); `mailbak/store.rs` 3,500 (all new); `components/files/forms/FormBuilder.jsx` 2,708;
  `components/files/forms/FormResponder.jsx` 2,070; `api/forms/store.rs` 2,018; `mailbak/mime.rs` 1,619;
  `mailbak/sync.rs` 1,430; `web/src/lib/formYDoc.js` 1,368; `mailbak/imap/wire.rs` 1,234;
  `mailbak/dns.rs` 1,158; `api/mailbak/setup.rs` 1,199; `mailbak/imap/client.rs` 1,083;
  `forms/FormResponder.test.jsx` 1,871.
- **H7. Generated/vendored noise**: three lock-bot commits (package-lock churn, `luna/Cargo.lock` +38);
  no vendored source. `web/src/lib/formFlow.vectors.json` (254 lines) and `formFormula.vectors.json`
  (73) are hand-maintained shared test vectors, with no generator — drift risk between the JS and Rust
  implementations. `web/src/dev/contract/lunad-responses.json` was **not** regenerated (last touched
  54c1d0a4a, 2026-11-29; zero `mailbak` entries).
- **H8. The range jumps a released tag.** `db.rs` changed `offsite_identity`/`backup_keys` in place with no
  migration (`db.rs:165`, `db.rs:184`) and `offsite_identity` is created with `CREATE TABLE IF NOT EXISTS`.
  A Luna upgraded from the 0.0.12 tag keeps `signing_seed BLOB NOT NULL`, while new code reads the seed
  from `secrets::load_offsite_seed` and inserts rows without that column (`db.rs:1671-1730`).
  Expect `NOT NULL constraint failed` on new identity writes and "Luna could not find its offsite signing
  key" for existing ones. Verify this before anything else; it is the only upgrade path in the range.

## 3. Highest-risk changed code, by category

| Category | Files / anchors | Notes |
|---|---|---|
| Auth / authz | `crates/lunad/src/auth.rs:1338,1552,1977` (virtual child maps to its `.lunamailbak`); `api/mailbak/mod.rs:108-145` (`open_file`, CAP_VIEW vs CAP_EDIT, read-only open); `api/forms.rs:1031-1065` (`member_managed_form`, `guest_managed_form` requires `CAP_EDIT` on the link); `api/forms.rs:1351` guest responses; `api/notices.rs:44` per-drive filtering | The container cap mapping is new and central: any path-normalisation gap becomes a cross-folder grant. `canonical_rel` still rejects `..` (`files/mod.rs:1625`), so the mapping is not a traversal by itself. Guest links need Write to read answers while members need only Read — intended per `AGENTS.md`, but a parity question. |
| Crypto / secrets | `crates/lunad/src/secrets.rs:111` shared 0600 writer, `:167` `root_for`, `:196` `backup_key_path`, `:236` `.expect("two parts")`, `:363` `.expect("length checked")`; `api/forms/stripe_key.rs:13,120,166`; `backup/offsite/{crypto,identity,ops}.rs`; `db.rs:1671-1900` | New: offsite signing seed and one file per backup-key version. Two `expect`s are logically unreachable but sit on request paths. `factory_reset` silently skips seed removal when `root_for` fails (`db.rs:668`). |
| Network / TLS / DNS | `mailbak/imap/tls.rs:60` `TlsStream::connect`, `:314` `PinnedVerifier` (fingerprint only, ignores chain, name and expiry by design), `:253` recording verifier; `mailbak/dns.rs:113` MX, `:155` autoconfig HTTPS fetch, `:249` hand-built UDP/TCP query + parser; `mailbak/imap/client.rs`; `mailbak/provider.rs` | Home-grown DNS wire parser (1,158 lines), no DNSSEC (documented), TOFU pinning. `Security::StartTls`/`None` exist in the model but production only ever uses `Tls` (`api/mailbak/setup.rs:148-163`). |
| Parsers / MIME / HTML | `mailbak/mime.rs:124` `parse`, `:254` `sanitize_html`, `:888` `ScanBudget`, `:902` `tag_end`, `:343` `extract_ics`; modified-UTF7 decoding at `imap/wire.rs:531`; `api/forms/xlsx.rs`; `api/forms/formula.rs`; `web/src/lib/formFormula.js` | Custom HTML sanitiser plus a second wall (`sandbox=""` iframe + CSP, `MessageBody.jsx:24`). `8fbbcabf7` fixed a quadratic scan on unterminated tags. Hand-rolled XLSX writer uses inline strings (no formula execution). Two independent formula/flow implementations must stay byte-compatible. |
| SQL | `mailbak/store.rs` (3,500 lines, 60+ queries), `mailbak/schema.rs`, `api/forms/store.rs` (2,018), `connect/internal/api/handlers/{share_links,offsite_read}.go`, `connect/internal/database/{db,schema,wrap}.go` | One `format!` query, with a server-built `where_sql` (`mailbak/store.rs:998,1020`); values parameterised. Connect adds `QueryContext`/`ExecContext` rebinding (`wrap.go:68-85`) and refuses old `share_links`/`sessions` tables at boot (`db.go:93-130`). |
| Filesystem / paths | `files/container.rs:502` `split_ref`, `:621` `segments`, `:594` `safe_segment`; `files/mod.rs:415` `list_dir_unstamped`, `:677` `mailbak_virtual_at`, `:687` `mailbak_listable_at`; `secrets.rs:109-140`; `api/mailbak/mod.rs:130` (metadata then open = TOCTOU window) | Virtual segments are validated; attachment/folder names are sanitised. `Store::open` follows a symlink at the backup path after the metadata check. |
| Payments | `api/forms.rs:4372` `payment_intent_inner`, `:2650` `verify_new_payment`, `:2685-2705` (amount/currency/form-tag check), `:3000-3067` save; `api/forms/stripe.rs:120-215`; `api/forms/stripe_key.rs`; `web/.../inputs/PaymentInput.jsx` | Server recomputes price, fetches the intent, checks `succeeded` + amount + currency + `metadata[form]` (blake3 of the form tag). Idempotency key is a fresh UUID per intent (`forms.rs:4517`) — a retry after a crash can create a second intent, but `find_by_payment`/`replay_response` covers the saved case. |
| Uploads | `api/forms.rs:1248` `member_save_sqlite` (16 MiB SQLite replacement), guest `respond_upload` / `form-picture-upload`; `api/mailbak/mail.rs:301` attachment save to a destination drive with `CAP_UPLOAD` | The SQLite editor upload is the most dangerous form endpoint; it is validated by `store::install_upload` and a revision check. |
| Schedulers / jobs | `mailbak/scheduler.rs:37` TICK 60 s, `:319` `tick` (opens every backup read-only each minute), `:240` blocking pool; `mailbak/sync.rs:49-53` memory wait / 50 ms batch pace, `:842`; `jobs.rs:47,297` one-sync slot and `Busy` | Single sync slot is a mutex, not a queue; the scheduler reconciles the registry every tick and can spin up USB drives. |
| Public / guest endpoints | lunad: `/s/{token}/…` in `api/forms.rs:152-215` (`respond`, `respond-file`, `responses`, `summary`, `export`, `payment-key` PUT/DELETE, `form-picture*`, `payment-intent`); Connect: `share_links.go` (`/share`, `/share/records/{kind}`, `/share/packs/{id}`), `private_open.go:398,408` (`/share/private/challenge|open`) | Connect share links now reach the Luna's whole encrypted store (`offsite_read.go:25` removed the `Kind`/`Value` scope); the phrase decides what decrypts in the browser, and the pack egress cap is 3× stored bytes or 2 TB (`share_links.go:268`). A link holder can download all ciphertext for one Luna. |

## 4. Test coverage map

Rust tests present in the changed modules (inline `#[cfg(test)]`, no new integration crate):

| Module | Tests | Module | Tests |
|---|---|---|---|
| `api/forms/http_tests.rs` | 66 | `mailbak/store.rs` | 19 |
| `api/forms/tests.rs` | 51 | `mailbak/dns.rs` | 17 |
| `api/forms/logic.rs` | 35 | `mailbak/provider.rs` | 15 |
| `api/forms/store.rs` | 30 | `mailbak/auth/microsoft.rs` | 15 |
| `api/forms/stripe.rs` | 20 | `mailbak/mime.rs` | 14 |
| `api/mailbak/setup.rs` | 14 | `api/forms/stripe_key.rs` | 14 |
| `mailbak/imap/wire.rs` | 12 | `api/forms/shape.rs` | 14 |
| `mailbak/sync.rs` | 9 | `mailbak/imap/client.rs` | 7 |
| `mailbak/scheduler.rs` | 7 | `files/container.rs` | 7 |
| `mailbak/commit.rs` | 3 | `notices.rs` | 4 |

New JS test files: 42 under `components/files/mailbak/` (every view, every wizard step, editor, shell),
25 under `components/files/forms/`, 10 under `web/src/lib/` (`formAnswerShape`, `formConditions`,
`formCurrency`, `formFlow`, `formFormula`, `formLogic`, `formPrefillDraft`, `formRouting`, `indexEta`,
`notices`), plus `MermaidDiagram`, `MarkdownPreview`, `markdownLivePreview`, `PhotoIndexStatus`,
`NoticesCard`, `HomeNotices`, `dev/fake/handlers/{forms,notices}`. Connect: `account_step_up_test.go`,
`stepUp.test.js`, `useStepUp.test.jsx`, `StepUpCard.test.jsx`, `VerifyEmail.test.jsx`. Mobile:
`BackupNotificationsTest.kt`. Release: `engine_test.go` build-mounts cases. Web test lines added ≈ 15,500
of 37,500; non-test web lines ≈ 22,000.

Gaps:

- **No REST contract coverage for email backup.** `web/src/dev/contract/known-gaps.js:6-38` lists 28
  `MAILBAK_ROUTES` with `path: "*"`, so no field of any mailbak route is compared, and
  `lunad-responses.json` has no mailbak entries. `GET /api/v1/search` is likewise `"*"` ("mail hits now
  carry container, message_id and subject"). The fake (`dev/fake/handlers/mailbak.js`, 840 lines) is the
  only oracle.
- **No tests at all** for: `api/mailbak/mod.rs` (route wiring, `off_thread`), `mailbak/mod.rs`,
  `mailbak/auth/mod.rs`, `mailbak/imap/mod.rs`; `api/forms/query.rs` has 3 tests for filtered queries
  but the guest half of them has no HTTP test; `web/src/lib/formDraft.js` has no test file.
- **No test ties `min_amount_minor` to `MIN_AMOUNT_MINOR`** (only `currency_exponent` has the mirrored-list
test at `shape.rs:654`); both tables agree today.
- **No test for the 0.0.12 to HEAD database upgrade** (or for the absence of a migration).
- **Test-only fixes**: none of the five repair commits is test-only; see H3. The only diff that touches
  nothing but tests/docs is the docs set in §1 row 18.

## 5. Proposed review units

| Unit | Exact paths | Key questions | Agent |
|---|---|---|---|
| U1 mailbak data layer | `luna/crates/lunad/src/mailbak/{store,schema,commit,registry,errors}.rs` | Are all queries bounded and parameterised? Does `user_version` refusal hold on a read-only open? Do staged deletes commit atomically and never delete locally without Save? Is `mailbaks` in the drive microdb reconciled on copy/move? | correctness |
| U2 mailbak sync + scheduler + jobs | `luna/crates/lunad/src/mailbak/{sync,scheduler,mod}.rs`, `luna/crates/lunad/src/jobs.rs` (mailbak sections) | Single-sync slot correctness, panic handling, memory-wait loop, UIDVALIDITY/tombstone epochs (`2e3ea95d6`), retry pacing, per-minute drive spin-up, cancellation on unmount/stop. | correctness |
| U3 IMAP wire/client/TLS/DNS | `mailbak/imap/{wire,client,tls}.rs`, `mailbak/dns.rs`, `mailbak/provider.rs`, `api/mailbak/setup.rs:280-360` | Parser bounds and allocation caps; pinned-certificate TOFU and expiry; STARTTLS/`none` paths; DNS response matching, compression loops, autoconfig parsing; credential/literal logging. | security |
| U4 MIME, sanitiser, ICS, export | `mailbak/mime.rs` | Sanitiser bypasses (`<svg>`, malformed nesting, CSS `@import`, `srcset`, entity tricks, huge inputs); `ScanBudget` adequacy; zstd bomb caps; ICS unfolding/injection; thread-key collisions. | security |
| U5 Virtual filesystem + auth mapping | `files/container.rs`, `files/mod.rs:415-720`, `auth.rs:1338,1552,1977`, `api/photos.rs`, `api/files.rs`, `files/search.rs:437-710` | Does every virtual path resolve to the container for caps? Case-insensitive names, duplicate folder names, empty file, zero-byte backup, symlinked backup, `.lunamailbak` directory, listing the backup file itself. | security |
| U6 mailbak HTTP API | `api/mailbak/{mod,mail,setup,settings,views,deletes}.rs` | CAP_VIEW/CAP_EDIT matrix per route; blocking-pool coverage (`146b60b05`); credential handling in setup (`save_mail_credential`); Microsoft device-code flow; path/drive validation; error messages not leaking provider detail. | security |
| U7 mailbak web UI + fake | `web/src/components/files/mailbak/**`, `web/src/dev/fake/{mailbak.js,handlers/mailbak.js}`, `web/src/components/files/mailbak/queries.js` | Does the fake match the daemon (see contract gap)? Optimistic updates, staged deletes, reconnect flow, deep links (`726066bb1`), polling intervals, `MessageBody` iframe. | UI |
| U8 forms core, daemon | `crates/lunad/src/api/forms.rs`, `api/forms/{store,shape,logic,formula,query,xlsx,limits}.rs` | Answer validation, hidden/required/disabled rules, routing, formula evaluation and type coercion, delete/clear semantics, XLSX/CSV output, SQLite editor, quotas. | correctness |
| U9 forms payments | `luna/crates/lunad/src/api/forms/{stripe,stripe_key}.rs`, `luna/crates/lunad/src/api/forms.rs:2650-3070,4372-4535`, `luna/web/src/components/files/forms/inputs/PaymentInput.jsx`, `.../options/PaymentOptions.jsx`, `.../PaymentKeyCard.jsx` | Can a respondent pay a different form, a hidden payment, a changed price, or replay another response's intent? Key sealing and mode checks; error text; Stripe key never sent to a browser. | security |
| U10 forms web + parity | `luna/web/src/components/files/forms/**`, `luna/web/src/lib/{formAnswerShape,formConditions,formCurrency,formDraft,formFlow,formFormula,formLogic,formPrefill,formRouting,formYDoc}.js`, the two `.vectors.json` files | JS/Rust divergence beyond the vectors; autosave and draft privacy; prefill; edit-token handling; YDoc merge and formula recalculation; design-system compliance. | UI + correctness |
| U11 secrets & offsite identity | `luna/crates/lunad/src/secrets.rs`, `db.rs:165-200,660-690,1660-1900`, `backup/offsite/{crypto,identity,ops}.rs`, `backup/drive_backup.rs`, `api/forms/stripe_key.rs` | Upgrade from 0.0.12 (H8); seed/key file permissions and atomicity; identity row without seed; factory reset and protection delete removing files; two `.expect`s; `write_private_file` temp-name collisions. | security |
| U12 Connect share links + step-up + private open | `luna/connect/internal/api/handlers/{share_links,offsite_read,private_open,account_email,account}.go`, `luna/connect/web/src/lib/stepUp.js`, `luna/connect/web/src/hooks/useStepUp.js`, `ShareLinksCard.jsx`, `StepUpCard.jsx`, `VerifyEmail.jsx`, `SharePage.jsx` | Whole-store access for a link token vs. the old scope filter; TTL/revoke/replace races; egress cap arithmetic; step-up bound to session cookie, token purposes, email rate limits; public pack streaming; ML-DSA/ML-KEM verification; no-step-up `GET /offsite/lunas` and pack route. | security |
| U13 Connect schema/migration | `luna/connect/internal/database/{db,schema,wrap,migrate_copy,migrate_sqlite_to_postgres}.go`, `luna/connect/internal/store/auto.go` | Refusing old `share_links`/`sessions` tables is a hard start failure for a live server; `email_tokens` unique `(account_id, purpose)` invalidates prior links; context-aware rebinding; `Auto.Get` missing-object semantics. | architecture |
| U14 Search/index/photos over mail | `luna/crates/lunad/src/files/search.rs`, `files/content/{indexer,query,photos,meaning,clip}.rs`, `photos/{mod,photos_indexer}.rs`, `api/search.rs` | Bounded search deadline; FTS discovery of containers by literal `"lunamailbak"`; excluding backups when search is off; virtual photo/authz; indexing cost and cancellation; excluded-folder regression (`2707f83bf`). | correctness |
| U15 Notices + recents + drives | `luna/crates/lunad/src/notices.rs`, `api/notices.rs`, `web/src/components/home/NoticesCard.jsx`, `files/recents.rs`, `api/files.rs`, `web/src/lib/recentItems.js`, `web/src/hooks/useRecentItemsTracker.js` | Per-user dismissal, TTL, duplicate suppression, drive visibility; recents migration `DELETE ... WHERE kind='drive' OR path=''` is destructive at boot; 15-item cap. | correctness |
| U16 Mermaid + Markdown | `web/src/components/files/mermaidSvg.js`, `MermaidDiagram.jsx`, `MarkdownPreview.jsx`, `markdownLivePreview.js` | XSS via `securityLevel: "strict"` + `dangerouslySetInnerHTML`; SVG cache keyed correctly (theme, chart, size); renderer lazy-loading and failure UI; very large diagrams. | security + UI |
| U17 Mobile | `luna/mobile/app/src/main/java/net/plainskill/luna/{BackupNotifications,BackupConfig,BackupPrefs,PhotoBackupWorker,WorkScheduler,FolderPickerActivity,LunaApi,SetupActivity,ShellActivity}.kt`, manifest, layouts | Picked-only photo permission semantics; private folder creation API and path handling; notification wording/state; background-use prompt gating; upload failure reporting. | correctness |
| U18 OS/release build | `luna/os/build/kernel-build.sh`, `luna/os/lib/host-podman.sh`, `luna/os/build/Containerfile.os`, `infra/ci-source/internal/release/engine/{engine,images}.go`, `infra/release/images/luna-os/build-mounts` | Kernel config pruning correctness (drivers needed to boot), cache poisoning between builds, compiler-change invalidation, `build-mounts` parsing and `label=disable` on builds, `rootfs_test.sh` assertions. | architecture |
| U19 Docs claims vs code | `luna/docs/email-backup/DESIGN.md`, `luna/docs/forms-parity/plan.md`, `luna/docs/THIRD_PARTY_MAIL_PARSER.md`, `luna/AGENTS.md` | Every invariant in `AGENTS.md` (journal mode, 0600 credentials, no deletion without Save, Connect device token, forms Read/Write) must be checked against code; design docs are claims, not evidence. | architecture |

## 6. Unfinished / flagged code

| Where | Marker | Note |
|---|---|---|
| `crates/lunad/src/api/forms/stripe.rs:9` | `#![allow(dead_code)]` + comment "Nothing calls this module yet" | Stale: the payment routes call it. Remove the allow and the comment, or a future dead-code cleanup will delete live code. |
| `crates/lunad/src/secrets.rs:236,363` | `.expect("two parts")`, `.expect("length checked")` | Panics on a corrupt/forged secrets file reaching a request path. Return an error instead. |
| `crates/lunad/src/db.rs:667-673` | `if let Ok(root) = … { remove_all_offsite_secrets(...)? }` | A failed `root_for` silently leaves the old signing seed and backup keys after factory reset. |
| `crates/lunad/src/mailbak/scheduler.rs:284` | `let _ = registry::register(...)` | Registry write failures are dropped during a manual sync. |
| `crates/lunad/src/api/mailbak/setup.rs:98` | `let _ = open_file(...)?;` | The `OpenedFile` (and its live SQLite store) is discarded immediately; looks like a leftover access check. |
| `crates/lunad/src/mailbak/sync.rs:842,844` | `thread::sleep(MEMORY_WAIT)`, `sleep(BATCH_PACE)` | Blocking sleeps on a blocking-pool thread; 15 × 2 s worst case before a batch goes ahead anyway. |
| `crates/lunad/src/mailbak/scheduler.rs:37,319` | 60 s tick opening every backup read-only | Every minute, for every backup, on every mounted drive: spin-up and metadata cost even when nothing is due. |
| `crates/lunad/src/mailbak/imap/tls.rs:314-340` | `PinnedVerifier` ignores chain, name and expiry | Deliberate and documented; a MITM on the first attempt is pinned by the user (`setup.rs:301-312` returns the fingerprint of the failed handshake). |
| `crates/lunad/src/mailbak/dns.rs:6` | "There is no DNSSEC" | Provider discovery is unauthenticated; only affects defaults the user can override. |
| `web/src/components/files/MermaidDiagram.jsx:115`, `mermaidSvg.js:218` | `dangerouslySetInnerHTML` + `securityLevel: "strict"` | The one place raw generated HTML reaches the DOM. Verify Mermaid version behaviour on malformed input. |
| `web/src/components/files/mailbak/views/MessageBody.jsx:24` | `sandbox=""` iframe + CSP `default-src 'none'` | Good second wall; confirm the CSP string is not escapable via the stored HTML. |
| `web/src/dev/contract/known-gaps.js:6-38` | 28 routes with `path: "*"`, plus `GET /api/v1/search` `"*"` | Blanket contract exemption for the largest new API. |
| `web/src/lib/formDraft.js`, `FormResponder.jsx:224-290` | localStorage drafts, payment ids, edit tokens | Never stores password/file/signature/payment answers, but does store edit tokens; any XSS in the web origin exposes them. |
| `#[allow(clippy::too_many_arguments)]` | `db.rs:703,1168,2171`, `auth.rs:1866`, `photos_indexer.rs:1185`, `backup/offsite/run.rs:409`, and others | All pre-existing; none added in this range. |
| Ignored tests | `files/tests.rs:957`, `files/search.rs:1893`, `backup/offsite/crypto.rs:720`, `backup/offsite/fixture.rs:681` | Benchmarks/fixture regenerators only, all pre-existing. No new `#[ignore]`, no `.skip` added. |
| `infra/ci-source/internal/release/engine/engine.go:171-176` | `--security-opt label=disable` whenever a build mount exists | Disables SELinux labelling for the whole image build, not just the mount. |

Checked and **not** found: `todo!` / `unimplemented!` / `unreachable!` in product code (only `panic!` inside
`#[cfg(test)]` in `mailbak/schema.rs`, `auth/microsoft.rs`, `api/forms/formula.rs`); no `unsafe` block and no
`#[allow(...)]` in the mailbak/forms modules beyond clippy lints; no disabled test in the new suites.

## 7. Uncertainty

- Cluster file/line counts overlap (`files/container.rs`, `files/search.rs`, `api/forms.rs` are shared), so
  the table's totals exceed the 488-file diff by a modest amount.
- "Commits per cluster" is a path-filter count; merges are excluded from it.
- H1's claim that code "arrived in a merge" is based on `git diff <merge>^1 <merge>` and the merge message;
  the same lines may also exist on the branch tip before the merge, in which case only the integration is new.
- `luna/connect` uses `crypto/mldsa`; I did not verify its API shape against the real Go toolchain, only
  that both halves (Ed25519 + ML-DSA-65) are required by `private_open.go:70-92`.
- The 0.0.12 upgrade failure in H8 is reasoned from the schema and insert statements; it was not reproduced.

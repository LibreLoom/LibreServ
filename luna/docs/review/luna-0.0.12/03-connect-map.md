# Connect and Nightmail recon

Read-only recon for `luna/v0.0.12..HEAD` (`5e8119744..0850cd91b`). Reviewed `luna/connect` plus the touched `sol/connect` files. No builds or tests were run; line numbers are at HEAD. Key range commits: `887ebe9be` (per-Luna share links + step-up), `28fba9eea` (Nightmail), `67c123226` (B2/private-scope fix), `f13817f4c` (backup cards), `2fcb5e846` (hide backups until stored).

## 1. Endpoints and web routes

| Method / path | Handler | Auth / gate | Input, side effects |
|---|---|---|---|
| `POST /api/v1/account/register` | `account.go:88` | public, CSRF, 10/15 min per IP+email | creates account, session, verification token; sends mail in a goroutine (`account.go:145-147`) |
| `POST /api/v1/account/login` | `account.go:155` | public, CSRF | bcrypt check, new 7-day session cookie |
| `POST /api/v1/account/verify-email` | `account_email.go:199` | public, CSRF | consumes either `verify_email` or `step_up` token; sets `email_verified=1` or `sessions.stepped_up_at` |
| `GET /api/v1/account/step-up` | `account_email.go:105` | session | reports `stepped_up`, `expires_at` |
| `POST /api/v1/account/step-up` | `account_email.go:122` | session + verified email | password re-check, one step-up token (10 min), synchronous Nightmail send |
| `POST /api/v1/account/resend-verification` | `account_email.go:282` | session | 3/60 s per account, replaces verification token |
| `POST /api/v1/account/email` | `account_email.go:344` | session, unverified only | changes address, replaces verification token, 3/60 s |
| `GET /api/v1/offsite/lunas` | `offsite_read.go:64` | session + verified | Luna names, sizes, dates, link state; not step-up gated |
| `GET /api/v1/offsite/lunas/{lunaID}/records/{kind}` | `offsite_read.go:164` | session + verified + **step-up** | all records of one kind; billed egress |
| `GET /api/v1/offsite/lunas/{lunaID}/packs/{id}` | `offsite_read.go:178` | session + verified | streams pack; deliberately not step-up gated (`server.go:131`) |
| `POST /api/v1/offsite/lunas/{lunaID}/delete` | `offsite_delete.go:33` | session + verified + password | purge one identity under storage lock |
| `POST /api/v1/offsite/lunas/{lunaID}/private/challenge`, `/open` | `private_open.go:360,374` | session + verified + **step-up** | 30-minute private session token |
| `GET/POST/DELETE /api/v1/offsite/share-links` | `share_links.go:146,86,184` | session + verified + **step-up** | one live link per Luna; create replaces old |
| `GET /api/v1/share` | `share_links.go:204` | `X-Share-Token` only | Luna name, owner email, expiry; writes `last_opened_at` |
| `GET /api/v1/share/records/{kind}` | `share_links.go:235` | share token | all record names + base64 ciphertext/signed records |
| `GET /api/v1/share/packs/{id}` | `share_links.go:248` | share token | streams pack with 3x stored-bytes cap |
| `POST /api/v1/share/private/challenge`, `/open` | `private_open.go:398,408` | share token | challenge bound to link id, then signed private scope |
| `POST /api/v1/devices/pair`, claim/cancel/status | `pairing.go:216,409,454,769` | session or device token | unchanged in this range |
| `POST /api/v1/token/refresh` | `device_auth.go:242` | Bearer device credential | 60-second overlap on refresh |

Web routes: `/verify-email` (`App.jsx:62`), `/share` (`App.jsx:83`), `/backups` (`App.jsx:75`). Email links: verification `.../verify-email?token=...` (`account_email.go:526`); step-up `.../verify-email#token=...` (`account_email.go:519`).

## 2. Data flows

1. Owner: session -> `POST /account/step-up` with password -> token emailed -> `/verify-email#token` -> `POST /account/verify-email` -> `sessions.stepped_up_at` -> records/share APIs.
2. Share recipient: `/share#<token>` -> `GET /api/v1/share` -> phrase unlock in browser -> `GET /api/v1/share/records/*` and `/packs/*` -> private challenge/open if needed. The phrase, not the link, chooses what decrypts (`offsiteUnlock.js:24-98`).
3. Luna device: saved device token -> `POST /devices/pair/claim` -> rolling bearer credential -> `POST /token/refresh` -> `/storage/*` and `/status`.
4. Site mail: handlers -> `mail.Client.deliver` -> `POST {base_url}/v1/emails/send` (`mail.go:142`); provider row is read on every send (`mail.go:215-237`).

## 3. Token lifecycle

- **Share tokens:** 32 random bytes, base64url 43 chars, SHA-256 stored only (`share_links.go:47-83`). TTL 7 days. Replaced on new create, revoked on delete or purge. Unknown, expired and revoked all return the same 404 (`share_links.go:56-59`). Holder may replay until expiry or egress cap. A forwarded link works for anyone; no recipient binding.
- **Step-up tokens:** 32 random bytes, SHA-256 stored, bound to `sha256(session cookie)` (`account_email.go:162,245-263`). TTL 10 minutes. Opening in another browser returns the wrong-browser message and deliberately leaves the token live; the bound browser can still spend it. Replaying after use fails because `deleteEmailToken` is single-winner (`account_email.go:484-493`).
- **Step-up state:** `sessions.stepped_up_at`, 30-minute window (`account_email.go:29-34,93-102`). Stored per session, so a second session is not stepped up. Logout deletes only that session (`account.go:409-420`).
- **Verification tokens:** same table, purpose `verify_email`, TTL 24h (`account_email.go:29-30`). One outstanding per account and purpose via unique index (`schema.go:30`).
- **Email delivery failure:** token is created before send. Step-up/verification endpoints return an error, but the token row remains and is replaced on the next attempt. Registration sends in the background and only logs failure (`account.go:145-147`).
- **Device credentials:** unchanged. Refresh rotates; previous credential is accepted only by `/token/refresh` for 60 seconds (`device_auth.go:98-100,239-241`). Unbind/revoke keep hashes as non-authenticating tombstones (`device_state.go:165-173,221-228`).
- **Logging:** share tokens are in the URL fragment and never sent in the request URL. Verification tokens are still in the query string (`account_email.go:526`), so they can reach access logs, history and Referer. Step-up tokens are in JSON bodies.

## 4. Nightmail

- **Who can send:** the server only; there is no client API for arbitrary mail. Paths are registration verification, resend/update-email verification (`account_email.go:553`) and billing/retention notices (`retention.go:77,211`). Sol Connect still uses Resend; only docs and a comment changed (`sol/connect/docs/nightmail-migration.md`, `sol/connect/internal/providers/resend.go:14-21`).
- **Recipients:** own account address for resend/step-up. `Register` and `UpdateEmail` accept any valid address, so anyone can cause a verification mail to an arbitrary mailbox. Registration's only limit is the 10/15 min auth bucket (`account.go:96`); it does not call `emailRateLimitOK`. `UpdateEmail` is limited to 3/60 s per account (`account_email.go:383`).
- **Headers/body:** one recipient per request, `Authorization: Bearer`, JSON body, `kind: "transactional"`, fixed User-Agent, redirects refused (`mail.go:37-44,91-151`). No `Reply-To`, unsubscribe, text part, or Idempotency-Key.
- **Injection/open relay:** no user-controlled subject, From, or HTML fields. `linkURL` is built from configured base URL plus a random/escaped token (`account_email.go:532-548`). No SMTP relay or arbitrary-recipient endpoint exists.
- **Bounce/error handling:** `202` is treated as success (`mail.go:159-163`). Typed `APIError` captures code/retryable (`mail.go:166-209`), but callers collapse most failures to a generic 500/503; no retry, backoff, bounce webhook, complaint handling, or suppression list.
- **PII in logs:** no-provider `Send` logs the full recipient and subject (`mail.go:119`); background verification failure logs the address (`account_email.go:464`). API errors may include a Nightmail message/request id.

## 5. Backup cards, B2, Stripe

- **Cards:** `BackupRow` is now one card per backup (`BackupRow.jsx:9-36`). `BackupIdentityGroup` owns per-identity expansion in `sessionStorage` (`BackupIdentityGroup.jsx:8-35`), while `BackupsPage` owns `chosenId` and `unlocked` (`BackupsPage.jsx:118-159`). `unlocked` is keyed by `lunaId`, so changing Luna drops decrypted data.
- **B2 fix:** `loadScopeRecord` now checks the `storage_records` index before asking object storage for a `pscopes` object, avoiding a false private-scope error for ordinary B2 packs (`private_open.go:160-176`). B2 404 is wrapped as `fs.ErrNotExist` (`b2_files.go:91-94`), and `Auto.Get` maps both-backend misses to not-exist (`auto.go:77-86`).
- **Remaining error path:** `Auto.isNotExist` still string-matches `"not found"` (`auto.go:212-215`), so a 5xx body containing that phrase can be misread as absence. `writePack` turns every storage error into 404 (`offsite_read.go:376-383`), so a B2 outage looks like a missing backup.
- **Authorization:** `DeleteLuna` checks verified email, password, account-scoped identity, then repeats the check under the storage lock (`offsite_delete.go:33-79`). Share create checks `offsiteLunaOnAccount` (`share_links.go:99`). No cross-account IDOR found in the changed handlers. Stripe code was not changed in this range; no payment bypass found in the diff.

## 6. Pairing and unbind

No pairing backend file changed in `luna/v0.0.12..HEAD`; the existing state machine remains (`pairing.go:214-405,567-764`). Current behavior worth reviewing with the new step-up model:

- Pairing start and claim are password/session or device-token based, with device-first lock ordering and separate rate buckets (`pairing.go:116-198,292-305`). Pairing state status mutates expired windows on read (`pairing.go:869-898`).
- `Revoke` needs only a signed-in verified session, no password or email step-up (`device_recovery.go:21-49`). `Unbind` needs no password unless the device is already revoked (`device.go:39-104`).
- Neither unbind nor revoke disables the Luna's share link; only storage purge and the Luna's `RevokeUserShareLinks` do (`storage_purge.go:297`, `storage.go:1089-1118`). The link remains valid for up to 7 days after a disconnect.
- `RevokeUserShareLinks` now ignores `user_id` and revokes the Luna's whole live link up to a cutoff (`storage.go:1089-1118`); this is intended for per-Luna links but is a broad action triggered by removing one reader.

## 7. Database and migrations

- `email_verification_tokens` became `email_tokens`, adding `purpose`, `session_hash`, and unique `(account_id, purpose)` (`schema.go:20-30,251-261`). Old table rows are not copied or migrated; `migrateTables` now names `email_tokens` (`migrate_copy.go:24-46`).
- `sessions.stepped_up_at` added (`schema.go:76-80,306-310`).
- `share_links` lost `scope_kind`/`scope_value`; partial unique index `(account_id, luna_id) WHERE revoked_at = 0` added (`schema.go:204-216,433-445`).
- `Migrate` refuses any existing DB with old `share_links` or `sessions` columns (`db.go:15-32,95-129`). This is fail-closed and prevents a silent broken schema, but it also means an existing deployment cannot start after upgrade until the database is reset. The same checks run for SQLite-to-Postgres migration (`migrate_sqlite_to_postgres.go:48-59`).
- Create uses a transaction: revoke old, insert new, unique violation -> 409 (`share_links.go:113-141`). Partial-index concurrency is correct, but there is no cleanup job for old revoked `share_links` rows; every replacement leaves a row until Luna purge.
- `email_tokens` creation deletes the previous purpose token then inserts in a transaction (`account_email.go:428-450`). Concurrent requests can surface a generic 500 on a unique race.

## 8. Existing tests and gaps

Present: share replacement/dead-link/IDOR/egress tests (`share_links_test.go`), step-up binding/single-use/gate tests (`account_step_up_test.go`), B2 missing-object and migration tests (`auto_test.go`, `offsite_read_test.go`), VerifyEmail and SharePage UI tests, Nightmail client tests (`mail_test.go`).

Gaps:
- No HTTP-middleware test for `/account/verify-email` or `POST /account/step-up`; handler tests bypass CSRF/cookies.
- No clean-browser test for the verification link's immediate POST.
- No test for email send failure on step-up, rate limiting, expired step-up token, or Nightmail 429/5xx mapping.
- No concurrency test for two share creates or two step-up starts for one account.
- No test that migration refusal is acceptable operationally, or that old verification tokens are intentionally lost.
- No test that unbind/revoke leaves or clears share links, or that share management is unreachable without the phrase.
- No test for B2 5xx plus stale local object, or `isNotExist` false positives.

## 9. Threat model

| Actor | What they can do |
|---|---|
| Unauthenticated visitor | Register and trigger mail to arbitrary addresses; attack pairing with the device token; no share data without a valid 32-byte token. |
| Logged-in customer, no step-up | Read Luna metadata, list devices, delete backups with the password, revoke/unbind a Luna, start pairing; cannot read records, packs by known id only, or manage share links. |
| Another Luna owner | Account-scoped queries and storage slots; `Info` join filters devices by account (`share_links.go:213-218`). No cross-account path found. |
| Malicious email recipient | Can open a forwarded share link, see Luna name/owner email/record names, download encrypted records and packs up to the 3x cap, and use any phrase they hold (including that phrase's private scope). |
| Compromised mailbox | Can receive verification/step-up links, but step-up still needs the account password. Cannot read backups with mailbox alone. |
| Compromised session | Can revoke/unbind a Luna, start pairing, delete backups with password; cannot view records/manage links without a fresh step-up. Session lives 7 days and logout is per-session. |
| Leaked share link | Bearer access for 7 days; phrase still required for plaintext; can cause uncapped record egress and capped pack egress; owner must unlock with phrase to revoke from the current UI. |

## 10. Candidate findings

### R-connect-1: Email verification can race its own CSRF cookie
Severity: P1 (medium confidence)
Where: `VerifyEmail.jsx:41-44`, `api.js:40-49`, `middleware.go:48-88`, `AuthContext.jsx:20-30` (`887ebe9be`)
What: `/verify-email` immediately POSTs the token. The CSRF middleware requires a `luna_connect_csrf` cookie plus header, but the SPA HTML route sets no cookie; only the parent `AuthProvider` GET `/account/me` sets one concurrently. A fresh browser opening an emailed link can POST before the GET response installs the cookie and receive 403.
Why it matters: Verification and step-up links can fail on first open, especially in a mail-client browser or phone. Step-up is less affected because its requesting browser usually already has the cookie.
Evidence: `CSRF` rejects when `err != nil` or cookie empty (`middleware.go:78-86`); `VerifyEmail` has no preliminary GET.
Repro / test gap: Open a verification link in a browser with no Connect cookies; refresh and retry. No test covers this path through the real router.
Fix sketch: set the CSRF cookie on the SPA `index.html` response, or have `VerifyEmail` await a GET `/api/v1/config` before posting.

### R-connect-2: Share links cannot be managed without the recovery phrase
Severity: P2 (high)
Where: `BackupsPage.jsx:168-191,312-327`, `ShareLinksCard.jsx:17-118` (`887ebe9be`, `2fcb5e846`)
What: `ShareLinksCard` is rendered only inside the unlocked `BackupFilesCard`. A user who has backups but lost the phrase cannot list or revoke a live link in the UI, even though the API would allow revoke with step-up alone.
Why it matters: A leaked link remains usable for up to 7 days precisely when the owner cannot unlock; this blocks the obvious containment action.
Evidence: `const shareCard = lunaId ? <ShareLinksCard .../> : null` sits inside `shownFiles`, which exists only when `backups` is non-null (`BackupsPage.jsx:168-191`).
Repro / test gap: Step up, do not unlock, look for "Turn off"; it is absent. No test covers revocation without phrase.
Fix sketch: render the share-link card outside the phrase-unlocked branch, gated by step-up only.

### R-connect-3: Share record reads are uncapped and unauthenticated beyond the bearer link
Severity: P2 (high)
Where: `share_links.go:204-242`, `offsite_read.go:243-291` (`887ebe9be`)
What: `GET /share/records/{kind}` returns every record of a kind for the Luna, with no egress cap or rate limit. Only pack downloads use `reserveShareEgress` (`share_links.go:284-305`). `Info` also writes `last_opened_at` on every request.
Why it matters: Anyone with a leaked link can repeatedly pull the full encrypted record set and metadata, consuming bandwidth and DB work; only pack bytes are capped.
Evidence: `writeRecords` bills egress but never refuses (`offsite_read.go:288-291`); `Pack` has the only cap.
Repro / test gap: Loop `/api/v1/share/records/snapshots` with one valid token; no 429. No test covers record-read limits.
Fix sketch: apply a per-link record-read budget or rate limit, and cap total egress consistently with packs.

### R-connect-4: Missing private-scope index row downgrades a private pack to ordinary
Severity: P2 (medium)
Where: `private_open.go:160-176`, `offsite_read.go:352-375` (`67c123226`)
What: `loadScopeRecord` returns `(false, nil)` when the `storage_records` row for `pscopes/<scope>` is absent. `writePack` then treats the pack as non-private and serves it without `X-Private-Token`. A deleted or failed pscopes record is enough to bypass the private-session check for that pack's ciphertext.
Why it matters: The pack is encrypted, but the private gate is defense in depth; any account session or share link can fetch the bytes without proving the phrase. It also makes missing metadata look like a normal backup.
Evidence: index miss returns `false` (`private_open.go:171-176`); `writePack` only requires a session when `isPrivate` (`offsite_read.go:359-375`).
Repro / test gap: Write a private pack and pscope, delete the pscope record, then GET the pack without a private header. No test covers a missing pscope object.
Fix sketch: carry an explicit private flag on `storage_packs`, or return an error/500 when a pack's scope looks private but its pscope cannot be read.

### R-connect-5: Schema migration hard-fails existing databases and drops pending tokens
Severity: P1 if any deployed data exists, otherwise P2 (high)
Where: `db.go:15-32,95-129`, `migrate_copy.go:24-46`, `schema.go:20-30` (`887ebe9be`)
What: Startup refuses old `sessions` or `share_links` shapes. Existing `email_verification_tokens` rows are neither renamed nor copied; they are silently lost while accounts remain unverified. There is no cleanup for growing revoked `share_links` rows.
Why it matters: An upgrade against a real database is a hard outage until someone resets the DB, and resetting destroys accounts/backups. If the early-development "no users" policy applies, the data loss is accepted, but the operational failure mode should be explicit.
Evidence: `rejectOldShareLinks`/`rejectOldSessionStepUp` return errors from `Migrate`; `migrateTables` names `email_tokens`.
Repro / test gap: Start the binary against a 0.0.12 SQLite file. No rollout test or backup/restore note found.
Fix sketch: add an additive migration path, or document and gate the reset; at minimum copy pending verification tokens.

### R-connect-6: Nightmail abuse, PII and delivery failures
Severity: P2 (high)
Where: `account.go:96,145-147`, `account_email.go:383,464,553`, `mail.go:119,159-209` (`28fba9eea`)
What: Registration can send verification mail to arbitrary addresses with only the 10/15 min auth bucket; no per-recipient suppression or global send budget. Recipient addresses are logged when no provider is configured and on background verification failure. `202` is treated as delivered, and typed retryable errors are collapsed into generic 500s with no retry.
Why it matters: An attacker can use the verified sending domain to spray mailboxes and damage the Nightmail workspace sender score; users get no reliable bounce signal; logs carry PII.
Evidence: `Register` does not call `emailRateLimitOK`; `UpdateEmail` does; `deliver` logs `"to", to`.
Repro / test gap: Register many accounts with victim addresses and observe sends; no rate-limit or failure-path test exists.
Fix sketch: apply the account email budget to registration, add a per-recipient/global cap and suppression list, handle 429/5xx with bounded retry, and remove full-address logs.

### R-connect-7: Device revoke/unbind are weaker than the new backup gate, and links survive them
Severity: P2 (medium)
Where: `device.go:39-104`, `device_recovery.go:21-49`, `device_state.go:170-196,225-249`, `BackupsPage.jsx:118-191` (`887ebe9be`, `2fcb5e846`)
What: `Revoke` needs only a signed-in verified session; `Unbind` needs no password unless the device is already revoked. Neither action turns off the Luna's share link. The new email step-up protects reading backups, but a stolen session can still revoke/unbind a Luna and leave its link alive.
Why it matters: A stolen session can cause a Luna outage and force recovery, and a leaked link remains usable after the owner thinks the Luna is disconnected. This may be intended emergency behavior, but it is inconsistent with the step-up model.
Evidence: `Revoke` has no password check; `Unbind` checks the password only when `d.State == "revoked"`; `unbindDeviceOnce`/`revokeDevice` never touch `share_links`.
Repro / test gap: Revoke a bound Luna, then open its share link; it still works. No test asserts the intended policy.
Fix sketch: decide explicitly whether revoke/unbind should require step-up or revoke the Luna's link; document and test it.

## 11. Proposed deep-review units

1. **Step-up state machine and CSRF/session binding.** `StepUpStart/Status/VerifyEmail`, `CSRF`, `AuthContext`/`VerifyEmail` mount order; clean-browser and multi-tab tests.
2. **Share-link capability model and egress/DoS.** `resolveShare`, `Info/Records/Pack`, record-read limits, pack cap, forwarded-link and private-scope behavior.
3. **Share-link management and revocation UX.** `ShareLinksCard` placement, phrase loss, revoke after unbind/revoke, stale `last_opened_at` and list state.
4. **Nightmail delivery and abuse controls.** `mail.Client`, registration/update-email recipients, rate limits, retries, bounce/complaint handling, PII logs.
5. **Schema rollout and data migration.** Old `sessions`/`share_links` refusal, pending `email_verification_tokens` loss, partial unique index, revoked-row retention.
6. **B2/object-store error semantics and private-scope fallback.** `Auto.Get`, `isNotExist`, `loadScopeRecord`, `writePack`, and stale local fallback.
7. **Pairing, unbind and revoke authorization.** Password-only vs email step-up, share-link lifetime across disconnect, stolen-session impact, and recovery paths.

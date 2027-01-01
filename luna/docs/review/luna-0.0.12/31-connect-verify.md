# Connect and Nightmail candidates: verification

Read-only verification of R-connect-1 through R-connect-7 in
`03-connect-map.md`, at HEAD `0850cd91b` on `review/luna-0.0.12`. Every claim
below was re-derived from the code; the recon report was treated as a lead, not
as evidence. No builds, tests, or CPU-heavy commands were run. I edited nothing
but this file.

Worktree note: while this review ran, another session edited
`luna/connect/web/src/pages/VerifyEmail.jsx` in the same checkout (uncommitted,
mtime 22:12 PST). The change adds the `ready` gate that R-connect-1's fix
sketch describes. Every finding and line number here is against HEAD
`0850cd91b`; R-connect-1 records the working-tree state separately so the
committed and uncommitted versions are not confused.

A note that changes how the whole set should be ranked: only R-connect-5 (the
migration refusal) describes a code path introduced in
`luna/v0.0.12..HEAD`. R-connect-6 is new only in its delivery layer: the
unbounded registration mail predates the tag, while the Nightmail client, its
`2xx` shortcut and its unused `Retryable` type are new. R-connect-1,
R-connect-3 and R-connect-4 already behave this way at the `luna/v0.0.12` tag;
the range widened their exposure or changed the surrounding design, but did not
create the code path. R-connect-7 is an authorization policy that the range's
step-up model now contradicts. R-connect-2 is not true of the code at any point
in the range.

## Ranked verdicts

| Rank | ID | Verdict | Severity | In range? |
|---|---|---|---|---|
| 1 | R-connect-6 | confirmed | P2 (P1 if Nightmail suspends the sender) | transport new in `28fba9eea`; abuse vector pre-existing |
| 2 | R-connect-1 | confirmed as a race, not deterministic | P2 | pre-existing; step-up links added in `887ebe9be` |
| 3 | R-connect-7 | policy question (two decisions) | P2 | authorization pre-existing; step-up model new |
| 4 | R-connect-5 | confirmed, operational | P2 | new in `887ebe9be` |
| 5 | R-connect-3 | confirmed | P2 | pre-existing |
| 6 | R-connect-4 | confirmed, defense in depth only | P3 | pre-existing; `67c123226` changed detection, not the fallback |
| - | R-connect-2 | refuted | - | never true |

---

## Confirmed

### R-connect-6: Registration can mail any address with no send budget, and Nightmail failures are silent

Severity: P2 (P1 if the sending domain is suspended; see below)
Confidence: high
Verdict: confirmed
Where: `internal/api/handlers/account.go:88-153` (register and background send),
`internal/api/handlers/limits.go:91-93,95-152,154-168` (per IP+email bucket),
`internal/api/handlers/account_email.go:462-466` (address in the log),
`internal/mail/mail.go:106-164,166-210` (`2xx` is success; typed errors never
retried). `28fba9eea` replaced Resend with Nightmail. The missing registration
budget and the address log already existed at `luna/v0.0.12`; the transport and
the unused `Retryable` type are new.

What: `Register` calls `authBlocked(h.DB, ip, email, 10, 900)`, whose key is
`auth:<ip>\x1e<email>` (`limits.go:91-93`). There is no per-IP key and no
per-recipient or global budget anywhere in the send path. Each distinct
recipient address therefore gets its own 10-per-15-minute bucket, and an
unauthenticated caller can register unlimited distinct addresses from one IP
and cause one verification email per successful registration. `UpdateEmail` is
correctly limited to an *unverified* account at 3 per 60 s by
`emailRateLimitOK` (`account_email.go:50-52,383-386`), so it is not the
arbitrary-address vector the recon implies; `Register` is. On the delivery
side, `deliver` treats every status below 300, including `202`, as delivered
(`mail.go:159-163`), builds a typed `APIError` with `Retryable` set for 429 and
5xx (`mail.go:190-210`), and no caller ever reads `Retryable` or retries: the
only references outside the client are in `mail_test.go`. `Register` sends in a
goroutine and only logs a failure (`account.go:144-148`), so a user whose mail
failed is not told.

Why it matters: An unauthenticated attacker can use the verified
`mail.libreloom.org` sending domain to spray arbitrary mailboxes. The app has
no suppression list, complaint handling, bounce webhook, or global send budget,
so the only brakes are Nightmail's own abuse controls. Two escalations are
real, not hypothetical: (a) if Nightmail suspends or throttles the sender, every
verification, step-up and billing email stops, which is a core-flow outage, and
(b) because `accounts.email` is `UNIQUE` and Connect has **no password-reset
flow at all** (no route in `server.go:88-157`), pre-registering somebody else's
address with an attacker-chosen password squats it: the owner gets "that email
already has an account", has no password to sign in with, and has no
self-service reset, so only support can clear it. The second is a pre-existing
consequence of the schema, but it makes the mail-abuse vector more than a
nuisance. Separately, `mail.go:119` logs the full recipient and subject
when `Send` (billing notices, `required=false`) runs with no provider, and
`sendVerificationEmail` logs the address when a registration email fails
(`account_email.go:464`). Those are support-facing logs; that part is P3, not
P2.

Evidence:
- `account.go:96` is the only gate before the insert; the insert is at 131-142;
  the token and goroutine are at 145-148.
- `allowAuthAttempt` inserts into `register_attempts` under `auth:<ip>\x1e<email>`
  (`limits.go:99,113`), so the buckets are per pair, not per address.
- `ResendVerification` and `StepUpStart` both call `emailRateLimitOK`
  (`account_email.go:158-161,302-305`); `Register` does not.
- `mail.go:159` comment: "202 means queued, not delivered; that is success for
  our purposes."
- `mail.go:119`: `slog.Info(..., "to", to, "subject", subject)`.

Repro / test gap: With a CSRF cookie from any `GET /api/v1/config`, loop
`POST /api/v1/account/register` with a fresh valid address each time from one
IP and watch the Nightmail sends; nothing returns 429. There is no test for the
register send budget, the `202` path, a 429/5xx caller decision, or the
no-provider log. `internal/mail/mail_test.go` tests the client in isolation,
including `Retryable`, but nothing asserts that a caller acts on it.

Fix sketch: call `emailRateLimitOK`-style accounting for registration, but key
it per IP *and* globally (for example a `register_send:<ip>` bucket plus a
process-wide or DB-wide daily cap); add a per-recipient suppression check
before the send; treat only 2xx-with-a-message-id as accepted if Nightmail
returns one; retry 429/5xx once with a short backoff, or at least surface the
failure to the caller instead of a goroutine log; drop the full address from
`mail.go:119` and `account_email.go:464` (log the domain or the account id).

### R-connect-1: VerifyEmail can post before its CSRF cookie exists

Severity: P2
Confidence: high on the mechanism, medium on real-world frequency
Verdict: confirmed as an unsynchronised race; **not** deterministic, and not
introduced by `887ebe9be`
Where: `web/src/pages/VerifyEmail.jsx:31-66` (mount effect and POST),
`web/src/api.js:38-50` (cookie read at call time), `internal/api/handlers/middleware.go:48-90`
(CSRF; reject at 78-87), `internal/api/server.go:83-84,215,227-246,248-265`
(CSRF group, SPA mount and `serveSPA`), `web/src/context/AuthContext.jsx:10-25`
(the only early GET), `web/src/App.jsx:7,58,62` (lazy route). Present at
`luna/v0.0.12`: the page already posted on mount then.

What: `/verify-email` POSTs the token from its mount effect
(`VerifyEmail.jsx:41-44`). `api()` reads `document.cookie` synchronously and
only adds `X-CSRF-Token` if `luna_connect_csrf` is already there
(`api.js:42-44`); fetch headers are fixed when the request is constructed, so a
cookie that arrives later cannot help that request. The CSRF middleware requires
both the cookie and the header and returns 403 otherwise
(`middleware.go:78-87`). The cookie is set only by `ensureCSRFCookie`, which
runs only on GET/HEAD/OPTIONS requests inside the CSRF group
(`middleware.go:50-55,92-107`). The SPA `index.html` route is registered on the
root chi router in `mountWeb` (`server.go:254`), *after* the CSRF group closes
at line 213, so `GET /verify-email` reaches `serveSPA` (`server.go:227-246`)
with no `Set-Cookie`. There is no SSR, no service worker, and no other
cookie-setting request on this page: `theme-boot.js` and the fonts are static,
and `AdminAuthContext` deliberately skips `/admin/me` off admin routes
(`AdminAuthContext.jsx:65-79`). The only request that can install the cookie is
the parent `AuthProvider`'s `GET /api/v1/account/me` (`AuthContext.jsx:23-25`),
which is a real query rather than a cheap probe: it sums `storage_packs` and
`storage_records` and reads billing usage (`account.go:207-225`,
`billing/usage.go:264-282`).

Why it matters: A browser with no `luna_connect_csrf` cookie that opens a
verification link can have the POST leave before `/account/me`'s response is
processed, and the page shows "Verification failed: This page expired. Refresh
and try again." on a link that is still perfectly valid. The token is not
consumed: `CSRF` rejects before `AccountHandler.VerifyEmail` runs
(`server.go:84` wraps the route at 94), so a refresh succeeds once the earlier
GET has completed. That makes it an intermittent, recoverable failure of a core
flow, not a security hole and not a lost link.

On the specific question of determinism: **no, a fresh browser does not
deterministically get 403.** The exact ordering is:

1. The first commit renders the Suspense fallback (`App.jsx:58`). The provider
   is in that commit, so its effect runs and dispatches `/account/me` before
   the route component exists.
2. `VerifyEmail` is `lazy()` (`App.jsx:7`), so its mount, and therefore its
   POST, waits for the route chunk to download, parse and evaluate, plus a
   second commit. On a cold load that is at least one extra round trip, which
   is why the GET usually wins and the page usually works.
3. If the chunk is already in the browser's HTTP cache *and* the CSRF cookie
   is absent (a return visit after clearing cookies, an in-app browser that
   reuses a cache, or a phone that has loaded the site before), step 2 costs
   milliseconds, while `/account/me` still needs a network round trip and
   several aggregate queries. The POST is then constructed while the GET is in
   flight, and the 403 is reliable. The same happens whenever `/account/me` is
   slow (a busy SQLite database, a cold instance, a proxy, an extension).
4. The one fully deterministic bad ordering is when the provider and the page
   mount in the same commit (the lazy module already resolved, for example a
   preload or an in-app browser that reuses a module cache): React runs child
   effects before parent effects, so the POST is dispatched first and cannot
   see the cookie.

So the recon's mechanism is right and its "can POST before the GET response
installs the cookie" is exactly correct; its implied routine failure on a fresh
browser is too strong, and its attribution to `887ebe9be` is wrong. What
`887ebe9be` did was add step-up links to the same page. Step-up is less exposed
because the link is opened in the browser that requested it, which normally
already has the cookie, but the same race applies if that cookie expired.

Evidence:
- `middleware.go:84-86`: `err != nil || c.Value == "" || got == "" || ...` ->
  403 "This page expired. Refresh and try again."
- `server.go:83-84` opens the CSRF group; `server.go:213` closes it;
  `server.go:254-265` registers `r.Get("/*")` outside it.
- `serveSPA` (`server.go:227-246`) sets only `Content-Type`.
- `git show luna/v0.0.12:luna/connect/web/src/pages/VerifyEmail.jsx` already
  posts on mount with no preliminary GET.
- `web/src/pages/AdminLogin.jsx:22-25` shows the team already knows the rule:
  it fires `fetch("/api/v1/config", { credentials: "include" })` on mount
  specifically to seed the CSRF cookie before login POSTs.

Repro / test gap: Open `/verify-email?token=<valid>` in a profile with no
cookies while delaying `/api/v1/account/me` by a few seconds (DevTools request
blocking, Playwright `page.route`, or a proxy); the POST goes first and the
page shows the 403 sentence. Remove the delay and reload; the same token
succeeds. For a regression test, the cheapest reliable one is at the router
level: serve a temporary `webDir` containing `index.html` and assert that
`GET /verify-email` (an HTML navigation) carries the `luna_connect_csrf`
cookie, or add a browser test that opens the link in a fresh context and
expects "Email verified!" without a reload. Today `VerifyEmail.test.jsx` mocks
`api`, so CSRF is invisible, and `server_test.go:149-176` only exercises
`/account/register`. `03-connect-map.md` is right that no test covers this
path.

Fix sketch: the smallest robust fix is to make the page wait for the cookie it
needs. `VerifyEmail` already consumes `useAuth()`; add `ready` and return from
the effect until `ready` is true. `AuthProvider` sets `ready` in the `finally`
of the `/account/me` call (`AuthContext.jsx:18-20`), which is exactly after the
Response headers, and therefore the `Set-Cookie`, have been processed; the
401 path sets it too. This needs no server change and no CDN cache concerns.
The alternative is to set the cookie on the SPA HTML response: export
`EnsureCSRFCookie` from `handlers` and call it from `serveSPA`/`mountWeb`
before copying `index.html`. That fixes every page at once, but only if the
HTML response is never shared by a cache, so pair it with `Cache-Control:
no-store`; a cached `Set-Cookie` would hand one visitor's token to another.
Do not copy `AdminLogin`'s fire-and-forget `fetch("/api/v1/config")` here: the
POST is in the same effect, so the GET would still race it.

Working-tree note: the uncommitted edit now in this checkout is exactly the
`ready` fix (`const { markEmailVerified, refresh, ready = true } = useAuth();`
and `if (!ready) return;` before the `posted` guard, with `ready` added to the
effect dependencies). It is not in HEAD, and it needs a test before it ships:
the page must not POST while `ready` is false and must still POST once it
flips. One residual: the gate inherits `/account/me`'s latency; `refresh` sets
`ready` in `finally` on errors, so only a hung fetch (the client has no
timeout) can leave the spinner running. Before the fix, that same hang would
have produced a network-error message instead.

### R-connect-7: Disconnect is weaker than the step-up model, and links outlive it

Severity: P2
Confidence: high
Verdict: policy question (two separate decisions); the current code is
internally consistent but contradicts the step-up design added in this range
Where: `internal/api/handlers/device.go:39-103` (unbind; password only when
`state == "revoked"`, lines 69-78), `internal/api/handlers/device_recovery.go:21-49`
(revoke; verified session only), `internal/api/handlers/device_state.go:141-198`
(`unbindDeviceOnce`) and `202-251` (`revokeDevice`), `internal/api/handlers/storage.go:1094-1119`
(`RevokeUserShareLinks`), `internal/accounts/storage_purge.go:297` (only purge
deletes `share_links`), `web/src/pages/LunaPage.jsx:359-372,662-677` (the
customer disconnect and its confirm copy). The handlers are unchanged in this
range; `887ebe9be` added the step-up gate that now sits next to them.

What: `DELETE /api/v1/devices/{id}` on a *bound* Luna needs only a signed-in,
verified session. The password check is conditional on the device already being
`revoked` (`device.go:69-78`), and the test names that behaviour explicitly
(`device_unbind_test.go:107-146`, whose failure message is "disconnect without
step-up"). `POST /devices/{id}/revoke` is likewise verified-session only
(`device_recovery.go:21-49`), though no customer UI calls it: the only customer
action in `LunaPage` is the disconnect at 359-372, which is a bare
`DELETE`. Neither `unbindDeviceOnce` nor `revokeDevice` touches `share_links`;
the only writers are `ShareLinkHandler.Create/Revoke`, `RevokeUserShareLinks`
(called by the Luna when a person is removed or the phrase is replaced) and the
whole-Luna purge (`storage_purge.go:297`). The account's `luna_ids` row
survives both unbind and revoke, so `resolveShare` (`share_links.go:63-83`)
continues to resolve and the link keeps serving records and packs.

Why it matters: A stolen session (7 days, `SessionTTL`) can disconnect a linked
Luna with one request: the tunnel and domain are torn down, state becomes
`unbound`, `local_port` resets, and `Recover` only accepts a `revoked` device,
so the owner cannot restore it from the website. They need the Luna's device
token and physical access, exactly the recovery the disconnect copy points to.
The step-up model added in this range protects reading backups but not this
destructive action, which is the inconsistency the recon noticed; the
"revoked requires a password" rule shows the team already reasoned about the
stolen-session case and stopped one step short. The share-link half is a
different question: the confirm copy says disconnecting "keeps your offsite
backups" (`LunaPage.jsx:665-667`), so a link that still reaches those backups
is arguably correct, but the copy never says the link the owner sent is still
live for up to seven days. That is a plain-language gap, not a bug by itself.
The recon's "a leaked link remains usable after the owner thinks the Luna is
disconnected" is true; whether that is wrong is a product decision.

Evidence:
- `device.go:69-78`: `if d.State == "revoked" { ...password... }`.
- `device_state.go:170-173` clears the account link, tunnel and subdomain and
  leaves `share_links` untouched; `device_state.go:225-228` does the same for
  revoke.
- `share_links.go:71-73` resolves on the row alone; nothing consults the device
  state.
- `accounts/storage_purge.go:297` deletes `share_links` only in a purge.
- `LunaPage.jsx:665-667`: "Disconnecting keeps your offsite backups and your
  payment going..." - no mention of the link.

Repro / test gap: Sign in, disconnect a bound Luna (`DELETE /api/v1/devices/{id}`
with no body), then call `GET /api/v1/share` with the link's `X-Share-Token`;
it still returns the Luna name and owner email, and `GET /share/records/...`
still returns data. `device_unbind_test.go` covers the revoked-password path
but has no test for the bound case's intended policy and no test that a link
survives or is revoked. There is no share-link test tied to disconnect at all.

Fix sketch: decide, then encode it. If a stolen session must not disconnect a
Luna, mount `acct.RequireStepUp` on the device group (`server.go:136-140`) or
call `verifyAccountPassword` for every unbind, and add the password field to
the confirm in `LunaPage`. If not, say so in the confirm copy and in
`docs/connect-auth/DESIGN.md`, and add a test that pins the decision. Decide
separately whether disconnect should revoke the Luna's link; if it should,
call the same `UPDATE share_links SET revoked_at = ...` that
`RevokeUserShareLinks` uses inside `unbindDeviceOnce`/`revokeDevice`, and add
one sentence to the confirm. Revoke's missing UI caller is worth noting on its
own: either wire it to a real control or accept it as an API-only action.

### R-connect-5: The schema rewrite makes an upgrade impossible without wiping the database

Severity: P2 operational (data loss only if the operator resets; the reset is
accepted by repo policy)
Confidence: high
Verdict: confirmed as an operational risk; not a security bug under the current
"early development, no users" policy
Where: `internal/database/db.go:7-38` (`Migrate`), `96-112`
(`rejectOldSessionStepUp`), `116-132` (`rejectOldShareLinks`),
`cmd/server/main.go:87-90` (exit 1), `internal/database/schema.go:20-31,76-81,203-216`,
`internal/database/migrate_copy.go:24-46`, `infra/connect-deploy/deploy.sh:633-660`
(rollback at 645-656), `infra/connect-deploy/units/luna-connect.conf:8-9` (two
instances, one data dir). New in `887ebe9be`.

What: `Migrate` refuses a database whose `share_links` still has `scope_kind`
(before running the schema, `db.go:116-132`) or whose `sessions` lacks
`stepped_up_at` (after, `db.go:96-112`). At `luna/v0.0.12` both shapes are the
old ones: the tag's schema has `email_verification_tokens`, no
`stepped_up_at`, and `share_links.scope_kind`. `main.go` turns the error into
`os.Exit(1)`, so the new binary cannot start. The two instances share
`/var/lib/luna/connect`, so both would refuse until the file is reset. The
deploy script drains an instance, installs the binary, starts it, waits for
`/healthz`, and on failure restores the previous binary and restarts it
(`deploy.sh:633-660`), so a normal `deploy.sh` run **rolls back and leaves the
site on the old version** rather than taking it down; the outage case is a
manual binary swap or a restart outside deploy.sh, where the service exits and
stays down. The recon's "hard outage until someone resets the DB" is therefore
too strong for the supported deploy path, but the upgrade is blocked either
way.

Why it matters: The product cannot ship this range over an existing database
without the operator deleting it. Deleting it drops accounts, devices, sessions,
billing rows, `luna_ids`, storage rows and share links; the encrypted objects in
B2 or the local store are then unreachable orphans unless the buckets are also
cleared. `AGENTS.md` explicitly permits this ("Early development, no existing
users... no migrations or backwards compatibility unless asked. Rewrite the
schema, drop the table, squash the migration"), so the direction is policy
compliant; what is missing is the operational step and its warning. The
`email_verification_tokens` loss is a second-order detail, not the main risk:
it is true that `migrateTables` names `email_tokens` and no code copies the old
table, but on the supported path the database is reset, so the tokens are gone
with everything else. It only matters to an operator who hand-adds
`stepped_up_at`, drops `scope_kind`, and then wonders why pending links fail.

Evidence:
- `db.go:23-25`: `rejectOldShareLinks` runs before `db.Exec(schema)`; a
  create-only schema cannot remove the old columns.
- `db.go:108-110`: "this database has an old sessions table; start with a
  fresh database".
- `luna-connect.conf:8-9`: two instances, both on `DATA_DIR=/var/lib/luna/connect`.
- `deploy.sh:645-656`: on unhealthy start, `restore_files`, restart, report
  "rolled back to the previous version".
- `db_test.go` has a test for the old device model only; the two new refusals
  have no test. `migrate_copy_test.go:59` covers the SQLite-to-Postgres source
  guard, which calls the same checks.
- `migrate_copy.go:24-46` names `email_tokens`; there is no copy from
  `email_verification_tokens` anywhere in the tree.

Repro / test gap: Create a database with the `luna/v0.0.12` schema (the tag's
`internal/database/schema.go`), start the HEAD binary against it, and watch it
exit with "old share_links table". Add a `db_test.go` case for each refusal
(seed the old table shape, assert the error text) and a deploy/README note that
says the upgrade requires a fresh database. There is no rollout test and no
backup/restore note in `docs/`.

Fix sketch: at minimum, fail loudly in `setup.sh`/`deploy.sh` with the exact
reset instruction, and add the two refusal tests. If a data-preserving path is
wanted later, add the column and copy the old token table in one transaction;
under the current policy, documenting the reset (and backing up the SQLite file
first) is the right size. Separately, the growing revoked `share_links` rows
(`share_links.go:119-123` only sets `revoked_at`) have no cleanup job; that is a
P3 maintainability item, not part of the upgrade risk.

### R-connect-3: Share record reads are unbounded, uncapped and unthrottled

Severity: P2
Confidence: high
Verdict: confirmed (pre-existing at `luna/v0.0.12`; not introduced by
`887ebe9be`)
Where: `internal/api/handlers/share_links.go:204-232` (`Info`),
`234-242` (`Records`), `244-265` (`Pack`), `267-306` (the pack-only egress cap),
`internal/api/handlers/offsite_read.go:243-292` (`writeRecords`, billing at
288-291), `internal/billing/usage.go:177-190` (`RecordEgress`).

What: `GET /api/v1/share/records/{kind}` resolves the link, loads every record
of that kind (`loadRecords`, `offsite_read.go:192-232`), base64-encodes the whole
set into one JSON response, and calls `billing.RecordEgress` for the total. It
never refuses, never applies a budget, and has no rate limit. The only cap on
the share path is `reserveShareEgress`, and `Pack` is its only caller
(`share_links.go:248-265`): records bypass it entirely. `Info` also writes
`share_links.last_opened_at` on every request (`share_links.go:222-225`), so
the cheapest endpoint in the set is a database write per call. The recon is
right that `writeRecords` "bills egress but never refuses" (it is
`offsite_read.go:288-291`).

Why it matters: Anyone holding a live link can pull the Luna's full record set
(`snapshots`, `keys`, `recipients`, `self`) in a loop. The records are encrypted
and the phrase is still needed to read them, so this is not plaintext exposure,
but it is an unbounded read amplification against a shared host: every call
re-reads the object store, allocates and marshals the whole set, and writes a
billing row. It also breaks the egress guarantee the pack cap was built for:
record egress counts toward the owner's `billing_period_egress`, and README
prices overage at $0.01/GB beyond 3x average storage, so a leaked link can put
the owner into overage. The `Info` write adds an easy write-amplification
vector. None of this requires the phrase.

Evidence:
- `share_links.go:241` passes straight to `writeRecords`; there is no
  `reserveShareEgress` equivalent.
- `offsite_read.go:262-291`: load everything, base64 it, `RecordEgress`, respond.
- `share_links.go:284-306`: the cap updates `egress_bytes` only for a pack.
- `grep` for `allowGuess`/`guessBlocked` in `share_links.go`,
  `private_open.go` and `offsite_read.go` returns nothing; there is no throttle
  on the share routes.

Repro / test gap: With one valid token, loop
`GET /api/v1/share/records/snapshots` and observe 200s with no 429 and a
growing `billing_period_egress` row. `share_links_test.go` covers replacement,
dead links, IDOR and pack egress, but has no record-read budget test. Add one
that sets a small stored size and asserts a 429 after the cap is exceeded.

Fix sketch: give records the same budget as packs. Compute the response total
first (or reserve per record) and apply the same `3 x stored bytes` cap against
`share_links.egress_bytes` before writing the body; include `storage_records`
bytes in `shareEgressCap`. For `Info`, write `last_opened_at` at most once per
minute (compare and update in one statement) or drop the write and set it when
the record list is served.

### R-connect-4: A missing private-scope record silently downgrades a pack

Severity: P3 (defense in depth and correct error reporting, not confidentiality)
Confidence: high
Verdict: confirmed behaviour, but the impact is much smaller than the recon
states; not introduced by `67c123226`
Where: `internal/api/handlers/private_open.go:160-204` (`loadScopeRecord`; the
index check is 167-176), `internal/api/handlers/offsite_read.go:338-392`
(`writePack`; the private check is 352-375), `internal/api/handlers/storage.go:511-521`
(`recordPack`, the scope tag), `crates/lunad/src/backup/offsite/private_run.rs:213-230`
(`publish_scope` before the copy), `crates/lunad/src/backup/offsite/retention.rs:194-213`
(the scope record is deleted only after the local pack rows are gone),
`crates/lunad/src/backup/offsite/private_check.rs:41-49` (the Luna re-publishes a
missing record).

What: `loadScopeRecord` returns `(false, nil)` - "not private" - on a missing
`storage_records` row for `pscopes/<scope>` (`private_open.go:171-173`), a
missing object (`185-187`), a record over the size limit (`196-198`), a parse
or signature failure (`199-202`), or a missing `luna_ids` row (`181-183`).
`writePack` then skips the private-session check and streams the pack after the
outer gate (a verified account session, or any share token). The recon's line
numbers are right and the behaviour is real. What the recon overstates is the
consequence: the pack is sealed to the private scope's X25519 + ML-KEM key, and
the only copy of that sealed scope secret on Connect is `sealed_scope_secret`
inside the very `pscopes` record that is missing, sealed to the owner's
phrase-derived key; neither Luna nor Connect keeps the plaintext scope secret
(`private.rs:1-8,24-39,384-421`). Without the phrase, the downloaded bytes are
useless; the pack body has no plaintext names or metadata
(`format.rs:54-84`). So this is not a confidentiality bypass. What is actually
lost is (a) the defense-in-depth layer: a verified session without step-up, or
a share link without a phrase, can fetch the ciphertext and learn its existence
and size; (b) the egress is billed to the owner and counts against a share
link's cap; and (c) the browser is told the pack is ordinary and fails to
decrypt, so a damaged record surfaces as a broken backup rather than "enter
your phrase again". Reachable triggers: a pscope object lost or deleted while
the index row remains (B2 object loss, out-of-band delete); a Luna orphan pack
whose local commit failed (`PutPack` leaves an unrecorded copy on purpose,
`storage.go:487-489`) followed by phrase retirement, where `retire_old_phrases`
counts only *local* pack rows before deleting the pscope
(`retention.rs:194-213`); or a signing-key mismatch that makes
`parseScopeRecord` fail. The Luna usually heals it: every private run calls
`publish_scope` before copying (`private_run.rs:222-228`), and the health check
re-publishes a record Connect lost (`private_check.rs:41-49`), so the window
lasts until the next backup or check.

Evidence:
- `private_open.go:171-173`: index miss -> `scopeRecord{}, false, nil`.
- `offsite_read.go:352-358`: only `err` blocks the read; `isPrivate == false`
  falls through to the plain stream at 376-387.
- `offsite_read.go:368-373`: the account owner gets 403 and a share link gets 404
  only when `isPrivate` is true.
- `git show luna/v0.0.12:.../private_open.go`: the missing-object path already
  returned `(false, nil)`. `67c123226` added the index check so an *ordinary*
  pack with a B2 backend does not turn a missing pscope object into a 500; it
  did not create the downgrade.
- `storage_packs.scope` is already stored from `X-Luna-Scope`
  (`storage.go:358,511-521`), so the missing bit is an explicit private marker.

Repro / test gap: Seed `storage_packs` with a scope S and a matching
`storage_records` row plus object for `pscopes/S`, delete the record row, then
call `GET /api/v1/offsite/lunas/{id}/packs/{pack}` as the verified owner with no
`X-Private-Token`: it returns 200 and the bytes today; the desired answer is
403 (account) or 404 (share). No test covers a missing pscope object;
`private_open_test.go` covers the present-record and signature paths only.

Fix sketch: stop inferring privacy from the presence of a record. Add a
`private` flag to the pack row (the Luna already sends the scope; send one more
header, or set the flag when the pscope index row is written) and gate on that.
Leave the index check for the ordinary-pack fast path, but when the flag says
private and the record cannot be read, answer 500 rather than serving the
bytes. A cheaper interim is to make a missing index row a 500 for scopes that
the Luna marked private, but the flag is the durable fix.

---

## Refuted / not a bug

### R-connect-2: Share links cannot be managed without the recovery phrase

Verdict: **refuted**. The code does not do what the report says.

The report claims `ShareLinksCard` is rendered "only inside the unlocked
`BackupFilesCard`" and that `shownFiles` "exists only when `backups` is
non-null". At HEAD, `BackupsPage.jsx:168-192` builds `shareCard` once and
inserts it into **both** branches of the `backups ? ... : ...` ternary: line 171
is the unlocked branch and line 186 is the not-unlocked branch, directly above
`<UnlockCard>`. The `backups` variable only chooses between
`OffsiteBrowser` and `UnlockCard`; it does not gate the share card.
`ShareLinksCard` lists links on mount (`ShareLinksCard.jsx:41-58`) and its
"Turn off" action (`98-116`) calls `revokeShareLink`, which needs only the
step-up the page already required to render `BackupFilesCard`
(`BackupsPage.jsx:312-327`). A user who has backups and lost the phrase sees
the card and can revoke; that is exactly the fix the report proposes, already
in place at `887ebe9be`.

Two small residuals, neither the reported bug: the card requires `hasBackups`
(`BackupsPage.jsx:261,312`), so if every stored byte for a Luna is removed by
Luna-side retention while the `share_links` row lives on, the card disappears
until expiry (the API revoke still works, and the link has nothing to serve);
and `ShareLinksCard` spans `ShareLinksCard.jsx:17-226`, not `17-118`. Nothing
here warrants a finding.

### Corrections to `03-connect-map.md` worth carrying into the dedupe

- R-connect-1 is a race, not a deterministic 403, and it predates the range.
  The page posted on mount at `luna/v0.0.12`; `887ebe9be` only added the
  step-up variant. The CSRF rejection is at `middleware.go:84-87`, not 78-86.
- R-connect-2's code reading is inverted (see above).
- R-connect-3 predates the range: the `Records`/`Pack` split and the pack-only
  cap both exist at `luna/v0.0.12`. Do not attribute it to `887ebe9be`.
- R-connect-4 predates the range. `67c123226` changed how a missing record is
  detected, not the `(false, nil)` fallback. Its real severity is P3, not P2.
- R-connect-5's "hard outage" is wrong for the supported deploy path: the
  deploy rolls back and the old version stays up. The risk is a blocked
  upgrade plus a manual database reset, not a surprise outage. The
  `email_verification_tokens` loss is a hand-migration detail.
- R-connect-6's `UpdateEmail` vector is limited to unverified accounts
  (`account_email.go:375-386`); the arbitrary-address vector is `Register`.
  The no-provider PII log is on billing notices (`Send`), not verification
  mail; the verification address log is the failure path at
  `account_email.go:464`.
- R-connect-7's "Where" mixes the UI gate into the authorization finding. The
  behaviour lives in `device.go:69-78`, `device_recovery.go:21-49` and
  `device_state.go:141-251`; `BackupsPage.jsx` is not involved. The revoke
  endpoint has no customer UI caller at all, so the practical stolen-session
  action is the password-free unbind.

## Test gaps confirmed

- No HTTP-level test runs `/account/verify-email` through `CSRF`; handler
  tests call the handler directly.
- No browser test opens a verification link with an empty cookie jar.
- No test asserts a record-read budget on the share path, or that `Info` does
  not write on every call.
- No test covers a missing `pscopes` object for a pack that was uploaded as
  private.
- No test covers `rejectOldShareLinks` or `rejectOldSessionStepUp`.
- No test pins the intended policy for unbind of a bound device, or for a
  share link after unbind/revoke.
- No test covers registration send limits or Nightmail 429/5xx handling.

# Email backup: IMAP connection stack and setup lookups

Deep-review unit E2. Scope: `luna/crates/lunad/src/mailbak/imap/{client,wire,tls}.rs`,
`mailbak/{dns,provider}.rs`, `api/mailbak/setup.rs`, and the connection setup in
`mailbak/sync.rs`, between `luna/v0.0.12` (5e8119744) and HEAD (0850cd91b).
Everything here is new code in this range. I read the files and the vendored crate
sources (`ureq 3.4.0`, `rustls 0.23.46`, `rustls-pki-types 1.15.1`,
`rustls-webpki 0.103.16`) and ran nothing.

## Findings

### R-IMAP-1: A saved mail credential is sent to any host the backup names, so editing a backup redirects the account password

Severity: P0 (the recon map's F1; the precondition is Read on a backup plus Write on a copy)
Confidence: high
Where: `luna/crates/lunad/src/api/mailbak/setup.rs:390-425`, `:452-464`, `:767-793`;
`luna/crates/lunad/src/mailbak/sync.rs:199-265` (both introduced by 764a7c7ce, handlers
moved to the blocking pool by 146b60b05)

What: the credential store is keyed only by `file_id`, and `file_id` is stored inside
the `.lunamailbak` file (`api/mailbak/mod.rs:72-81`, `secrets.rs:403`). Two code paths
then use that secret against whatever server the *request* or the *file* names, without
asking for the secret again. `POST /setup/test` takes `host`, `port`, `username` and
`signin` from the body (`setup.rs:226-241`, `:452-464`); when the body carries no
password, `test_credential` loads the saved one by file id (`setup.rs:404-424`) and
`run_test` sends it as `LOGIN` (or as the XOAUTH2 bearer for a Microsoft refresh token,
`setup.rs:329-345`). `PUT /setup/credentials` likewise accepts a new `host` and
`username` while keeping the existing secret (`setup.rs:767-793`). `sync::read_config`
reads `host` from the file and the secret from `mail-credentials/<file_id>`
(`sync.rs:216-253`), and the scheduler runs that sync with no further check
(`mailbak/scheduler.rs:421-440`, `jobs.rs:297-366`). Nothing compares the host or
username the secret is used with against the host or username it was saved with.

Why it matters: a Luna user with Write on a backup file, or with Read on one and Write
on any folder, can copy the file (the copy keeps `meta.file_id`), point the copy's host
at a server they control, and then call `POST /sync` (the copy is `ready`, so the route
accepts it) or `POST /setup/test` with no password. The daemon connects over TLS to the
attacker's host with a valid certificate for the attacker's own domain and performs
`LOGIN` with the account's app
password, or sends a live Microsoft access token (`IMAP.AccessAsUser.All`). This turns
"can edit a mail backup" into "has the live mailbox password", beyond what the file
permissions grant: the person may already read the backed-up mail, but the secret itself
is only readable to the daemon. The same path works without a copy for anyone who has
Write on the backup, and the Microsoft variant needs no password entry at all. The
`OpenedFile::file_id` comment ("a credential does not follow the copy",
`api/mailbak/mod.rs:74-75`) and the DESIGN's "a restored file asks to sign in again"
understate this: on the same Luna a copy keeps the id and therefore the secret, which
DESIGN later admits ("two copies on one Luna share the id and therefore the credential").

Evidence: `test_credential` never looks at `host`; `host_and_port` never compares with
`store.meta("host")`; `credentials_blocking` saves `host`/`username` without requiring
`password` while a credential already exists (`setup.rs:767-772`); `sync::read_config`
pairs the file's `host` with the store's secret. The web Settings form always sends
`host` and an empty `password` when the person edits only the server (`SettingsView.jsx:69-82`,
`:287-297`, `:306-320`), and `credentialsBody` never sends `trust_fingerprint`, so there
is no client-side guard either.

Repro / test gap: no test covers a host change against a saved credential. Missing: a
test that `PUT /setup/credentials {host}` with no password is refused (or that the
secret is dropped), and one that `POST /setup/test` with a host different from
`meta.host` and no password is refused. A cheap reproduction without the UI is to copy
a finished `.lunamailbak`, `PUT /setup/credentials` with `{"host":"mail.attacker.example"}`,
then `POST /setup/test {}` and observe the LOGIN on the attacker's server.

Fix sketch: bind the secret to `(host, port, username, signin)` when it is saved, and in
`test_credential`/`read_config` refuse a saved secret whose binding differs from the
requested/file host, requiring the password again (or performing a fresh
`PUT /setup/credentials` with a password). Clear `cert_fingerprint` whenever the host
changes. Correct the `OpenedFile::file_id` comment.

### R-IMAP-2: "Trust this certificate" is offered for every address, including Gmail and Fastmail

Severity: P1
Confidence: high (mechanism); the person must press the button
Where: `luna/web/src/components/files/mailbak/steps/TestStep.jsx:152-161`;
`luna/crates/lunad/src/mailbak/errors.rs:28-31`;
`luna/crates/lunad/src/api/mailbak/setup.rs:310-345` (introduced by 764a7c7ce and aea4845e3)

What: any failed chain or hostname check yields `certificate_not_trusted` with the leaf
fingerprint (`tls.rs:179-195`), and the wizard renders a one-click "Trust this
certificate" button for that fingerprint with no restriction on the provider or host.
The server accepts `trust_fingerprint` for any provider, pins the leaf, and then sends
`LOGIN` to that certificate (`setup.rs:310-345`). A failed test disables Continue
(`Wizard.jsx:225`, `:262`), so "Trust this certificate" is the only forward control on
that step. The explanatory sentence says "If it is your own server, you can trust it",
but nothing enforces that condition and nothing describes what pinning means.

Why it matters: on a hostile network (hotel, cafe, conference Wi-Fi), an on-path attacker
answers the TCP connection to `imap.gmail.com`/`imap.fastmail.com` with a self-signed
certificate. The wizard's automatic test shows "the certificate isn't from a company
Luna trusts" and one button to continue; tapping it pins the attacker's certificate,
after which every sync sends the person's app password (or Microsoft access token) to
the attacker. A person who has used mail clients for years has been trained that
"certificate warning -> continue" is sometimes needed; here the product makes that the
primary action and suppresses the fact that the certificate's subject and issuer are
not the provider at all. The fingerprint is hidden behind an `InfoHint` the person
cannot reasonably compare.

Evidence: `TestStep.jsx:135-161` shows the fingerprint as an aside and the button without
any provider condition; `errors.rs:28-31` is the copy; `run_test` never checks
`chosen.id` before honouring `trust_fingerprint` (`setup.rs:309-318`). The same is true
for `PUT /setup/credentials` (`setup.rs:790-792`), which accepts a pin from the request.

Repro / test gap: the fake lunad has a `badcert.example` case
(`web/src/dev/fake/handlers/mailbak.js:301`) that exercises the button; there is no test
that Gmail/Fastmail/Outlook do not offer it. Missing: a server-side test that a
`trust_fingerprint` against a known provider's host is refused, and a web test that the
button is hidden for a known provider.

Fix sketch: only offer and accept a pin for `provider === "generic"` (and a host that is
not one of the table's `imap_host` values); on known providers, show "Luna could not
verify this server. Check that this Luna is online and its date is right." and no
bypass. If a bypass must exist for self-hosted servers, put it behind an explicit
"Advanced" disclosure with the warning that this skips the name check.

### R-IMAP-3: A 50-message batch that exceeds the 256 MiB reply cap wedges the folder on every retry

Severity: P1
Confidence: high
Where: `luna/crates/lunad/src/mailbak/sync.rs:43`, `:606-644`;
`luna/crates/lunad/src/mailbak/imap/client.rs:40-45`, `:397-448` (the reply cap from
1933d320a, the batch size from 764a7c7ce)

What: `fetch_and_store` asks for 50 messages in one `UID FETCH` (`BATCH = 50`).
`read_reply` counts every literal in that one reply and returns
`Internal("the mail server sent an answer larger than Luna accepts")` once the total
passes `MAX_REPLY_BYTES` (256 MiB). Fifty messages averaging more than about 5.2 MiB
exceed the cap, and the error aborts the whole command; a batch of five 52 MiB messages
does the same. `fetch_and_store` propagates the error, and `sync_folder` returns at
`sync.rs:410` before `set_last_uid` at `:429-431`, so the folder's mark never moves and
the scheduler retries the same UIDs after 15 minutes. Every retry buffers up to 256 MiB
before failing, and the folder never makes progress.

Why it matters: 5 MB messages are ordinary (a handful of photos, a scanned PDF), so a
mailbox with a run of such messages cannot be backed up at all. The DESIGN says a message
above the 64 MiB literal cap is skipped, recorded in `skipped_large`, and the folder's
last UID moves past it; that holds for one oversized literal, not for an aggregate over
the reply cap. The failure is also reported as the generic "Luna ran into a problem with
this email backup" because `Internal` hides its detail (`errors.rs:103-108`), so the
person cannot tell why the backup stopped, and the 15-minute retry burns 256 MiB each
time. A hostile server can force the condition deliberately by sending 5 x 52 MiB for any
batch.

Evidence: `sync.rs:613-615` chunks by `BATCH`; `client.rs:436-442` accumulates literal
bytes and fails at the cap; `sync.rs:410` returns before `:429-431` records progress. The
existing `a_message_left_out_of_a_fetch_is_counted_and_skipped` test covers only the
per-literal 64 MiB skip.

Repro / test gap: no test drives a reply over `MAX_REPLY_BYTES`. Missing: a scripted
server that answers a 5-message fetch with five 52 MiB literals (260 MiB in total, each
under the 64 MiB literal cap) and a test asserting the run records the batch as skipped
and advances `last_uid`, instead of failing forever.

Fix sketch: make the `UID FETCH` size respect the byte cap (for example, fetch at most
`MAX_REPLY_BYTES / MAX_LITERAL` messages, or split a failed batch in half and retry it),
and on a reply-too-large error write the batch to `skipped_large` and advance `last_uid`,
the same way the single-literal case works. Alternatively, stream each literal to a
temporary file instead of buffering the whole reply.

### R-IMAP-4: A pinned-certificate mismatch is reported as "could not reach", and the new fingerprint is never offered

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/mailbak/imap/tls.rs:320-343` (the `General` error),
`:179-195` (only `InvalidCertificate` is classified), `api/mailbak/setup.rs:301-303`
(introduced by aea4845e3)

What: when the pinned leaf does not match, `PinnedVerifier::verify_server_cert` returns
`TlsError::General(...)`. `handshake_error` only maps `TlsError::InvalidCertificate(_)` to
`MailbakError::CertificateNotTrusted`; every other TLS error becomes
`CannotReachServer`, and the fingerprint recorded for the mismatched certificate is only
written to the debug log. The same happens when the person pastes a malformed
fingerprint: `normalize_fingerprint` strips non-hex characters and the resulting short
string never matches, so the test answers "Could not reach imap.example. Check the
server address and port, and that this Luna is online."

Why it matters: the pin is a leaf DER hash, so every certificate renewal on a
self-hosted server changes it. After renewal the backup fails every sync with a
misleading "cannot reach" message, the wizard/Settings shows no new fingerprint and no
"Trust" action, and the only recovery in the UI is deleting and recreating the backup
(the wizard is only shown in the `setup` state, and the Settings trust button does not
persist -- see R-IMAP-5). A malformed paste produces the same dead end. This is the one
certificate-related failure a person is most likely to see on the feature's intended
self-hosted path, and the code classifies it as a network problem.

Evidence: `tls.rs:339-341` returns `TlsError::General`; `tls.rs:180-193` checks
`InvalidCertificate` only; `setup.rs:301-303` adds `fingerprint` to the body only for
`CertificateNotTrusted`. The rustls handshake propagates the verifier error unchanged
(`rustls-0.23.46/src/common_state.rs:622-631`).

Repro / test gap: no test drives a real handshake with a pinned certificate, so the
error mapping is untested. Missing: a rustls test server with a certificate A, a pin for
certificate B, and an assertion that the answer is `certificate_not_trusted` with A's
fingerprint.

Fix sketch: make the pinned verifier return
`TlsError::InvalidCertificate(CertificateError::Other(...))`, or special-case a pinned
policy in `handshake_error` and always answer `CertificateNotTrusted` with the recorded
fingerprint. Validate that `trust_fingerprint` normalizes to exactly 64 hex characters
before storing or comparing it.

### R-IMAP-5: "Trust this certificate" in Settings tests with the pin but never saves it

Severity: P2
Confidence: high
Where: `luna/web/src/components/files/mailbak/steps/TestStep.jsx:88-98`;
`luna/web/src/components/files/mailbak/SettingsView.jsx:69-82`, `:287-297`, `:306-320`
(introduced by 764a7c7ce and dfab71209)

What: `run(fingerprint)` only writes `trust_fingerprint` into the draft when
`mode === "wizard"`. In Settings mode the test goes out with the pin and succeeds, but
the draft keeps no pin, and `credentialsBody` never includes `trust_fingerprint` even
though `PUT /setup/credentials` accepts it (`setup.rs:790-792`). `openConnection` also
never seeds a pin from `/status` (the status does not return one).

Why it matters: a finished backup can only be re-trusted from Settings; the wizard is
unreachable once `address` is set. So after the certificate of a self-hosted server
renews (or the person installs a replacement), the button appears to work (the test
passes) and the next sync still fails. Combined with R-IMAP-4 this makes the
self-hosted/pinned path effectively unrecoverable without deleting the backup; and the
toast "Signed in again" after a save that changed nothing is actively misleading.

Evidence: `TestStep.jsx:92-96`; `SettingsView.jsx:69-82` returns
`{password, host, port, security, username}` for a password sign-in and no
`trust_fingerprint`; the server side already accepts it, so this is a wiring gap, not a
missing feature.

Repro / test gap: the SettingsView test does not exercise a certificate failure. Missing:
a render test that pressing Trust in Settings sends `trust_fingerprint` to
`/setup/credentials` (or that the button is not shown in Settings).

Fix sketch: in `run`, always patch the draft with the fingerprint; include
`trust_fingerprint` in `credentialsBody` when present. Clear it when host, port or
username changes in the same draft so a stale pin cannot be saved for a new server.

### R-IMAP-6: `send_literal` has no reply cap, so a server can grow memory without bound during LOGIN

Severity: P2 (P1 if an attacker-controlled mail server is in scope)
Confidence: high on the missing cap; medium on the practical trigger
Where: `luna/crates/lunad/src/mailbak/imap/client.rs:365-395`; compare
`read_reply` at `:397-448` (the cap added by 1933d320a applies only to `read_reply`)

What: `send_literal` waits for the server's `+` continuation and pushes every other line
into `lines` with no byte or line limit. `read_reply` was hardened in 1933d320a with
`MAX_REPLY_LINES` (10,000) and `MAX_REPLY_BYTES` (256 MiB); `send_literal` predates that
and was not updated. `lines` is a `Vec<ReplyLine>` where each line can be 64 KiB
(`MAX_LINE`), so a server that answers `a1 LOGIN {n}` with an endless stream of untagged
lines and no continuation allocates until the process is killed.

Why it matters: `POST /setup/test` and the first sync both reach `LOGIN` on any server a
person can name (with any password for `/setup/test`). A malicious generic-provider
server, a hijacked DNS answer, or a user who can write a `.lunamailbak` can stream lines
until Luna's daemon is OOM-killed; on a 2 GiB target the daemon is also bounded by the
320 MiB free-memory guard (`sync.rs:46`), which this path ignores. The daemon is the
whole product (web UI, files, drives), so an OOM kill is a full outage until restart.

Evidence: the loop at `client.rs:371-394` pushes `_ => lines.push(ReplyLine::new(line))`
with no counter; `read_reply` is the only place that checks `MAX_REPLY_LINES`/`BYTES`.

Repro / test gap: no test sends extra lines before a literal continuation. Missing: a
scripted-server test that answers `LOGIN {n}` with more than `MAX_REPLY_LINES` untagged
lines and asserts a protocol error rather than growth.

Fix sketch: apply the same byte/line budget in `send_literal` (pass the accumulated size
in and check it on each pushed line), and cap the total reply size for a command that
carries literals.

### R-IMAP-7: There is no overall deadline, so one drip-feeding server holds a blocking thread and the single sync slot forever

Severity: P2
Confidence: high on the mechanism; medium on the attack being reachable
Where: `luna/crates/lunad/src/mailbak/imap/tls.rs:33`, `:155-166`, `:168-177`;
`luna/crates/lunad/src/mailbak/imap/client.rs:491-515`; `luna/crates/lunad/src/main.rs:30`;
`luna/crates/lunad/src/jobs.rs:290-310`

What: `READ_TIMEOUT` is a per-syscall timeout. `next_event` calls `transport.read` in a
loop and resets the 60-second clock on every byte received; `complete_handshake` does
the same through `complete_io`. A server that sends one byte every 59 seconds keeps a
connect, handshake, command or `LOGOUT` alive indefinitely, and the module's doc claim
that "the handshake and every later read or write may take up to READ_TIMEOUT"
(`tls.rs:54-57`) is not true for a drip. There is no elapsed-time budget for a run in
`sync.rs` either.

Why it matters: the daemon runs two async workers and 16 blocking threads
(`main.rs:25-31`). One malicious or broken server can hold the only `mailbak_sync` slot
(`jobs.rs:297-310`) forever, so no backup on the Luna ever syncs again and `/status`
keeps saying a sync is running. `POST /setup/test` is reachable by any user with
`CAP_EDIT` on a mailbak file (they can create an empty one), holds a blocking thread for
the same unbounded time, and 16 such calls stall every blocking route in the daemon
(disk reads, listings, indexing, syncs). `open_socket`'s `to_socket_addrs` is also a
libc resolver call with no timeout, on the same thread.

Evidence: `client.rs:497-513` loops on `read` with no counter or deadline;
`tls.rs:160-164` sets only `set_read_timeout`; `tls.rs:173` loops `complete_io` until
done; `main.rs:30` caps blocking threads at 16; no route-level rate limit exists for the
mailbak routers (`api/mailbak/setup.rs:60-71`).

Repro / test gap: no test covers a slow server. Missing: a scripted server that sends a
greeting byte every few hundred milliseconds and a test asserting the run fails after a
bounded total time (the test can use a short configured deadline).

Fix sketch: add an absolute deadline to a sync/test (for example, a `Deadline` carried in
`Client`, checked before each `read`/`write`, or `TcpStream::set_read_timeout` recomputed
from the remaining budget), and a small per-server connection budget for
`/setup/test`. A single request should not be able to hold the only sync slot for longer
than the connect + login + one folder.

### R-IMAP-8: The autoconfig fetch follows redirects, allows plaintext, and has no private-address guard

Severity: P2
Confidence: high on the mechanism; medium on impact
Where: `luna/crates/lunad/src/mailbak/dns.rs:155-194` (introduced by 62beb027f)

What: `fetch_autoconfig` builds `https://autoconfig.{domain}/mail/config-v1.1.xml` from
the person's domain and calls `ureq` with a 10 s global / 5 s connect timeout, a 512 KiB
body limit and TLS verification against `webpki-roots`. It does not set
`https_only(true)`, does not disable redirects, and does not inspect the address the
name resolves to. `ureq 3.4.0` defaults to `max_redirects: 10` and `https_only: false`
(vendored `src/config.rs:864-891`), so a redirect to `http://127.0.0.1:8090/...`,
`http://192.168.1.1/...` or a link-local metadata address is followed, in plaintext.
The domain is user text: `address_parts` only rejects whitespace (`setup.rs:853-864`),
so characters such as `:`, `/`, `?` and `#` reach the URL, and a hostile DNS answer can
point `autoconfig.<domain>` anywhere.

Why it matters: the lookup is made by the daemon, not the browser, so this is a blind
GET-only SSRF from the Luna into its own LAN and loopback. The response is parsed for
`<incomingServer>`, so an attacker normally cannot read the internal response, but a
redirect to an internal service can perform side-effecting GETs and a plaintext redirect
lets any on-path party replace the autoconfig answer (which then chooses the IMAP host
and port the wizard offers). The module's own comment says the file "lives on the
domain's own server"; the implementation does not hold to that.

Evidence: `dns.rs:161-169` has no `.https_only` or `.max_redirects` call; the request
builder uses `http_status_as_error(false)` and then checks status 200
(`dns.rs:165`, `:176-180`); `parse_autoconfig` accepts `<hostname>` from the body with no
link to `domain` (`dns.rs:692-719`).

Repro / test gap: no test covers redirects, a non-global resolved address, or a
plaintext answer; all autoconfig tests call `parse_autoconfig` on a literal string.
Missing: a test server that redirects to `http://127.0.0.1:<port>/` and an assertion
that the fetch is refused.

Fix sketch: build the request with `.https_only(true)` and `.max_redirects(0)`, and
resolve the name first (or use a connector that reports the peer address), refusing
loopback, link-local, ULA and RFC 1918 addresses unless the person explicitly chose a
local server. Validate the domain label explicitly instead of relying on the URL parser.

### R-IMAP-9: Tombstones match by Message-ID across every folder, so deleting one copy suppresses the same message everywhere

Severity: P2 (the recon map's F8)
Confidence: medium (design intent is arguable)
Where: `luna/crates/lunad/src/mailbak/store.rs:2288-2296`, used by
`luna/crates/lunad/src/mailbak/sync.rs:606-644` (the `Message-ID` clause was introduced
with the schema in 764a7c7ce; the UIDVALIDITY scoping in 2e3ea95d6)

What: `is_tombstoned_conn` matches either `(folder_id, uid, uidvalidity)` or
`(message_id = ?)` with no folder condition. Commit 2e3ea95d6 explains the intent as
"a Message-ID still matches in any epoch, because that names the deleted message
itself"; the SQL goes further and matches it in any *folder*.

Why it matters: copies of the same message under one Message-ID are normal -- Gmail's
All Mail plus a label folder, a message sent to oneself, mailing-list copies filed in
two folders. A person who stages one row in one folder for deletion (the editor deletes
a message id, not an account-wide Message-ID) silently loses the same message from every
other folder's backup on the next sync, including folders they did not open. The row is
never fetched, so the file's own `skipped` count records it as "deleted from this
backup" and the person has no way to see that another folder's copy was collateral.

Evidence: the SQL at `store.rs:2290-2293`; `insert_one` returns `Ok(None)` for a
tombstone (`store.rs:2205-2208`), and `fetch_and_store` counts that as skipped
(`sync.rs:638-640`).

Repro / test gap: the store tests do not cover two folders with the same Message-ID.
Missing: a test that deletes UID 1 in folder A and asserts folder B's copy of the same
Message-ID is still inserted.

Fix sketch: scope the Message-ID clause to the same folder (`t.folder_id = ?1 AND
t.message_id = ?3`). That keeps the renumbering protection (folder ids are stable across
UIDVALIDITY changes) without suppressing other folders.

### R-IMAP-10: `parse_search` harvests numbers from any line, so an unsolicited `EXISTS` or `UIDNEXT` can become a UID

Severity: P3
Confidence: high on the behaviour; medium on impact
Where: `luna/crates/lunad/src/mailbak/imap/wire.rs:228-256`;
`luna/crates/lunad/src/mailbak/imap/client.rs:224-241`;
`luna/crates/lunad/src/mailbak/sync.rs:473-486` (introduced by 62beb027f)

What: `parse_search` skips an optional `*` and a `SEARCH` keyword, but if the line does
not start with `SEARCH` it still scans the whole line and appends every number it finds.
`uid_search` calls it for every untagged line in the reply, and servers are allowed to
send unsolicited `* n EXISTS`, `* n FETCH` or `* OK [UIDNEXT n]` lines at any time.

Why it matters: during a normal search the injected number is usually filtered out by
`search_new_uids`'s range check, so the damage is a wasted fetch. The `UIDNEXT 0` path
(`sync.rs:473-486`) has no range filter: it takes all numbers from the reply, retains
those `>= from`, and sets `last_uid` to the largest. An EXISTS count, a UIDNEXT value or
a message sequence number above `from` can therefore advance `last_uid` past real
messages, which are then never searched; the file keeps reporting success. The same parser is used for
the `SEARCH` data form in the tests, which is why the test suite does not notice.

Evidence: `wire.rs:236-241` only consumes `SEARCH` when present; `wire.rs:243-255`
accepts digits from anywhere; `uid_search` loops over all `reply.lines`
(`client.rs:233-237`); `sync.rs:477-481` uses the unfiltered result.

Repro / test gap: missing tests that a SEARCH reply carrying `* 4 EXISTS` or
`* OK [UIDNEXT 99]` yields only the numbers from `* SEARCH`, and that a `UIDNEXT 0`
folder with an unsolicited line does not move `last_uid`.

Fix sketch: return an empty vector unless the line is an untagged `SEARCH` (or the bare
data form used by tests), and also reject a parsed UID outside the requested range in
`uid_search`.

### R-IMAP-11: A FETCH line without a UID creates a UID 0 row that wedges the folder forever

Severity: P3
Confidence: high on the mechanism; the trigger is a broken or hostile server
Where: `luna/crates/lunad/src/mailbak/imap/wire.rs:328-370`;
`luna/crates/lunad/src/mailbak/imap/client.rs:583-603`;
`luna/crates/lunad/src/mailbak/sync.rs:665-685`

What: `parse_fetch` initialises `uid: 0` and only overwrites it when the FETCH list
contains a `UID` item (`wire.rs:328-336`, `:368-370`). Every fetch command the client
issues asks for `UID`, but nothing rejects a reply line that omits it, and
`split_fetches` accepts any parsed line. `fetch_and_store` then inserts a message with
`uid = 0`; later `held_uids` includes 0 and `refresh_flags` sends
`UID FETCH 0 (UID FLAGS)`, which RFC 3501 does not allow as a UID. A server that answers
BAD makes `sync_folder` fail on every run, after the row is already committed, so the
folder never syncs again; a lenient server leaves a bogus row in the file.

Why it matters: one malformed response (a broken server, a proxy, or anything that drops
items from a FETCH list) permanently stops a folder while the rest of the account looks
healthy; the only repair is manual. The same code also stores a UID the client did not
ask for, which a hostile server can use to inject rows that the search did not report.

Evidence: `wire.rs:328-336`; `client.rs:585-600` has no "was requested" check;
`sync.rs:672-680` turns every held UID into a FETCH request.

Repro / test gap: no test sends a FETCH line without `UID` or with an unrequested UID.
Missing: a scripted server that answers the body fetch with `* 1 FETCH (RFC822.SIZE 10
BODY[] {3})`, then a second sync that asserts no `UID FETCH 0` is sent.

Fix sketch: after parsing, drop a fetch whose `uid == 0` or whose UID is not in the
requested set, and log it. Do the filtering in the client (`split_fetches`), not in the
store, so every caller gets it.

### R-IMAP-12: The security-critical path has no test that actually runs TLS

Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/mailbak/imap/tls.rs:380-458`;
`luna/crates/lunad/src/mailbak/imap/client.rs:730-1083`;
`luna/crates/lunad/src/mailbak/dns.rs:847-1158` (all introduced by 62beb027f, aea4845e3,
764a7c7ce)

What: every `Client` test connects a plain `TcpStream` through `Client::attach`, which
skips `TlsStream` entirely. The `tls.rs` tests feed the literal bytes `b"abc"` and
`b"another certificate"` to `PinnedVerifier::verify_server_cert` directly, so they test
the fingerprint helper, not that rustls is wired to it. Nothing verifies that the WebPKI
path rejects a self-signed certificate, that a hostname mismatch is rejected, that a pin
is actually honoured by a handshake, or that a pin mismatch produces
`certificate_not_trusted` (which R-IMAP-4 shows it does not). The DNS tests cover only
pure parsing: no UDP/TCP exchange, no TC-bit retry, no spoofed-ID rejection, no timeout.
The sync tests use the same plain-socket `FakeServer` and never exercise a hostile
server beyond an oversized literal.

Why it matters: this is the feature's trust boundary. A regression that replaced the
verifier with an accepting one, or that dropped `server_name` from the handshake, would
pass the whole suite. R-IMAP-4 and R-IMAP-6 are exactly the kind of defect a
hostile-server test would have caught, and the suite has neither.

Evidence: `client.rs:761-770` (`Client::attach` over `TcpStream`); `tls.rs:422-456`
(fake DER); `dns.rs:888-1157` (parser-only tests); `sync.rs:887-927` (same fake server).

Repro / test gap: add (a) a rustls test server with a self-signed certificate and a
`TlsStream::connect` with `WebPki` that must fail with `CertificateNotTrusted`;
(b) the same server pinned by fingerprint, which must succeed, and pinned by a different
fingerprint, which must answer `CertificateNotTrusted` (R-IMAP-4); (c) a hostname
mismatch; (d) a DNS test with a local UDP/TCP resolver that sets TC and checks the TCP
retry; (e) a scripted server that sends 10,001 untagged lines before a continuation
(R-IMAP-6).

Fix sketch: add the fixtures above to the existing `#[cfg(test)]` modules, with a
locally generated self-signed certificate and a localhost TCP server, so `./ci` runs them
without a network. The TLS case can reuse a small `rustls` server; the DNS case needs a
UDP and TCP listener on 127.0.0.1 with a resolver argument on `query`.

### R-IMAP-13: Internationalised domains can never be set up, and the error blames a typo

Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/mailbak/dns.rs:656-670`;
`luna/crates/lunad/src/api/mailbak/setup.rs:853-864`; `mailbak/imap/tls.rs:68-73`
(introduced by 62beb027f, 764a7c7ce, aea4845e3)

What: `address_parts` accepts any non-whitespace domain, including Unicode;
`dns::is_queryable` then rejects anything non-ASCII, so `lookup_mx` returns
`NoMailServers`, whose sentence is "No mail servers found for <domain>. Check the
address for typos." No punycode conversion happens anywhere; `ServerName::try_from`
also rejects a non-ASCII host and answers `cannot_reach_server`. The DNS module's own
comment says non-ASCII domains "need punycode first; until setup converts them, they are
treated like a domain with no mail servers", but setup never converts them.

Why it matters: `bücher.example` or any IDN address is a legitimate address, and the
person is told they made a typo. A manual server host also cannot contain Unicode, which
is fine for the wire but should be explained. This is a plain-language and
correctness defect on the first step of the wizard.

Evidence: `dns.rs:668-670`; `setup.rs:859-862`; `dns.rs:1024` has a test asserting
`build_query` refuses a Unicode name, confirming the behaviour is deliberate but not the
message.

Repro / test gap: missing a test that an IDN address either resolves via punycode or
answers a specific "international addresses are not supported yet" sentence.

Fix sketch: convert the domain with the `idna` crate before `is_queryable`, or reject it
in `address_parts` with a dedicated message. Keeping these two paths consistent matters
more than which one is chosen.

### R-IMAP-14: One reply can allocate about the daemon's whole memory budget, and the literal is reserved before it arrives

Severity: P3
Confidence: medium
Where: `luna/crates/lunad/src/mailbak/imap/wire.rs:688-694`;
`luna/crates/lunad/src/mailbak/imap/client.rs:40-45`, `:397-448`;
`luna/crates/lunad/src/mailbak/sync.rs:46` (caps from 1933d320a)

What: `MAX_REPLY_BYTES` is 256 MiB and `MAX_LITERAL` is 64 MiB. The reader uses
`Vec::with_capacity(len as usize)` for an announced literal, so the full 64 MiB is
reserved before the first byte arrives. The reply cap counts literals only when they are
complete, so the peak for one reply is roughly 256 MiB of attached literals plus one
64 MiB in flight -- about 320 MiB, exactly the `MIN_FREE_BYTES` floor the sync uses to
decide whether the box is short on memory (`sync.rs:46`). The sync's memory guard runs
between batches, not during a reply.

Why it matters: on the 2 GiB target a single hostile or oversized reply can push the
daemon to the edge of available memory while a 64 MiB message is then parsed and
zstd-compressed, before the next batch's guard can react. The 64 MiB literal cap is a
product decision, but the reply cap should leave room for the parser and the compressor
rather than consuming the guard's entire headroom.

Evidence: `wire.rs:690-692`; `client.rs:436-442`; `sync.rs:46`.

Repro / test gap: no test measures peak allocation or exercises a reply that reaches
the cap with several maximal literals. Missing: a test that the cap leaves the batch
under the memory guard (or that the guard is checked before parsing a fetched body).

Fix sketch: lower `MAX_REPLY_BYTES` to a fraction of the free-memory floor (for example
64 MiB, matching one literal, since batches are 50 messages and each is stored
immediately), and check the memory guard before decompressing/parsing each message.

### R-IMAP-15: `Security::None`/`StartTls` are dead but documented as usable, and the stored `security` value is ignored

Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/mailbak/dns.rs:75-96`, `:699-714`;
`luna/crates/lunad/src/api/mailbak/setup.rs:143-164`, `:653-655`, `:936-944`;
`luna/crates/lunad/src/mailbak/sync.rs:225-230`

What: `dns::Security` models three transports and its doc says `None` is used by "a
server whose fingerprint the person trusted"; `parse_autoconfig` returns `None` for
`<socketType>plain</socketType>`, but `server_for` discards anything that is not
`Security::Tls`, `check_security` rejects "starttls"/"none"/"plain" on every route, and
`finish` hardcodes `("security", TLS)` regardless of what the body said. On the sync
side, `read_config` never reads the stored `security` key at all. So a file that somehow
said `security=none` would still be connected with TLS (the safe direction), and the
autoconfig `plain` branch is unreachable but sits one condition away from a downgrade.

Why it matters: the pairing of a documented "no TLS" option with a `check_security`
that rejects it invites a future change to "support the setting the file already has",
which would be exactly the downgrade the rest of the stack avoids. The unreachable
`plain` mapping and the `Security::None` doc comment should not ship; they also make the
contract's `security` field meaningless, since it is always `"tls"`.

Evidence: `dns.rs:699-706` maps `"plain"` to `None`; `setup.rs:151-154` only takes
`Security::Tls` from autoconfig; `setup.rs:653-655` writes `TLS`; `sync.rs:225-230`
never reads `security`; `setup.rs:936-944` is the gate.

Repro / test gap: `a_known_provider_uses_its_own_server` and `only_tls_is_accepted`
cover the gate; nothing covers a stored `security=none` file. Missing: a test that
`read_config` ignores a non-TLS stored value (and a comment saying why), or removal of
the enum variants.

Fix sketch: drop `Security::None`/`StartTls` from the DNS model (or keep them only for
parsing and map them to "not usable" explicitly), and make `read_config` reject a stored
`security` other than `tls` with a plain sentence instead of silently ignoring it.

## Checked, no issue

- **No plaintext path in the client.** The client only speaks implicit TLS on a raw
  `TcpStream`; there is no STARTTLS and no fallback after a failed handshake
  (`tls.rs:59-83`, `client.rs:97-105`). `check_security` rejects every value except
  `tls` and empty (`setup.rs:936-944`), and `finish` writes `tls` unconditionally
  (`setup.rs:653-655`). The `Security::None` surface is dead (R-IMAP-15).
- **Protocol versions.** `with_safe_default_protocol_versions()` gives TLS 1.2 and 1.3
  only (`tls.rs:241-243`); there is no `allow_ssl` or legacy version.
- **WebPKI verification.** `WebPkiServerVerifier` with `webpki_roots` handles the chain,
  the name, the validity window and the key usage (`tls.rs:223-234`). SNI is derived by
  rustls from the `ServerName`, so a DNS host gets SNI and an IP literal gets none
  (`tls.rs:68-79`). An IP literal is parsed as `IpAddress` by `rustls-pki-types` and
  checked against the SANs.
- **Pin semantics.** The pin is SHA-256 over the leaf DER, compared after normalising
  case, colons and spaces (`tls.rs:112-134`, `:329-342`). A different certificate with
  the same key does not pass, because the whole DER is hashed; a presented certificate
  without its private key still fails the handshake signature
  (`verify_tls12_signature`/`verify_tls13_signature` use the presented leaf). The chain,
  name and expiry are deliberately not checked once pinned, which matches the design.
  A mismatch fails closed; it is only reported wrongly (R-IMAP-4).
- **Fingerprint reporting.** The recording verifier writes the presented leaf before
  delegating, so a chain failure can show the exact certificate the server sent
  (`tls.rs:259-274`); the fingerprint reaches the test body only for
  `certificate_not_trusted` (`setup.rs:301-303`), which is the right shape.
- **Command injection.** Credentials travel as literals with a server continuation
  (`client.rs:128-143`, `:338-395`); mailbox names are modified-UTF-7 encoded and then
  quoted, with a backslash escaping each quote or backslash and CR/LF/NUL rejected
  (`client.rs:199-201`, `:676-717`); header field names are restricted to ASCII
  alphanumerics and `-`
  (`client.rs:633-646`); UID sets are built from integers only (`client.rs:648-673`);
  SEARCH text is restricted to alphanumerics, space, `:` and `*` (`client.rs:224-232`).
  There is no path by which a folder name, username, password or header name can start a
  new command.
- **Wire bounds and panics.** `MAX_LINE` 64 KiB, `MAX_LITERAL` 64 MiB, reply line and
  byte caps (`wire.rs:13-15`, `client.rs:40-45`). The literal reader handles a CRLF
  split across chunks, a CRLF inside a literal, zero-length literals and a literal above
  the cap without buffering it (`wire.rs:649-746`); the line cap is enforced both across
  chunks and within one (`wire.rs:656-669`, `:700-710`). `parse_internal_date` guards
  the timezone bytes before slicing and is tested with multi-byte input
  (`wire.rs:460-477`, `:1110-1114`); the FETCH/LIST/search parsers are bounds-checked
  through `Cursor::get` and return `None` on hostile bytes rather than panicking.
- **DNS anti-spoofing basics.** The query ID is fresh from `OsRng` for every lookup, the
  UDP socket is `connect`ed to the server (so the kernel filters the source), the
  response must be a response (`QR` set) with the same ID, a present question must carry
  the same type, class and name (a QDCOUNT=0 answer skips that check, but the ID and the
  connected socket are the real defences), and pointers must point strictly backwards
  with a 16-hop and 255-byte cap (`dns.rs:249-296`, `:333-398`, `:404-456`). NXDOMAIN, an
  empty answer and a null MX all become `no_mail_servers` (`dns.rs:506-538`). Truncation
  sets the TCP
  retry (`dns.rs:257-269`, `:299-301`). `/etc/resolv.conf` is read in order, deduplicated
  and capped at three servers, with 1.1.1.1 only when the file yields none
  (`dns.rs:617-652`). There is no DNSSEC, which the module documents
  (`dns.rs:1-16`); the MX set only decides the provider suggestion and the server
  default, both of which the person can override, so I am not filing it separately.
- **Autoconfig parser.** The body is capped at 512 KiB, the status must be 200, the TLS
  is the ureq default (public roots), the XML is scanned with no DTD or entity
  expansion (only the five named entities and bounded numeric references), and only an
  `incomingServer type="imap"` yields a value (`dns.rs:155-194`, `:673-845`). The
  redirect/address issues are R-IMAP-8.
- **Provider matching.** Suffix matching respects a label boundary, so `notgoogle.com`
  and `google.com.evil.test` fall back to generic (`provider.rs:150-171`,
  `:271-280`); Proton is refused; the ChatGPT link keeps only the part after the last
  `@` and percent-encodes everything outside the unreserved set (`provider.rs:183-204`).
- **Sync progress rules.** `last_uid` never moves backwards (`sync.rs:427-431`); a
  changed UIDVALIDITY resets it and forces a Message-ID re-match before bodies
  (`sync.rs:375-410`); a partial search pass refuses to rebase a folder with held mail
  rather than parking live messages (`sync.rs:381-385`); one folder's failure keeps the
  earlier folders' committed work and the first error is reported (`sync.rs:314-328`,
  `:815-829`); `logout` runs after a successful connect on both outcomes
  (`sync.rs:170-177`); credential-class errors stop the run and set `needs_reconnect`
  (`sync.rs:798-807`).
- **Setup API auth.** Every route opens the file through `open_file` with `CAP_EDIT`
  (or `CAP_VIEW` for reads), so the SSRF and credential paths above require an
  authenticated user with write access to a mailbak file. The problem is what that
  access then grants, not a missing auth check.

## Design and documentation drift

- DESIGN says a backup copied to another Luna "arrives without the secret, so it opens
  to Reconnect"; `OpenedFile::file_id`'s comment (`api/mailbak/mod.rs:74-75`) says the
  credential "does not follow the copy". On the same Luna it does, which is the premise
  of R-IMAP-1 and is stated correctly later in DESIGN ("Two copies on one Luna share the
  id and therefore the credential").
- `dns.rs:83-85` documents `Security::None` as the transport a pinned self-signed server
  uses, but `server_for`, `check_security` and `finish` make it unreachable. That is the
  opposite of the design's "TLS is either WebPki or a pinned fingerprint".
- `tls.rs:54-57` claims the handshake is bounded by `READ_TIMEOUT`; with a drip server
  it is not (R-IMAP-7).
- The design's "A failed chain still reports the fingerprint it saw, so the wizard can
  offer to trust that one certificate" holds for the WebPKI failure but not for the
  pinned mismatch, where nothing is offered (R-IMAP-4).
- The autoconfig step's "No third-party settings database is asked" is true, but the
  fetch still follows redirects away from the domain (R-IMAP-8), so "the file lives on
  the domain's own server" is only the first hop.

## Test coverage summary

The protocol logic is tested against a scripted server, and those tests are good at what
they cover: a full login/list/examine/search/fetch/logout cycle, a refused password, a
refused XOAUTH2 (including the empty continuation), an unreachable server, UID set
compaction, modified UTF-7 round-trips, a header-field injection attempt, the literal
reader's chunking and size caps, the DNS parser on captured answers, pointer loops and
the hop cap, the autoconfig XML shapes, the setup draft helpers, and the sync suite
(new mail, missing credential, UIDVALIDITY re-match, paused, oversized message, a huge
UIDNEXT). Missing are the
cases that matter most for a hostile peer: any real TLS handshake (R-IMAP-12), a pinned
mismatch's error mapping, a drip server or global deadline (R-IMAP-7), the unbounded
`send_literal` path (R-IMAP-6), a reply over the 256 MiB cap from an ordinary batch
(R-IMAP-3), a DNS TC-bit/TCP retry with a local resolver, an
unsolicited line in a SEARCH reply (R-IMAP-10), a FETCH line without a UID (R-IMAP-11),
two folders sharing a Message-ID (R-IMAP-9), and a setup host change against a saved
credential (R-IMAP-1).

# Luna 0.0.12 -> HEAD review summary

Scope: `luna/v0.0.12` (5e8119744, 2026-11-29) through `0850cd91b`
(2026-12-01). 145 commits, 488 files, +77,812 / -3,871. Branch
`review/luna-0.0.12`. Detailed reports are beside this file; findings are
evidence-based, not copied from the design docs.

**Current state:** `98-follow-up.md` records the decisions taken after this
summary and the fixes that followed. The no-backcompat rule is in force: old
sidecars are refused, old offsite tables are reset, and old condition groups are
no longer read.

Baseline: Rust workspace tests passed (2,302 lunad tests before the fixes).
The fast tier's web lane failed on the stale `lunad-responses.json` fixture;
`luna/ci.sh` records that fixture in `lane_check`, while `luna-fast` does not.
The full `./ci run -p luna` passed 6 lanes and failed the OS lane on a missing
`zstd` binary on the remote host, not on code. A fresh full gate after the fixes
is still needed.

## Fixed on this branch

| Commit | Finding | What changed |
|---|---|---|
| `9956006dc` | P0, R-mailcred-1: a saved mailbox secret could be sent to a request-supplied host | A re-test with a saved credential uses only the file's saved address, host, port, username and pin. `/setup/credentials` requires the password again before any of those change. |
| `e077e54d8` | P0, R-FF-1: a plain read of a 0.0.12 answers sidecar dropped every table | `bring_current` now upgrades v1-v3 in place: adds `responses.payment_id`, creates `counters`/`spent_payments`, backfills the spent ledger, never drops a table. |
| `e077e54d8` | P1, R-PAY-1 (server half): a confirmed payment was refused after the form closed | The closed check runs after payment verification and is skipped for a confirmed payment. A free response still obeys the closed form. The responder's own closed/full card still blocks the browser submit, so the user-facing case remains open as R-FR-2. |
| `9956006dc`, `469a5d0cc` | P1, R-mailcred-2/F2: factory reset and user deletion kept mailbox credentials and the master key | Reset removes mail credentials and the master key; deleting an account removes only the credentials for backups that account created. |
| `cb600f03d` | P1, R-EML-1: a backup inside a private folder never synced and lost its credential on restart | Scheduler, `sync_now` and registry cleanup resolve private paths through `private::disk_rel`. |
| `ed84f3026` | P2, R-EML-7: a registry row with `..` could point outside the drive | `registry::clean_rel` is applied before the scheduler joins the mount point. |
| `131f58beb` | P1, R-parse-1: the HTML entity decoder was quadratic on bare `&` characters | The semicolon search is bounded to a short entity window. |
| `1f9d55663` | P3 (reported P1), F1: virtual `.lunamailbak` reads followed symlinks | Virtual-path checks and `Container::open_in_drive` now use `resolve_child_nofollow`. The member ACL already blocked the reported cross-user read, so this is defense in depth. |
| `9971d5b95`, `02fd580a2` | P2, R-connect-1: a verify link could post before its CSRF cookie existed | `VerifyEmail` waits for `AuthProvider.ready`; a unit test holds `ready` false and checks the POST waits. |

Post-fix verification: `cargo test -p lunad --lib` passed 2,308 tests, 4
ignored; the new regression tests pass; `VerifyEmail.test.jsx` passed 6 tests.
The full gate has not been rerun on the fixed tree.

## Open P0/P1 findings

These are confirmed by code and, where noted, by an independent verifier. They
are not fixed on this branch.

1. **P1, R-mailcred-3: a byte copy of a backup still works as a live mailbox.**
   The credential is keyed only by the `file_id` inside the file. Copy a
   backup, press Sync now, and the copy pulls new mail with the original's
   credential; `register`'s `ON CONFLICT(file_id)` also repoints the drive's
   row so the original stops syncing. Fix: bind the credential to
   `(drive_id, path)` or refuse a second registry row for one id. See
   `10-email-credentials.md`.
2. **P1, R-FF-2: auto-delete holds every purged answer in memory.** On a form
   near the 512 MiB quota this can exceed memory, abort the daemon, roll back,
   and repeat every 15 minutes. Fix: purge in bounded batches and delete
   attachments per batch. See `22-forms-files-export.md`.
3. **P1, R-store-2 / R-IMAP batch cap: a 50-message FETCH can exceed the
   256 MiB reply cap.** `last_uid` only moves after a successful fetch, so the
   same batch is retried forever, burning 256 MiB per retry. Fix: batch by
   bytes, not only count, and advance or skip a single oversized message.
   See `12-email-parser-store.md` and `11-email-imap.md`.
4. **P1, R-IMAP certificate trust: "Trust this certificate" pins whatever the
   failed handshake presented.** A hostile network answering `imap.gmail.com`
   with its own certificate gets the only forward button. The pin is not
   persisted from Settings either. Fix: show the expected provider
   fingerprint when known, require an explicit comparison, and save the pin.
   See `11-email-imap.md`.
5. **P1, R-EW-1: "Delete all from backup" under a filter stages every left
   message.** The confirmation uses the filtered page total; the server
   selector ignores folder/year. Fix: pass the filter to the selector, or
   disable the bulk action while filtered and show the true count. See
   `14-email-web.md`.
6. **P1, R-forms-2: a required payment before the last page deadlocks.** The
   client blocks Next until payment; the server refuses to create an intent
   until every required answer (including later pages) exists. Fix: create the
   intent from the answers that exist, or defer payment to the final page. See
   `23-forms-logic.md`.
7. **P1, R-forms-7: hidden or unreachable answers still feed variables.**
   A crafted submit can hide a required question or the payment field from the
   rules while the variable evaluator still reads it. Fix: evaluate variables
   only over visible answers and re-check required/payment after evaluation.
   See `23-forms-logic.md`.
8. **P1, R-forms-1: formula payment amounts are labelled 100x low.** The web
   divides by `10**digits`; lunad multiplies by `10**exponent`. The server
   charges the correct amount, but the respondent sees the wrong price. See
   `23-forms-logic.md`.
9. **P1, R-PAY-1 remainder: deleting the form or removing the payment question
   between paying and sending still loses the response.** The closed-form case
   is fixed; these two need a paid-intent record that does not depend on the
   current document. See `21-forms-payments.md`.
10. **P1, R-FR-1: a paid response can be edited to change the price inputs
    after payment.** The edit path restores the saved payment and skips
    `verify_new_payment`, so the saved answer can no longer match the charge.
    See `20-forms-responder.md`.
11. **P1, R-FR-2: the responder's closed/full card still blocks a paid submit
    the server now accepts.** The browser returns before rendering the form, and
    the intent route checks closed/full before reusing a paid `intent_id`. A
    paid reload can therefore be charged and see "This form has all the answers
    it can take". See `20-forms-responder.md`.
12. **P1, R-FR-3: the payment-intent preflight is weaker than submit.** It
    skips the payload, attachment, quota and write checks, so a respondent can
    pay for an answer that the save then refuses. See
    `20-forms-responder.md`.
13. **P1, R-FR-4: a WebDAV rename or move of a `.lunaform` orphans its sidecars
    and a new form with the old name inherits them.** Answers, attachments and
    the sealed Stripe key stay under the old name; the new form can show the old
    answers and reuse the old payment tag. The files API path already repaths
    forms; WebDAV does not. See `20-forms-responder.md`.
14. **P1, R-forms-3 / R-PAY-6: changing a formula answer after paying can
    charge twice.** The intent is created once at the first Pay; an answer that
    changes the formula amount makes submit refuse the old intent and start a
    new charge, without refunding the first. See `24-forms-ui-ydoc.md` and
    `21-forms-payments.md`.
15. **P1, R-forms-7: an offline or 4-second Yjs seed can replace another
    editor's form.** Forms never report a matching seed, `clear` is a no-op,
    and a fallback seed broadcasts into a live room; concurrent `questions`
    keys conflict as whole values. A dropped connection or slow sync can lose
    one editor's question list. See `24-forms-ui-ydoc.md`.
16. **P1, H8: upgrading a 0.0.12 `luna.db` breaks offsite identity.** The old
    `offsite_identity.signing_seed` and `backup_keys.key/dedup_key` columns are
    `NOT NULL`, while the new code inserts without them and reads the seed
    from a file. A 0.0.12 box needs a migration or a documented reset. See
    `00-inventory.md` and `04-platform-map.md` F7.

## Verified false positives and downgrades

- **Mermaid `dangerouslySetInnerHTML` is not a confirmed XSS.** Mermaid
  11.17.2 under `securityLevel: "strict"` sanitizes the whole serialized SVG
  with DOMPurify 3.4.17; scripts, handlers, dangerous URLs and click bindings
  are stripped. The misleading comments and missing payload tests are P3.
  See `33-rendering-verify.md`.
- **Remote Markdown images are blocked by the app's CSP** (`img-src 'self'
  blob: data: ...`). The dev server lacks that CSP and the renderer has no URL
  policy of its own, so this is P3 hardening, not a live privacy bug.
- **Share links can be managed without the recovery phrase.** The card is
  rendered in both branches of the backups page; the recon claim was wrong.
  See `31-connect-verify.md`.
- **The virtual symlink escape was not an end-to-end member ACL bypass.** The
  container followed the link, but the member grant check canonicalizes the
  target and refuses a path outside the grant or private boundary. It was
  worth hardening; it is P3, not P1.
- **The Connect schema rewrite is an operational upgrade block, not an
  outage.** `deploy.sh` rolls back on failed health; the supported path is a
  database reset, which the early-development policy permits.
- **The missing private-scope record is defense in depth only.** The pack is
  sealed to a scope key stored in the missing record, so the download is
  useless ciphertext; P3, not P2.

## Other P2/P3 themes

- **Email web:** subscription delete under-deletes a multi-address list;
  reconnect saves an untested password and says "Signed in again"; Settings
  keeps a stale paused draft; generic reconnect starts blank; certificate pins
  are not persisted; `cid:` images do not render; attachment tiles lack a
  click/touch open; Read-only people see a Save that always 403s; public link
  guests get 401 from mailbak routes; empty states lie under filters; calendar
  times shift; conversations fetch every body; the fake/contract blanket-skip
  all 28 routes.
- **Email API/scheduler:** copied backups fight over one registry row; the
  scheduler tries read-only/full drives; Stop does not stop a running sync;
  wizard routes still block async workers; `/status` recomputes counts every
  5 s; a zero-byte CAP_VIEW read opens writable; a panicking sync retries every
  minute; numeric attachment names map to the wrong message; a folder stat
  loads every message twice; indexed search decompresses up to 200 messages
  per keystroke; no HTTP-level mailbak tests.
- **Forms files/exports:** filtered responses materialize every answer;
  CSV/XLSX drop removed-question columns; `<db>.bak` survives retention;
  Read members can download the DB but not open attachments; offset paging
  skips rows under concurrent deletes; JSONL ignores filters; export filenames
  are fixed; bulk-delete toast counts sent ids; the SQLite editor has a
  mid-save revision trap; pending uploads count against the quota.
- **Forms logic/payments:** optional payment differs between client and
  server; redirect payment methods lack `return_url`; `amount_label` contract
  drift; a paid unsent intent can be reused by the next person in the browser;
  key delete/re-save mints a new form tag; key mode is not compared; an
  incomplete payment setup can be published.
- **Forms UI/Yjs:** matrix and ranking summaries never render; a required
  payment blocks the copyable edit link; a non-Latin-1 share password breaks
  submit/edit/upload/payment; the auto-delete confirmation opens behind the
  builder; a Read-only manager sees refused attachment links; removing a
  calculated value silently breaks rules and formulas; filtered Responses do
  not refresh; a password question can prefill a password into every
  respondent's page.
- **Connect:** registration can mail arbitrary addresses with no send budget;
  Nightmail 429/5xx failures are logged and dropped; share record reads are
  uncapped; share links outlive unbind/revoke; the schema rewrite needs a
  deploy guard.
- **Platform:** any uploaded `.lunamailbak` is parsed as SQLite by the root
  daemon with no entry/work budget; the kernel cache is unverified and
  uncoordinated; Android setup loses permission state across recreation;
  virtual content advertises ranges it does not implement; encrypted-drive
  inspection retries read-write on an untrusted filesystem.

## Recommended next actions

1. Bind mail credentials to the file's drive/path and make a copy open to
   Reconnect; this closes the remaining P1 in the email feature.
2. Add the 0.0.12 offsite-seed/backup-key migration, or document and gate the
   required reset before the next release.
3. Fix the paid responder end-to-end (edit price, closed/full client, intent
   preflight), the WebDAV form sidecars, the destructive "Delete all" scope and
   the required-payment deadlock; all are user-visible P1s.
4. Batch auto-delete and IMAP FETCH by bytes, not just count, to remove the
   two crash/retry loops.
5. Rerun `./ci run -p luna` on this branch; regenerate
   `lunad-responses.json` and commit it separately as `test(luna): ...`.
6. Install `zstd` on the remote host or run the OS lane where it exists.

All planned review units are in. The detailed reports are the numbered files in
this folder; `99-summary.md` is the ranked entry point.

# Follow-up decisions and fixes

This file records the decisions taken after the ranked review and the fixes
that followed. `99-summary.md` remains the ranked entry point; this file is the
current state of the branch.

## Policy: no backcompat

The project has no users yet. The review rule is now: **do not carry
compatibility code for older schemas or file formats**. Old data is either
refused and left untouched, or reset. The rule applies to the whole review
range, not only offsite tables.

Consequences applied here:

- A form answers sidecar from another schema version is refused on open and
  left exactly as it is. There is no v1-v3 upgrade.
- A 0.0.12 `luna.db` with the old `offsite_identity.signing_seed` or
  `backup_keys.key/dedup_key` columns has those tables dropped and recreated.
  Offsite setup starts over.
- The old `children` condition-group shape is no longer read. Only `items` is
  accepted, on the server and in the web helper.
- The old file-id-keyed `mailbaks` registry table is dropped and rebuilt from
  the drive scan.

## Decisions

1. **Mail credentials bind to `(drive_id, rel_path, file_id)`.** A copy at
   another path has no secret and opens to Reconnect. A rename or move carries
   the secret with the file. The registry is keyed by path, so a copy gets its
   own row instead of repointing the original.
2. **Form payments get a durable record.** `form_payments` in `luna.db` is
   written before the respondent can pay. It survives a closed, filled, edited
   or deleted form. Submit and edit verify against it; the answer sidecar keeps
   `spent_payments` as the final one-payment-one-response guard.
3. **Certificate pinning is for self-hosted servers only.** Gmail, Fastmail,
   Outlook and the other built-in IMAP hosts never offer a bypass. A custom
   server can pin, and Settings keeps and can forget the pin.
4. **Delete-all follows the filter.** "Moved or deleted" sends the active
   folder and year, so the confirmation count and the staged set agree. The
   feature is no longer called "Left your folders".
5. **A paid intent rehydrates before closed/full checks.** The intent route
   returns a paid or open intent the browser already holds before it refuses a
   closed or full form. The responder lets a paid answer send even when the
   closed or full card would otherwise render.
6. **A respondent's form is frozen for seven days.** Opening a respond link
   writes a server-owned snapshot of the exact form file and returns a sealed
   version token bound to the link. Submit and payment-intent validate against
   that snapshot, so an owner edit does not change the questions, required
   answers, formulas or price the respondent already saw. The token expires
   after seven days; a missing, forged, expired or key-changed version fails
   closed with a reload message. The live form still decides closed/full.
7. **Calendar events show the invite's own wall clock.** A `TZID` or floating
   time is stored as the digits written in the invite; the view formats those
   digits with UTC date parts, including all-day events. A viewer in another
   zone sees 09:30 for a 09:30 Oslo invite rather than a converted hour.
8. **A redirect payment returns to the form and finishes.** The Stripe return
   URL names the respond link and this tab's payment session. The responder
   rehydrates the saved intent, asks Luna about it, and either fills the paid
   answer or mounts the payment element again. A paid intent still submits
   when the form has closed or filled.
9. **A closed form refuses edits, including paid ones.** A new
   Stripe-confirmed response still saves because the charge already moved, but
   an existing response is not changed after the owner stops collecting.
10. **Old form versions expire; there is no owner revoke action.** Snapshots
    are capped at 64 files and 32 MiB per form, are pruned only when a new
    snapshot is written, and tokens are bound to one link. A respondent cannot
    mint a version, point one at another link, or keep the folder growing
    without an owner edit.
11. **An uploaded `.lunamailbak` is parsed under a read budget.** One pass
    reads at most 10,000 folders, 200,000 messages in one folder, 10,000
    attachments on one message, 10,000 messages in one conversation, 65 MiB
    of one stored message, 1,000,000 listed entries and 2 GiB of decompressed
    message bytes. Over-budget work is deferred to a later pass, not marked
    failed. Read-only opens also set `query_only` and `trusted_schema=OFF`.
12. **Revoking a share link is immediate.** The same answer covers unknown,
    expired and revoked links. Unbinding a Luna does not revoke its links: the
    Luna moves to Past Lunas and its backups stay readable, which is the
    intended account history.
13. **Signup mail has a real cooldown.** A first verification mail is limited
    to one per address per minute and ten per network per minute. Resend,
    step-up and update-email share one mail per account per minute.
14. **Record lists page.** A share or account record read returns at most 100
    rows (50 by default), and the web reader follows `next_offset` until the
    list is complete, so a large backup opens without one unbounded request.
15. **A saved payment belongs to one form path.** The durable
    `form_payments` row carries the drive and path, and rehydrate and edit
    checks require them as well as the tag. The tag names a payment
    namespace; it is not an account credential, and a copied form cannot reuse
    the original's charge.
16. **Removing a key keeps the form's payment name.** The name lives in its
    own private file, so a key pasted again still matches answers that were
    paid for before the removal. A new form gets a fresh name, and the path
    check keeps a copy isolated.

## Fixes on this branch

| Commit | What it closes |
|---|---|
| `bfe620fb4` | R-mailcred-3, R-mailcred-4, R-EML-3: path-bound credentials and a path-keyed registry. A copy is an archive, not a live mailbox. |
| `379bb44c9` | R-IMAP-2, R-IMAP-5, R-EW-6: generic-only certificate pinning, persisted and clearable from Settings. |
| `6396e0db3` | R-EW-1: filter-aware delete-all, and the "Moved or deleted" wording. |
| `312f5d103` | R-FF-2: auto-delete purges in bounded batches. |
| `27991deb8` | R-IMAP-3 / R-store-2: body fetches are split by reported bytes; an oversized reply is recorded and `last_uid` advances. |
| `e0fcbd290` | R-forms-1: formula prices are labelled in whole currency units. |
| `a6b4ecb83` | R-FR-4: WebDAV rename carries a form's answers and files folder; a direct copy of the sealed Stripe key is refused. |
| `1d6fdf6c2` | R-forms-7: hidden, disabled or unreachable answers no longer feed variables. |
| `8b131bf16` | R-forms-7 (Yjs): seed matching, clearing, per-id merging and no fallback seed beside peers. |
| `08411a411` | R-FR-1, R-FR-2, R-FR-3, R-PAY-1 remainder, R-forms-2, R-forms-3, R-PAY-6: durable payment record, shared preflight, edit re-verification, paid rehydration, required visible payment, and an amount-change reset. |
| `55c186601` | H8 and the no-backcompat sweep: old sidecars are refused; old offsite tables are reset; old condition groups are gone. |
| `5888e2500` | R-PAY-6 / R-forms-3: the respondent's form, including its price, is frozen for seven days. An owner edit creates a new version for new respondents; the person already filling the form keeps the price they saw. |
| `c7e9b5c71` | The form snapshot caps, the redirect payment return, refusal of paid edits after close, and the SQLite editor's accepted revision. |
| `c046702f0` | R-EW-12: calendar events use the invite's own wall clock, including all-day dates. |
| `722de471c` | The `.lunamailbak` read budget, inline `cid:` images, the folder-stat count, the search snippet, zero-byte reads, the resolved sync path, and the subscription List-ID. |
| `3c05088e0` | R-EW-2, R-EW-3, R-EW-4, R-EW-5 and R-EW-7 remainder: list-wide subscription delete, tested sign-in, generic reconnect prefill, the paused draft, and inline-image filtering. |
| `8527e6f0d` | R-EW-13: a thread's headers come with the selected message; an older body loads only when its fold opens. |
| `bfa03ba72` | R-EW-14: Test connection runs against the saved credential in its own panel, and the sign-in dialog keeps the provider help. |
| `64615d249` | R-FF-10: every form export carries the form's own file stem in its download name. |
| `248478ce0` | R-EML-6 and the virtual range advert: mail setup waits on the blocking pool, and a virtual file no longer claims byte ranges. |
| `25e443b8d` | Connect record paging, the signup mail cooldown, and the immediate share-link revoke that already existed but is now recorded as the decision. |
| `086a18846` | A saved payment is bound to its form's drive and path, so a copied form cannot reuse it. |
| `55c752c85` | R-PAY-tag: removing a Stripe key keeps the form's payment name, so earlier paid answers stay checkable. |
| `f28cfa17a` | R-connect-6 remainder: one short Nightmail retry for 429/5xx, and addresses stay out of the failure logs. |

## Clear-benefit P2/P3 batch

Applied because the benefit is clear and there is no product tradeoff:

- Forms UI: matrix and ranking summaries keep their folded data; share
  passwords use the UTF-8 header on every responder call; the auto-delete
  confirmation sits above the builder; Read-only members can open a file answer;
  filtered Responses refresh on a live answer or Reload; password questions no
  longer offer or publish a starting answer; the bulk-delete toast uses the
  server count.
- Forms data: removed-question columns stay in CSV/XLSX; JSONL honors the same
  filters; auto-delete removes the editor's `.bak`; pending uploads no longer
  count against the form quota.
- Payments: the secret key mode must match the publishable key; an incomplete
  payment setup refuses the public page; an unsent paid intent is scoped to one
  browser session.
- Email web: Read-only people can save an attachment; attachment tiles have an
  Open action; filtered empty states say what they mean; a guest opening a
  backup gets a sign-in notice; a failed thumbnail falls back to the type mark;
  Settings reports a failed check as Needs attention; Sent mail names its
  recipients; the storage and setup copy is true.
- Mail daemon: read-only and nearly full drives are skipped; a panicking sync is
  recorded with the normal retry; Stop cancels a running run between folders and
  batches; an all-digit attachment name no longer resolves to another message.

## Second clear-benefit batch

- Forms: calendar times, redirect payment return and the session-scoped
  intent, refusal of paid edits after close, the snapshot caps, the Stripe
  return URL, and the SQLite editor keeping an accepted revision when an edit
  lands mid-save.
- Email: a subscription's Delete and Undo use its List-ID key, so every
  address on a list is staged together. Reconnect starts with the saved host,
  port, security and username. Reconnect and Settings test a typed password
  before saving it, and offer a trust button for a self-signed server. A
  successful test is required before Save, and any edit clears it. Stop
  syncing updates the paused switch and cancels a queued settings write.
  `cid:` images are embedded from the message's own parts, inline images are
  not listed as attachments, a folder stat uses a count instead of building
  the message list, the search merge uses the stored snippet instead of
  decompressing messages, and a Read-only open of a zero-byte backup returns
  "not set up" instead of writing the schema. A thread sends its headers with
  the selected message and fetches an older body only when its fold opens.
  Test connection is a test-only panel against the saved credential; the
  sign-in dialog is a separate action and keeps the provider help.
- Mail daemon and platform: `.lunamailbak` parsing has the budget above,
  read-only opens are `query_only` with `trusted_schema=OFF`, and a read-write
  identity retry is logged before the journal can replay.
- `sync_now` now uses the resolved drive path, so a private or aliased path
  runs and reports the same job the scheduler uses.
- Form exports are named after their form, not `answers.*`, and the wizard's
  address check and connection test no longer resolve DNS or fetch autoconfig
  on an async worker. A virtual file no longer advertises byte ranges.
- Connect record reads page at 50 (max 100) and the web reader follows every
  page. Signup mail has a one-minute per-address cooldown and a ten-per-minute
  network cap; a revoked share link is rejected at once. Nightmail 429/5xx
  answers get one short retry, and failure logs name only the domain.

## Needs a product call

- None at this point. The remaining P2/P3 work is technical and listed under
  Still open.

## Verification

- `cargo check -p lunad --all-targets` passes on the branch.
- `go build ./...` passes in `luna/connect`.
- `./ci check -r` passes the Luna web colour scan. The frontend lint and
  typecheck jobs cannot run in this worktree because `node_modules` is absent
  (`eslint: not found`, `tsc: not found`); they were not run here.
- No test run was started. The full `./ci run -p luna` gate and the
  `lunad-responses.json` regeneration are still the release gate. The OS lane
  still needs `zstd` on the remote host.

## Still open

- The SQLite editor's mid-save revision fix has no regression test yet. The
  form version cap and the `.lunamailbak` budget also need tests when a run is
  authorized.
- The remaining P2/P3 themes in `99-summary.md`: Connect's registration send
  budget, the share record limit and share-link lifetime, Nightmail retry
  behaviour, the kernel cache lock and stamp, Android permission-state
  restoration, virtual range requests, and the `/status` count cost. Each is
  taken only where the benefit is clear and the drawback is not; anything that
  needs a product call comes back to the owner first.

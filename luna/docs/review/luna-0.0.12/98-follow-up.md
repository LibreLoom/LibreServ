# Follow-up decisions and fixes

This file records the decisions taken after the ranked review and the fixes
that followed. `99-summary.md` remains the ranked entry point; this file is the
current state of the branch.

## Policy: no backcompat

The project has no users yet. The review rule is now: **do not carry
compatibility code for older schemas or file formats**. Old data is either
refused and left untouched, or reset. The rule applies to the whole review
range, not only the cloud tables.

Consequences applied here:

- A form answers sidecar from another schema version is refused on open and
  left exactly as it is. There is no v1-v3 upgrade.
- A 0.0.12 `luna.db` with the old `cloud_identity.signing_seed` or
  `backup_keys.key/dedup_key` columns has those tables dropped and recreated.
  Cloud setup starts over.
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
| `55c186601` | H8 and the no-backcompat sweep: old sidecars are refused; old cloud tables are reset; old condition groups are gone. |
| `5888e2500` | R-PAY-6 / R-forms-3: the respondent's form, including its price, is frozen for seven days. An owner edit creates a new version for new respondents; the person already filling the form keeps the price they saw. |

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

## Needs a product call

These have a clear benefit but the choice changes behaviour, so they are held:

- Calendar: show a `TZID` event in the event's own wall-clock time, the
  viewer's local time, or both.
- Redirect payment methods: what the return page should do (reopen the form and
  finish, or only say the payment was received).
- A paid response edited after the form stops collecting: allow the edit, or
  keep refusing it.
- An owner action to revoke every seven-day form version for a form, instead of
  waiting for expiry or deleting the link.
- Whether an uploaded `.lunamailbak` should be parsed at all, and what entry or
  work budget it should have.
- How a share link should behave after the device is unbound or the link is
  revoked.
- What send budget Connect registration mail should have.
- Whether the form tag should stay stable when a Stripe key is deleted and
  re-saved, or a copied key tag must stay isolated.

## Verification

- `cargo check -p lunad --all-targets` passes on the branch.
- `./ci check -r` runs the static checks. The Rust checks are not part of that
  command; the frontend lint and typecheck jobs need `node_modules`, which this
  worktree does not have. They were not run here.
- No test run was started. The full `./ci run -p luna` gate and the
  `lunad-responses.json` regeneration are still the release gate. The OS lane
  still needs `zstd` on the remote host.

## Still open

- A seven-day form version has no explicit owner "revoke old versions" action
  yet. Deleting the link or the form, or changing the Stripe key, invalidates
  the old version. The token expiry is the automatic limit.
- The P2/P3 themes in `99-summary.md` are the next batch. Each is taken only
  where the benefit is clear and the drawback is not; anything that needs a
  product call comes back to the owner first.

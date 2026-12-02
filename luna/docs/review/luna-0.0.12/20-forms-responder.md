# R-F1: Forms responder, submission path, and authorization

Unit: the public responder, submission path, uploads, and authorization for
`.lunaform` files. Range `luna/v0.0.12` (5e8119744) through the working tree at
`79eb1646f` (the review branch moved past `0850cd91b` while the reports were
written). Line numbers below are the working tree at `79eb1646f`; where a fix
landed after `0850cd91b` I name the commit and do not re-report the fixed half.

Files read in full or in the relevant parts:

- `luna/crates/lunad/src/api/forms.rs` (router, `resolve_respond_link`,
  `resolve_form`, `public_form_document`, `respond_lookup`, `respond_submit`,
  `respond_upload`, `respond_image`, `payment_intent`, `serve_form_file`,
  member/guest file and picture routes, `check_answers`, `verify_new_payment`,
  `replay_response`, `delete_*`, `summary_*`, `export_response`)
- `luna/crates/lunad/src/api/forms/{store,limits,query,shape,logic,formula,stripe,stripe_key}.rs`
- `luna/crates/lunad/src/api/access.rs`, `api/access/{access_public,access_stream,access_admin}.rs`,
  `api/public_limits.rs`, `api/auth.rs` (`guard`, `client_ip`,
  `request_is_https`), `api/form_limits.rs`
- `luna/crates/lunad/src/files/mod.rs`, `files/dav_fs.rs`, `jobs.rs`
  (rename/move/trash/restore/copy call sites for the form sidecars and key)
- `luna/web/src/components/files/forms/{FormResponder,FormBuilder,FormResponses,ResponseDetail}.jsx`,
  `README`-level helpers in `lib/fileSource.jsx`, `lib/formDocument.js`,
  `lib/formAnswerShape.js`, `components/files/forms/questionTypes.js`
- Tests: `api/forms/http_tests.rs`, `api/forms/tests.rs`,
  `api/forms/store.rs` tests, `api/access/http_tests.rs`,
  `api/public_limits.rs` tests, and the web tests for the responder.

Method: read-only. No builds, no test runs, no source edits. Findings are based
on code and the existing tests; "confidence" says how sure I am of the
mechanism, not whether I ran it.

## Ranked findings

| # | Severity | Confidence | Title |
|---|---|---|---|
| R-FR-1 | P1 | high | A paid response can be edited to change the price inputs after payment; the old charge is kept |
| R-FR-2 | P1 | high | The responder's full/closed screens block a paid answer the server now saves, and the intent route refuses to rehydrate a paid intent |
| R-FR-3 | P1 | high | The payment-intent preflight is weaker than submit, so a respondent can pay for an answer submit will refuse |
| R-FR-4 | P1 | high (mechanism) | A WebDAV rename/move of a `.lunaform` orphans its answers, attachments and Stripe key; a new form with the old name inherits them |
| R-FR-5 | P2 | high | One link holder can spend the shared per-form submit bucket and keep the form "busy" for everyone; `payment-intent` spends the same bucket even on a free form |
| R-FR-6 | P2 | high | `maxResponses` is a rate-limited total, not a reservation; a spam flood can fill the cap before the invited respondents arrive |
| R-FR-7 | P2 | high | A cross-drive move of a form drops its sealed Stripe key because the copy path skips it for moves too |
| R-FR-8 | P2 | high | `form-image` reads a 20 MB image on the async worker and `finish_public` overrides the cache to `no-store`; one link holder can saturate the box |
| R-FR-9 | P2 | high | A paid retry returns no edit token, but the responder stores its own token and offers an edit link the server never stored |
| R-FR-10 | P3 | high | Undocumented submission caps (500 keys, 100-key object, 128 KB, 32 KB bytes) are invisible to the builder and the client; two are reachable from the builder |
| R-FR-11 | P3 | medium | A paid response cannot be edited after the form stops collecting, even though a paid new response now can |
| R-FR-12 | P3 | high | Hidden/unreachable questions' images and metadata are public through the respond document and `form-image` |
| R-FR-13 | P3 | medium | Any caller with a payment id can retrieve that intent's client secret from the public intent route |

Cross-references to the other forms reports: R-PAY-1 (a paid answer dropped
when the form closed/deleted) is half fixed by `e077e54d8` for **new** paid
submits; the client half is R-FR-2 and the edit half is R-FR-11. R-PAY-6 is a
price change **before** the response is saved; R-FR-1 is the same problem
**after** a saved paid response is edited. R-PAY-9's "manual copy" is reachable
in-app through WebDAV copy; see R-FR-4 and R-FR-7. R-FF-6 (Read member
attachments), R-FF-13 (pending-upload quota), R-FF-9 (JSONL filters) and
R-forms-16 (shape edges) are not repeated here.

---

### R-FR-1: A paid response can be edited to change the price inputs after payment; the old charge is kept

Severity: P1
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:2953-2957` (an edit skips
`verify_new_payment`), `:3030-3035` (restores the saved payment and calls
`check_answers` with `awaiting_payment = editing.is_some()`), `:3104`
(`store.update`); `luna/web/src/components/files/forms/FormResponder.jsx:1142`
(only the payment question is disabled in edit mode), `:929`, `:967`
(the edit token path). Commits `ec83e4b0e` (w25, submit verification) and
`6a41d3be8` (w26, responder payment). The edit path itself predates w25, but
the paid interaction is new.

What: when a respondent presents a valid edit token and response id, the server
loads the saved record, copies its `payment_id` back into the answers, and sets
`verified_payment = None`. `check_answers` is then called with
`awaiting_payment = true`, which turns off the payment-due check, and
`verify_new_payment` is never called. Every other answer is still accepted and
written by `store.update`. The payment intent's amount is only ever compared
with the answers at intent creation and at a **new** submit; nothing in the
edit path recomputes `payment_amount` from the edited answers or re-fetches the
saved intent.

Why it matters: the product promise is "a required payment field guarantees
every saved response was paid" (`plan.md`) and "one payment, one response".
A respondent can pay for one quantity or choice, save, then edit the quantity
or choice that feeds the formula and save again. The response now carries the
new answers and the old `payment_id`; the owner exports a larger order than the
amount charged. This is not an obscure hand-made request: the web disables only
the payment question, leaves the price inputs editable, and offers an edit link
on the done screen. Any respondent with the edit token can do it; the form's
default `allowEdits` is true.

Evidence:

```rust
// forms.rs:2953-2957
let verified_payment = if pre_edit.is_some() {
    None
} else {
    verify_new_payment(state, &form, &doc, &answers).await?
};
```

```rust
// forms.rs:3030-3035
if let Some(rec) = &editing {
    keep_saved_payment(&doc, &mut answers, rec.payment_id.as_deref());
}
let can_attach =
    |name: &str| previous_files.contains(name) || regular_file(&pending.join(name));
check_answers(&doc, &answers, Some(&can_attach), editing.is_some())?;
```

```jsx
// FormResponder.jsx:1142
disabled={!stateOf(states, question).enabled || (isEdit && question.type === "payment")}
```

`payment_amount` is called from `verify_new_payment` (`forms.rs:2683`) and the
intent route (`:4471`), not from the edit branch.

Repro / test gap: pay a $10 formula `{qty} * 10` with qty 1, submit, open the
edit link, set qty 10, Save. Expected: a refusal or a re-verification. Actual:
200, the response answers show qty 10 and the `payment_id` is the original $10
intent. No test edits a priced answer after payment;
`an_unpaid_response_on_a_form_that_later_gained_a_payment_can_still_be_edited`
(`http_tests.rs:3823`) covers the opposite direction (a free response edited
after the form gains a payment), so the paid case is untested.

Fix sketch: on an edit whose saved record has a `payment_id`, recompute
`payment_amount` from the edited answers and fetch the saved intent with the
form's key; require its status, amount, currency and form tag to match before
`store.update`, and return a plain refusal otherwise. Alternatively freeze the
answers that feed the payment formula when a paid response is edited. The first
is the smaller safe change; add a test that edits the quantity after a paid
submit and expects a refusal (or a new payment) rather than a silent underpay.

---

### R-FR-2: The responder's full/closed screens block a paid answer the server now saves, and the intent route refuses to rehydrate a paid intent

Severity: P1
Confidence: high
Where: `luna/web/src/components/files/forms/FormResponder.jsx:1012-1019`
(`if (!accepting)` returns the closed card before the form), `:1062-1068`
(`full && !isEdit` returns the full card), `:939-976` (submit, payment state);
`luna/crates/lunad/src/api/forms.rs:2958-2965` (`e077e54d8` lets a confirmed
payment skip the closed check), `:4404-4406` (the intent route's closed check),
`:4415-4426` (the full check before the `intent_id` reuse at `:4478-4515`).
Commits `e077e54d8` (server), `6a41d3be8`/`fa82a5ded` (client and intent).

What: `e077e54d8` fixed the server so a Stripe-confirmed **new** submit is saved
even when the form stopped collecting; the cap check already exempts a paid
submit. The browser still returns a `StageCard` for `!accepting` or `full`
before it renders the form, without looking at the `payments` state it keeps in
localStorage. A respondent who paid and then reloads after the form closed or
filled cannot press Submit. The intent route has the mirror problem: it checks
closed and full **before** it tries to hand back an existing `intent_id`, so a
reload cannot rehydrate a paid intent. If the first attempt actually saved but
its reply was lost, the respondent is charged and sees "This form has all the
answers it can take", with no way to retrieve the saved response.

Why it matters: money taken, no response, no edit link. This is the exact case
the server tests `a_verified_payment_is_saved_even_if_the_form_filled_up_meanwhile`
and `a_retry_still_succeeds_when_its_own_response_filled_the_form` protect; the
client and the intent route make that protection unreachable. It also applies
after `collecting: false`, which `e077e54d8` explicitly intended to allow.

Evidence:

```jsx
// FormResponder.jsx:1012-1019
if (!accepting) {
  return (
    <StageCard
      title={form?.title || "This form"}
      subtitle={closedMessage || settingText(settings, "closedMessage") || "This form isn't collecting answers anymore."}
    />
  );
}
```

```jsx
// FormResponder.jsx:1062-1068
) : full && !isEdit ? (
  <StageMotion key="full">
    <StageCard
      title={form?.title || "This form"}
      subtitle={closedMessage || settingText(settings, "fullMessage") || "This form has all the answers it can take."}
    />
  </StageMotion>
```

The `payments` state is read at `FormResponder.jsx:637-682`; no branch feeds a
"paid but unsent" response past these cards. On the server, `public_form_document`
computes `accepting`/`full` from the answer count (`forms.rs:845-855`) and knows
nothing about a browser's paid intent.

Repro / test gap: create a paid form with `maxResponses: 1`, pay, then let a
second response fill the form; reload. The server would save the paid answer
(tests above); the client shows the full card and never sends. The same after
setting `collecting: false` (the server now exempts the paid submit
`e077e54d8`; the client still blocks). No web test combines a paid intent with
`full` or `!accepting`; the intent tests only exercise a new intent on a full
form, not the reuse of a paid one.

Fix sketch: derive `paidPending` from `payments` (an entry with `paid: true`
whose `intentId` is still in `answers`) and render the form/submit for it even
when `full`/`!accepting`, with a short "Your payment went through; send your
answers" notice. On the server, move the closed/full checks after the
`intent_id` reuse (or skip them when the fetched intent is `succeeded` or
open), so a reload can reclaim the payment. Tests: web test with a paid
`payments` state and `full`/`accepting: false`; HTTP test that reuses a paid
intent on a full form.

---

### R-FR-3: The payment-intent preflight is weaker than submit, so a respondent can pay for an answer submit will refuse

Severity: P1
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:4377-4439`
(`payment_intent_inner`: limiters, closed/full, `check_answers(&doc, &answers,
None, true)`), `:4524` (`create_intent`), against submit at `:2889-2900`
(`MAX_ANSWER_KEYS`, `answers_payload_len`), `:3033-3038` (real `can_attach`,
`claims_fit_questions`, `check_form_room`), `:2974` (`open_store_or_create`).
Commits `6a41d3be8`/`fa82a5ded` (intent route), `ec83e4b0e` (submit
verification), `7edc21d0a` (uploads and room).

What: the intent route runs `check_answers` with `can_attach: None`, so a file
answer is accepted as a shape-valid 16-hex name even when the pending file is
gone; it does not apply `MAX_ANSWER_KEYS`, the 128 KB whole-payload cap,
`claims_fit_questions`, or `check_form_room`; it does not probe that the answer
database can be opened/written. Each of those is enforced at submit, after the
respondent has already paid. A form at its quota (especially after the pending
upload problem R-FF-13), a read-only drive, a stale pending upload, a crafted
file answer, or a large answer set all pass the intent route and fail the save.

Why it matters: a PaymentIntent created here is what the respondent pays; the
Stripe charge happens in the browser before the submit. The server's paid
exemption saves a response only if the write is possible; if quota/room/
writability/attachment fails, the respondent is charged with no response and no
edit link. This is independent of the closed-form fix in `e077e54d8`: a form
can be open, have room for a price, and still be unable to store the answer.

Evidence:

```rust
// forms.rs:4437-4439
let mut answers = match answers {
    Value::Object(map) => map,
    _ => Map::new(),
};
keep_known_answers(&doc, &mut answers);
check_answers(&doc, &answers, None, true)?;
```

`check_answers` with `None` means `shape::check`'s `name_ok` only calls
`upload_name_ok` and never the claim closure (`forms.rs:2520-2525`). The submit
path is the one that calls `claims_fit_questions` and `check_form_room`
(`:3037-3038`), and `open_store_or_create` (`:2974`).

Repro / test gap: fill a form to its allowance with pending uploads (R-FF-13)
or attachments; open the payment question, press Pay, pay; submit returns 507
"This form has all the files and answers it can keep." Or upload a file, let
its pending entry expire, then start a payment with that file name; intent
succeeds, submit returns "Attach the file ... again." Or use an answer set of
about 200 KB (under the 256 KB request limit, over the 128 KB stored cap):
intent 200, submit 400. A matrix answer object with 101 rows also passes the
intent route (its `check_answers` never runs `answer_object_ok`) and is
rejected by submit's initial shape check (`:2890-2893`). No intent test covers
quota, a missing attachment, a read-only drive, or the payload/key/object
caps.

Fix sketch: one `preflight_answers` helper used by the intent and submit:
`MAX_ANSWER_KEYS`, `answers_payload_len`, `check_answers` with a real
`can_attach`, `claims_fit_questions`, `check_form_room` (ideally a reservation)
and a write probe (`form_path.is_file`, open the store read/write, or a small
write). If it fails, do not create an intent. For the race after payment, save
the paid response even if the form's room changed (the existing cap exemption
is the model), and surface the pending payment to the owner rather than
dropping it.

---

### R-FR-4: A WebDAV rename/move of a `.lunaform` orphans its answers, attachments and Stripe key; a new form with the old name inherits them

Severity: P1
Confidence: high (mechanism), medium (the name-reuse consequence)
Where: `luna/crates/lunad/src/files/dav_fs.rs:1188-1221`
(`GrantFs::rename` calls `self.inner.rename` and then `self.repath`, which
updates **access subjects** at `:430-435`, not forms), `:906-925`
(`JailedFs::rename`, including the case-only branch, only calls
`private::repath`), `:1224-1236` (`GrantFs::copy` does a raw copy);
`luna/crates/lunad/src/api/forms.rs:311-315` (the contract: anything that
renames, moves, trashes or restores a form must call `repath_form_files` in the
same step), `:316-346` (the files folder and answers database are named from
the form's file name); `luna/crates/lunad/src/files/mod.rs:2827,2942` (the files
API does call `repath_form_files_named`). Commits `238c016ef` (WebDAV),
`7edc21d0a` (form sidecars).

What: a WebDAV `MOVE`/rename (and a WebDAV move to another folder) moves only
the form file. The hidden answers sidecar `.<name>.lunaform.responses.sqlite`,
the `.luna-...-form-<hash>` folder (question pictures, attachments, the sealed
`.stripe-key`) and the editor's `.bak` stay under the old name. The form at the
new path has no answers, no attachments and reports "no key"; the old sidecars
are orphaned. Because `files_dir_for`/`db_path_for` derive every path from the
form's file name, a **new** form created later with the old name reattaches the
old answers, attachments and key. The same applies to a case-only rename on a
case-insensitive drive (the `is_case_only_change` branch at `dav_fs.rs:916`):
the hash changes with the case, so the sidecars are orphaned even though the
file did not really move. A WebDAV `COPY` of the folder is the in-app version
of the "manual copy" R-PAY-9 describes: the raw tree copy carries
`.stripe-key`, which the copy job deliberately skips (`jobs.rs:1407-1412`).

Why it matters: a normal rename/move through a mounted drive makes the answers
"disappear" (they are still on disk under the old name), and a new form with
the old name can expose the old respondents' answers and reuse the old Stripe
key and form tag. The sealed key opens on the same Luna, `load_payment_key`
finds it, and the new form's payment question creates PaymentIntents with the
old tag. If the new form also carries the original form's public publishable
key (the `.lunaform` is readable by anyone with view, and a member with write
has view), the client can complete the payment into the original owner's
Stripe account; without the matching publishable key the intent is still
created under the original restricted key but the widget cannot confirm it.
A member with WebDAV write can create the new name; an owner can do it by
accident. The answers are personal data and the key is a payment credential, so
this is P1 even though the bytes are not destroyed.

Evidence:

```rust
// dav_fs.rs:1209-1213 (GrantFs::rename)
self.inner.rename(from, to).await?;
self.repath(&from_rel, &to_rel)?;
self.note_landed(&from_rel);
self.note_landed(&to_rel);
```

```rust
// dav_fs.rs:430-435 (the repath that runs)
fn repath(&self, from_rel: &str, to_rel: &str) -> FsResult<()> {
    let conn = self.db.lock().map_err(|_| FsError::GeneralFailure)?;
    crate::access::repath_subjects(&conn, &self.drive_id, from_rel, to_rel)
        .map(|_| ())
        .map_err(|_| FsError::GeneralFailure)
}
```

```rust
// forms.rs:311-315 (the contract that is not honored)
// The name is derived from the form's *file name*, so anything that renames,
// moves, trashes, or restores a form must call [`repath_form_files`] in the
// same step or the folder is orphaned...
```

`files/mod.rs:2827` and `:2942` call `repath_form_files_named` after the files
API rename/move; `dav_fs.rs` never does.

Repro / test gap: mount the WebDAV share; rename `rsvp.lunaform` to
`party.lunaform`; open the form; the Responses list is empty and question
photos 404. Upload a new `rsvp.lunaform`; its Responses shows the old answers
and `GET /api/v1/forms/payment-key?path=rsvp.lunaform` reports the old key.
No WebDAV `MOVE`/`COPY` test covers a form; `files/tests.rs` covers the API
path, which is the one that works.

Fix sketch: in `GrantFs::rename` (and the case-only branch), after the rename,
call `crate::api::forms::repath_form_files(&drive_root, &src, &drive_root,
&dest)` under the form lock; in `copy`, call a form-copy helper that snapshots
the answers and copies the files folder while skipping `.stripe-key` (the job's
`copy_form_files` policy). A per-form UUID in the `.lunaform` and in the
sidecar names would remove the name-reuse coupling entirely; add a WebDAV test
that renames a form and checks the answers and key, and one that reuses the old
name.

---

### R-FR-5: One link holder can spend the shared per-form submit bucket and keep the form "busy" for everyone; `payment-intent` spends the same bucket even on a free form

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:2844-2853`
(`respond_submit_inner` checks the per-form bucket before resolving the form or
validating answers), `:4380-4392` (`payment_intent_inner` checks the same
`form_submit_limiter` before the "form has no payment" check),
`luna/crates/lunad/src/api/forms/limits.rs:45-56` (`submit_per_minute`, 30 to
240), `luna/crates/lunad/src/lib.rs:269-280` (per-IP `form_respond_limiter` is
2x the per-form budget; `form_submit_limiter` is 1x). Commit `dca5adae4`
(per-form bucket), `fa82a5ded` (intent spends it).

What: the per-form bucket is a shared rate limit, not a reservation. One holder
of a respond link can send `submit_per_minute` requests per minute; every
request spends the form's bucket before any validation, so legitimate submits
get 429 "This form is busy". The per-IP limit is twice the form's, so one
address can exhaust the form's whole budget. `payment-intent` spends the same
bucket before it checks whether the form even has a payment question, so a
POST to `/payment-intent` with no answers on a **free** form (which later 400s
"This form has no payment.") still consumes the submit budget. A paid form's
intent spam can also keep submissions out.

Why it matters: any respondent or anyone who receives the link can keep the
form unavailable indefinitely with a low request rate, and the form has no
owner-facing signal beyond 429s. It is a cheap DoS against the core flow.

Evidence:

```rust
// forms.rs:2847-2853
// Per form, from every address together: one respondent must not be able
// to spend the form's whole answer budget and close it for everyone.
if !state
    .form_submit_limiter
    .allow(&form_key(&link.drive_id, &link.path))
{
    return Err(form_busy());
}
```

```rust
// forms.rs:4391-4398 (intent)
// Every intent is a charge attempt, so it spends the form's shared budget too.
if !state
    .form_submit_limiter
    .allow(&form_key(&link.drive_id, &link.path))
{
    return Err(form_busy());
}
if !secure { ... }
```

The "no payment" check is at `:4409-4414`, after both limiters.

Repro / test gap: from one IP, send 80 `POST /s/{token}/respond` with `{}` per
minute (a 4-core/512 MiB box's `submit_per_minute` is 80); a second IP's valid
submit gets 429. Or send 80 `POST /s/{token}/payment-intent` with `{}` to a form
with no payment; valid submits get 429. No test sends a flood; the rate-limit
unit tests only assert separate buckets.

Fix sketch: in the intent route, check the form's payment question before the
shared submit limiter (or give intents their own bucket); make the per-IP
submit limit smaller than the per-form budget so one address cannot spend it,
or reserve a small per-IP trickle; spend the per-form bucket only after a
request passes validation. Add a test with two IPs where the first spends the
budget and the second must still submit.

---

### R-FR-6: `maxResponses` is a rate-limited total, not a reservation; a spam flood can fill the cap before the invited respondents arrive

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:107-111` (the `form_key` comment
claims a distributed flood cannot spend the cap), `:2847-2853` (the shared
bucket is spent before validation), `:2996-3007` (the cap is checked at write
time under the lock), `luna/crates/lunad/src/api/forms/limits.rs:45-56` (the
rate). Commit `dca5adae4`.

What: `maxResponses` is a total cap. The per-form limiter only slows a flood:
at 80 accepted submissions per minute on a small box, a 100-slot form is filled
in about 75 seconds by one IP (the per-IP limit is 160), and a distributed
flood can do it faster. The code comment says "a distributed flood therefore
cannot spend a form's whole `maxResponses` budget before the people it was sent
to arrive"; the limiter is a rate, not a reservation, so the claim is false.
The per-IP response count is not capped by the form's cap; a single IP can
spend every slot.

Why it matters: a leaked or forwarded link can close a form before the people
it was sent to answer; the owner can clear the spam, but must notice and the
form is unavailable meanwhile. This is separate from R-FR-5 (the rate lockout)
but the same root: the shared per-form budget is not a reservation.

Evidence: `live >= max` returns `full_text` at `:3004-3006`; the limiter is a
one-minute rate (`limits.rs:206-208`); no per-IP `maxResponses` count, no
invite/allowlist, no reservation.

Repro / test gap: a form with `maxResponses: 2`; one IP sends two valid
submits; a second IP's submit gets 403 "This form has all the answers it can
take." There is no flood test; `max_responses_counts_live_rows`
(`http_tests.rs:1651`) inserts rows directly and then checks a refused submit,
so it does not exercise a flood.

Fix sketch: a per-IP anonymous response cap, an owner allowlist/invite, or
reserve the last slots for distinct IPs; if the product wants a hard cap, make
it clear that a public link can consume it and give the owner a one-click
"extend/clear spam" action. This is a product decision; the comment should not
claim the limiter prevents it.

---

### R-FR-7: A cross-drive move of a form drops its sealed Stripe key because the copy path skips it for moves too

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/jobs.rs:1332` (`copy_node` calls
`copy_form_files` for both copy and move), `:1391-1412`
(`copy_plain_tree` skips `PAYMENT_KEY_FILE` unconditionally, with the comment
"A copy asks for its own key"). Commit `6eacd7f96` (sealed key inside the form
folder).

What: a cross-drive move is a copy job followed by deleting the source. The
form's hidden files folder is copied with `copy_plain_tree`, which skips
`.stripe-key` for every call, not only a copy. The moved form at the
destination has no key; the old folder is removed with the source. A same-drive
move uses `repath_form_files` and keeps the key, so the behavior depends on
whether the destination is another drive, which the owner cannot see. The plan
says the key "moves, renames and restores with the form"; a cross-drive move
does not.

Why it matters: a normal move silently disables payments on the form. The
payment question remains, the respond page still shows it, and the intent
route returns "This form needs a Stripe key before it can take payments"
until the owner notices and re-enters the key. An in-flight intent's tag may
change if the key is re-saved, invalidating an already-paid payment (R-PAY-8).

Evidence:

```rust
// jobs.rs:1406-1412
let meta = std::fs::symlink_metadata(entry.path()).map_err(JobError::Io)?;
// A form's sealed Stripe key stays with the original form: whoever
// can read a form can copy it, and that must not hand them the
// owner's payment setup. A copy asks for its own key.
if entry.file_name() == crate::api::forms::PAYMENT_KEY_FILE {
    continue;
}
```

`copy_plain_tree` is called from `copy_form_files` (`:1379`), which
`copy_node` calls at `:1332` regardless of `ctx.row.kind`.

Repro / test gap: create a form with a saved `rk_test_` key and a payment
question on drive A; move it to drive B; GET
`/api/v1/forms/payment-key?drive_id=B&path=...` returns `saved:false`.
`jobs/tests.rs:865` tests that a **copy** does not carry the key, which is
intended; no test moves a form across drives.

Fix sketch: skip `.stripe-key` only when the job is a copy
(`ctx.row.kind != "move"`); for a move, copy it (the sealed blob opens on the
same Luna) or re-seal it with the destination form tag. Add a cross-drive move
test that asserts the key still reports saved.

---

### R-FR-8: `form-image` reads a 20 MB image on the async worker and `finish_public` overrides the cache to `no-store`; one link holder can saturate the box

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:3865-3906`
(`respond_image`/`respond_image_inner`), `:3912-3952` (`serve_form_file`:
`std::fs::read` at `:3935`, `CACHE_CONTROL: private, max-age=3600` at `:3951`),
`luna/crates/lunad/src/api/access/access_public.rs:123-153`
(`finish_public` inserts `no-store` at `:151-152`), `forms.rs:89-91`
(`MAX_IMAGE_BYTES` is 20 MB), `luna/crates/lunad/src/api/public_limits.rs:98-124`
(the only limiter on these routes). Commit `49126f128` (route),
`7edc21d0a` (cache header).

What: a public respond link can request a question image with
`GET /s/{token}/form-image?name=...`. The handler reads the whole file with
`std::fs::read` into a `Vec` in an async handler, builds a `Body` from the
buffer, and then `finish_public` **overwrites** the `private, max-age=3600`
header with `no-store`, so every request reads the file again and no browser
caches it. There is no per-form image limiter; the global public limiter allows
600 to 1200 requests per minute per IP and 2400 to 7200 per link. A form with a
20 MB image can be pulled at 10 to 20 requests per second from one IP, which is
200 to 400 MB/s of disk reads and memory copies; the daemon has two async
workers (the guard's comment), and the blocking read runs on one of them. A
class reloading a form with several images re-downloads every image too.

Why it matters: a single link holder can saturate a Pi-class box's disk and
stall every API request (the submit path shares the workers), and the cache
comment at `serve_form_file:3948-3950` ("a respondent opening the form
repeatedly should reuse them") is false. This is a cheap DoS with a normal
image, not a crafted one.

Evidence:

```rust
// forms.rs:3930-3935
let bytes = std::fs::read(&path).map_err(|_| missing())?;
```

```rust
// forms.rs:3951
.header(header::CACHE_CONTROL, "private, max-age=3600")
```

```rust
// access_public.rs:151-152 (runs after the handler)
res.headers_mut()
    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
```

`respond_image_inner` does not touch `form_respond_limiter`; only
`limit_public_requests` sees it.

Repro / test gap: a form with a 20 MB question image; from one IP, request the
same `form-image` 600 times in a minute; watch disk/worker latency and submit a
small form concurrently. Or load a page with 20 images in 30 browsers behind
one proxy: 600 image requests, at the per-IP limit. No test covers a large
image, a conditional request, or the cache header.

Fix sketch: serve the image with `tokio::fs`/`spawn_blocking` or a stream
instead of a blocking `read`; do not override `Cache-Control` for immutable
question images (use a private max-age with an ETag and handle
`If-None-Match`), or use `no-cache` for permission changes; add a per-form or
per-respond image budget, or a small in-memory cache; lower the 20 MB cap for a
question picture.

---

### R-FR-9: A paid retry returns no edit token, but the responder stores its own token and offers an edit link the server never stored

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:2711-2739` (`replay_response`
returns `"edit_token": Value::Null`), `:3137-3142` (the normal response returns
a token only when `allow_edits`); `luna/web/src/components/files/forms/FormResponder.jsx:929`
(`tokenToUse` is a client-minted token for a new response), `:964-972`
(`entry` and `setEditToken` use `issued || tokenToUse`). Commits `ec83e4b0e`,
`6a41d3be8`, `e077e54d8`.

What: a paid submit whose response was saved but whose reply was lost is
retried. The server's replay returns the saved id and `edit_token: null`, and
that is deliberate: it does not reveal the saved secret. The client then stores
`edit_token: issued || tokenToUse`; for a paid replay `issued` is empty, so it
stores the random token it minted for the first request. The server ignored that
token when it created the new response (it mints its own and stores only its
hash), so the stored token does not match. The done screen's edit link and the
local storage entry both use it; `respond_lookup` returns 404 and an edit save
returns 403. The user may "Respond again" and create a duplicate response and a
second payment.

Why it matters: a paid respondent loses the editability the form advertises and
can be led into a second charge/response. The HTTP test
`sending_the_same_paid_answers_again_succeeds_without_saving_twice`
(`http_tests.rs:3556`) asserts `edit_token` is null but never checks that the
web handles it; the web's stored-response/edit-link path has no test for a
replay.

Evidence:

```rust
// forms.rs:2727-2733
Some(rec) if own(&rec.answers) == own(answers) => Ok(Json(json!({
    "ok": true,
    "id": rec.id,
    "edit_token": Value::Null,
    "revision": store.revision().unwrap_or(0),
    "generated": {},
}))),
```

```jsx
// FormResponder.jsx:964-972
const entry = allowEdits
  ? { id, edit_token: issued || tokenToUse, at: Date.now(), answers: answersToSend() }
  : { id, at: Date.now(), answers: answersToSend() };
...
setEditToken(allowEdits ? issued || tokenToUse : "");
```

Repro / test gap: pay a form; make the submit response get lost (or use the
replay test); open the edit link the done screen shows; it 404s. The user can
also reload the done state from localStorage and press Edit; the save is
refused. No test opens an edit link from a stored paid replay.

Fix sketch: on a replay, return a marker such as `"editable": false` and have
the client store no `edit_token` and hide the edit affordance (show "the owner
has your answer" instead). If edits must work after a lost reply, the server
can mint a fresh token on the replay and update the saved `edit_hash` under the
form lock for the same payment/answers, but that would let anyone with the
payment id and identical answers edit, so the safer product choice is to hide
the link. Add a web test for a replay response.

---

### R-FR-10: Undocumented submission caps (500 keys, 100-key object, 128 KB, 32 KB bytes) are invisible to the builder and the client; two are reachable from the builder

Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:80-87` and `:92-93`
(`MAX_ANSWER_KEYS` 500, `MAX_ANSWER_TEXT_BYTES` 32 KB,
`MAX_ANSWER_PAYLOAD_BYTES` 128 KB; `MAX_FORM_BYTES` 1 MB is the form document
cap, not an answer cap), `:2170-2174` (`answer_object_ok` allows at most 100
object entries), `:2380-2383` (`answer_text_too_long` uses `text.len()`, bytes),
`:2889-2900` (the submit checks); `luna/web/src/components/files/forms/options/TextOptions.jsx:55-99`
(no upper bound on maxLength), `luna/web/src/components/files/forms/options/MatrixOptions.jsx`
(no row cap), `FormResponder.jsx` `validate` (no key/payload/byte checks).
Commits `7edc21d0a`, `f33978ebf`.

What: the builder can create a matrix with more than 100 rows, and a long-text
question with a `maxLength` far above 32 KB; the client's `validate` only
checks the per-question `maxLength` in characters. The server rejects the
matrix answer because `answer_object_ok` caps an object at 100 keys, and
rejects the long answer because `answer_text_too_long` counts **bytes** (a
20,000-character Chinese or emoji answer is 40 to 80 KB, over the cap even
though the counter says it fits). A form with more than 500 answered
questions, or a total answer payload over 128 KB, is also rejected, with a
generic message. None of these limits is shown in the builder or checked in the
responder.

Why it matters: a form can be built that no respondent can submit (101 matrix
rows), and a non-Latin or long-essay form loses the respondent's typing at
submit. The messages name one question or say "Some answers are in a shape
Luna can't store", which is not actionable.

Evidence: `answer_object_ok` (`map.len() <= 100`); `answer_text_too_long`
(`text.len() > MAX_ANSWER_TEXT_BYTES`); `MAX_ANSWER_KEYS` is checked on the raw
map before `keep_known_answers`; the client's `TextOptions` input has no max and
`FormResponder` does no aggregate check.

Repro / test gap: 101 matrix rows; or `maxLength` 40000 and a 35000-character
ASCII answer (rejected at 32 KB bytes only when the character cap is higher);
or a 20000-character Chinese answer (about 60 KB, rejected though the form's
counter allows 20000); or 501 answered questions. No test covers a matrix over
100 rows, a non-Latin essay, or the aggregate keys/payload cap.

Fix sketch: surface the limits in the builder (a matrix row cap, a max-length
cap at or below the byte cap, a form-wide answer/bytes budget), enforce them in
`validate`, and count characters for the form's `maxLength` while keeping a
byte cap for storage (documented as a byte limit). Add shared shape vectors
for the object/key counts and a non-Latin length case.

---

### R-FR-11: A paid response cannot be edited after the form stops collecting, even though a paid new response now can

Severity: P3
Confidence: medium
Where: `luna/crates/lunad/src/api/forms.rs:2953-2957` (an edit sets
`verified_payment = None`), `:2958-2965` (the closed check is skipped only for
a `verified_payment`), `:3035` (the edit `check_answers`);
`FormResponder.jsx:1012-1019` (the client's closed card). Commit `e077e54d8`.

What: `e077e54d8` added the paid exception to the closed check: a new submit
with a Stripe-confirmed payment is saved after `collecting` is off. An edit of
an already-saved paid response never sets `verified_payment`, so the same
`hard_closed_message` refuses it (and the client shows the closed card). If the
intent is that a confirmed payment is the exception, an edit of a paid response
should be too; if closing is meant to freeze everything, the comment and the
client copy should say so.

Why it matters: a paid respondent cannot correct an answer after the owner
closes the form, even though they can still see the saved response locally. It
is a narrow product-intent gap, not a security bypass; P3.

Evidence: the exception condition is `verified_payment.is_none()`; the edit
branch sets it to `None`; the saved record's `payment_id` is available in
`pre_edit`/`editing` but not consulted.

Repro / test gap: pay, submit, owner sets `collecting: false` (or the close
date passes), open the edit link, Save; 403. No test covers a paid edit after
close.

Fix sketch: also exempt an edit whose saved record has a `payment_id` (or whose
saved intent verifies) from the closed check, with the same price check as
R-FR-1; or decide that close blocks edits and update the `e077e54d8` comment and
the client to say so.

---

### R-FR-12: Hidden/unreachable questions' images and metadata are public through the respond document and `form-image`

Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:805-858` (`public_form_document`
sends every question, setting and variable), `:3324-3330`
(`question_images` reads `image` from every question, including layout and
hidden), `:3889-3903` (`respond_image` checks only the name set, not
visibility); `FormResponder.jsx:1337`. Commit `7edc21d0a`.

What: the respond form document includes every question's label, help, config,
logic and image name, including questions hidden by logic or on an unreachable
section. `form-image` serves any name in `question_images`, so a link holder
can download a hidden question's picture even though the form never shows it.
The document must include hidden question config for the client to evaluate
logic, so the metadata is by design; the image bytes are an avoidable exposure,
for example an owner's internal rubric or a draft picture on a question they
have not shown yet.

Why it matters: an owner may treat a hidden question as private. The link
holder already has the link and the question text; the image is additional
material. Not an answer leak and not a secret key; P3.

Evidence: `question_images` is built from all `form_questions` with an `image`
string; `public_form_document` has no visibility filter (it cannot know the
answers); `respond_image_inner` checks only `contains(name)`.

Repro / test gap: a form with a hidden question whose `image` is
`0123456789abcdef.png`; GET `/s/{token}/form-image?name=0123456789abcdef.png`
returns the image even though the question is never shown. No test covers a
hidden image.

Fix sketch: document that hidden question images are public to the link (and
warn in the builder if an image is on a hidden question), or serve an image
only after the client reports the question visible (a prefetch is then lost).
Do not use a hidden question's image for confidential material.

---

### R-FR-13: Any caller with a payment id can retrieve that intent's client secret from the public intent route

Severity: P3
Confidence: medium
Where: `luna/crates/lunad/src/api/forms.rs:4473-4515` (the intent route fetches
any `intent_id` whose amount/currency/form tag match and returns its
`client_secret` and `paid`), `:4529-4536` (the response), `forms/store.rs:428-438`
(`response_json` includes `payment_id`), `forms.rs:1898-2031` (CSV/JSONL
export). Commit `fa82a5ded`.

What: `POST /s/{token}/payment-intent` accepts a `pi_` id from the caller,
fetches it with the form's key, and if amount/currency/tag match returns its
`client_secret` and `paid` status. Nothing binds the id to the browser or
respondent that created it. Payment ids are stored on responses and appear in
the Responses payload and CSV/JSONL exports (CAP_VIEW). A reader with the
respond link and a payment id can retrieve that intent's client secret; if the
intent is open, they can confirm it with a new payment method or inspect its
status. The id is not otherwise secret, so the client secret is protected only
by the id.

Why it matters: a client secret is a sensitive payment capability. The likely
holder is a manager/reader who already has the answers; this is not an
anonymous cross-tenant leak, but a shared export can carry the id and a manager
can hand it to someone else. P3, medium confidence (the exact Stripe-side abuse
depends on the intent status).

Evidence: `if let Some(found) = found { let fits = found.amount == amount && ...; if fits { ... "client_secret": found.client_secret ... } }`; `response_json` includes `payment_id`; `export_jsonl` writes it.

Repro / test gap: read a response's `payment_id` from the Responses list; POST
`{answers, intent_id: "pi_..."}` to the form's respond link; the response
contains the client secret and `paid`. No test covers a cross-caller intent id.

Fix sketch: return a client secret only for an intent this browser created
(e.g., store a per-intent opaque token in localStorage and require it), or
redact `payment_id` from exports and only show it to a manager who needs it.
At minimum do not return the client secret for a `succeeded` intent; `paid` is
enough for the reload case.

---

## Authorization matrix

Member routes use a session (plus the CSRF header for unsafe methods); guest
routes use `/s/{token}`, the link's password/proof cookie, and the link's caps.
`link_file` requires `CAP_VIEW` and confines a relative path to the link's
canonical root (rejecting `..`, absolute paths, `\`, `.`, symlink escapes, and
hidden names); `guest_managed_form` additionally requires `CAP_EDIT`.
`resolve_respond_link` requires `KIND_PATH` and `CAP_RESPOND`.

| Route | Member | Guest link | Path scope | Expiry / password / proof | Rate limit | Notes |
|---|---|---|---|---|---|---|
| `GET /s/{token}` | n/a | `CAP_RESPOND` only (form document); `CAP_VIEW` for a normal file/folder share | Link subject; a respond link is a form file | `resolve_public_link` | public asset per IP/link; `page` per IP | `public_form_document` whitelists keys; no answers or edit hashes |
| `GET/POST /s/{token}/respond` | n/a | `CAP_RESPOND` + `KIND_PATH` | Link subject; no subpath | same | `submit` per IP + per form; `lookup` for GET | POST body 256 KB; own answers only with a valid edit token |
| `POST /s/{token}/respond-file` | n/a | `CAP_RESPOND` | Link subject | same | per IP + per form upload + per IP upload | 10 MB body; a form with no file question refuses; pending TTL |
| `GET /s/{token}/form-image` | n/a | `CAP_RESPOND` | Link subject; only a `question_images` name | same | public asset only | no per-form image budget; R-FR-8 |
| `GET /s/{token}/form-file` | n/a | any `CAP_VIEW` for a question image; `CAP_EDIT` for an attachment | `link_file` | same | public asset | attachments for view guests refused; R-FF-6 is the member side |
| `GET /s/{token}/responses`, `.../summary`, `.../export` | n/a | `CAP_EDIT` | `link_file` | same | `responses`/`summary`/`export` per IP | a view link cannot read answers, by decision |
| `DELETE /s/{token}/responses`, `POST .../responses/delete` | n/a | `CAP_EDIT` | `link_file` | same | per IP | ids in query/body; 500 cap; attachments |
| `GET/PUT/DELETE /s/{token}/payment-key` | n/a | `CAP_EDIT` | `link_file` | same | public asset only | a full link can set/delete the key (tested); a view/respond link 403 |
| `POST /s/{token}/payment-intent` | n/a | `CAP_RESPOND` | Link subject | same | `payment` per IP + per form submit | HTTPS required; R-FR-2/R-FR-3/R-FR-13 |
| `POST /s/{token}/form-picture`, `.../form-picture-upload` | n/a | `CAP_EDIT` | `link_file` | same | public asset only | writes persistent files; no per-form upload budget |
| `GET /api/v1/forms/responses`, `summary`, `usage`, `export`, `sqlite` | `CAP_VIEW` | n/a | drive + path via `has_cap` | session | `form_read_limiter` per user | Read members can read all answers; R-FF-6 for attachments |
| `DELETE /api/v1/forms/responses`, `POST /responses/delete`, `PUT /sqlite`, `GET/PUT/DELETE /payment-key`, `POST /picture`, `/picture-upload` | `CAP_EDIT` | n/a | same | session + CSRF | none for delete/key/picture | attachments and key need Write |
| `GET /api/v1/forms/file` | `CAP_VIEW` for a question image; `CAP_EDIT` for an attachment | n/a | drive + path | session | none | R-FF-6 |
| `/s/{token}/collab/ws` | n/a | `CAP_VIEW` to join, `CAP_EDIT` to write; the room is only text/form/diagram/whiteboard | `link_file` | same | public asset | a respond link lacks `CAP_VIEW` and is refused |

Things I explicitly checked and found closed:

- A respond-only link cannot read answers, summaries, exports, the SQLite
  database, attachments, another respondent's data, or the member form
  routes. `resolve_respond_link` requires `CAP_RESPOND`; every answer route
  calls `guest_managed_form` (`CAP_EDIT`) and `link_file`; the test
  `guest_full_link_reads_responses_view_link_denied` and
  `responses_route_denies_respond_traversal_expired_and_password` cover the
  respond/view split.
- A view link cannot read answers either (`CAP_EDIT` on every guest answer
  route); this is the decided `AGENTS.md` model, not a bug here.
- A guest manager cannot exceed the link's path: `link_file` uses the canonical
  link root, `inside_link_root`, `link_reaches`, and rejects `..`, absolute
  paths, `\`, `.`, and hidden names; the traversal tests cover
  `?path=../rsvp.lunaform` and a sibling `.sqlite` name.
- The form document does not include answers, edit hashes, the sealed Stripe
  key, or the raw `.lunaform` bytes. It is the whitelist at `forms.rs:826-839`
  plus `strip_unsafe_publishable_keys`; `respond_lookup` strips payment ids
  (`:3258-3260`) and `response_json` omits edit hashes (`store.rs:428-438`).
  Hidden question metadata/images are public (R-FR-12), but no answer data is.
- The `.stripe-key` file is not a valid upload name (`upload_name_ok` requires
  16 lowercase hex plus an allowed extension), so no answer, attachment,
  clear or image route can remove or serve it; only a whole-form delete
  (`remove_form_files`) removes the folder. It is inside the `.luna-` files
  folder, which the files API and shares hide.
- CSRF and Origin: `auth::guard` checks the Origin against Host for unsafe
  methods even on `/s/` paths, the JSON routes require `application/json`, the
  multipart upload relies on the same Origin check and a `SameSite=Lax` proof
  cookie (`access_public.rs:134-145`), and the HTML share page sends
  `strict-origin-when-cross-origin`, so the token is not in a cross-origin
  Referer. A cross-site browser request cannot read the response; a non-browser
  client without Origin is not a CSRF.
- The respondent IP behind Connect: `client_ip` trusts `CF-Connecting-IP`,
  `X-Real-IP` and `X-Forwarded-For` only from a loopback peer, and `guard`
  strips those headers from every non-loopback peer (`auth.rs:539-559`,
  `:872-965`). A LAN client cannot mint a fresh bucket with a spoofed header; a
  loopback proxy is the trust boundary and must sanitize the headers itself.
- Submission validation is server-authoritative: unknown ids are dropped,
  generated/layout answers are dropped, required is enforced only for visible,
  enabled and reachable questions, shapes and dates are checked, text and
  payload caps are applied before the shape walk, and the cap/secret/write are
  one lock. The gaps are R-FR-1, R-FR-3, R-FR-9, R-FR-10 and R-FR-11.
- Uploads: extension allowlist, magic-byte check, per-question kind and size,
  10 MB body, server-minted 16-hex names, `O_NOFOLLOW` + `create_new` + fsync,
  symlink checks on the form folder and the answers database, pending TTL,
  attachment claim/previous-file binding, delete/clear/auto-delete cleanup, and
  question pictures kept. R-FF-13 is the pending quota problem; R-FR-7 is the
  key on a move.
- Rate limiting generally: keys are hashed (path/IP/token/user), IPv6 is
  bucketed by /64, public limits run before body extraction, and the per-IP,
  per-link, per-form and per-user buckets are separate. R-FR-5 and R-FR-6 are
  the shared-budget/DoS gaps, not a missing bucket.
- The old answers-database wipe (`R-FF-1`) and the paid-closed server refusal
  (`R-PAY-1`) were fixed by `e077e54d8` in this working tree: `bring_current`
  now upgrades v1-v3 in place and `open_read` reports a read-only upgrade
  failure instead of dropping rows; the closed check runs after verification
  and is skipped for a confirmed payment. I did not re-report them. The tests
  added by that commit have not been run (the commit says so).

## Test coverage: what the suite asserts and what is missing

The HTTP suite exercises the authz core well: a respond link cannot read
answers, a view link cannot read answers, a full link can, traversal/expired/
wrong-password links fail, a Read member can read and a Write member can
delete, bulk delete needs Write, question pictures are viewable while
attachments are manager-only, uploads can only claim their own pending names,
uploads expire, allowed kinds and per-question limits are enforced, the payment
key is Write-only and never echoed, a full guest can set it and a view guest
cannot, the payment replay returns the same id without a second row, and a
price/status/form mismatch saves nothing (`http_tests.rs`:
`respond_get_serves_the_form_not_the_bytes` 123, `respond_stores_sqlite...`
141, `respond_requires_the_required_answers` 238, the closed form 340, the cap
1651, `form_file_route...` 671, `payment_key...` 851, `guest_full...` 1025,
`responses_route_denies...` 1104, `read_member...` 1214, the cover upload 464,
`answers_can_only_name...` 489, `a_secret_key...` 3716, the paid tests 3490 to
3905). The public-limiter tests cover per-IP, per-link, upload and
before-body behaviour.

The gaps that matter for this unit:

1. A paid response edited to change a priced answer (R-FR-1); the suite only
   edits an unpaid response that later gains a payment.
2. A paid intent on a full or closed form, from the web page and from the
   intent route's reuse (R-FR-2); the HTTP tests cover only a new intent on a
   full form.
3. An intent at the form quota, with a missing pending attachment, on a
   read-only drive, or over the key/payload caps (R-FR-3).
4. A WebDAV `MOVE`/`COPY` of a `.lunaform` (R-FR-4); the files tests cover the
   API path only.
5. A flood from one IP that spends the per-form submit bucket, and a
   `payment-intent` request on a free form (R-FR-5); a flood that fills
   `maxResponses` (R-FR-6).
6. A cross-drive move of a form with a saved key (R-FR-7).
7. A large question image, a conditional GET, and the `no-store`/cache header
   (R-FR-8).
8. An edit link from a stored paid replay (R-FR-9); a matrix over 100 rows, a
   non-Latin essay, 501 answers, a 128 KB payload (R-FR-10).
9. A paid edit after `collecting: false` (R-FR-11); a hidden question's image
   (R-FR-12); a cross-caller intent id (R-FR-13).
10. A respond link hitting `/s/{token}/payment-key`, `/form-picture`,
    `/form-picture-upload` and `/collab/ws` (all should 403); a password-
    protected `respond-file`/`form-image` (the proof-cookie path); a guest full
    link with a `path=../` on the form-picture/payment-key routes; and a
    non-loopback peer spoofing `X-Forwarded-For` on a form route. These are
    mostly shared code but no form test pins them.
11. The `e077e54d8` regression tests are new in the working tree and have not
    been run (per the commit message); a full `./ci run -p luna` is the gate.

## Smaller candidates and caveats (not separate findings)

- `member_form_usage` returns a JSON body without `no-store`
  (`forms.rs:1122-1147`); `member_payment_key` likewise. No answers, but a
  cache could show a stale storage/key status. P3.
- `public_form_document` passes `settings` through wholesale
  (`forms.rs:826-839`); `canonicalSettings` preserves unknown keys in the web
  (`lib/formDocument.js:113-177`). No current setting is a secret; a future or
  hand-edited extra could become one. Consider an allowlist rather than
  pass-through. P3.
- `payment_link_is_secure` trusts the `Host` header for the localhost
  exception (`forms.rs:4302-4317`); a non-browser can send `Host: localhost` on
  a plain-HTTP request and get a client secret. The policy is a mixed-content
  guard, not a card-data control (card data goes to Stripe over HTTPS), so P3.
- `respond_submit_inner` still reads the form document and runs
  `check_answers`/`compute_flow` on the async worker; a 1 MB form with many
  sections is CPU work on one of two workers. The form lock serializes
  submissions per form. P3, unless a form is large.
- `form_write_lock` keeps one `Arc<Mutex>` per path forever; a long-lived
  daemon that sees many form paths grows the map. P3.
- `answer_text_too_long`/`answers_payload_len` use bytes; the form's
  `maxLength` uses characters. See R-FR-10.
- `form_close_on` accepts any `YYYY-MM-DD` shape, not a real day; a hand-edited
  form with an impossible close date just never closes (or closes early on a
  lexicographic comparison). Owner error; P3.
- `respond_lookup` returns the respondent's answers on a closed form (the
  client shows the closed card, so the user does not see them); their own data
  and a token secret; P3.

## Checked, no issue (summary)

- The router's cap split is coherent: member reads are `CAP_VIEW`, member
  writes are `CAP_EDIT`, guest managers are `CAP_EDIT`, respond routes are
  `CAP_RESPOND`; no route accepts a respond link where an edit cap is needed,
  and no route lets a view link read answers.
- Path confinement is the shared `link_file`/`confined_read` code, not a forms
  copy: canonical root, `..`/absolute/backslash/`.` rejection, hidden names,
  private boundaries, and a file link that only opens itself.
- Expiry, password and proof-cookie handling is the shared
  `resolve_public_link`; the proof is tied to the password hash, is HttpOnly,
  SameSite=Lax, Secure over HTTPS, and the public responses are no-store and
  no-referrer.
- The form document is a whitelist, not the raw file; `strip_unsafe_publishable_keys`
  removes a pasted `sk_`/`rk_` from a question; the sealed key lives in
  `.stripe-key` inside the hidden files folder and is not a servable name.
- Required/skip logic and the shape rules are server-authoritative; the
  unknown-id, generated-id, layout, text-size, matrix/ranking, date, file and
  payment-id checks are applied before the write; the cap and idempotent
  payment checks are transactional.
- Upload names/paths/magic/limits and the attachment lifecycle are sound in
  the normal path; the remaining issues are quota (R-FF-13), the cross-drive
  key (R-FR-7), and the WebDAV sidecars (R-FR-4).
- The shared public limiter runs before body extraction; the keys are hashed;
  IPv6 is /64; the responder IP is `client_ip` with loopback-only trust. The
  per-form lockout and the cap flood are the DoS gaps (R-FR-5, R-FR-6).

# Forms UI, document model, Yjs and responses review

Unit: the form document model, the Yjs adapter, the builder, the responder, the
responses UI, and the fake lunad forms handlers, from `luna/v0.0.12`
(5e8119744) to HEAD (0850cd91b). Read-only review; no builds, tests or source
edits were run. Line numbers are at HEAD. Severity follows the review context:
P0 = data loss, credential/payment bypass or RCE; P1 = broken core flow,
corruption, serious DoS or cross-user exposure; P2 = edge bug, race, bad error,
contract drift, meaningful perf; P3 = architecture, copy, design, test quality.

## Ranked findings

### R-forms-1: Matrix and ranking summaries never render in production
Severity: P2
Confidence: high
Where: `luna/web/src/lib/fileSource.jsx:228-245` (`summaryPayload`), with
`luna/web/src/components/files/forms/FormResponses.jsx:1066-1079` and
`1085-1089` (the only callers of `entry.matrix` / `entry.ranking`); the
narrowing predates the release (`df099d37f`), the matrix/ranking feature was
added in `84b0143ca` (w9) and `a0d455fd7` (w13) and never extended the
narrowing.
What: `summaryPayload` maps every question entry to
`{ id, answered, values }` only. The server's `summary_response` deliberately
folds matrix answers into a `matrix` object and ranking answers into a
`ranking` object (`crates/lunad/src/api/forms.rs:1782-1832`), but the web
payload builder deletes those keys before `FormResponses` sees them.
`structuredSummary` then returns `null` for matrix/ranking, and
`StructuredSummary` renders "No answers yet." as soon as `entry.answered` is
nonzero.
Why it matters: every matrix and ranking question with answers shows the exact
opposite of the truth next to a nonzero "N answered" count. The table rows
below still work, so the defect looks like a summary-only glitch. It affects
both member and guest manager views, because both go through
`summaryPayload`.
Evidence: `summaryPayload` lines 234-242 build `{ id, answered, values }`;
`structuredSummary` tests `entry.matrix` (1072) and `entry.ranking` (1075).
`FormResponses.test.jsx:133-214` passes `summary` directly and so bypasses the
narrowing; `fileSource.test.jsx:83-104` only asserts `answered` and never a
folded object. The fake summary also only emits `values`
(`luna/web/src/dev/fake/handlers/access.js:389-414`).
Repro / test gap: add a matrix or ranking question, collect answers, open
Responses. The card says "N answered" and "No answers yet." Add a
`fileSource` test whose stub summary includes `matrix`/`ranking`, and an
end-to-end builder test through `formSummary`, not a direct prop.
Fix sketch: preserve `q.matrix` and `q.ranking` in `summaryPayload`, and change
the `StructuredSummary` fallback to "Answers are in the table below." when
`answered > 0` but the folded object is absent. Regenerate the fake's summary
so the folded fields exist.

### R-forms-2: A required payment question makes the copyable edit link unable to save
Severity: P2
Confidence: high
Where: `luna/web/src/components/files/forms/FormResponder.jsx:614-618`
(`payDue` excludes edits), `856-899` (`validate` still checks `required`),
`1142` (payment is disabled on an edit); server strips the payment answer at
`luna/crates/lunad/src/api/forms.rs:3261-3265`. Payment/responder flow added in
`c0d318894` (w23) and `6a41d3be8` (w26).
What: `respond_lookup_inner` removes every payment answer before returning a
saved response ("Guests never get it back"). The responder therefore has no
paid intent for the payment question. On an edit, the payment control is
disabled, so it renders an unusable "Pay" button instead of "Paid". If the
author marked the payment question required (the natural setting for a paid
form), `validate()` sees `state.required` with an empty payment answer and
puts "This one needs an answer." on it. `answersToSend()` then omits the
payment and the person cannot save any change.
Why it matters: the documented edit flow ("Keep this link to change your
answers later, on any device") is dead for any paid form with a required
payment field. It works when the person edits from the same browser's stored
response picker, because that path passes the locally stored intent id, so the
failure is inconsistent and easy to miss in manual testing.
Evidence: the lookup removes the payment at forms.rs:3262-3265;
`QuestionField` receives `disabled` at FormResponder.jsx:1142; `validate`
checks `state.required && !isAnswered` at 865; `isAnswered` requires a non-empty
payment id (`questionTypes.js:611-612`). Server `check_answers` sets
`awaiting_payment = editing.is_some()` and does not require the payment on an
edit (`forms.rs:2476-2482, 2952`), so the server would accept the edit the
client refuses.
Repro / test gap: create a form with a payment question and mark it required;
pay and send; open the edit link in a second browser or private window; the
form shows the payment question disabled and will not save. No test covers an
edit of a paid response from the lookup route; add one.
Fix sketch: skip the payment required check when `isEdit`, and render an
"Already paid" disabled state for the payment question in edit mode. Decide
whether the builder's Required toggle for payment should be shown at all,
because the server already treats a visible payment as required for new
submissions.

### R-forms-3: Paying for one amount and then changing an answer can charge twice
Severity: P1
Confidence: medium
Where: `luna/web/src/components/files/forms/inputs/PaymentInput.jsx:101-150`
(the intent is created once, when the person presses Pay) and `159-191`
(`confirmPayment` uses the mounted Stripe session); the responder passes
`createIntent` with the answers of the moment at
`luna/web/src/components/files/forms/FormResponder.jsx:1147-1158`. Server
intent reuse/creation at `luna/crates/lunad/src/api/forms.rs:4478-4539`, amount
check at `luna/crates/lunad/src/api/forms/stripe.rs:195-214`. Added with
`c0d318894` / `6a41d3be8`.
What: the PaymentIntent is created when the person first presses Pay. If they
then change an answer that feeds a formula amount before entering card
details, the mounted Stripe element still belongs to the old amount. The
server correctly recomputes the amount at submit and refuses with 402 because
the intent amount no longer matches (`check_intent` -> `AmountChanged`). The
responder clears the payment state and asks the person to pay again
(`FormResponder.jsx:947-953`), and the retry creates a new intent for the new
amount. The first payment was still charged and is neither accepted nor
refunded by this flow.
Why it matters: a respondent can pay twice for one response. A formula amount
that depends on a quantity, a date range or any answer on the same page makes
this reachable without any hostile action. The plan's "retrying the same
payment saves the response without charging again" only covers a retry of the
same amount.
Evidence: `PaymentInput.start` is only called from the idle-state Pay button
(224-233); there is no effect on `amountLabel` or on the answer set. The
server's reuse path only returns the earlier intent when
`found.amount == amount` (4500-4509); otherwise it creates a new one
(4522-4539). The 402 handler says "Press Pay again; you will not be charged
twice if it already went through", which is false for the amount-changed case.
Repro / test gap: payment amount = `{qty} * 5`; enter 2, press Pay, go back and
enter 3, complete the card. The old 10.00 intent is charged, submit returns
402, and the person must pay 15.00. No test covers an amount change after the
Stripe element mounts.
Fix sketch: dispose the payment element and call `createIntent` again whenever
the computed amount label changes while an intent exists (the server already
returns a fresh intent when the old amount does not fit), or freeze the answers
that feed the amount once a payment exists. Surface the amount clearly before
`confirmPayment`.

### R-forms-4: A non-Latin-1 share password breaks submit, edit, upload and payment
Severity: P2
Confidence: high
Where: `luna/web/src/components/files/forms/FormResponder.jsx:312, 730, 935,
2044` (all set a raw `X-Share-Password` header). The rest of the app uses the
base64 `X-Share-Password-Utf8` header at
`luna/web/src/lib/fileSource.jsx:504-513`, and the server accepts both at
`luna/crates/lunad/src/api/access/access_public.rs:83-98`. Submit/upload header
code is from `49126f128`; the payment path was added in `c0d318894`.
What: `fetch` (and `Headers.set`) throws before the request leaves the browser
when a header value contains a character outside Latin-1, such as an emoji or
an em dash. The form page itself opens because `shareSource.fetchWithAuth`
encodes the password into `X-Share-Password-Utf8`, but every call the responder
makes directly uses the raw header. A password-protected form whose password
contains such a character can be opened and filled in, then fails at send,
edit-link lookup, signature/multi-file upload or payment start.
Why it matters: the failure is a generic "Luna couldn't save your answers"
message, the person cannot submit, and there is no hint that the password is
the cause. The app explicitly solved this for the file source, so this is an
incomplete migration rather than a browser limitation.
Evidence: the server comment at `access_public.rs:83-86` says new clients send
the UTF-8 password base64-encoded precisely because raw headers cannot carry
it; `shareSource` does so, FormResponder does not.
Repro / test gap: create a share password like "tea ☕", open the form, fill it
in, press Send. `TypeError: Failed to execute 'fetch'` is thrown before the
request. Add a responder test that stubs `fetch` and asserts the encoded header
on the submit, edit lookup, upload and payment-intent calls.
Fix sketch: use one helper (`X-Share-Password-Utf8` with
`btoa(String.fromCharCode(...new TextEncoder().encode(password)))`) in all four
places; keep the raw header only as a fallback for older servers.

### R-forms-5: The auto-delete confirmation opens behind the builder
Severity: P2
Confidence: high
Where: `luna/web/src/components/files/forms/FormBehaviorSettings.jsx:198-206`
(`ConfirmModal` has no `overlayClassName`); the builder frame is fixed at
`z-[80]` (`luna/web/src/components/files/FullscreenEditorFrame.jsx:588`), while
the default `ModalCard` overlay is `z-50`
(`shared/ui/components/cards/ModalCard.jsx:35, 63-65`). The auto-delete
settings were added in `f33978ebf` (forms parity gaps).
What: every other modal opened inside the form builder passes
`NESTED_OVERLAY_CLASS` ("z-[90]") so it sits above the fullscreen editor. The
auto-delete confirm is the one in-builder modal that does not. When a person
turns deletion on, or makes the window stricter, `commitDays` sets
`pendingDays` and renders the confirmation at z-50 under the editor overlay.
The modal still takes focus and traps the page, so the builder appears frozen
and the setting cannot be confirmed or cancelled with the visible UI.
Why it matters: "Delete answers after" cannot be enabled from the UI, and the
modal may capture Escape/focus while invisible. The same component is reached
directly from Settings-like surfaces elsewhere, so the bug is specific to the
builder nesting.
Evidence: the sibling confirm in FormBuilder.jsx:1341-1352 and the image
picker at 2577-2582 both use `NESTED_OVERLAY_CLASS`; FormBehaviorSettings does
not import it. The auto-delete path opens the confirm at
FormBehaviorSettings.jsx:96-109 and 198-206.
Repro / test gap: open a form, type a number in "Delete answers after", blur;
the confirm does not appear above the builder. Add a render test that opens the
confirm while mounted inside a `z-[80]` ancestor and asserts it is visible and
interactive.
Fix sketch: import `NESTED_OVERLAY_CLASS` and pass it to the ConfirmModal (or
accept an `overlayClassName` prop from the caller and pass the nested class
from FormBuilder).

### R-forms-6: Read-only managers see attachment links that the server refuses
Severity: P2
Confidence: high
Where: `luna/web/src/components/files/forms/FormResponses.jsx:847-861`
(always renders "Open the attached file" links); server
`luna/crates/lunad/src/api/forms.rs:3966-3990`: question pictures need
`CAP_VIEW`, but an attachment falls through `member_managed_form`, which
requires `CAP_EDIT`. The response detail and file links were added in
`d2f733f93` (w19); the server split predates it.
What: a member with Read access can open the Responses tab (the builder's test
at `FormBuilder.test.jsx:166-190` confirms this) and the answer text, but the
attachment link points at a route that returns 403 for that member. The UI has
no read-only notion for attachment links; `FormResponses` only receives
`canDelete`.
Why it matters: file, signature and multi-file answers are half-readable for
Read-only members. Clicking the link opens a 403 JSON page in a new tab, which
contradicts the product rule that reading answers needs Read and the builder's
own "Read only" badge is supposed to mean read access.
Evidence: `member_form_file` checks `CAP_VIEW` on the form, serves question
images, then calls `member_managed_form` for everything else; the UI calls
`fileHref` with no capability check (`FormResponses.jsx:400-403, 847-861`). The
`FormBuilder` test only checks that a Read-only member sees the response text,
not a file answer.
Repro / test gap: grant a member Read on a form, submit an answer with a file,
open Responses as that member, click "Open the attached file": 403. Add a test
that mounts a Read-only member with a file answer and expects either a working
link or no link with an explanation.
Fix sketch: decide the policy. If attachments are part of "reading answers",
allow `CAP_VIEW` for an attachment name that appears in an answer (not any file
name in the form folder). If not, pass `canWrite`/`canReadAttachments` into
FormResponses and hide or disable the links for Read-only members.

### R-forms-7: An offline or 4-second-fallback Yjs seed can replace another editor's form
Severity: P1
Confidence: medium
Where: `luna/web/src/lib/formYDoc.js:779-789` (`matchesSeed: () => false`,
`clear: () => {}`), `luna/web/src/components/files/collabDocSync.js:29`
(`SEED_FALLBACK_MS = 4000`) and `390-430` (welcome/sync/seed path),
`formYDoc.js:650-668` (`writeForm` replaces the whole map and all Yjs children).
The adapter is from the original live-collab work (`49126f128`); the forms
features added since make the document larger and the 4-second window more
likely to expire.
What: a form session that seeds while the hub is unreachable keeps its own
full copy. On reconnect `CollabDocSync` asks the adapter whether the local copy
is still exactly the seed (`matchesSeed`); forms always answer false, so the
deterministic "lowest peer keeps its copy, everyone else clears and syncs"
branch can never run, and `clear` is a no-op anyway. The two documents then
merge. `questions`, `settings` and `variables` are single Y.Map keys whose
value is a Y.Array or Y.Map; two concurrently seeded values for one key resolve
to one whole value, so one editor's question list is discarded rather than
merged. The same happens when a joiner's 4-second seed fallback fires because a
peer's sync reply is slow: it broadcasts a fresh seed into a live room.
Why it matters: data loss after a dropped connection, a daemon restart or a
slow large-form sync. The adapter's comment "concurrent seeds merge cleanly
without duplicating" is incorrect: the documents do not merge per question,
they conflict at the map key. `repairQuestionIds` only runs after the merge, so
it cannot recover the losing array.
Evidence: `_onWelcome` at collabDocSync.js:390-410 is the only consumer of
`matchesSeed`; `writeForm` at formYDoc.js:653-667 does `map.set("questions",
new Y.Array(...))` and `map.set("settings", ...)`, replacing the key. The seed
is inserted under origin "seed", which the update handler treats as local and
broadcasts (collabDocSync.js:186-190).
Repro / test gap: seed two independent Y.Docs from the same `.lunaform`, add a
question to each, apply the updates both ways, and inspect the result; no test
does this. The existing merge tests first copy the state from one doc into the
other, so they share Yjs history and never exercise two seeds.
Fix sketch: make `matchesSeed` compare the canonical serialization with the
seed content, implement `clear` by emptying the form map, do not broadcast a
fallback seed when the room has peers, and make the form seed merge questions
by id instead of replacing the `questions` key. Add an offline-then-reconnect
test.

### R-forms-8: Removing a calculated value silently breaks rules and formulas, with no undo
Severity: P2
Confidence: high
Where: `luna/web/src/components/files/forms/FormBuilder.jsx:639-641`
(`removeVariable` ignores the return value), `luna/web/src/lib/formYDoc.js:943-955`
(`removeFormVariable` deletes the entry and returns it "so the caller can offer
Undo"), `formYDoc.js:870-884` (`pruneReferences` is only called from question
add/remove/move/patch, not variable removal), and
`luna/web/src/components/files/forms/VariablesEditor.jsx:80-90` (no confirm).
Variables were added in `c00291ec6` (w11).
What: deleting a calculated value leaves every logic condition that references
its `v_...` id and every formula in other variables that references it in
place. At fill time `getQuestion` no longer resolves the id, so conditions on
it become false (a "hide" rule stops hiding, a "require" rule stops requiring);
formulas that refer to it evaluate to an empty or error value. The comment on
`removeFormVariable` promises Undo but the builder discards the returned
variable, and the trash button removes it immediately.
Why it matters: an author can remove a value and silently change which
questions are shown or required for respondents, with no warning and no way to
get the rule back. This is exactly the kind of change the builder's
"people have answered this" guard exists for on questions, but variables have
no guard.
Evidence: `pruneReferences` at formYDoc.js:870-884 walks question logic and
calls `sanitizeLogic` with the current variables; it is not reachable from
`removeFormVariable`. `VariablesEditor` calls `onRemove(v.id)` from a bare
trash button. `FormBuilder.removeVariable` is a one-line edit call.
Repro / test gap: add a calculated value, write a rule on it, remove the value,
then open the form as a respondent: the rule is unchanged in the file but no
longer fires. Add a test that removes a variable and asserts the rule and any
formula reference are pruned or the removal is blocked.
Fix sketch: call the same reference pruning after a variable removal, report
how many rules/formulas referenced it in the confirm, and offer Undo using the
returned variable (as `removeFormQuestion` already does).

### R-forms-9: Filtered Responses never refresh, and Reload does not reload them
Severity: P2
Confidence: high
Where: `luna/web/src/components/files/forms/FormResponses.jsx:286-302` (the
search page is fetched only when the applied search, offset or `searchRound`
change), `937-942` in `FormBuilder.jsx` (the Reload button invalidates the
unfiltered query and summary only), and `FormBuilder.jsx:315-326`
(`onFormResponse` invalidates `[...responsesKey, view.offset]`, never the
search page). Filtering was added in `ad1a40980` (w18); bulk delete/detail in
`d2f733f93`.
What: when a search, filter or date range is active, `FormResponses` owns its
own fetch and only re-runs it on a search change, a page change, or a delete
(`searchRound`). The builder's live `form_response` event refreshes the
unfiltered page (which is hidden), and the visible Reload button calls the
builder's `onRefresh`, which invalidates only `responsesKey` and `summaryKey`.
The filtered page therefore keeps showing the results of the search from when
it was first run. A new matching answer, or one deleted in another tab, never
appears until the person edits a filter or pages.
Why it matters: on a busy form the manager cannot watch a filtered view, and
the Reload button visibly does nothing while a search is active. The 15-second
poll the builder advertises does not apply to the filtered list.
Evidence: the search effect's dependencies do not include any socket round;
`onRefresh` at FormBuilder.jsx:937-942 invalidates `[...responsesKey,
pageOffset]` and `summaryKey`; `FormResponses` never receives a new
`searchRound` from either path. Only `deleteOpen`, `deleteSelected` and
`clearAll` bump it (FormResponses.jsx:512, 532, 548).
Repro / test gap: apply a filter, submit a matching response from another tab,
wait 30 seconds; the row does not appear, and the Reload icon does not bring
it. Add a test that fires a response event while a filter is applied and
expects a refetch.
Fix sketch: have the builder's `onFormResponse` and `onRefresh` bump a refresh
counter passed to `FormResponses`, and increment `searchRound` whenever that
counter changes while `searchActive`.

### R-forms-10: A password question can publish a prefilled password to every respondent
Severity: P2
Confidence: high
Where: `luna/web/src/components/files/forms/options/GeneralOptions.jsx:9`
(`NO_PREFILL` does not contain `password`), `46` and `71-93` (the "Starting
answer" field is offered), `luna/web/src/components/files/forms/FormResponder.jsx:50`
(`PREFILL_TEXT_TYPES` includes `password`) and `87-125` (`questionPrefill`
returns the text); `public_form_document` sends the whole question list at
`luna/crates/lunad/src/api/forms.rs:827-838`. Password type and general options
were added in `49f5ed4f9` (w1) and `a0d455fd7` (w13).
What: the builder's "More options -> Starting answer" is available for a
password question, and the responder treats it as a normal text prefill. The
prefill is written into the `.lunaform` document and served to every person who
opens the respond link. The form's "Fill answers from the link" URL prefill
correctly excludes password (`formPrefill.js:17-25`), so the direct
`question.prefill` path bypasses the one place that thought about secrets.
Why it matters: a form author who tries to set a default PIN or password
publishes it in the public form payload and prefills it into every respondent's
password box. The password field masks the characters, but the value is in the
page and in the document, and the owner may not realize the "Starting answer"
is public.
Evidence: `questionPrefill` checks `isGeneratedType`/`isLayoutType`, then
`PREFILL_TEXT_TYPES.has(type)`; password is in that set at line 50. `NEVER_PREFILL`
in formPrefill.js is not used by `questionPrefill`. `GeneralOptions` shows the
prefill row because password is absent from `NO_PREFILL`.
Repro / test gap: add a password question, type "1234" under Starting answer,
open the respond link in a private window; the password input is filled. Add a
test that a password question's prefill is dropped by `questionPrefill` and not
rendered.
Fix sketch: exclude password (and the other ignored/secret types) in
`GeneralOptions.NO_PREFILL` and in `questionPrefill`; if the server also wants a
defense in depth, strip `prefill` from password questions in
`public_form_document`.

## Also seen, lower ranked

These are real at HEAD but less severe or pre-existing before the release tag.
They are listed without full format so the main agent can dedupe.

- **P2, high: empty answers are stored and counted as answered.** The responder
  sends every key it has ever touched (`FormResponder.jsx:845-854`); the server
  skips blank values for validation (`forms.rs:2228-2236, 2499`) but stores
  every key (`store.rs:1153-1169`) and `summary` counts answer rows
  (`store.rs:691-758`). Type then clear an optional text question, or pick and
  unpick a checkbox; the Responses summary says "1 answered" and the bar
  percentages use the inflated denominator. Fix: drop `!has_value` values after
  `keep_known_answers`, or omit them in `answersToSend`; add summary and CSV
  tests. Pre-existing (`49126f128`, `6f6fd2bfb`).
- **P2, medium: the responses count badge burns the manager read budget.** Each
  `.lunaform` row mounts `FormResponseBadge` (`FileRow.jsx:436`), which sends a
  `count=1` request (`FormResponseBadge.jsx:23-30`). Those requests go through
  the same `form_read_limiter` as the Responses list (`forms.rs:1075-1081`),
  with a budget of 30-120 reads per user per minute (`forms/limits.rs:90-96`).
  A folder with more than 30 forms rate-limits its own badges, and the builder's
  summary/list polling competes for the same budget. Batch the counts, exclude
  count-only requests from the limiter, or load badges lazily. Pre-existing
  (`06423eaea`, `69ac51b7c`).
- **P2, medium: respondent answers, including password answers, persist in
  localStorage with no expiry.** `readStoredResponses`/`saveStoredResponse`
  (`FormResponder.jsx:259-296`) store the full submitted answers; `submit`
  stores `answersToSend()` at 966-971, and the picker loads them without asking
  for the edit token (`794-806`). The draft code deliberately refuses password,
  file and payment answers (`formDraft.js:16-25`), but the stored-response path
  does not. On a shared browser, a later visitor can read or change the
  previous person's response. Add the same secret filter, an expiry, and a
  "Forget my answers on this device" action. Pre-existing (`49126f128`).
- **P3, high: the Payment type appears twice in the menu for a payment
  question.** `ADDABLE_GROUPS` already includes `payment` in "Other"
  (`questionTypes.js:456-463`), and `menuOptionsFor(true)` appends a second
  `PAYMENT_GROUP` (`FormBuilder.jsx:123-140`). A question whose type is payment
  gets two "Payment" menu items. Remove the extra group or the "Other" entry.
  (`c0d318894`.)
- **P3, high: an empty filter text narrows the list unexpectedly.** The toolbar
  sends filters with `text: ""` (`fileSource.jsx:75-80`). The server's
  `evaluate_condition` treats an empty `contains` as "has any answer" and an
  empty `equals` as "matches nothing" (`query.rs:126-131`), while the fake
  treats empty text as "matches everything" (`dev/fake/handlers/access.js:344-357`).
  A person who adds a filter and has not typed an answer yet sees a reduced
  "Showing X of Y" or an empty table. Skip filters with blank text, or label
  the empty case explicitly. (`ad1a40980`.)
- **P3, high: the fake lunad cannot exercise the new responses features, and
  the contract test skips the routes.** The fake has no member
  `/api/v1/forms/sqlite` handler, no guest `/s/:token/responses`, `/summary` or
  `/export`, serves `{}` for `/api/v1/forms/file` and `/s/:token/form-image`,
  and its summary has no `matrix`/`ranking` folds
  (`dev/fake/handlers/access.js:389-464`). `cases.js:153-160` skips the
  summary/usage/payment-key/file routes. This is why the R-forms-1 bug and the
  attachment problems are invisible in the dev app. Add the handlers and extend
  the contract cases. (`d2f733f93`.)
- **P3, high: rating, scale, slider, date, time and ranking fields have no
  accessible question name.** `RatingInput`/`ScaleInput` use generic group
  labels "Rating"/"Scale" (`ScaleInputs.jsx:68, 117`), `SliderInput` has none
  (171), `DateAnswer`/`TimeAnswer` have no `aria-label`/`aria-labelledby`
  (`WhenInputs.jsx:22-62`), and `RankingInput` has no group role/label
  (`ChoiceInputs.jsx:76-86`). The heading ids exist at
  `FormResponder.jsx:1325-1330`; pass them to `aria-labelledby`. (`w1`, `w9`,
  `w12`.)
- **P3, high: there is no undo for text, option, move or setting edits.** The
  text editor uses a Yjs `UndoManager` (`useFileEditor.js`); the form builder
  has none. The only Undo is the question-removal toast
  (`FormBuilder.jsx:643-654`). Controlled inputs backed by Y.Text make browser
  Ctrl+Z ineffective. Add a form-scoped UndoManager with the same save/dirty
  integration.
- **P2, medium: the number question summary is unbounded.** The server treats
  `number` as summarizable (`forms.rs:1775-1780`) and ships every distinct value
  (`store.rs:720-748`); the builder fetches the summary on open and polls it
  every 15 seconds on the Responses tab (`FormBuilder.jsx:343-352`). A large
  price/free-number field sends one entry per distinct answer and `numberTotals`
  walks them all (`FormResponses.jsx:1018-1056`). Compute count/total/min/max/
  median on the server, or cap the distinct values. Pre-existing
  (`df099d37f`).
- **P3, medium: a peer save can clear our unsaved marker.** `onPeerSaved` sets
  the baseline to the local serialization (`FormBuilder.jsx:308-311`). If our
  local doc has an edit the peer's save did not include (the op had not reached
  them), the dirty state becomes false and the close guard can let the tab go.
  Do not treat a peer's save as our baseline, or compare against the saved
  file. Pre-existing (`49126f128`).
- **P3, medium: the redirect and auto-delete drafts are not synchronized with
  the document.** `FormBehaviorSettings.jsx:63-67` initializes
  `redirectDraft`/`daysDraft` once; a peer's change leaves the field showing the
  old value, and a later edit can write the stale value back. An invalid
  redirect leaves the previously saved URL in place while the field shows the
  invalid one (`69-83`), and a typed day count is lost if the builder closes
  before blur (`96-104`). (`f33978ebf`/`fd7b2fb1c`.)
- **P3, medium: question-id repair only runs at open.** `repairQuestionIds`
  (`formYDoc.js:1345-1368`) fixes missing/duplicate ids once after hydration
  (`FormBuilder.jsx:432-436`), but `newQuestionId` has only 24 bits and
  `addFormQuestion` does not check uniqueness; a collision created while
  editing is not repaired until the next open, and the public responder never
  repairs at all, so a hand-made file with duplicate ids breaks React keys and
  shares answers. Check uniqueness on add and repair before the responder
  renders.
- **P3, medium: "Starting answer" is offered for types that ignore it, and
  hidden for matrix/ranking while the link id hint says otherwise.**
  `GeneralOptions.NO_PREFILL` is missing `payment`, `agree`, `toggle`,
  `barcode`, `date_range` (`GeneralOptions.jsx:9, 46, 71-93`) although
  `questionPrefill` returns nothing for them (`FormResponder.jsx:87-125`), while
  matrix and ranking are hidden from the starting answer but the URL prefill id
  hint is only gated by `NEVER_PREFILL` (`FormBuilder.jsx:1611`). Align the two
  sets and the copy.
- **P3, medium: moving a question while a peer edits it loses the edit.**
  `moveFormQuestion` deletes the original and inserts a copy built from the
  local read (`formYDoc.js:1053-1062`). A concurrent edit to the original map
  is attached to a deleted type. This is the same class as R-forms-7 but
  triggered by drag rather than seeding; a test that moves and patches the
  same question concurrently is missing.

## Checked / no issue

- `formDocument.js` versioning: unknown top-level, question, config and
  settings keys survive a round trip; versions above 4 are refused with a
  plain-language message; malformed JSON, non-objects, empty files,
  `canonicalSettings`, `cleanVariables`, `responsesSiblingPath`,
  `latestResponses`, `responseSentAt` and the CSV formula guard all behave as
  documented. The one forward-compat hole is variable extras, which
  `cleanVariables` drops, and the comments claiming all unknown fields survive
  do not mention that exception.
- Yjs field mapping: every current question key is in `QUESTION_KEYS`, every
  current config key is in `CONFIG_KEYS`/`CONFIG_SCALARS`, every setting is in
  `SETTING_KEYS`; text fields are Y.Text, options/rows/columns are arrays of
  Y.Map, routes are a Y.Map, logic actions are a Y.Array and the condition group
  is one JSON string. `observeForm` invalidates the per-question cache from
  deep events and disposes its observer. Concurrent label typing, action
  toggles and different-key patches merge in the tests.
- Yjs option and routing maintenance: `replaceList` keeps ids for unchanged
  labels; rename moves the route only to an unclaimed label; remove and section
  removal prune routing and logic; `move` preserves option ids; schema changes
  through the builder clear per-type config.
- Responder validation: required/disabled/hidden semantics, matrix row/column
  shape, ranking completeness, date range, multi-file limits, email, number
  ranges and the `includeTime` split match the server's `shape.rs` for the
  cases checked. The server rechecks all of it and ignores unknown ids.
- Payment server flow: the server folds one visible payment, checks the Stripe
  intent's status, amount, currency, form tag and payment uniqueness before
  saving; a retry of the same amount replays without a second save; a paid
  submit is accepted even if the form filled meanwhile. The client-side
  double-charge and required-edit issues above are the gaps.
- Responses list: server paging (`offset`, `next_offset`, `total`), search and
  filter encoding, date range, bulk delete, clear-all, single delete,
  empty/loading/error states, the partial client CSV fallback and the
  `x-form-revision` SQLite conflict check are coherent. Summaries are correct
  for choice, checkbox, yes/no, agree/toggle, number, rating, scale, slider and
  text types; only matrix/ranking are lost (R-forms-1).
- Permissions: member Read can read responses, summary, export and the SQLite
  copy; member Edit is required for delete/clear and the Stripe key. Respond and
  view-only guest links are refused answers by both the server and the builder;
  the AGENTS.md sentence that reading answers needs `CAP_VIEW` is about members,
  not guests. The attachment caveat is R-forms-6.
- The fake's member responses/summary/export/delete/payment-key paths and its
  repeated-filter parsing match the real server for the simple types the fake
  models; the gaps are listed above.
- No direct XSS was found in labels, help, rich text, image alt text or video
  embeds: React escapes all of them, `videoEmbedUrl` only accepts YouTube and
  Vimeo HTTPS URLs, and question images are served only when named by the form
  document.

## Test gaps worth closing

- `summaryPayload` is never tested with `matrix`/`ranking`; component tests
  inject `summary` directly and bypass the narrowing (R-forms-1).
- No edit test for a paid response from the copyable edit link, and no test for
  a required payment question in edit mode (R-forms-2).
- No test for an amount change after the Stripe element mounts (R-forms-3).
- No test sends a non-Latin-1 share password through the responder's direct
  fetch calls (R-forms-4).
- No test asserts an in-builder modal sits above the `z-[80]` frame; the
  auto-delete confirm is the only one missing the nested class (R-forms-5).
- No Read-only member test with a file/signature/multi-file answer (R-forms-6).
- No test merges two independently seeded Y.Docs or reconnects an offline
  editor to a peer-seeded room (R-forms-7).
- No test removes a variable that a rule or another formula references
  (R-forms-8).
- No test fires a form-response event or Reload while a filter is active
  (R-forms-9).
- No test that a password question's prefill is absent from the responder and
  the public payload (R-forms-10).
- No test that blank answers are absent from summary `answered`/values and the
  CSV; no test for the badge count against the read limiter; no contract case
  for the fake's SQLite, guest summary/export or folded matrix/ranking
  summaries.
- Accessibility tests do not assert accessible names for rating, scale, slider,
  date, time, ranking or the single-file button.

## Method note

Read-only review of the changed files and their server contract. No source
files were edited, nothing was committed, and no build or test command was run.

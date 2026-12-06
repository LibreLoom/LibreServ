# R-F2: Stripe payment handling (forms)

Unit: Stripe payment field for `.lunaform` files. Range `luna/v0.0.12` (5e8119744) to HEAD
(0850cd91b). Read-only review: no builds, no tests, no source edits.

Files read in full or in the relevant parts:

- `luna/crates/lunad/src/api/forms.rs` (payment routes, `payment_amount`, `verify_new_payment`,
  `replay_response`, `respond_payment_intent`, `payment_intent_inner`, `respond_submit_inner`,
  payment-key handlers, `payment_amount_tests`)
- `luna/crates/lunad/src/api/forms/stripe.rs`, `stripe_key.rs`, `shape.rs`, `store.rs`
- `luna/crates/lunad/src/secrets.rs` (seal/open, `write_private_file`, master key)
- `luna/crates/lunad/src/jobs.rs` (form copy), `system/staticweb.rs` (CSP), `auth.rs`
  (`request_is_https`)
- `luna/web/src/components/files/forms/{FormResponder,FormBuilder,PaymentKeyCard}.jsx`,
  `inputs/PaymentInput.jsx`, `options/PaymentOptions.jsx`, `questionTypes.js`,
  `lib/formYDoc.js`, `lib/formCurrency.js`, `dev/fake/handlers/access.js`,
  `dev/contract/cases.js`
- Tests: `api/forms/http_tests.rs` (payment tests), `api/forms/store.rs` tests,
  `stripe.rs`/`stripe_key.rs` tests, `FormResponder.test.jsx`, `PaymentOptions.test.jsx`,
  `PaymentKeyCard.test.jsx`, `FormBuilder.test.jsx`.

The features were added in `49f5ed4f9` (w1, first payment model), `c0d318894` (w23, key storage
+ builder options), `fa82a5ded` (w24, PaymentIntent route), `ec83e4b0e` (w25, submit-time
verification), `6a41d3be8` (w26, responder), `f33978ebf` (gap fixes), `6eacd7f96` (sealed key
inside the form folder), `94aca73c0` (single private-file writer), `9cacd7987` (dev scenarios).

## Ranked findings

| # | Severity | Title |
|---|---|---|
| R-PAY-1 | P1 | A payment that succeeded is dropped when the form closed, was deleted, or lost its payment question mid-payment |
| R-PAY-2 | P2 | The `Idempotency-Key` is a fresh UUID on every call, so retries create a second PaymentIntent |
| R-PAY-3 | P2 | `required` on a payment question is ignored by lunad; the builder offers the toggle and the responder treats it as optional |
| R-PAY-4 | P2 | Redirect payment methods cannot complete: no `return_url`, no return-page handling |
| R-PAY-5 | P2 | The web expects `amount_label`, lunad sends `amount` + `currency`: the verified price is never shown |
| R-PAY-6 | P2 | Changing a formula input after paying charges the respondent twice and keeps neither the first payment nor a response |
| R-PAY-7 | P2 | A paid, unsent intent pays for the next person who uses the same browser |
| R-PAY-8 | P3 | Deleting and re-saving the Stripe key mints a new form tag and invalidates payments already made |
| R-PAY-9 | P3 | The seal is not bound to the form, so a key blob copied between two forms shares their payment tag |
| R-PAY-10 | P3 | The secret key's mode is never compared with the publishable key's mode |
| R-PAY-11 | P3 | A form can be published with a payment field that cannot take money, and the error names the wrong missing key |

---

### R-PAY-1: A payment that succeeded is dropped when the form closed, was deleted, or lost its payment question mid-payment

Severity: P1
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:2861` (closed check, pre-existing line
`49126f128`, not exempted by the paid path from `ec83e4b0e`), `:2966` (deleted check),
`:2956`-`:2960` and `:2979`-`:2983` (payment question removed / price changed),
`:2642`-`:2648` (`could_not_confirm`); compare the cap exemption at `:2991`-`:3003`
(commit `ec83e4b0e`).

What: `respond_submit_inner` refuses a submit at three points that all run before, or instead
of, accepting a payment Stripe has already confirmed. First, `hard_closed_message(&doc)` is
checked at the very top (line 2861); a form with `collecting: false` or whose `closeOn` date has
passed returns 403 even when the request carries a `succeeded` PaymentIntent. Second, the write
under the form lock returns `form_gone()` when the form file no longer exists (line 2966), so a
form deleted or moved while the respondent was paying also loses the response. Third, the
verification is recomputed against the *current* document: if the owner removed the payment
question, `verify_new_payment` returns `Ok(None)` (line 2662) and the response is saved with no
`payment_id` at all (the answer key is also dropped by `keep_known_answers`, since the question
id is gone); if the owner changed the price, `check_intent` fails the amount check and the submit
returns 402. Only the response cap got the "a paid response is always saved" exemption (lines
2991-3003, test `a_verified_payment_is_saved_even_if_the_form_filled_up_meanwhile`,
`http_tests.rs:3610`). The pre-lock replay lookup (line 2940) also runs *after* the closed check,
so even a network retry of a response that was already saved is refused once the form closes.

Why it matters: the respondent is charged and gets nothing, with no record in the form's answers
and no path from the product to a refund (the plan defers refunds to the Stripe dashboard,
`forms-parity/plan.md:86`). The close-date path is not exotic: `closeOn` is a calendar date
(`hard_closed_message` compares `today > date`), so a payment started at 23:58 and sent at 00:01
fails with no explanation. `public_form_document` reports `accepting: false` and `FormResponder`
swaps the whole page for the closed card (`FormResponder.jsx:1012`), so after a reload the paid
person cannot even reach Submit. The plan's known-gaps entry (`plan.md:91`) claims the
filled-up case is handled; it says nothing about closed, deleted, or edited forms.

Evidence:

```rust
// forms.rs:2861
if let Some(message) = hard_closed_message(&doc) {
    return Err(json_error(StatusCode::FORBIDDEN, message));
}
// ... payment verification and the write happen much later (2956, 2963)
// forms.rs:2966
if !form_path.is_file() {
    return Err(form_gone());
}
// forms.rs:2654-2662  (verify_new_payment)
let shown = visible_payments(doc, answers);
let question = match shown.as_slice() {
    [] => return Ok(None),
```

Repro / test gap: a form with a saved key and `closeOn` = today; start a payment, pay in test
mode, move the clock past midnight (or turn `collecting` off), send. Expected: the paid response
is saved and the payment is recorded. Actual: 403 "This form isn't collecting answers anymore".
Same with deleting the form between paying and sending, and with removing the payment question
from the builder while a payment is open. No test covers any of these; the only paid-bypass test
is the cap (`http_tests.rs:3610`).

Fix sketch: move the paid-replay lookup above the closed check, and let a submit continue past
`hard_closed_message`, `form_gone`, and a vanished payment question when `verify_new_payment`
returns `Some(payment)` for the intent in the body. On the "payment question removed" path,
still record the verified payment (add `payment_id` to the response even when no question holds
it). One shared rule reads better than three exemptions: "a Stripe-confirmed payment always
produces a response".

---

### R-PAY-2: The `Idempotency-Key` is a fresh UUID on every call, so retries create a second PaymentIntent

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:4517` (commit `fa82a5ded`),
`luna/crates/lunad/src/api/forms/stripe.rs:142`-`:166` (commit `c0d318894`).

What: `create_intent` documents "The `Idempotency-Key` lets a retried request return the same
intent instead of charging twice", but the caller mints `new_uuid()` (a fresh random v4 UUID,
`new_uuid` at line 3145) immediately before each create. Stripe only de-duplicates identical
`Idempotency-Key` values, so the header can never match a previous request; it is dead weight
and the comment is false. The only real de-duplication is the `intent_id` round trip
(`payment_intent_inner:4473`), which requires the browser to have received the first intent's
id — exactly what a lost or timed-out create response does not provide. The client sends
`intent_id` only from `localStorage` state that `onIntent` wrote (`FormResponder.jsx:1151`,
`PaymentInput.jsx:117`), so a create that reached Stripe but whose response was lost leaves an
orphan the respondent can never pay, and the retry starts a second one.

Why it matters: every slow or dropped create leaves an abandoned PaymentIntent on the owner's
Stripe account (dashboard clutter, and a second client secret if the respondent retries in
another tab), so the "never starts a second charge" promise in the plan
(`plan.md:81`-`82`) is only kept by the client half of the protocol: a respondent who ends up
with two client secrets can pay both, and Luna will only ever record one.

Evidence:

```rust
// forms.rs:4517-4519
let idempotency = new_uuid();
let intent = tokio::task::spawn_blocking(move || {
    stripe::create_intent(key.as_str(), amount, &currency, &tag, &idempotency)
// stripe.rs:159-160
.header("Authorization", format!("Bearer {key}"))
.header("Idempotency-Key", idempotency_key)
```

Repro / test gap: make the stand-in Stripe server answer once and then hang; click Pay; the
browser sees a network error; click Pay again; the stand-in logs two `POST .../payment_intents`
lines. No test asserts the header at all: `stripe_stand_in` (`http_tests.rs:3400`-`:3423`)
ignores the request and returns one canned body, so a wrong amount, a missing `metadata[form]`,
or a constant idempotency key would all pass the suite.

Fix sketch: derive the key from something stable per attempt, e.g. a per-browser nonce minted
once per form (stored next to `intentId` in the payment record) plus form tag, amount and
currency, so a retried create returns the first intent. Alternatively drop the header and the
comment; but the nonce is also what fixes R-PAY-7.

---

### R-PAY-3: `required` on a payment question is ignored by lunad; the builder offers the toggle and the responder treats it as optional

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:2476`-`:2489` (commit `ec83e4b0e`),
`:2660`-`:2676`; `luna/web/src/components/files/forms/FormResponder.jsx:611`-`:618`
(commit `6a41d3be8`); `luna/web/src/components/files/forms/FormBuilder.jsx:2004`-`:2012`,
`:625` (every new question starts `required: false`).
Test that enshrines the disagreement: `FormResponder.test.jsx:1231`-`:1237`.

What: lunad deliberately treats a visible payment question as due whatever the form's
`required` flag says (`payment_due` at 2478, and `verify_new_payment` demands a `pi_` id for
*any* visible payment at 2660-2676). The web does not: `payDue` includes `st.required` (line
617), so with `required: false` Submit stays enabled, validate() finds nothing, and the send
fails with `"Ticket" still needs an answer.` (the `enforced` branch at 2485-2489) or, if an id
was present but unpaid, 402 "Luna could not confirm this payment". The builder shows the normal
Required toggle for the payment type (`isInput && !isGeneratedType`), and new questions default
to `required: false` (FormBuilder.jsx:625), so a payment question added straight from the type
menu has exactly the broken combination.

Why it matters: an owner adds a payment question with the default amount and leaves Required
off, because "the payment is obviously required" or because they want a tip. The respondent
sees an enabled Submit, presses it, and gets a field-level error naming the payment; nothing on
the page told them it was mandatory. The web test at 1231 asserts the enabling half, so the two
sides are now locked into contradictory contracts and a future fix will fail a test in the
"wrong" file. A payment question that can be skipped is a legitimate design choice too; the
defect is that lunad and the browser disagree about which choice was made.

Evidence:

```rust
// forms.rs:2476-2482
// A payment is required whenever it is shown, whatever the form's
// required flag says, unless the respondent is still on the way to paying.
let payment_due = qtype == "payment" && !awaiting_payment;
let required = state.required && !(qtype == "payment" && awaiting_payment);
let enforced = state.visible && state.enabled && (required || payment_due);
```
```js
// FormResponder.jsx:614-618
const payDue = !isEdit && isLast && pageItems.some((q) => {
  if (q.type !== "payment" || answers[q.id]) return false;
  const st = stateOf(states, q);
  return st.enabled && st.required;
});
```

Repro / test gap: add a payment question, save a test key and a `pk_test_` key, open the
respond link, fill the answer, press Submit without paying. Expected (per the builder and the
web test): the response would be free or the button would be blocked with "Pay above to send."
Actual: 400 `"Ticket" still needs an answer.` No test sends an optional payment to lunad.

Fix sketch: decide once. If a visible payment is always required, drop `st.required` from
`payDue`, hide or disable the Required toggle for `payment` (and retitle it), update
`FormResponder.test.jsx:1231`, and keep lunad's rule. If it is optional, gate `payment_due` on
`state.required` and make `verify_new_payment` return `Ok(None)` when the question is visible
but not required and unanswered (while still verifying any id that *is* present).

---

### R-PAY-4: Redirect payment methods cannot complete: no `return_url`, no return-page handling

Severity: P2
Confidence: medium
Where: `luna/web/src/components/files/forms/inputs/PaymentInput.jsx:166`-`:169` (commit
`49f5ed4f9`), server side `luna/crates/lunad/src/api/forms/stripe.rs:161`-`:166`
(`automatic_payment_methods[enabled]=true`, commit `c0d318894`), CSP
`luna/crates/lunad/src/system/staticweb.rs:19`.

What: the intent is created with automatic payment methods enabled, so the Payment Element
offers whatever the owner's Stripe account has switched on, including redirect-based methods
(iDEAL, SEPA Direct Debit, Bancontact, Klarna, EPS, Przelewy24) that matter for the `eur` and
`gbp` currencies Luna offers. `confirmPayment` is called with `redirect: "if_required"` and
no `confirmParams.return_url`; Stripe.js requires a return URL when the chosen method needs a
redirect, and the product has no return page either: `FormResponder` never reads
`payment_intent` / `redirect_status` / `payment_intent_client_secret` from the URL. So a
respondent who picks one of those methods either gets a Stripe integration error ("The payment
did not go through.") or is redirected away and comes back to a form that does not know they
paid. The CSP was updated for Stripe's iframes but the flow was not.

Why it matters: every Euro or Sterling form that leaves a local method enabled silently
cannot take that method; the failure is a Stripe client error rendered as "The payment did not
go through." The plan says the payment field was never exercised in a running app
(`forms-parity/plan.md:92`), and the JS test's Stripe stub always resolves `succeeded`
immediately, so this path has never run.

Evidence:

```js
// PaymentInput.jsx:166-169
const { error: stripeError, paymentIntent } = await session.stripe.confirmPayment({
  elements: session.elements,
  redirect: "if_required",
});
```

Repro / test gap: a test-mode account with iDEAL enabled, an EUR form, choose iDEAL, press Pay
now. Expected: a redirect and a completed payment. Actual: Stripe rejects the confirm (no
return URL) or the return page starts a fresh payment. Missing test: a confirm result with
`redirect_status=succeeded` in the URL, and a `mockStripe` that returns a redirect for one
method.

Fix sketch: pass `confirmParams: { return_url: window.location.href }`. On mount, when the URL
has `redirect_status=succeeded` and a `payment_intent`, write it into the payment record and
`onPaid`, exactly like the existing `intent.paid` hand-back path (`PaymentInput.jsx:118`-`:124`),
so the reloaded page shows Paid and Submit enables. Also require `return_url` in the test stub.

---

### R-PAY-5: The web expects `amount_label`, lunad sends `amount` + `currency`: the verified price is never shown

Severity: P2
Confidence: high
Where: `luna/web/src/components/files/forms/inputs/PaymentInput.jsx:50`, `:57`, `:126`
(commit `49f5ed4f9`); `luna/crates/lunad/src/api/forms.rs:4505`-`4512` and `:4529`-`:4536`
(commit `fa82a5ded`); test double `luna/web/src/components/files/forms/FormResponder.test.jsx:1086`
(commit `6a41d3be8`); dev fake `luna/web/src/dev/fake/handlers/access.js:628`-`:633`.

What: the intent route returns `{ id, paid, client_secret, amount, currency, publishable_key }`.
`PaymentInput` reads `intent.amount_label` into `serverLabel` and the JSDoc documents that field;
no handler in `forms.rs` ever writes it. `FormResponder` computes the price shown on the Pay
button itself (`paymentAmountLabel`, line 334), by evaluating the formula with the browser's
`evaluateFormula` over *all* answers. The server prices the same question with its own Rust
evaluator over answers *after* `drop_hidden_answers` (forms.rs:2680-2684, 4452-4467). The two
numbers can differ (a formula reading a logic-hidden answer, any drift between the two formula
implementations, a currency exponent difference), and when they do the respondent is told one
price and Stripe charges another with nothing in the UI to compare. The web test mocks
`amount_label: "$12.50"`, so the suite asserts a contract that production does not implement;
the dev fake is likewise self-inconsistent (it reads `body.amount`, which the client never
sends, and omits `id`/`paid`).

Why it matters: the plan's rule is "the amount is always computed on the server"
(`plan.md:83`), but the only number a respondent sees before opening Stripe is the client's
estimate, and the server's number is never displayed. The hidden-answer case is concrete: a
formula reading a question that logic hides gives the browser a different value from the one
the server computes, so the button says $12 but the Payment Element asks for $8. The test gap
also means a server field rename would not fail any test.

Evidence:

```js
// PaymentInput.jsx:126
if (intent?.amount_label) setServerLabel(intent.amount_label);
```
```rust
// forms.rs:4529-4536
Ok(Json(json!({
    "id": intent.id,
    "paid": false,
    "client_secret": intent.client_secret,
    "amount": amount,
    "currency": response_currency,
    "publishable_key": publishable,
})))
```

Repro / test gap: `grep -n amount_label luna/crates/lunad/src` returns nothing. Fix: either
return a formatted `amount_label` from the server (using the same `shape::currency_exponent`
table), or have the client format `amount` + `currency` and drop the expectation; then fix the
test double to the real shape and add a test that the server's price replaces the estimate.
Also fix the dev fake: it cannot run a payment at all today because it returns no `id`, so
`onIntent` never stores one and Stripe.js is handed `pi_fake_secret_x`.

---

### R-PAY-6: Changing a formula input after paying charges the respondent twice and keeps neither the first payment nor a response

Severity: P2
Confidence: high (mechanism), medium (frequency)
Where: `luna/crates/lunad/src/api/forms.rs:4473`-`:4515` (commit `6a41d3be8`), `:2699`-`:2702`
(commit `ec83e4b0e`); `luna/web/src/components/files/forms/FormResponder.jsx:665`-`:682`
(commit `6a41d3be8`), `:948`-`:953`.

What: the intent route only hands an existing intent back when amount, currency and form tag
all still match (line 4495); otherwise it creates a new one. The responder clears a "Paid" state
when the displayed label changes (`saved.amount !== label` at 674) or when the server answers
402, keeping the old `intentId` so the next `start()` asks for it again. On a price change the
server says that old intent no longer fits and creates a new PaymentIntent, which the person
pays. The first payment is already `succeeded` in Stripe, is never attached to a response, and
is not referenced by anything after the answer is overwritten; the UI meanwhile printed "you
will not be charged twice if it already went through" (line 952), which is false here. The
staleness check also has a hole: `onPaid` stores `amount: paymentLabels[question.id] || ""`
(line 1156), so when the label was empty at pay time (a formula reading an unanswered or hidden
question) the change is never detected and the old id is filled into the answer, only for the
submit to come back 402.

Why it matters: the respondent pays, changes an answer that feeds the formula (the form invites
this: the payment can sit on any page, and `payDue` only guards the last one), and pays again.
Luna's only record is the second charge; the first is invisible outside the Stripe dashboard,
with no response, no refund, and copy that says the opposite. There is no "one payment per
attempt" bookkeeping anywhere: `spent_payments` only knows payments that saved a response.

Evidence:

```rust
// forms.rs:4494-4497
if let Some(found) = found {
    let fits = found.amount == amount
        && found.currency.eq_ignore_ascii_case(&currency)
        && found.form.as_deref() == Some(tag.as_str());
```
```js
// FormResponder.jsx:673-675
const label = paymentLabels[id] || "";
if (saved.amount && label && saved.amount !== label) stale.push(id);
else if (answers[id] !== saved.intentId) fill[id] = saved.intentId;
```

Repro / test gap: formula payment `={q_n} * 1000`; answer 2, pay $20, then change to 3 (the
existing web test at 1211 stops at "Paid disappears"). Press Pay again and pay $30: Stripe shows
two succeeded intents. Fix sketch: when a payment has already succeeded but no longer fits,
keep the answer and tell the respondent their earlier payment needs the owner (or make the
response save with the old intent at the old amount); at minimum, make the 402 copy conditional
when a second intent is created, and store the amount as minor units rather than a locale label.
A server-side "pending payment" record keyed by the intent id would let the owner see and refund
it.

---

### R-PAY-7: A paid, unsent intent pays for the next person who uses the same browser

Severity: P2
Confidence: high (mechanism), medium (real-world frequency)
Where: `luna/crates/lunad/src/api/forms.rs:4473`-`:4515` (commit `6a41d3be8`), `:2940`-`:2946`
(commit `f33978ebf`); `luna/web/src/components/files/forms/FormResponder.jsx:636`, `:665`-`:682`.

What: the payment record in `localStorage` is the only thing tying a PaymentIntent to a person,
and it is per form token, not per respondent. Two consequences. First, if person A pays and then
closes the tab without sending, the record says `paid: true`; person B, on the same browser,
opens the form, sees "Paid", has the answer filled with A's `pi_` id by the effect at 675, and
their submit is verified as paid because `verify_new_payment` only asks Stripe whether the
intent succeeded at this price for this form — never whether it belongs to this browser or these
answers — and `find_by_payment` returns nothing because no response was ever saved. B gets a
free response at A's expense and A's charge buys nothing. Second, the intent route returns
`paid: true` and the `client_secret` for any `pi_` id the caller names that fits the tag and
price (4473-4515), so possession of an id is the whole credential. Ids are unguessable and
guests never get them back from the edit lookup (`forms.rs:3257`), which keeps this from being
a general bypass, but it means the paid intent has no owner.

Why it matters: shared devices (family tablet, classroom, library, a shop counter) are a normal
way to fill a form, and the "remember the payment" feature makes the previous person's payment
visible and spendable by the next. The plan promises "one payment, one response"
(`plan.md:84`); it delivers one payment, one response, but the two need not belong together.

Evidence:

```js
// FormResponder.jsx:671-675
const saved = payments[id];
if (!saved?.paid) continue;
// ... else if (answers[id] !== saved.intentId) fill[id] = saved.intentId;
```

Repro / test gap: two "respondents" in one browser profile; A pays and unmounts before Submit
(the existing test at 1197 covers exactly this state); B reloads and submits their own answers
with the same fixed price; expect 200 and `live_responses == 1`, paid once. No test covers a
second respondent on the same storage. Fix sketch: add a random nonce to `metadata` at create
and require the client to present it on submit (store it with `intentId`), or bind the intent
to the response once verification succeeds and refuse a submit whose answers were never seen at
intent time. Also clear the stored payment when the form is opened fresh rather than only after
a successful send, if the "next person" risk outweighs the reload convenience.

---

### R-PAY-8: Deleting and re-saving the Stripe key mints a new form tag and invalidates payments already made

Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/api/forms/stripe_key.rs:91`-`:97` (commit `6eacd7f96`);
`luna/crates/lunad/src/api/forms.rs:2699`-`:2702`.

What: the form tag that binds a PaymentIntent to this form lives inside the sealed key file
(`{form_tag}\n{key}`), and `save_key` keeps it only when `load_key` returns `Ok(Some(old))`.
`delete_payment_key` removes that file, so the next save mints a fresh UUID. Every intent made
under the old tag then fails `check_intent` with `WrongForm`, and the intent route's hand-back
check (`found.form == tag`) also fails, so a reload starts a new payment. The same minting
happens on *any* load failure, not just an absent key: `_ => uuid` swallows `Err`, so a
transient read error during a save silently changes the tag. Rotating a live key for a test key
(or the reverse) is a normal owner action during setup, and the plan's key story explicitly
covers replacement (`plan.md:76`).

Why it matters: an owner who removes the key and later saves a new one (the common path after a
mistake or a move from test mode to live) leaves anyone mid-payment charged with no way to
submit (the same money loss as R-PAY-1, different trigger), and the respondent-facing copy says
to try sending again, which cannot work. A plain replace without deletion keeps the tag, so the
window is the gap between Remove and Save; there is no warning in the builder that a payment is
in flight. No test covers "delete then re-save while a paid intent exists";
`saving_again_replaces_the_key_and_keeps_the_form_tag` only covers replacement without deletion.

Evidence:

```rust
// stripe_key.rs:92-95
let form_tag = match load_key(data_dir, files_dir) {
    Ok(Some(old)) => old.form_tag,
    _ => uuid::Uuid::new_v4().simple().to_string(),
};
```

Fix sketch: keep the tag in its own sealed file (`.stripe-form-tag`) that `delete_key` leaves
alone, or store it in the form document's settings (a form copy then shares it — worse, so
prefer the sibling file). Match on `Err` explicitly instead of `_` so a read error aborts the
save rather than rotating the tag.

---

### R-PAY-9: The seal is not bound to the form, so a key blob copied between two forms shares their payment tag

Severity: P3
Confidence: medium
Where: `luna/crates/lunad/src/secrets.rs:328`-`:347` (purpose-only AAD, commit `6eacd7f96`);
`luna/crates/lunad/src/api/forms/stripe_key.rs:106`-`:120`, `:127`-`:151`.

What: `seal` derives the key from the master key plus the constant purpose string and uses the
same string as AAD; the payload is `form_tag\nkey`. Nothing binds the blob to the folder it sits
in. Any `.luna-*-form-*/` folder on the same Luna can therefore hold a copy of another form's
`.stripe-key`, and `load_key` will open it and return the *original* form tag; from then on both
forms write the same tag into Stripe metadata and both accept a PaymentIntent made for the
other (same amount and currency), because `verify_new_payment` only compares the tag and Luna
records spent payments per form database. The plan's promise is that "one form's payment can't
complete another form's response" (`stripe_key.rs:27`-`:30`). The copy job skips the key
(`jobs.rs:1407`-`:1412`), so this needs a copy made outside the daemon (the drive is a user
disk; a shared folder or a manual restore can do it), which is why this is P3 rather than P2:
whoever can write the hidden folder on the physical disk can also rewrite the form document.

Why it matters: on a shared drive where the Luna owner is not the only person with filesystem
access, one paid intent can be replayed into two forms' responses. It also means the tag's
uniqueness rests entirely on folder naming: a failed `rename_noreplace` in `repath_form_files`
(`forms.rs:348`-`:355`) only logs a warning, leaving the old folder behind under the old name,
so a form later created with that name inherits the stale key and tag.

Evidence:

```rust
// secrets.rs:333-340
let body = cipher.encrypt(&XNonce::from(nonce), Payload {
    msg: plaintext,
    aad: purpose.as_bytes(),
})
```
```rust
// stripe_key.rs:107-108
let payload = Zeroizing::new(format!("{form_tag}\n{key}"));
let sealed = crate::secrets::seal(data_dir, PURPOSE, payload.as_bytes())
```

Repro / test gap: save a key in form A, `cp A/.luna-*-form-*/.stripe-key` into B's folder, read
B's status (saved, same mode), then pay for A and submit the same-price answers on B: accepted.
No test copies a key blob between forms; `a_moved_or_renamed_folder_keeps_its_key` asserts the
intended behavior, not the cross-form case. Fix sketch: also bind the tag to something only one
form can have (a daemon-side check that rejects a loaded tag already used by another form, or
re-seal the tag on every `repath_form_files` with the new path in the AAD), and make a failed
folder move a hard error rather than a warning.

---

### R-PAY-10: The secret key's mode is never compared with the publishable key's mode

Severity: P3
Confidence: high (missing check), medium (exact browser symptom)
Where: `luna/crates/lunad/src/api/forms.rs:4457`-`:4467` (commit `fa82a5ded`);
`luna/crates/lunad/src/api/forms/stripe_key.rs:43`-`:67` (commit `c0d318894`);
`luna/web/src/components/files/forms/options/PaymentOptions.jsx:212`-`:245`.

What: `key_mode` classifies the sealed secret key as test or live, and the builder's key card
shows that mode, but nothing compares it with the `pk_test_`/`pk_live_` key in the question's
`config.publishableKey`. The intent route validates only that the publishable key is shaped like
a `pk_` key (4457-4464) and then hands both to the browser, which calls `Stripe(pk)` and builds
the element around a `client_secret` minted with the secret key. A test secret with a live
publishable key (or the reverse) produces a Stripe.js error at element creation, which
`PaymentInput` reports as "Luna could not load the payment form. Check your connection and try
again." (line 144) — a network message for an account/mode mismatch. The owner has no place in
the builder that shows the two modes side by side, so the mistake is easy and undiagnosable.

Why it matters: this is the most likely setup mistake after pasting a key at all, and the copy
sends people to check their connection. It also contradicts the plan's intent that the row
tells the owner which mode is in use (`plan.md:76`).

Evidence: `publishable_key_ok` accepts both modes regardless of `key_mode(stored.key)`, and
`payment_intent_inner` never reads `stored.key`'s mode except to reject `Invalid` (4453-4455).

Repro / test gap: save `rk_test_...`, set `publishableKey` to a live `pk_live_...`, open the
respond link, click Pay: the element fails with a load error, not a mode message. No test
covers a mode mismatch. Fix sketch: compare the two prefixes in `payment_intent_inner` and
return one plain sentence ("The Stripe key and the publishable key are for different modes. Save
a live pair in Settings, or a test pair."), and show the saved key's mode next to the
publishable-key field in `PaymentOptions`.

---

### R-PAY-11: A form can be published with a payment field that cannot take money, and the error names the wrong missing key

Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:4457`-`:4464`, `:4319`-`:4324` (commit
`fa82a5ded`); `luna/web/src/components/files/forms/options/PaymentOptions.jsx:118`-`:119`,
`:243`; `luna/web/src/components/files/forms/FormBuilder.jsx:1265`-`:1274`.

What: an intent needs both a saved restricted key and a valid publishable key in the question.
When the publishable key is missing the route uses `no_payment_key()` — "This form needs a
Stripe key before it can take payments." — although the key *is* saved. The builder only warns
about the saved half (`!keySaved` at PaymentOptions:119), shows an inline error for a malformed
publishable key, and blocks nothing: a payment question can be published with an empty
publishable field or no saved key, and the first respondent discovers it. The new-question
default is `{ amountMode: "fixed", amountMinor: 1000, currency: "usd" }` with no publishable
key (`questionTypes.js:542`-`:543`), so this is the out-of-the-box state for every form where
the owner adds the field before doing the Stripe setup.

Why it matters: the owner gets a wrong instruction at exactly the moment they are setting up
payments, and respondents get a dead Pay button with a message about a key the owner already
entered. The plan asks for a "saved or not, and test or live" row (`plan.md:76`) but not for
readiness of the pair.

Evidence:

```rust
// forms.rs:4462-4463
.filter(|k| stripe_key::publishable_key_ok(k))
.ok_or_else(no_payment_key)?
```

Fix sketch: split the two failures ("Luna needs its Stripe key saved for this form" vs "Add the
publishable key to the payment question"), and have `PaymentOptions` show the same
setup-incomplete warning for a missing/malformed publishable key that it shows for a missing key.

---

## Checked, no issue

**Key storage and sealing.** The key is never written to the `.lunaform` file
(`http_tests.rs:971`-`:973`), never returned by any route (`payment_key_status` returns only
`saved`/`mode`, `forms.rs:4066`-`:4078`), and never appears in an error, a log line, or a
`Debug` string (`Intent` redacts `client_secret`, `stripe.rs:68`-`:80`; the save error logs only
`{e}` and the store's messages are fixed sentences). `seal` uses XChaCha20-Poly1305 with a
fresh 24-byte nonce, a version byte, and the purpose string as AAD over a key derived from the
0600 `master_key` (`secrets.rs:302`-`:372`). Writes go through `write_private_file`, which
creates a 0600 temp file with `create_new` and renames it over the target
(`secrets.rs:78`-`:113`); `save_key` replaces a directory or a symlink at the name instead of
writing through it, and `load_key` uses `symlink_metadata` and refuses anything that is not a
regular file (`stripe_key.rs:113`-`:135`). The stored blob is 0600 and stays 0600 on replace
(`stripe_key.rs:273`-`:283`). A blob from another Luna opens to `None` and the form reports
"not saved" (`stripe_key.rs:299`-`:305`), which matches the plan. The copy job skips the key
(`jobs.rs:1407`-`:1412`, test `jobs/tests.rs:865`) and permanent deletion removes the folder
(`http_tests.rs:2962`). The folder name is inside the `.luna-<uuid>` namespace
(`forms.rs:307`-`:326`, `marker::is_namespace_name`), so the file is not listed, served, or
zipped by the file UI.

**Access control.** Both key routes require Write even to read: `member_managed_form` checks
`CAP_EDIT` (`forms.rs:1031`-`:1045`) and `guest_managed_form` checks `CAP_EDIT` on the link
(`:1049`-`:1064`); the test covers a Read member being refused GET/PUT/DELETE
(`http_tests.rs:898`-`:912`). Respond routes need `CAP_RESPOND` on a path subject
(`resolve_respond_link:253`-`:268`), so a read-only share cannot start a payment or save a
response. Guest lookups strip payment ids from returned answers (`:3256`-`:3260`). The public
document is rebuilt from a whitelist and `strip_unsafe_publishable_keys` removes anything that
is not a `pk_` key, so a pasted `sk_`/`rk_` value never reaches a browser
(`forms.rs:786`-`:839`, test `http_tests.rs:3716`).

**Amounts.** The client never sends the amount: `PaymentIntentBody` carries only `answers` and
`intent_id`, `payment_amount` reads a fixed `config.amountMinor` or evaluates the formula in
Rust (`forms.rs:4239`-`:4288`), and a test asserts that client-sent amount fields are ignored
(`payment_amount_tests`, `:4776`). Formula results are finite-checked, rounded to the currency's
minor unit, bounded 1..=99,999,999, and the exponent table is mirrored with a test on both
sides (`shape.rs:39`-`:60`, `shape.rs:654`); a JPY formula is unscaled and a USD one is
multiplied by 100 (`:4821`, `:4812`). Stripe's minimum is enforced in `check_amount`
(`stripe.rs:216`-`:223`). A fixed price below Stripe's minimum is at least warned about in the
builder (`PaymentOptions.jsx:109`-`:114`).

**Verification.** `check_intent` checks status first, then amount, then currency, then the
form tag, and every other status is `NotPaid` (`stripe.rs:195`-`:214`; tests at `:320`-`:412`).
Luna fetches the intent with the form's own key and checks the returned id equals the one asked
for (`stripe.rs:172`-`:190`), and a bad id is refused before any network call (`:466`). All
failure reasons collapse into one 402 with the detail only logged (`forms.rs:2640`-`:2704`). A
Stripe outage is `Unreachable` and does not start a new intent on reload (`http_tests.rs:3775`).

**One payment, one response, and replay.** Uniqueness is transactional: `spent_payments` has a
primary key on `payment_id`, `responses` has a partial unique index, and `insert_paid` reads and
inserts in one transaction, mapping a lost race to `AlreadySaved`
(`store.rs:817`-`:856`, `:1246`-`:1254`). A deleted response keeps its payment spent
(`store.rs:886`-`:895`, test `:1865`), and an uploaded answers database with a made-up payment
id is refused while its real spent payments are preserved (`store.rs:339`-`:377`, tests
`:1934`-`:2002`). The pre-lock replay only succeeds for identical answers (auto-id/uuid
excluded) and never returns a new edit token; different answers get 409 without the saved id
(`forms.rs:2711`-`:2739`, tests `http_tests.rs:3556`-`:3607`). The write under the form lock
re-checks the payment and the cap, and a verified payment is exempt from the cap
(`:2991`-`:3003`).

**HTTPS.** The intent route refuses a plain-HTTP request unless the Host is localhost
(`forms.rs:4302`-`:4317`, `:4393`-`:4398`, tests `:3059`-`:3105`); `X-Forwarded-Proto` is only
honoured because the auth guard strips it from non-loopback peers (`auth.rs:647`-`:668`). The
browser mirrors the rule with `isSecureContext` (`PaymentInput.jsx:33`-`:37`).

**Web basics.** `busyRef` is set synchronously so a double click cannot start two payments
(`PaymentInput.jsx:76`, `:102`, `:161`); the intent id is stored the moment it exists (`:117`);
a server-reported `paid` intent auto-completes (`:118`-`:124`); the 402 path keeps the intent id
and clears only the paid flag (`FormResponder.jsx:948`-`:953`, `:651`-`:664`); the payment
answer is excluded from the browser draft (`:691`-`:694`); an edit never pays again and the
server restores the saved payment (`FormResponder.jsx:1142`, `forms.rs:2934`-`:2936`, `:3025`);
the CSP grants Stripe script/frame/connect sources to `/s/` pages only (`staticweb.rs:13`-`:33`).

**Test coverage that is real.** The Rust stand-in server drives the whole paid submit path and
asserts: a successful save with `payment_id`; status/amount/form mismatches saving nothing; an
outage saving nothing; identical retry returning the same id and no edit token; a retry after
the form filled; 409 for different answers; the cap exemption; hand-back of a paid and of an
open intent; a hidden payment; no key; a non-publishable key withheld from respondents;
plain-HTTP refusal; and a link in place of the key file (`http_tests.rs:3490`-`:3905`). The key
store has tests for 0600, replacement keeping the tag, a moved folder, another Luna, symlinks,
and key-free errors (`stripe_key.rs:179`-`:359`). The web has tests for pay-then-send, the Submit
gate, the amount label, draft exclusion, the 402 retry, reload memory, price-change clearing,
and edit mode (`FormResponder.test.jsx:1113`-`:1263`).

## Test gaps worth closing

1. No test of the create request itself. `stripe_stand_in` ignores the request, so the amount,
   `metadata[form]`, and `Idempotency-Key` are unasserted (R-PAY-2). A stand-in that records
   the form body and headers would catch a wiring change immediately.
2. No concurrency test: two `submit` calls with one `payment_id` run in parallel. The store test
   is sequential (`store.rs:1758`), the HTTP tests never overlap, and the form write lock plus
   `InsertPaid` is exactly the part that deserves a race test.
3. No test for a paid submit after the form closed, was deleted, lost the payment question, or
   changed price (R-PAY-1, R-PAY-6, R-PAY-8).
4. No test at all for `GET/PUT/DELETE /s/{token}/payment-key`: the guest Write path, the
   respond-only link being refused, and path containment under a folder link are unverified.
5. No test of an optional (`required: false`) payment against lunad, and the web test asserts
   the opposite of the server (R-PAY-3).
6. No contract case for `/s/{token}/payment-intent` or the guest key route
   (`dev/contract/cases.js` has only the member key status, line 160), and the dev fake returns
   a shape the real route never produces (R-PAY-5), so neither harness can catch drift.

## Not verified, flagged for the running-app check

- Stripe.js under the `CSP_RESPOND` policy (`staticweb.rs:19`): `script-src` and `frame-src`
  name only the exact `https://js.stripe.com`; Stripe's documented policy also lists
  `https://*.js.stripe.com`, and older fingerprinting/3DS flows use `https://m.stripe.network`.
  If a frame or script is blocked, the failure will look like `LOAD_ERROR` with no server-side
  trace. Low confidence, but the plan already says the field was never tried in a browser
  (`plan.md:92`), so this is the first thing to watch when it is.
- `automatic_payment_methods[enabled]=true` with no `payment_method_types` and no API version
  pin (`stripe.rs:161`-`:166`): the Element's contents and the response fields follow the
  account's dashboard settings and Stripe's default API version. `parse_intent` only needs
  stable fields, so this is a configuration risk rather than a defect.
- The redirect-method behaviour in R-PAY-4 depends on Stripe.js's exact error, which I could
  not observe without a browser and a test account.

## Smaller items (P3 or below, not ranked)

- `FormBuilder.jsx:123`-`:140` still says payment is kept out of `ADDABLE_GROUPS`, but
  `questionTypes.js:462` includes it; `menuOptionsFor(true)` therefore appends a second
  "Payment" group and the type dropdown of an existing payment question lists Payment twice
  (once under Other, once under a trailing "Payment" heading at `FormBuilder.jsx:1766`).
- `stripe.rs:8`-`:9` still carries "Nothing calls this module yet" and `#![allow(dead_code)]`,
  which silences dead-code warnings for the whole payment module.
- `http_tests.rs:970` says the key is "only in the secret store"; it now lives in the form's
  files folder (the assertion itself is still correct).
- `payment_intent_inner` checks the response cap (4415-4425) before the `intent_id` hand-back
  (4473), so a paid intent cannot be re-opened after the form fills even though the submit
  would accept it. Only matters when the client lost its answer state.
- `delete_payment_key` removes a file but not a directory sitting at `.stripe-key`, so a
  corrupted folder there makes Remove fail with "Luna couldn't remove the Stripe key" forever,
  while Save handles the same shape (`stripe_key.rs:113`-`:117` vs `:155`-`:164`).
- `PaymentOptions` patches the formula on every keystroke, so a live form's price can be
  transiently uncomputable while the owner types; the responder then shows a bare "Pay".
- The `amount` returned to the browser is never used to show the charge before Stripe opens;
  the element is the only place the true amount appears (part of R-PAY-5).
- The payment answer is exported and shown in Responses as the raw `pi_` id
  (`questionTypes.js:690`); that is consistent with "answers follow Read", but the id is also
  the credential the intent route accepts (R-PAY-7), so showing it to every Read member widens
  that surface slightly.

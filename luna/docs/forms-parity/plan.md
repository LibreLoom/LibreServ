# Forms parity plan

Goal: functional parity with OpnForm (source read at github.com/JhumanJ/OpnForm: `client/data/blocks_types.json`,
`client/data/open_filters.json`, `client/lib/forms/FormLogic*.js`, `fields/components/FieldOptions.vue`) plus
Google-Forms-style sections and a ranking question. Theming, Typeform-style presentation,
third-party integrations (Slack, Zapier, Sheets, and so on), captcha, PDF download, and server-side partial
submissions are out of scope. Rule: low value and easy is fine, high value and hard is fine, low value and hard is not.

## Where the code is

- Document model and registry: `web/src/lib/formDocument.js`, `web/src/components/files/forms/questionTypes.js`
- Co-editing adapter (every new field needs a Y.Map mapping): `web/src/lib/formYDoc.js`
- Builder / responder / responses: `web/src/components/files/forms/{FormBuilder,FormResponder,FormResponses}.jsx`
- Server validation and skip logic (mirrors the JS): `crates/lunad/src/api/forms.rs` (`validate_answers`,
  `question_skipped`, `public_form_document`), `forms/store.rs`, `forms/limits.rs`

The JS and Rust logic must stay in step. Early development, no existing forms worth keeping, so the
`.lunaform` envelope may change shape (still bump `FORM_DOC_VERSION` if the shape changes).

## Phase 1: logic, sections, layout

1. **Condition engine.** Replace the single `logic: { questionId, equals }` with
   `logic: { conditions: Group, actions: string[] }`. A group is AND or OR over conditions and nested groups.
   A condition is `{ questionId, op, value }`. Comparators per question type, taken from OpnForm's
   `open_filters.json`: equals, does not equal, contains, does not contain, starts/ends with, is empty,
   is not empty, length comparisons, greater/less than, is checked, date before/after/within N days.
   Value may be a fixed value or another question's answer. Skip `exists_in_submissions` and regex at first.
2. **Actions:** show, hide, require, make optional, enable, disable. Any question or section can carry logic;
   triggers may be any earlier input question.
3. **Sections (Google Forms model).** A `section` block starts a new page: title, description, Next/Back,
   progress. Each section has "after this section" navigation: continue, go to section X, or submit. A choice
   or dropdown question may route to a section by answer. Skipped sections are never shown.
4. **Layout blocks:** text, heading, divider, image, video. Block width (full or half) so fields can sit side by side.
5. Mirror all of it in `forms.rs` (hidden means not required, shape still checked), `formYDoc.js`, and the tests.

## Phase 2: question types and field options

New types: phone, URL, rating, scale, slider, matrix, signature, single checkbox (agree), toggle, ranking,
time, date range, multi-file upload, rich text (display only), barcode/QR scan, password input, auto-increment
id and UUID fields.

Field options: placeholder, help text position, hide label, prefilled value, max character limit with counter,
multi-line, input mask, allowed file types and max size, date options (include time, no past, no future, prefill
today), shuffle options. Each type gets a summary renderer in `FormResponses.jsx` (distribution, numeric stats,
rating, matrix grid, ranking average position) and a CSV format.

## Phase 3: form behavior (the easy ones)

Submit button text, success text (exists), redirect URL after send, re-fillable form and its button text,
prefill from URL parameters, auto-delete old responses after a set time, custom closed and "full" messages,
and auto-save of an unfinished response in the respondent's browser (localStorage only, nothing sent to lunad).

## Phase 3b: formulas

Computed variables: a small expression language over answers, evaluated in the browser, usable in conditions,
text blocks and defaults. lunad re-evaluates only where the result matters (payment amount).

## Phase 4: responses

Search and filters, bulk delete, per-response detail view, XLSX export.

## Open points

- Whether "goes to section" routing lives on the question (Google) or on the section (OpnForm has no equivalent).
- Whether to keep responses from deleted or hidden questions' columns exactly as today (answers key on question id).
- Auto-delete needs a lunad job; confirm it fits the existing form limits and sweep code before committing to it.

## Phase 5: payment field (last, optional)

A required payment field guarantees every saved response was paid. Stripe only.

- **Key:** the owner pastes a restricted Stripe key in the form's settings. lunad seals it with this Luna's master
  key (`secrets::seal`, XChaCha20-Poly1305, master key in a 0600 file) and saves the sealed bytes as `.stripe-key` in
  the form's files folder, so it moves, renames and restores with the form. Only this Luna can open it; a folder taken
  to another Luna asks for the key again. A copy made by the copy job skips it. Never in the `.lunaform` file, never
  sent to a browser. Only people with Write access can set or replace it; the row shows saved or not, and test or live.
- **Setup help:** a link button to Stripe's restricted-keys docs, then a second "Ask ChatGPT" link button, the same
  pattern as the email backup wizard. The prompt is fixed text with no user or form data and opens only on click.
  The link is `https://chatgpt.com/?prompt=...`. No walkthrough from us.
- **HTTPS only:** the field refuses to load over plain http with one plain sentence; the builder warns about it.
- **Flow:** lunad creates the PaymentIntent, the respondent pays in Stripe's embedded widget, and lunad fetches the
  PaymentIntent at submit time and checks status, amount, currency and form. No webhooks.
- **Amount:** fixed or a formula, always computed on the server.
- **One payment, one response:** the PaymentIntent id is stored on the response under a uniqueness rule. If the save
  fails after paying, retrying with the same payment saves the response without charging again.
- **Refunds and disputes:** left to Stripe's dashboard.

## Known gaps after the first implementation pass

- **Stripe key storage (resolved).** The key used to live in a separate secrets folder named by a key id kept in the form's files folder, so a copied folder shared the id and deleting the copy deleted the original's key. It is now sealed and saved inside the form's own files folder, so there is nothing to share, orphan or clean up.
- **Paid submits and the response cap.** A payment that already succeeded is always saved, even if the form filled up while the person was paying.
- **Not yet checked in a running app:** section routing and the payment field.
- **Tests.** The full web suite and `cargo test -p lunad` passed at `df8717d4`. The desktop, Android and browser E2E suites have not been run for this work.

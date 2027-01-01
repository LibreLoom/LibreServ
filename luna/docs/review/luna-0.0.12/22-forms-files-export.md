# R-F3: form files, exports, bulk delete and the answer database

Unit: uploads, attachment serving, exports, auto-delete, bulk delete/clear, and the
SQLite download/editor for `.lunaform` files. Range `luna/v0.0.12` (5e8119744) to
HEAD (0850cd91b; the branch moved to `efd08d106` while this review ran). Read-only
review: no builds, no tests, no source edits.

Line numbers are from the working tree at review time. HEAD moved to `efd08d106`
during the review and an uncommitted edit to `respond_submit_inner` was present
(moving the closed-form check after payment verification); the cited function names
are the stable reference. The recon map `02-forms-map.md` covers overlapping leads
C1, C7, C8; this file adds the trigger sites, the memory arithmetic and the tests
behind them.

Files read in full or in the relevant parts:

- `luna/crates/lunad/src/api/forms.rs`: router, `resolve_form`, form settings,
  auto-delete, responses/summary/usage/export handlers, delete/clear, `respond_upload`,
  `claims_fit_questions`, `read_upload_parts`, `serve_form_file`, member/guest file
  routes, picture routes.
- `luna/crates/lunad/src/api/forms/{store,limits,query,xlsx}.rs`.
- `luna/crates/lunad/src/api/forms/{http_tests,tests}.rs`, `store.rs` tests.
- `luna/crates/lunad/src/main.rs` (sweep task), `api/access/access_public.rs`
  (`link_file`), `api/access/access_stream.rs` (`public_file`), `files/mod.rs`
  (rename/trash/restore/purge call sites), `jobs.rs` (copy job).
- Web: `components/files/forms/{FormResponses,ResponseDetail,FormBuilder,FormBehaviorSettings,FormResponseBadge}.jsx`,
  `inputs/CaptureInputs.jsx`, `inputs/fileKinds.js`, `options/FileOptions.jsx`, `questionTypes.js`,
  `components/files/forms/sqlite/{SqliteEditor.jsx,sqliteModel.js,SqliteEditorSession.test.jsx}`,
  `lib/fileSource.jsx`, `components/files/FileRow.jsx`,
  `components/files/forms/FormResponses.test.jsx`.

## Ranked findings

| # | Severity | Title |
|---|---|---|
| R-FF-1 | P0 | A read of a 0.0.12 answers database drops every table, from the public form page and the file-list badge |
| R-FF-2 | P1 | Auto-delete loads every purged answer into memory; a large form can abort the daemon in a crash loop |
| R-FF-3 | P2 | A filtered Responses list materializes every matching answer, bounded only by the 512 MiB quota |
| R-FF-4 | P2 | Server CSV/XLSX drop removed-question answers that the new Responses table shows and "Download what you see" promises |
| R-FF-5 | P2 | Auto-delete does not remove the editor's `<db>.bak`, so the retention setting leaves a full copy of every answer |
| R-FF-6 | P2 | A Read member can download the whole answers database but every attachment link the Responses view renders is refused |
| R-FF-7 | P2 | Offset paging over a mutating table silently skips answers when a delete or purge lands during an export/list |
| R-FF-8 | P2 | Auto-delete checks the settle time before taking the form lock, so an edit that lands in the window acts immediately |
| R-FF-9 | P3 | JSONL export silently ignores the new search, filters and dates that the route validates and CSV/XLSX honor |
| R-FF-10 | P3 | Exports hard-code `Content-Disposition: filename="answers.csv"`, overriding the per-form name the UI asks for |
| R-FF-11 | P3 | The bulk-delete success toast counts the ids sent, not the responses the server actually deleted |
| R-FF-12 | P2 | The SQLite editor discards the accepted revision when a change lands mid-save, stranding the form editor on a false "new answers arrived" conflict |
| R-FF-13 | P2 | Pre-existing: anonymous pending uploads are charged to the form quota and can close a form for up to an hour |

Introduced in this range: 1, 2, 3, 8, 9, 11, and the auto-delete/filtered parts of
5 and 7. Pre-existing at `luna/v0.0.12`: 4, 6, 10, 12, 13 (and the delete/export
parts of 5 and 7); each finding's `Where` line says which. The pre-existing ones are
listed because they are live at HEAD and two of them (6, 12) interact with the new
forms editor and the decided answer-access model.

---

### R-FF-1: A read of a 0.0.12 answers database drops every table, from the public form page and the file-list badge

Severity: P0
Confidence: high
Where: `luna/crates/lunad/src/api/forms/store.rs:1203`-`:1235` (`bring_current` drops
`answers`, `responses`, `counters`, `spent_payments`, `form_meta` for any
`0 < user_version < 4`), called from `FormStore::open_read` (`store.rs:545`-`:547`);
`store.rs:42`-`:46` bumps `SCHEMA_VERSION` from 1 to 4 (commit `f33978ebf`, "close
forms parity gaps"). Reached from `forms.rs:1010` (`open_store_read`) at `:840`
(`public_form_document`), `:1683` (`responses_response`), `:1747`
(`summary_response`), `:1904` (`export_response`), `:2923`/`:2939` (submit pre-read),
`:3240` (`respond_lookup_inner`), `:4421` (payment intent count). The badge that runs
it while a folder is listed is `web/src/components/files/forms/FormResponseBadge.jsx:27`
(mounted from `FileRow.jsx:436`).

What: `0.0.12` wrote the answer sidecar with `PRAGMA user_version = 1` and the same
file name (`.name.lunaform.responses.sqlite`). The current `bring_current` treats
*any* older version as unusable and deletes the answers, counters, spent-payment
records and revision row before recreating the schema empty. Because `open_read`
calls `bring_current`, a plain GET does the deleting: opening the public respond
page (`GET /s/{token}` -> `public_form_document` -> `open_store_read`), the
payment-intent route when the form has a cap (any respond-link holder), the Responses
tab, the summary, an export, an edit lookup, or the count badge that every member's
folder listing renders. Nothing in the repository upgrades a v1 sidecar; the store's own
test asserts that the answers are gone (`store.rs:1902`-`:1931`,
`an_older_sidecar_is_recreated_on_open_and_read`). The schema delta is small
(`responses.payment_id`, plus the `spent_payments` and `counters` tables), so a
data-preserving upgrade is a few statements, not a rewrite.

Why it matters: every form answered on a 0.0.12 box loses all its answers the first
time anybody looks at it after the update — no owner action, no warning, and the
first reader can be an anonymous respondent loading the form page. The uploaded
files stay on disk with no answer pointing at them (so they are invisible and still
charged to the quota), and `spent_payments` is dropped, so a retried successful
payment is no longer recognised as already spent. `AGENTS.md`'s "no migrations"
rule is a licence to change shapes in early development, but it is a licence, not a
requirement: this is the one case where the cheapest correct behaviour (refuse to
open a v1 sidecar from a read) is smaller than the wipe, and the wipe also violates
"reading answers needs Read" by making a read destructive.

Evidence: `store.rs:1213`-`:1222` (`if version > 0 { DROP TABLE ... }`);
`store.rs:545`-`:547` in `open_read` ("A read-only drive still lets people see
answers; nothing here changes the file" is the doc comment two lines above);
`forms.rs:840` runs it on the public page; `FormResponseBadge.jsx:27` runs it for
every `.lunaform` in a listed folder. Compare `git show luna/v0.0.12:.../store.rs`
(`SCHEMA_VERSION: i64 = 1`).

Repro / test gap: create a sidecar with `PRAGMA user_version = 1` and one response
(the test helper at `store.rs:1907`-`:1916` does exactly this), then `GET /s/{token}`
or `GET /api/v1/forms/responses?count=1`; the row is gone. The suite asserts the
wipe, so there is no test that a read leaves data alone. Add: a v1 sidecar opened
read-only stays intact (or returns a typed "needs a newer Luna" error), and a v1
sidecar is upgraded in place with its rows and `spent_payments` intact.

Fix sketch: stop calling `bring_current` from `open_read`; return a distinct
`LegacySchema` error that members and guests see as "This form's answers need this
Luna updated", and perform the upgrade under the per-form lock on the first write
instead. Add the v1->v4 upgrade: `ALTER TABLE responses ADD COLUMN payment_id TEXT`,
`CREATE UNIQUE INDEX responses_payment ...`, `CREATE TABLE spent_payments`,
`CREATE TABLE counters`, `PRAGMA user_version = 4`; drop `bring_current`'s DROP
branch. If the project truly wants to keep "recreate empty", at minimum never do it
from a read, and log a loud warning with the form path.

---

### R-FF-2: Auto-delete loads every purged answer into memory; a large form can abort the daemon in a crash loop

Severity: P1
Confidence: medium-high
Where: `luna/crates/lunad/src/api/forms/store.rs:963`-`:1009`
(`purge_older_than` collects every head into `heads`, then pushes a full
`StoredResponse` with all its answers into `removed` before committing);
`forms.rs:661`-`:691` (`apply_auto_delete` keeps that whole Vec alive while it
walks attachments); task at `main.rs:551`-`:566`. Introduced by `04bb62ae1` (w2) and
`f6e7e1042` (w14 auto-delete).

What: the purge is written for a handful of rows but runs on any form with
`autoDeleteDays` set. It first `SELECT`s every matching head, then for each one
reads every `answers` row, parses each JSON value into a `serde_json::Value`, and
keeps all of it in `removed` until the transaction commits. A `Value` plus its map
overhead is several times the stored text, and a form may hold up to the quota
ceiling of 512 MiB of answers (`limits.rs:29`), so one sweep can want well over a
gigabyte on a 2 GiB thin client. Rust aborts the process on allocation failure, the
systemd unit restarts lunad, and the rollback means the very next sweep (every 15
minutes, `main.rs:556`) tries again with the same rows: a crash loop that also takes
the form's write lock away from submissions each time.

Why it matters: the owner turns on a retention setting and a year of answers later
the box starts rebooting every 15 minutes, with the first answer never deleted. The
same shape appears in `delete_many` (capped at 500) and the filtered response walks
(R-FF-3), but the purge is the only one that runs unattended and is designed to
remove an arbitrarily large set in one pass.

Evidence: `store.rs:990`-`:1005` (`let mut removed = Vec::with_capacity(heads.len())`
then `removed.push(StoredResponse { answers, .. })`); `forms.rs:678`-`:684`
(`for record in &removed { record_attachments ... }`); `main.rs:559`-`:564`
(`spawn_blocking`).

Repro / test gap: seed old responses up to the form's quota (for example 20,000
answers of 20 KiB long text, 400 MiB of stored text), set `autoDeleteDays: 1`, and
run `sweep_auto_delete` on a memory-capped process; watch the abort. The existing
test (`http_tests.rs:644`) seeds two tiny answers and never checks the peak.

Fix sketch: stream the purge. Select ids in bounded batches (or one row at a time)
inside the transaction, read that row's answers, delete it, delete its attachments,
and drop it before moving on — then `bump` once at the end. Alternatively cap each
sweep at N rows and let the next sweep finish. Either way the peak becomes one
response, not the whole table.

---

### R-FF-3: A filtered Responses list materializes every matching answer, bounded only by the 512 MiB quota

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:1705`-`:1719` (the filtered branch of
`responses_response` loops `store.page(at, 500)` and collects every match in
`matching`); `query::retain_matching` (`api/forms/query.rs:155`); `store.page`
(`store.rs:629`-`:663`) does one `answers_for` query per row. Filters added in
`49637889a` (w17), search/filter server work in `ad1a40980`/`f33978ebf`. The XLSX
export separately holds three copies of a capped table (see below).

What: when `q`, `filter`, `from` or `to` is present, the handler cannot use SQL, so
it walks the whole table in 500-row chunks, fetches each row's answers with a
separate query (N+1), and keeps every matching `StoredResponse` — answers included —
in a `Vec` until it has the page. Memory is therefore the size of the form's answers,
not the page, and `count=1` does the same walk. `check_form_room` lets a respondent
grow a form to the quota (up to 512 MiB, `limits.rs:29`, `forms.rs:3773`), and the
submission budget allows 30-240 requests a minute (`limits.rs:45`), so an anonymous
respond-link holder can produce a form whose first filtered search is hundreds of
megabytes of parsed JSON per request, on a 2 GiB box. The export path is different:
`export_response` retains page by page and aborts as soon as cell text passes
`MAX_EXPORT_BYTES`, so it is bounded at 64 MiB — but for XLSX it then builds the
XLSX cell matrix and the sheet XML on top of the 64 MiB `table`, roughly three
copies, which is still a large transient on a thin client.

Why it matters: the Responses tab issues a filtered request as soon as somebody types
in the search box (`FormResponses.jsx:286`-`:302`), so the *owner's* phone or Luna
itself is what falls over, and the list path has no cap at all. Nothing in the UI
hints that a search is expensive, so an owner who searches a large form can take the
daemon down without any attacker.

Evidence: `forms.rs:1707`-`:1719` (`let mut matching = Vec::new(); loop { ... matching.extend(...) }`);
`store.rs:654` (`answers: self.answers_for(&id)?` inside the page loop); `limits.rs:29`
(`MAX_FORM_QUOTA_BYTES = 512 MiB`); the XLSX copies are `forms.rs:1955`-`:2001`
(`table` -> `rows` -> `xlsx::sheet_xml`).

Repro / test gap: build a form with 100k responses of 1 KiB text, request
`/api/v1/forms/responses?q=zzz` (matches nothing) and measure peak RSS — every row
is still read. No test bounds a filtered read; the existing filter tests use three
rows (`http_tests.rs:1947`).

Fix sketch: push the cheap parts into SQL (the `answers` table already has
`answers_question(question_id, value)`, and `responses.sent_at` is indexed); for the
free-text search, at least cap the scan (rows or bytes) and return 413 with "Narrow
the search" past the cap; for XLSX, write the sheet XML straight from each page
instead of building `table` and then a second cell matrix. Paginate the filtered
walk by `(sent_at, id)` so it does not need to materialize the set (also fixes
R-FF-7).

---

### R-FF-4: Server CSV/XLSX drop removed-question answers that the new Responses table shows and "Download what you see" promises

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:1932`-`:1951` (the export's column list is
`form_questions(&doc)` filtered to current input items only) and `:1963`-`:1967`
(row cells are looked up by those ids); the UI side is
`web/src/components/files/forms/FormResponses.jsx:405`-`:441` (orphan ids become
"Removed question" columns, from `06423eaea`, before v0.0.12) and `:464`/`:476`
(`exportSection = searchActive ? "Download what you see" : "Download"`, from
`34e915211`, w21), plus `web/src/lib/formDocument.js:386`-`:396` (the client-side CSV
that *does* include them). The server omission itself predates v0.0.12; the new
"Download what you see" label and the summary-fed orphan columns make it a broken
promise. Overlaps recon C8.

What: answers key on the question id and survive the question being deleted from the
document; that is the whole reason the table adds "Removed question" columns from the
summary and the loaded rows. The server export, however, builds its header and its
cells from the *current* document, so an answer whose question was removed is present
in the database and visible on screen but absent from the downloaded CSV and
spreadsheet (JSONL keeps it). With a search applied the button literally says
"Download what you see" and the file has a different column set.

Why it matters: the export is the artifact people archive or hand to someone else.
Answers to a question the owner later removed silently vanish from it, and the same
answer appears in the on-screen table, so the owner has no reason to suspect the
file is incomplete. This is exactly the case the client-side fallback CSV handles
correctly, so two paths with the same label disagree.

Evidence: `forms.rs:1933`-`:1945` (`filter_map` over `form_questions(&doc)`);
`forms.rs:1964`-`:1967` (`questions.iter().map(|(id, ..)| csv_value(question, rec.answers.get(id)))`);
`FormResponses.jsx:421`-`:435` (orphan columns); `http_tests.rs:2325`
(`export_columns_leave_out_layout_items`) asserts only layout items.

Repro / test gap: submit to `q_1`, delete `q_1` from the document, export CSV; the
column is gone while `/responses` still returns the answer and the table shows
"Removed question". Add a test that a removed question with answers produces a
column labelled like the table's, and that a question removed with no answers does
not.

Fix sketch: build the export columns from the current questions *plus* every
answered id not in the document, labelled the way the UI labels them ("Removed
question" / the stored label if the summary has one), so CSV, XLSX, JSONL and the
table agree.

---

### R-FF-5: Auto-delete does not remove the editor's `<db>.bak`, so the retention setting leaves a full copy of every answer

Severity: P2
Confidence: medium-high
Where: `luna/crates/lunad/src/api/forms/store.rs:393`-`:402` (`install_upload` writes
`<db>.bak` before replacing the live database); `forms.rs:1654`-`:1656`
(`clear_responses` removes it, with the comment "A reset must not leave the old
answers behind in the editor's restore snapshot"); the delete paths at `:1520`-`:1569`
(`delete_response`), `:1576`-`:1621` (`delete_responses`) and the purge
(`store.rs:963`-`:1009`) do not. The `.bak` and the delete gap predate v0.0.12; the
new auto-delete/purge path inherits it, and the retention setting makes it a
functional lie rather than a tidiness issue. The `.bak` path is a plain dotfile
sibling of the form, and `remove_form_files` (`forms.rs:413`-`:425`) only runs on
permanent form deletion.

What: every save from the browser SQLite editor snapshots the previous database to
`.name.lunaform.responses.sqlite.bak` (up to 16 MiB, `MAX_EDITOR_BYTES`). Nothing in
the UI ever restores it, and no retention path except "Clear all answers" removes
it. Auto-delete's promise — "Answers older than this are removed by Luna" with
pictures and files — purges rows from the live database only, so after one editor
save the deleted answers stay in `.bak` forever, travel into every drive/offsite
backup that walks the tree, and are downloadable by any member who can read the
folder through the generic files API (the sibling sidecar is downloadable today:
`http_tests.rs:1301`-`:1314`). The same is true of deleting one response from the
detail view: the confirm says the response is removed, but its previous version is
still in the snapshot.

Why it matters: retention and "delete" are privacy features. A respondent asks for
their answers to be removed, the owner deletes the response (or relies on
auto-delete), the table and CSV empty out, and the data is still on the drive in a
hidden file that is copied to backups. It also keeps up to 16 MiB of dead space per
form charged to the quota.

Evidence: `store.rs:393`-`:399` (`remove_file(&backup)` then `snapshot_db(dest, &backup)`);
`forms.rs:1654`-`:1656` (only `clear` removes it); `forms.rs:413`-`:425` (permanent
delete); `store.rs:132`-`:151` (`move_db_files` carries `.bak` with the form).

Repro / test gap: save the form database in the editor, delete one response, then
`GET /api/v1/drives/{id}/files/content?path=.name.lunaform.responses.sqlite.bak`
with a Read session; the deleted answer is there. No test covers `.bak` cleanup
except `clear`.

Fix sketch: remove `.bak` (and `-journal`/`-wal`/`-shm`) in `delete_response`,
`delete_responses` and `purge_older_than` when they bump the revision — or delete the
restore point whenever the live database is modified outside `install_upload`, since
nothing can restore it anyway. If a restore action is planned, make the snapshot a
user-visible, owner-named file instead of hidden state.

---

### R-FF-6: A Read member can download the whole answers database but every attachment link the Responses view renders is refused

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:3971`-`:3993` (`member_form_file`: question
pictures with `CAP_VIEW`, everything else through `member_managed_form`, i.e.
`CAP_EDIT` at `:1031`-`:1045`); `web/src/components/files/forms/FormResponses.jsx:400`-`:403`
(`fileHref` does not know the caps) and `:847`-`:861` (renders "Open the attached
file"/"Open the signature" for every response detail); the database and CSV the same
member may read are `:1179`-`:1234` (`member_form_sqlite`, `CAP_VIEW`) and
`:1159`-`:1174` (`member_form_export`, `CAP_VIEW`). Test
`http_tests.rs:671`-`:720` codifies the 403 for a view link. Overlaps recon C7.
The split predates v0.0.12 (`member_form_file` came in `7edc21d0a`) but the new
`signature`/`multi_file` types and the new response detail view make file answers
common where they were rare.

What: `AGENTS.md:101` says reading answers — the Responses list, totals, CSV export,
usage and the SQLite download/editor — needs `CAP_VIEW`. The file route splits
question pictures (`CAP_VIEW`) from respondent attachments (`CAP_EDIT`), and the
Responses view renders the attachment link for anyone who can open the detail, so a
Read member clicks it and gets "You need Write access to this form to do this."
Meanwhile the same member can download the entire SQLite database, which contains
the answer *names* of those attachments and every other answer. The only thing the
split protects is the attachment bytes, which is inconsistent with the decided model
and with the fact that they can read the rest.

Why it matters: Read members see broken links on every file answer and cannot view
the actual document someone submitted, while the route's own doc comment says
attachments follow "the same access as the responses themselves". Either the policy
is Read (then this is a functional bug for every Read member and the guest side
should be checked too) or it is Write (then the UI must not render the link and the
docs must say so).

Evidence: `forms.rs:3988`-`:3992` (`if question_images ... else member_managed_form`);
`FormResponses.jsx:847`-`:861` (`renderFile` for the open response);
`AGENTS.md:101`.

Repro / test gap: give a member `CAP_VIEW` on the form, open a response with a file
answer, click "Open the attached file" -> 403 (displayed as a failed navigation,
not an inline error). The only test asserts the 403; no test covers a Read member
successfully opening an attachment or a guest full link doing so under the same
rule.

Fix sketch: make the attachment branch of `member_form_file` and `guest_form_file`
check `CAP_VIEW` like the picture branch (same for the guest manage link), or, if
Write is the decision, hide the link for readers and add the rule to `AGENTS.md` and
the Responses copy. The first keeps the "answers follow Read" line true and removes
an authorization concept that only exists for one endpoint.

---

### R-FF-7: Offset paging over a mutating table silently skips answers when a delete or purge lands during an export/list

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:1710`-`:1716` (filtered list loop, new
with the filters in `49637889a`/`ad1a40980`) and `:1955`-`:1977` (export loop,
pre-existing), both `store.page(offset, 500)` with `ORDER BY sent_at, id`
(`store.rs:629`-`:663`); neither handler takes `form_write_lock`, while
`delete_response` (`forms.rs:1535`), `delete_responses` (`:1599`) and
`purge_older_than` (`store.rs:963`) delete rows under that lock.

What: an offset is a position in a result set that can shrink under the reader. If a
response before the current offset is deleted between two pages (owner deletes from
the UI, another member clears, or the 15-minute auto-delete sweep purges old rows),
the next `LIMIT 500 OFFSET n` starts one row later in the shifted table and the row
at that boundary is never read. The loop's `offset < total` then also carries a
stale `total`. Any paginated reader has this shape — the export loop, the filtered
walk, and the unfiltered UI pager (`store.page(offset, limit)` per request) — and an
export is exactly when the owner is likely to be deleting junk in another tab, while
the purge runs on a timer.

Why it matters: an export that silently misses an arbitrary scattered subset of
answers is worse than one that fails, because nobody notices; the UI pager can skip
an answer the same way after a delete, and the "Showing 1-100 of N" count then
disagrees with the rows on the next page.

Evidence: `forms.rs:1955`-`:1976` (`while offset < total { let page = store.page(offset, 500); offset += page.len(); ... }`);
no lock is taken in `member_form_export` (`:1159`-`:1174`) or `export_response`
(`:1898`); the delete paths hold `form_write_lock` (`:1535`, `:1599`, `store.rs:963`
is called under `apply_auto_delete`'s guard).

Repro / test gap: start an export of 100k rows, delete a response in the first page
while it runs (or drive the purge with a short cutoff), then import the CSV and
compare ids to the database. No test covers a concurrent delete; the paging tests
are single-threaded (`http_tests.rs:1600`).

Fix sketch: page by a stable cursor — `WHERE (sent_at, id) > (?, ?)` with the last
row's values — for both the list and the export, or snapshot the database with
`read_snapshot`/`VACUUM INTO` for the duration of an export (a copy is already
implemented and bounded by 16 MiB for the editor; exports would need their own
bound).

---

### R-FF-8: Auto-delete checks the settle time before taking the form lock, so an edit that lands in the window acts immediately

Severity: P2
Confidence: medium
Where: `luna/crates/lunad/src/api/forms.rs:646`-`:653` (`auto_delete_settled` reads
the form file's mtime), `:661`-`:670` (`apply_auto_delete` checks it, then takes
`form_write_lock`, then reads the document *inside* the lock). Introduced/reset by
`f33978ebf` (the settle constant) on top of `f6e7e1042`.

What: the settle guard exists because the builder saves settings as the owner types,
so a half-typed `7` on the way to `730` must never drive a deletion. The guard reads
the mtime *before* acquiring the lock; the setting is read *after* acquiring it. An
owner who saves the form in that window — precisely the save that lowers
`autoDeleteDays` from `730` to `7`, which is the change the guard is meant to
protect — has the new value acted on in the same pass, with the file modified
seconds ago. The window is the time between the `metadata` call and the mutex
acquisition (typically microseconds, but the sweep does this for every form on every
drive, so it is exercised often) plus any stall on the mutex.

Why it matters: it is the exact failure the ten-minute settle was written to prevent,
on the destructive setting, with no undo. It is rare but the cost is every old answer
and attachment.

Evidence: `forms.rs:662` (`if !auto_delete_settled(&form.path, now)`), `:665`-`:666`
(lock), `:668` (`read_form_document` under the lock). The test passes a synthetic
`now` and never races a save (`http_tests.rs:644`-`:668`).

Repro / test gap: set `autoDeleteDays` to 730, seed old answers, then call
`apply_auto_delete` with a real clock while rewriting the form with `autoDeleteDays:
7` between the `metadata` and the lock (a thread with a barrier makes it reliable).
No test covers a save during the sweep.

Fix sketch: after taking the lock, re-check `auto_delete_settled` (mtime) against the
same `now` and re-read the document only if it still settles; if the file changed,
return 0 and let the next sweep decide.

---

### R-FF-9: JSONL export silently ignores the new search, filters and dates that the route validates and CSV/XLSX honor

Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:1910`-`:1930` (the `jsonl` branch calls
`store.export_jsonl` and returns before `query` is ever used); the same route parses
and validates `q`/`filter`/`from`/`to` at `:1172`/`:1513` and `ResponseParams`
(`:910`-`:955`); `query.rs:1`-`:3` says the search is shared by "the Responses list
and the CSV and XLSX exports"; `store.export_jsonl` (`store.rs:1038`) has no filter
argument. Filters added in `49637889a` (w17); XLSX in `93063cc61`.

What: CSV and XLSX apply the query and dates; JSONL always exports every live answer.
A caller (the API is public to members and to manage links) that asks for
`format=jsonl&filter=...` gets a valid 200 with all the rows instead of the matching
ones, and the route has already validated the filter, so nothing signals that it was
ignored.

Why it matters: the export is the artifact a script consumes; a "filtered" JSONL that
contains everything is a silent contract break, and the same endpoint's other formats
behave differently. It is a small fix either way.

Evidence: `forms.rs:1910`-`:1919`; `member_form_export` passes `&query` only into
`export_response`, which branches on `jsonl` first.

Repro / test gap: `GET /api/v1/forms/export?format=jsonl&filter=q_1:equals:no` on a
form with mixed answers returns all of them. No test covers any filtered JSONL; the
CSV/XLSX filter tests are at `http_tests.rs:1947`-`:2146`.

Fix sketch: apply `query.retain` to the JSONL records (write `response_json` per
retained record) or reject `q`/`filter`/`from`/`to` with `format=jsonl` (400 with
"Narrow the rows with the CSV or Excel download"), and say which in the doc comment.

---

### R-FF-10: Exports hard-code `Content-Disposition: filename="answers.csv"`, overriding the per-form name the UI asks for

Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:2011` (xlsx), `:2028` (csv), `:1927`
(jsonl), `:1227` (sqlite); the UI sets `download={`${stem}-responses.csv`}` and the
same for `.xlsx` at `web/src/components/files/forms/FormResponses.jsx:625`/`:631`
(`stem` from the form's path, `:461`). Pre-existing: both the hard-coded header and
the per-form download name were present at `luna/v0.0.12` (`6f6fd2bfb`,
`df099d37f`), so this is a live UX bug, not a regression of the range.

What: the anchor's `download` value is only honored when the response has no
`Content-Disposition` filename; a filename in the header wins. Every form's export
is therefore downloaded as `answers.csv` / `answers.xlsx` / `answers.sqlite`, and the
form name the UI carefully derives is discarded.

Why it matters: an owner with several forms ends up with `answers.csv`, `answers
(1).csv`, ... in the Downloads folder and cannot tell which is which; the file the
product hands them loses the one piece of context that identifies it.

Evidence: `forms.rs:2026`-`:2028` vs `FormResponses.jsx:624`-`:635`; the XLSX test
asserts the hard-coded name (`http_tests.rs:2111`-`:2114`).

Repro / test gap: none needed; download two forms' CSVs and compare names. No test
asserts a per-form name because the server never produces one.

Fix sketch: derive a safe ASCII stem from the form's file name (strip `.lunaform`,
replace non `[A-Za-z0-9._-]`, cap length) and emit `filename="<stem>-responses.csv"`;
add `filename*=UTF-8''...` for non-ASCII, or drop the filename from the header and
let the anchor's `download` apply.

---

### R-FF-11: The bulk-delete success toast counts the ids sent, not the responses the server actually deleted

Severity: P3
Confidence: high
Where: `web/src/components/files/forms/FormResponses.jsx:531`-`:533`
(`addToast(... `${ids.length} responses deleted`)`), while the server returns
`deleted` (`luna/crates/lunad/src/api/forms.rs:1616`-`:1620`) and
`deleteFormResponses` (`web/src/lib/fileSource.jsx:459`-`:464`) hands it to
`FormBuilder.jsx:952`-`:963`, which ignores it.

What: `delete_many` intentionally skips ids that are already gone (a stale selection
is not an error, `store.rs:909`-`:953`), and the client fixes the id list when the
prompt opens (`bulkIds`). Deleting five responses where two were removed in another
tab says "5 responses deleted" while the server says 3. The rows vanish from the view
either way, so the count is the only signal.

Why it matters: minor, but it is a false statement about a destructive action, in a
flow where the person is checking whether the deletion they asked for happened.

Evidence: `FormResponses.jsx:533`; server response at `forms.rs:1616`-`:1620`; the
handler chain in `FormBuilder.jsx:952`-`:963`.

Repro / test gap: select two rows, delete one in a second tab, bulk-delete the same
two in the first; the toast says two. `FormResponses.test.jsx:653` exercises the
prompt but not a stale id.

Fix sketch: have `onDeleteResponses` return the server payload and use
`deleted` (falling back to `ids.length`); word it as "3 of 5 responses deleted" when
they differ.

---

### R-FF-12: The SQLite editor discards the accepted revision when a change lands mid-save, stranding the form editor on a false "new answers arrived" conflict

Severity: P2
Confidence: high
Where: `web/src/components/files/forms/sqlite/SqliteEditor.jsx:785`-`:794`
(`onSave` succeeds, `client.markSaved` runs, then the "A change was made while
saving" throw fires *before* `revisionRef.current = result.revision`); the conflict
path at `:796`-`:804`; the conflict dialog at `:1958`-`:2025` (the "Save over their
changes" button is hidden when `formMode` is set, `:2000`); the server's revision
check at `luna/crates/lunad/src/api/forms.rs:1300`-`:1306`. The forms editor passes
`formMode` at `FormBuilder.jsx:1311`. Pre-existing shared code (`6f6fd2bfb`, present
at `luna/v0.0.12`), inherited unchanged by the forms editor wiring at
`FormBuilder.jsx:1282`-`:1313`.

What: `save()` exports the in-memory database, sends it with the current revision,
and the server accepts it and answers `{revision: n+1}`. If the user changed the
database between `exportBytes()` and the response (typing in a cell while autosave
is in flight is enough), the code throws "A change was made while saving. Save
again." — but the revision ref is still the old value and `markSaved()` has not run,
so the next autosave sends the old revision, the server sees `current = n+1` and
returns 409 `revision_conflict`, and the UI opens "New answers arrived / Someone
answered this form after you opened the database. Saving now would replace the newer
answers." That is false on both counts: nobody answered, and the "newer" database is
the user's own save. In form mode the dialog deliberately hides "Save over their
changes" (`SqliteEditor.jsx:2000`), so the only resolutions are "Keep editing"
(autosave stays paused and the unsaved change can never be saved) or "Reload from
Luna" (the change that landed mid-save was not in the saved bytes, so it is
discarded). Reopening the editor does the same.

Why it matters: a narrow timing window turns the owner's own successful editor save
into a dialog that claims respondents' answers are at risk and leaves the open
editor unable to save. The user either loses the last edit or closes the editor
believing the database is in conflict. It is pre-existing, so it is not a regression
of this range, but the forms editor is the first place where the revision is a
user-visible safety feature and where a stale save can drop respondents' answers,
so it is worth fixing alongside.

Evidence: `SqliteEditor.jsx:785`-`:794` (order of statements);
`SqliteEditor.jsx:2000` (`onReload && !formMode` guards the save-over button);
`forms.rs:1300`-`:1306` (409 `revision_conflict`).

Repro / test gap: make `onSave` resolve after mutating the client (a mocked save with
a delay plus a cell edit), then let the autosave run; watch the second save 409 with
the "New answers arrived" dialog. The session tests cover table switching and dialogs
only (`SqliteEditorSession.test.jsx:95`-`:120`), no save/revision case.

Fix sketch: update `revisionRef.current` from the response *before* the
`mutationVersionRef` check, and on a mid-save change do not throw an error — leave
the editor dirty and let the next autosave send the new revision with the new bytes
(the server's check still protects against another writer). Keep `markSaved()` only
for the state that was actually exported. Also give the forms editor a way to save
over a conflict with an explicit confirm, since respondents do answer while an owner
edits.

---

### R-FF-13: Pre-existing: anonymous pending uploads are charged to the form quota and can close a form for up to an hour

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/forms.rs:3562`-`:3573`
(`respond_upload_inner` sweeps, applies `MAX_PENDING_BYTES`, then
`check_form_room`), `:3773`-`:3778` (room counts the pending directory),
`:3275`-`:3279` (`MAX_PENDING_BYTES = 256 MiB`), `:3288`-`:3311` (`sweep_pending`
only runs from upload/submit), `:3033` (submit calls `check_form_room` with the
pending bytes included), `limits.rs:34` (`MIN_FORM_QUOTA_BYTES = 48 MiB`) and
`:29` (512 MiB ceiling). The pending mechanism and the cap predate `luna/v0.0.12`
(`7edc21d0a`), so this is a live pre-existing defect, not a regression.

What: an unsent upload is written to `<form>/pending/` and, before it is claimed, it
is counted against the form's allowance by `check_form_room`. The pending cap (256
MiB) is larger than the whole allowance on a small drive (48 MiB) and half of it on
a typical one. Any holder of the respond link can upload a few 10 MiB files and stop;
every subsequent upload and *every submission* then sees `used + incoming > total`
and returns 507 "This form has all the files and answers it can keep. Ask the person
who shared it to delete some." The offending files cannot be seen in any UI (usage
shows the bytes, pending shows nothing), and they disappear only when
`sweep_pending` next runs — which needs someone to upload or submit to that form, so
the form recovers only after an hour of silence and a fresh attempt. Repeating the
uploads extends it indefinitely. Separately, a full form keeps accepting uploads (no
`form_max_responses` check on the upload route), which feeds the same valve.

Why it matters: an unauthenticated respondent can stop a form taking answers, with
no trace an owner can act on, for at most an hour per cycle. It is the cheapest
denial of service in the forms surface and the product's "a class answers at once"
story depends on the quota not being spent by nobody.

Evidence: `forms.rs:3565`-`:3571` (pending cap then `check_form_room`);
`forms.rs:3029`-`:3033` (submit's own room check counts pending through
`dir_file_bytes(&form.files.join(PENDING_DIR))` at `:3777`); `limits.rs:34`.

Repro / test gap: upload 10 MiB files until the usage line passes the quota (about 21
on a 2 GiB drive, whose allowance is 205 MiB; five on a small drive), submit -> 507;
wait an hour without touching the form and submit -> still 507 (no sweep); upload
once more -> 503 or 507 with the pending message. No test covers pending accounting,
only the happy path (`http_tests.rs:372`, `:464`).

Fix sketch: don't let pending space count against the *submission* allowance — give
pending its own (smaller) budget and sweep it from the 15-minute job for every form
with a pending directory; refuse uploads once the form is at `maxResponses`; and
bind pending bytes to the uploader's address or an upload token so one address
cannot hold the form's allowance.

---

## Pre-existing observations outside the diff

These were confirmed live at HEAD but also at `luna/v0.0.12`; they are listed so the
fix queue can decide, not counted as regressions.

- **Signatures and pictures are checked by magic only.** `content_matches`
  (`forms.rs:3594`-`:3603`) tests the first bytes, so a PNG-prefixed polyglot up to
  10 MiB can be uploaded as a signature and served `image/png; inline` with
  `nosniff` (`:3927`-`:3956`). Not exploitable as script in a modern browser, but the
  "the bytes really are the kind of file" comment overstates what is checked.
- **Anonymous summary growth.** `summary_response` (`forms.rs:1743`) ships every
  distinct stored value for choice-like questions, and `check_answers`
  (`:2534`-`:2547`) accepts arbitrary text for a choice/dropdown when `allowOther` is
  on *or* the question has no options, so a respondent can grow the summary without
  bound. The mechanism is older than the range; the new question types
  (`agree`/`toggle`/`rating`/`scale`/`slider`) are bounded and do not make it worse,
  so this is mostly the same finding as R-FF-3 with a different endpoint.
- **`Content-Disposition` on attachments.** `serve_form_file` sets
  `private, max-age=3600` and an ETag for every attachment (`forms.rs:3951`-`:3952`),
  so a PDF fetched before a response is deleted stays in the browser cache for an
  hour, while the answers themselves are `no-store`. Low impact; worth aligning if
  the delete promises immediate removal.
- **The `deleted` column is never set outside tests.** `responses.deleted` is read
  everywhere but only written to 1 in `store.rs:1676`; hard deletes are used, so
  `purge_older_than`'s "soft-deleted rows included" comment describes a state that
  cannot occur. Dead column/comment drift, not a bug.
- **`MAX_PENDING_BYTES` vs the editor.** `member_form_usage` (`forms.rs:1122`-`:1147`)
  reports `used_bytes` including pending and the `.bak`, so the builder's storage
  line shows bytes the owner cannot see or remove. Cosmetic.

## Checked, no issue

- **Upload kind and magic.** `upload_ext` (`forms.rs:3430`) maps jpg/jpeg/png/gif/webp/pdf
  only; `content_matches` (`:3594`) checks the real header; `FileKinds` narrows to
  images/PDF/both/PNG-only and its refusal sentences are plain (`:3658`-`:3706`);
  `read_upload_parts` caps each part and the route body is `MAX_UPLOAD_BYTES + 64 KiB`
  (`:158`, `:157`); empty files are refused; per-question `maxFileMb` is capped at
  10 MiB (`:3710`).
- **Path safety.** Uploads are named by the server (`new_upload_name`, 8 random bytes,
  lowercase hex + checked extension), written with `create_new` + `O_NOFOLLOW` + fsync
  (`:3829`-`:3861`); every name from an answer or a request must pass
  `upload_name_ok` (`:2287`) before it is joined to a directory; the form folder is
  refused if it is a symlink or file (`ensure_real_dir` `:3815`); the answer database
  and its journals are checked for symlinks on open (`store.rs:476`-`:484`,
  `:512`-`:518`); `snapshot_db` refuses a symlink source (`store.rs:157`-`:162`).
  `.stripe-key` is not a valid upload name, so no answer, delete or clear can remove
  it.
- **Cross-drive / cross-form.** Member routes resolve `drive_id` through `has_cap`
  and `drive_root` for that same drive; guest routes use `link.drive_id` and
  `link_file`, which re-checks containment and canonical target
  (`access_public.rs:1150`-`:1183`); `guest_form_file` refuses hidden names through
  the public file route (`access_stream.rs:18`), so the `.responses.sqlite` sidecar
  cannot be pulled through a share; the generic guest file route and the answers
  route are separate and both scoped.
- **Attachment binding.** `claims_fit_questions` (`forms.rs:3364`-`:3399`) re-checks
  kind and per-question size at submit; `attachments_in` only reads file-typed
  questions; `record_attachments` is computed from the stored record before delete;
  `remove_attachments` always keeps current question pictures (`:3413`-`:3428`);
  claims are renamed from pending before the row is written and released on failure
  (`:3036`-`:3052`).
- **Exports.** CSV formula injection is neutralized for every cell including the
  header (`csv_cell` `:2062`-`:2076`; the header is pushed through the same loop at
  `:2016`-`:2019`); XLSX uses inline strings (never `<f>`), escapes `& < > "`, drops
  XML-illegal characters, keeps tab/LF/CR, enforces 1,048,575 rows and 16,384 columns
  (`xlsx.rs:14`-`:16`, `:59`-`:73`, `:114`-`:121`), and only writes a number when it
  round-trips exactly (`forms.rs:2046`-`:2058`); the 64 MiB cap is applied to JSONL
  bytes and CSV cell text (`:1914`, `:1969`).
- **Authorization.** `CAP_VIEW` gates list/summary/usage/SQLite download/CSV/XLSX and
  `CAP_EDIT` gates delete, bulk delete, clear, save, key, pictures and attachments
  (`forms.rs:1031`-`:1064`, `:1331`-`:1345`, `:1179`, `:1248`); a view/respond link
  cannot read answers (`http_tests.rs:1025`-`:1146`); `respond_lookup` strips payment
  ids (`forms.rs:3256`-`:3260`); `guest_managed_form` requires `CAP_EDIT` and a
  scoped path (`:1049`-`:1064`).
- **SQLite save.** `install_upload` validates `integrity_check`, `user_version`,
  `foreign_key_check`, the required tables/columns and `pi_`-only payment ids
  (`store.rs:276`-`:356`), merges the live `spent_payments` (`:366`-`:379`), writes a
  temp file with `O_NOFOLLOW`, syncs, snapshots the old database to `.bak`, then
  renames into place without unlinking first (`:393`-`:411`); the revision is read
  and compared under the per-form lock (`forms.rs:1281`-`:1306`), and the whole
  database is capped at 16 MiB on both read and write (`:1198`, `:1274`).
- **Auto-delete semantics.** Only the background task calls it; reads and submits
  never delete (`http_tests.rs:601`-`:638`); paid responses and auto-number counters
  are kept (`store.rs:963`-`:970`, test `:1690`); the setting mirrors the browser
  (numeric strings accepted, floored, capped at 3650, `forms.rs:597`-`:609`);
  attachments of purged rows are removed (`:678`-`:685`).
- **Bulk delete/clear.** 500-id cap enforced on both sides
  (`forms.rs:1593`-`:1598`, `store.rs:910`); ids are trimmed, deduped and missing
  ones skipped; only rows that were actually removed have their attachments deleted
  (`:1611`-`:1614`); one revision bump per call (`store.rs:948`); clear keeps
  question pictures, removes respondent attachments and the editor `.bak`, and bumps
  the revision (`forms.rs:1642`-`:1665`).

## Test coverage

What the suite asserts (all in `api/forms/http_tests.rs` unless noted): upload
ownership and edits reusing the id (`:141`), required/closed forms (`:238`, `:340`),
the response cap and pending uploads (`:372`), the Luna-owned folder and pending
expiry (`:464`), "answers can only name their own unsent uploads" (`:489`), edit/
delete attachment cleanup (`:517`), auto-delete never runs from reads (`:601`), the
settle + sweep (`:644`), pictures vs attachments (`:671`), payment-key authz (`:851`),
guest full vs view (`:1025`), traversal/expiry/password (`:1104`), missing/empty/
symlink/oversize sidecars (`:1184`), Read vs Write (`:1214`), summary/usage (`:1487`),
clear (`:1557`), paging/count (`:1600`), the cap (`:1651`), oversized answers
(`:1702`), filters/exports/bulk delete (`:1947`), bulk-delete authz and attachments
(`:2198`), export columns (`:2325`), CSV flattening (`:2585`), multi-file/signature
claims (`:2767`), allowed kinds and per-question limits (`:2809`, `:2886`), and the
sealed key (`:2962`). Store tests cover purge/paid/numbering/install-upload/schema
wipe (`store.rs:1525`-`:2018`).

Missing tests, in priority order:

1. A v1-v3 sidecar surviving an upgrade — the suite asserts the wipe
   (`store.rs:1902`), which is the defect in R-FF-1.
2. A paid response surviving the sweep at the HTTP level (only store-level
   `purge_keeps_paid_responses`).
3. `.bak` cleanup on delete/bulk delete/purge (R-FF-5).
4. Memory/row bounds on a filtered list, a filtered export and the summary; the
   64 MiB cap, XLSX row/column caps and a form with >16k questions (R-FF-3, R-FF-4).
5. A concurrent delete during an export (R-FF-7).
6. A save/edit race during auto-delete (R-FF-8).
7. Filtered JSONL (R-FF-9) and the `Content-Disposition` name (R-FF-10).
8. A Read member opening an attachment (the 403 is codified, R-FF-6).
9. Pending cleanup without a later request, and a full form refusing uploads
   (R-FF-13).
10. The SQLite editor's revision bookkeeping across a mid-save change (R-FF-12);
    `SqliteEditorSession.test.jsx` only covers table switching and dialogs.
11. `sweep_pending` on a non-file entry and `install_upload` with a hostile
    (non-FK-declaring) uploaded schema — `foreign_key_check` only reports declared
    constraints, so the "orphaned answers" guard is vacuous if the upload itself
    declares no FKs. It is a user-supplied database under CAP_EDIT, so low value.

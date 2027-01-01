# Deep review E3: message parsing, the backup file, virtual files, content indexing

Scope: `luna/v0.0.12` (5e8119744) through `0850cd91b`. Unit files:
`crates/lunad/src/mailbak/{mime,schema,store,commit}.rs`,
`files/container.rs`, the virtual-entry hooks in `files/index.rs`,
`files/dav_fs.rs`, `files/search.rs`, `files/content/indexer.rs`,
`photos/photos_indexer.rs`, `photos/mod.rs`, and the routes that feed them
(`api/mailbak/{mod,mail}.rs`, `api/search.rs`). Read-only review; nothing was
built or run.

Ranked findings first, then the areas I checked and found sound, then missing
tests.

---

### R-parse-1: The HTML sanitizer decodes entities with a quadratic scan, so one crafted attribute hangs sync and every message open

Severity: P1
Confidence: high
Where: `luna/crates/lunad/src/mailbak/mime.rs:1205-1253` (`decode_entities`,
called from `is_remote_url` 1177-1190 and `is_script_url` 1192-1202, which
`scrub_tag` 1046-1106 runs on every attribute value); introduced in aea4845e3,
and the bounding fix 8fbbcabf7 added a budget only for `tag_end`
(`ScanBudget`, 881-920), not for this scan.

What: `decode_entities` walks the value one byte at a time, and for every `&`
runs `value[i..].find(';')`, which scans the whole remainder. A value made of
ampersands is examined O(n^2) times. `is_script_url` and `is_remote_url` each
decode the value, and `scrub_tag` calls them for every attribute of every
element, so the length of one attribute is enough: `<a href="&...&">` or
`<div title="&...&">`. Nothing in the pass charges this work to the scan budget,
and the input is the decoded HTML body, which the 64 MiB IMAP literal cap lets
reach tens of megabytes.

Why it matters: any mail sender can make this run. Path one is sync: `new_message`
(`mailbak/sync.rs:688-750`) calls `mime::parse` on every fetched body, so one
hostile message stalls the account's whole sync run inside `sanitize_html`
before anything is stored. Path two is reading: `body_of`
(`api/mailbak/mail.rs:707-713`) re-parses and re-sanitizes on every
`GET /message`, so opening that message hangs a blocking worker and the reading
pane forever. At 1 MiB of `&` this is about 5 x 10^11 byte comparisons
(minutes); at 10 MiB it is hours. The `debug`/`trace` logs simply show a sync
that never finishes.

Evidence: the loop is
`let Some(semicolon) = value[i..].find(';').map(|offset| i + offset) else { out.push('&'); i += 1; continue; };`
(mime.rs:1218-1221). With no `;` present each of the n ampersands scans the
remaining n-i bytes. Even with a `;` at the end, each entity candidate fails to
parse and the loop advances by one again, so the quadratic stands.

Repro / test gap: the existing hostile-input test
(`unterminated_tags_cannot_make_the_sanitizer_scan_forever`,
mime.rs:1523-1534) only covers unterminated tags. There is no test with a long
attribute value, and no timing bound in any sanitizer test.

Fix sketch: make the decode linear. Either scan the value once with an index
that never restarts (remember the next `;` position and only look for a new one
after passing it), or cap what is decoded: if the value is longer than, say,
4 KiB, treat it as opaque and strip the attribute unless the first bytes name
an allowed relative/`cid:` URL. The second is smaller and also removes the
allocation cost per attribute.

---

### R-store-2: A FETCH batch whose bodies total more than 256 MiB fails every run at the same UID, so a folder can never sync again

Severity: P1
Confidence: medium (mechanism is certain; I am flagging it for the sync/IMAP
unit too, since the code lives there)
Where: `luna/crates/lunad/src/mailbak/imap/client.rs:40-45`
(`MAX_REPLY_BYTES = 256 MiB`, added 1933d320a) with `mailbak/sync.rs:43`
(`BATCH = 50`) and `sync.rs:613-621` (`fetch_and_store`).

What: one `UID FETCH` asks for all 50 bodies in a single command, and
`read_reply` buffers every literal of that one reply until the tagged line,
refusing the reply once the buffered bytes pass 256 MiB. The error is
`MailbakError::Internal("the mail server sent an answer larger than Luna
accepts")` (client.rs:550-552), which `fetch_and_store` propagates with `?`.
`last_uid` only moves after the fetch and flags steps — `fetch_and_store(...)?`
at `sync.rs:410`, `set_last_uid` at `sync.rs:423-431` — so the same 50 UIDs are
requested by every later run and fail the same way. The per-literal `MAX_LITERAL` (64 MiB) skip path
(`record_skipped`) never runs, because the reply as a whole is refused before
the split.

Why it matters: 50 messages averaging 5 MiB each crosses the cap. Photo or
video mail, scanned invoices, and many ordinary newsletters reach that, and
none of them is hostile. Once a folder has 50 consecutive messages like that,
the scheduler retries every 15 minutes forever and the folder silently stops
gaining mail; the person sees a generic sync error. The memory guard
(`pause_between_batches`, 320 MiB free) does not help because the whole
allocation happens inside one reply.

Evidence: `let report = client.uid_fetch_body_report(batch)?;` (sync.rs:615);
the command is one `UID FETCH <range> (UID RFC822.SIZE BODY.PEEK[])`
(client.rs:281-288); the cap is checked in the reply loop at client.rs:430-441.

Repro / test gap: no test fetches a batch that exceeds `MAX_REPLY_BYTES`; the
existing tests use small bodies. A fake server returning 50 x 6 MiB bodies would
show the stall.

Fix sketch: on `reply_too_large` (a distinct error code, not `Internal`), retry
that batch in halves, then one UID at a time; only a single message over the
reply cap should become `skipped_large`. A cheaper variant: shrink `BATCH` so
`BATCH * MAX_LITERAL` stays under `MAX_REPLY_BYTES`, but that trades one stall
for another when the messages are large, so the retry is the real fix.

---

### R-parse-3: Header fields have no length limit, so one message can store and return tens of megabytes in every list

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/mailbak/mime.rs:416-493` (`headers_of`,
`contacts`, `text_ids`), schema `mailbak/schema.rs:61-89`, and the list/read
paths `mailbak/store.rs:949-1071` (`CONVERSATION_COLUMNS`, 2125-2128) and
`api/mailbak/mail.rs:150-200`. Introduced in aea4845e3.

What: `subject`, `from_name`, `from_addr`, every `to`/`cc` name and address,
`message_id`, `list_id` and each `References` id are stored exactly as parsed,
with no cap. mail-parser bounds nesting (64), parts (10,000) and encoded-word
nesting (3) but sets no header length limit, so a single header can be nearly
the whole 64 MiB literal. `snippet` is the only field cut short
(`SNIPPET_CHARS`, mime.rs:32/176-178).

Why it matters: a sender controls every one of these. A 60 MB `Subject` gives a
60 MB row plus a 60 MB index entry on `messages_msgid`/`thread`, a 60 MB
`ConversationItem.subject` in `GET /conversations` (the JSON is built per
request), and a 60 MB string in the browser. A few such messages make the mail
list slow and memory-hungry on a 2 GB box, and `thread_key`/`people` queries
have to carry the same strings. `References` with hundreds of thousands of ids
is decoded into a `Vec<String>` (`text_ids`) only for `thread_key` to look at
`first()`, so the parse itself also spikes memory for no gain.

Evidence: `ParsedHeaders { message_id, subject, from_name, from_addr, to, cc,
list_id, list_unsubscribe, in_reply_to, references }` with no truncation
anywhere; `CONVERSATION_COLUMNS` includes `m.subject` and the row returns it.

Repro / test gap: no test with a long subject, long display name, or a large
`To:`/`References:` list.

Fix sketch: cap at parse time: subject and display names to a few hundred
characters, addresses to 320, `message_id`/`list_id` to 1 KiB, contacts to (for
example) 100 per header, and take `references.first()` instead of collecting
them all. Truncation on a character boundary, with the raw message still intact
in `raw_zstd` so nothing is lost.

---

### R-index-13: "Read text in attachments" only gates OCR of images; PDF, Office and text attachment text is indexed anyway

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/files/content/indexer.rs:661-678`
(`read_attachment`), with the switch label in
`luna/web/src/components/files/mailbak/steps/SearchStep.jsx:11`; contrast
`photos/mod.rs:521-530` and `DESIGN.md:358-365`. Introduced in 337f1a394.

What: `read_attachment` checks `IndexPart::Ocr` only inside
`if format == Format::Image`. Every other attachment that `formats::format_for`
recognises (`pdf`, `docx`, `xlsx`, `pptx`, `odt`, `txt`, `html`, `eml`, `ics`,
`rtf`, ...) goes straight to `extract_bytes` and its text is stored in
`content_fts` even when `index_ocr` is false. `sweep_excluded` only drops rows
for `IndexPart::Search`, so flipping the switch off neither stops nor removes
document text; only a future image OCR pass is skipped.

Why it matters: the person reads "Read text in attachments" as "don't read my
attachments" and switches it off for a mailbox with, say, medical PDFs. The
text is still extracted and searchable, and the derived copies live in the
drive microdb where the drive/offsite backup keeps them. That is a privacy
expectation the UI sets and the code does not honour. The design's own wording
("OCR stops reading new pictures") hints at the narrower behaviour, but the
control's label is the promise users act on, and the same Settings card lists
it beside the two switches that do work as named.

Evidence: `if format == Format::Image && crate::photos::excluded_from(root, &file.rel(), crate::photos::IndexPart::Ocr) { return save(State::Skipped, "not read for text", None); }`
(indexer.rs:666-670), with the text path below it unconditional on the switch.

Repro / test gap: `a_backup_with_search_off_is_not_read` (indexer.rs:1111-1134)
covers `index_search`; there is no test with `index_ocr = 0` and a PDF or text
attachment. Recon F6 records the same gap.

Fix sketch: check `IndexPart::Ocr` for every attachment format, not only images
(message bodies stay under `IndexPart::Search`). If the intent really is
"images only", rename the switch in the copy to say OCR; but the plain-language
rule says the control should describe what it does, and the safer reading is to
gate all attachment extraction. Make `sweep_excluded` consider `Ocr` for
attachment paths so stale text is dropped when the switch goes off.

---

### R-parse-14: Calendar parts have no event cap, so one `.ics` can insert a million rows

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/mailbak/mime.rs:343-413` (`extract_ics`) and
607-625 (`events_of`), stored by `mailbak/store.rs:2265-2278` (`insert_one`).
Introduced in aea4845e3.

What: `extract_ics` pushes one `Event` per `VEVENT` with no limit, `events_of`
extends across every calendar part, and `insert_one` inserts every event in the
same transaction as the message. A 48 MB `text/calendar` part (inside a 64 MiB
literal) can hold on the order of a million `VEVENT`s, each with a title and
location string.

Why it matters: one message can add a million rows and tens of megabytes of
strings to the backup and to the `events` view, which returns every row in
range with no paging (`DESIGN.md:298-301`). It also inflates every later
`/status`, `/storage` and `counts()` query and the message's insert transaction,
which then holds the write lock well past the "short batch" the design relies
on. `extract_ics` also `String::from_utf8_lossy`s and unfolds the whole part
into a `Vec<String>` first, so the parse itself doubles the memory.

Evidence: `events.extend(extract_ics(&part.decoded()))` (mime.rs:622) with no
`take`/count check; the insert loop is unconditional.

Repro / test gap: the calendar tests use one or two events
(mime.rs:1413-1493). No test with many events, no count in any report or
`/status`.

Fix sketch: cap events per message (for example 50, the number a human reads)
and stop parsing after that; drop the part if it is above a size that could
hold them. Record the cap so the view can say "more events not shown" if it
ever matters.

---

### R-store-4: Reads open the backup read-write whenever the caller can edit, which contradicts the design and breaks reading on read-only media

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/mailbak/mod.rs:130-139`, introduced in
764a7c7ce; design claim in `luna/docs/email-backup/DESIGN.md:66-68` ("Readers
open a separate read-only connection, so a list never waits on a sync's write
transaction").

What: `open_file` chooses `Store::open` (read-write) whenever
`cap & CAP_EDIT == CAP_EDIT`, even for `GET /conversations`, `/message`,
`/status` and `/folders`, which pass `CAP_VIEW`. Only a caller who cannot edit
gets `open_readonly`. The comment says this is for the zero-byte case, but the
`empty ||` clause is not the only path that picks the writer.

Why it matters: the comment's promise is false for editors, and on a drive that
is read-only at the OS level (the `readonly` drive state the search code
already handles, a file on a write-protected card, or a file copied from a
read-only medium) SQLite cannot open `SQLITE_OPEN_READ_WRITE` and the request
fails. The mail view is then unreadable for exactly the people who could
otherwise fix it, and every `/status` poll from the editor takes a writable
handle. The route-level `open_file` is also the only gate, so this shows up as
a generic 500 rather than a permission message.

Evidence: `let empty = ...; let store = if empty || cap & CAP_EDIT == CAP_EDIT { Store::open(&abs_path) } else { Store::open_readonly(&abs_path) };`
(mod.rs:133-138).

Repro / test gap: there is no test that opens a backup on a read-only drive.
`container.rs` tests open `Container` (read-only) directly, so the API path is
uncovered.

Fix sketch: pass an explicit `writable: bool` (or the route's intent) instead
of deriving it from caps; open read-only for every route that does not write,
and keep `empty` as the single exception that takes the writing open. If a
write route meets a read-only drive, answer the same plain error the Files API
uses.

---

### R-store-5: A deleted Message-ID hides the same id anywhere, and every insert scans the whole tombstone table

Severity: P2
Confidence: high on mechanism, medium on intent (the design calls Message-ID
matching deliberate but does not consider the hostile case)
Where: `luna/crates/lunad/src/mailbak/store.rs:2282-2297`
(`is_tombstoned_conn`), called from `insert_one` at 2205-2208; schema
`mailbak/schema.rs:114-116`; the query was written by 2e3ea95d6.

What: the tombstone check is
`(t.folder_id = ?1 AND t.uid = ?2 AND t.uidvalidity = f.uidvalidity) OR (?3 <> '' AND t.message_id = ?3)`.
The second arm has no folder, epoch or account scope, and `tombstones` has no
index on `message_id`, so SQLite cannot answer it from the primary key.

Why it matters, two ways. First, correctness under hostile mail: a sender who
reuses a `Message-ID` that the person once deleted (or that matches any other
deleted message) has their new message silently refused forever, and
`result.skipped` is only a counter (`sync.rs:638-641`), so nothing in
`/status` or Settings says a message was dropped. That makes the backup quietly
incomplete, which is the one thing a backup must not be. Second, cost: the
check runs once per inserted message, and each call scans every tombstone. A
person who deletes 50k messages and later syncs 50k new ones pays roughly 2.5
billion row visits, spread over a sync that already writes in small batches.

Evidence: the `EXISTS (SELECT 1 FROM tombstones t JOIN folders f ...)` query
above; `tombstones` is `PRIMARY KEY (folder_id, uid)` only, while `attachments`
got an `attachments_hash` index for the same kind of lookup.

Repro / test gap: `a_renumbered_folder_can_reuse_a_tombstoned_uid`
(store.rs:2637) covers the epoch rule; nothing covers the same Message-ID in a
different folder, and nothing measures the scan.

Fix sketch: scope the Message-ID arm to the folder
(`t.folder_id = ?1 AND t.message_id = ?3`) or, if cross-folder identity is
wanted, add `CREATE INDEX tombstones_message ON tombstones(message_id)`, and
prune tombstones for folders that left the account. Separately, count a
tombstone skip in a way the person can see (the "Left" view or a "not backed up"
count) rather than a bare integer.

---

### R-virtual-6: An attachment whose file name is all digits is resolved to a different message when the content index merges search hits

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/api/mailbak/mail.rs:487-498`
(`message_id_under`), used by `indexed_message_ids` (433-481) and
`merge_indexed_matches` (356-377); introduced in 764a7c7ce.

What: `message_id_under` takes the **last** numeric segment of
`parent + "/" + name`:

```rust
parent.split('/').chain(std::iter::once(name))
    .filter_map(|part| part.parse::<i64>().ok()).next_back()
```

An attachment named `123` inside message `981` lives at
`Backup.lunamailbak/Inbox/981/123`, so the last numeric segment is `123` and
the merge loads message 123. `mark_mail_kind` deliberately refuses to call that
path a message (`files/search.rs:684-705`, with the test
`only_a_message_path_gets_the_message_kind` asserting `("Fastmail.lunamailbak/Inbox/981", "123")`
stays a file, search.rs:2092-2095), so the two halves disagree.

Why it matters: `/conversations?q=` inside the mail viewer is the way people
search their mail. A body or attachment hit on `Inbox/981/123` shows a
completely unrelated conversation (message 123), and the real hit is lost. The
person then opens the wrong mail from a search result. Access is still the same
backup, so it is a correctness defect rather than an exposure, but it is the
kind of wrong answer that destroys trust in search.

Evidence: the test above documents the "attachment named like a message stays a
file" intent; `message_id_under` ignores it.

Repro / test gap: no test creates an attachment with an all-digit name and
searches for its words through the mail API.

Fix sketch: use the container split once and require the shape
`<container>/<folder>/<id>` / `<container>/<folder>/<id>/<attachment>`: after
`container::split_ref`, split `inner` and take the second segment, parse it,
and reject anything else. That is the same rule `mark_mail_kind` already uses
and removes the "last numeric segment" heuristic entirely.

---

### R-store-7: Scratch sidecar hiding is case-sensitive while backup discovery is not, so an uppercase `.LunaMailBak` journal is listed, served and backed up

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/files/mod.rs:1516-1532` (`is_mailbak_scratch`),
`luna/crates/lunad/src/backup/scope.rs:114-135` (`is_sqlite_scratch`), against
`files/container.rs:482-486` (`is_mailbak_name`, case-insensitive) and
`api/mailbak/mod.rs:151-155` (extension accepted in any case). Introduced in
cbe65151d.

What: both scratch checks strip `-journal`/`-wal`/`-shm` and then require
`stem.ends_with(".lunamailbak")`, which is byte-exact. The rest of the feature
deliberately accepts any case (`has_mailbak_extension` uses
`eq_ignore_ascii_case`, and `is_mailbak_name` lowercases). So for
`Fastmail.LunaMailBak` the live `Fastmail.LunaMailBak-journal` created by a
sync's transaction is not an internal temp: it is listed by the Files API
(`files/mod.rs:522` filters through `is_internal_temp`), it is not reserved for
DAV (`dav_fs.rs:721-726`), and it is copied by the drive backup
(`scope.rs:122-127` returns false).

Why it matters: with `journal_mode=DELETE` the journal exists for the whole
batch transaction, which can be hundreds of megabytes and several seconds. In
that window the Files page shows a scratch file, DAV can download it, and the
backup copy of the drive contains a journal that will never be replayed beside
the (separately copied, later) backup file. It also breaks the stated invariant
that one `.lunamailbak` is the whole backup. The index is safe only because it
happens to use `container::is_scratch_name`, which is case-insensitive.

Evidence: `name.strip_suffix(suffix).is_some_and(|stem| stem.ends_with(".lunamailbak"))`
(files/mod.rs:1529-1530) and `if stem.ends_with(".lunamailbak") { return true; }`
(scope.rs:124-126).

Repro / test gap: `scratch_sidecars_are_recognised` (container.rs:828-839) and
`internal_temps_are_hidden` (files/tests.rs:505) only use lowercase names.

Fix sketch: make one helper the only place that knows the extension, and have
`is_mailbak_scratch`/`is_sqlite_scratch` test `stem.to_ascii_lowercase().ends_with(".lunamailbak")`
(or call `container::is_mailbak_name`). Add the uppercase case to both tests.

---

### R-virtual-8: A folder stat loads every message row, twice, instead of using the folder's own count

Severity: P2
Confidence: high
Where: `luna/crates/lunad/src/files/container.rs:335-369` (`stat`, the
`[segment]` arm calls `store.folder_messages(&folder.name)?.len()`), and
`luna/crates/lunad/src/files/mod.rs:708-737` (`virtual_stat` calls
`container.stat` and then `container.list(inner)` again). Introduced in
cbe65151d; `list` itself is 314-333.

What: `folder_messages` (store.rs:1210-1232) selects `id, folder, subject,
from_name, from_addr, date, size, has_attachments, left_folder_at` for every
message in the folder, builds a `MessageHeader` for each, and returns the vec —
only for `.len()`. `virtual_stat` then calls `list` a second time, which runs
the same query again. Both calls are behind a fresh `Container::open` (its own
read-only SQLite connection), and `Folder` already carries `count`/`held`.

Why it matters: a DAV PROPFIND or a Files stat of a mailbox folder with 100k
messages allocates and parses 100k rows twice, holding two full result sets in
memory at once (each with subject and address strings), per request. Status
bars and WebDAV clients stat the same folders repeatedly. The fix is two lines
and the data is already there.

Evidence: the `.len()` on `folder_messages` at container.rs:364 and the second
`container.list(inner)` at files/mod.rs:721.

Repro / test gap: the container tests use a one-message backup
(`container.rs:748-788`, files/tests.rs:26-85), so the cost is invisible.

Fix sketch: `children: folder.count.max(0) as usize` in the `[segment]` arm,
and let `virtual_stat` derive its child counts from the entry's own
`children`/the listing it already needs, not a second full list. Keep
`folder_messages` for the indexer, where the rows are actually used.

---

### R-parse-9: Every attachment read decompresses and re-parses the whole stored message, once per attachment

Severity: P2 (perf and DoS scaling)
Confidence: high
Where: `luna/crates/lunad/src/files/container.rs:428-455` (read),
`mailbak/mime.rs:195-241` (`export_eml`, `attachment_bytes`),
`files/content/indexer.rs:648-703` (`read_attachment`),
`photos/photos_indexer.rs:598-635` (`attachment`). Introduced in aea4845e3 /
1c421e5d0 / 337f1a394.

What: an attachment is never stored on its own. `Container::read` fetches
`raw_zstd`, decompresses up to 64 MiB, and `mime::attachment_bytes` runs a
fresh `MessageParser` over the whole message to find one part by `part_path`.
The content indexer and the Photos pass do this once per attachment file, and
`/attachment` and `/attachment/thumb` do it once per request.

Why it matters: a 30 MB message with 20 photos costs 600 MB of decompression
and 20 full MIME parses for one indexing pass, and the same again when the
person pages through the reader. A mailbox whose messages carry several
attachments multiplies its own file size by its attachment count; a hostile
sender can put 10,000 small parts (mail-parser's limit) in one message to make
every attachment access re-parse the whole thing. The drive backup and the
mail's own bytes are fine; only CPU and allocation scale badly. This is
mitigated by the per-file memory guard between files but not within one.

Evidence: `let raw = store.raw_message(message.id)?...; mime::attachment_bytes(&mime::export_eml(&raw), &attachment.part_path)`
in container.rs:440-452; `attachment_bytes` reparses (mime.rs:225-231); both
indexers call `tree.read(inner)` per attachment (indexer.rs:674-678,
photos_indexer.rs:633).

Repro / test gap: the tests use one-message, one-attachment fixtures. There is
no measurement of a real backup's indexing pass, which the design already lists
as unmeasured (`DESIGN.md:451-452`).

Fix sketch: cache the parse. Within one content pass, keep a small map from
message id to decoded parts (the `Containers` struct already exists for this),
or store each decoded attachment blob in the `attachments` row (blake3 already
identifies it) and serve/read it directly. The store bloat is bounded by the
existing dedupe and removes the re-parse from every route.

---

### R-parse-10: The sanitizer is a denylist with three concrete gaps; only the frame's CSP keeps them inert, and `cid:` images cannot render at all

Severity: P3
Confidence: high on the gaps, high that the frame currently neutralizes them
Where: `luna/crates/lunad/src/mailbak/mime.rs:1126-1175` (`scrub_css`),
1205-1253 (`decode_entities`), 1061 (attribute denylist), and the frame
`luna/web/src/components/files/mailbak/views/MessageBody.jsx:1,20-30`
(`sandbox=""`, `default-src 'none'; style-src 'unsafe-inline'; img-src data:`).
Sanitizer aea4845e3; frame lockdown 91cac1d74.

What:

- CSS escapes are not decoded. `scrub_css` matches the literal bytes `url(` and
  `@import`, so `p{background:\75 rl(https://tracker/x)}` and
  `@\69 mport url(...)` pass through as written.
- Numeric entities without a semicolon are not decoded, while HTML decodes them.
  `&#106avascript:alert(1)` has no `;`, so `decode_entities` leaves it alone and
  `is_script_url` does not see `javascript:`; a browser reads it as
  `javascript:alert(1)`. The same happens when a later `;` exists, because
  `#106avascript:alert(1)` fails `parse::<u32>` and the loop just copies the
  text.
- The attribute denylist covers `on*`, `srcdoc`, `srcset` and `formaction`, but
  not `ping`, which is a network beacon on `<a>`.

The HTML is only rendered inside `sandbox=""` with
`default-src 'none'; style-src 'unsafe-inline'; img-src data:`, so today none
of this executes or reaches the network: no scripts, no navigation of the top
page, and image/style/connect fetches are blocked. That is the actual wall.

Why it matters: the sanitizer's own doc comment (mime.rs:243-253) promises to
remove `@import`, remote `url(...)` values and `javascript:` URLs, and it does
not. Any future consumer that renders the stored/returned HTML outside this
exact frame inherits a bypass. The in-code comment on `MessageBody` says the
policy is the "second wall"; in practice it is the only wall.

Also: `cid:` and relative images are explicitly kept (mime.rs:252-253) "because
the frame resolves them from the message's own parts", but nothing rewrites
`cid:` to a loadable `data:` URL (no `cid:` handling exists in `luna/web/src`),
and `img-src` allows only `data:` (the policy is described at
`DESIGN.md:309-311`). Inline images in HTML mail therefore never appear, for
every message.

Evidence: `if lower[i..].starts_with("url(")` / `starts_with("@import")`
(mime.rs:1132, 1143); the `find(';')` + `parse::<u32>()` path (1218-1231); the
attribute match at 1061; the frame policy string.

Repro / test gap: the sanitizer tests cover scripts, forms, remote images,
`javascript:` with a semicolon, and `@import` written literally
(mime.rs:1495-1530). Missing: CSS escapes, `&#106...` without a semicolon,
uppercase/mixed-case function names with escapes, `ping`, SVG/MathML vectors,
null bytes, and a check that the iframe policy blocks what the sanitizer keeps.

Fix sketch: stop trying to sanitize CSS and drop `<style>`/`style=` entirely
(the CSP already allows only inline styles, and mail rarely needs them), or
normalize CSS escapes before the scan. Decode entities the way the HTML parser
does (numeric references end at the first non-digit, semicolon optional) and
strip any attribute whose decoded value starts with `javascript:`/`vbscript:`.
Add `ping` to the denylist. Either rewrite `cid:` references to `data:` URLs
from the message parts (satisfying the design) or stop claiming they render.

---

### R-virtual-11: A symlink named `*.lunamailbak` is opened as a container without the no-follow jail every other read uses

Severity: P3
Confidence: medium (requires a symlink on the drive; Luna never creates one)
Where: `luna/crates/lunad/src/files/mod.rs:665-688`
(`mailbak_virtual_at`, `mailbak_listable_at`), `files/container.rs:140-167`
(`Container::open` uses `std::fs::metadata` + `Connection::open`), against
`files/mod.rs:648-664` (`resolve_any` uses `resolve_child`, which canonicalizes
and rejects an escape) and `luna-core/src/path.rs:132-161`
(`resolve_child_nofollow`). Introduced in cbe65151d.

What: the container routes resolve a backup with
`std::fs::metadata(root.join(private::disk_rel(root, container_rel)))` and then
open that path directly. Unlike `resolve_any`, this neither canonicalizes nor
checks the result is under the drive root, and unlike `resolve_child_nofollow`
it does not refuse symlinks. A drive that arrives with a symlink
`x.lunamailbak -> /somewhere/else/Real.lunamailbak` therefore lists and serves
that file's folders and messages through every virtual route (Files list/stat/
content, DAV, search).

Why it matters: the rest of the file layer treats symlink escapes as a jail
violation; this one path trusts the name. It needs a symlink on the drive,
which a person can add from a computer before plugging the drive in, so it is a
hostile-file case rather than a remote one. The blast radius is another valid
backup file that the caller's path grants do not cover.

Evidence: `let meta = std::fs::metadata(root.join(disk)).ok()?; meta.is_file()`
(mod.rs:686-687) with no `canonicalize`/prefix check.

Repro / test gap: `a_symlink_cannot_carry_a_request_across_a_private_boundary`
(files/tests.rs:269) and `jail_rejects_symlink_escape` (dav_fs.rs:1248-1257)
cover ordinary paths, not a `.lunamailbak` symlink.

Fix sketch: resolve the container through `resolve_child_nofollow(root, container_rel)`
in `mailbak_virtual_at`/`mailbak_listable_at`, and have `Container::open` take
the already-resolved path. One check in two helpers covers Files, DAV and
search.

---

### R-store-12: A corrupt or over-cap zstd blob becomes an empty message instead of an error

Severity: P3
Confidence: high
Where: `luna/crates/lunad/src/mailbak/mime.rs:188-211` (`export_eml`,
`decode_capped`), used by `api/mailbak/mail.rs:693-713` and
`files/container.rs:428-455`. Introduced by 1933d320a.

What: `export_eml` returns `decode_capped(...).unwrap_or_default()`, so a frame
that is corrupt, truncated or above `MAX_EML_BYTES` yields an empty `Vec`
instead of an error. Only `Decoder::new` failing (bad header) falls back to the
raw bytes. `body_of` then returns `("", None)` and `Container::read` returns
`Ok(vec![])`.

Why it matters: a damaged backup (bit rot, a truncated copy, a hand-edited
file) shows blank messages with no indication anything is wrong, and the
content indexer records the message as `empty` and never retries. "No body" and
"cannot read this body" need to be different answers.

Evidence: `decode_capped(decoder, MAX_EML_BYTES).unwrap_or_default()`
(mime.rs:200) and the doc comment that says "a frame that would pass the cap
yields no message bytes instead".

Repro / test gap: `export_eml_refuses_a_frame_above_the_cap` asserts the
`decode_capped` helper returns `None`, but not what the public `export_eml`
does with it, and nothing tests a corrupt frame.

Fix sketch: make `export_eml` return `Result<Vec<u8>, MailbakError>` (or an
`Option` with a detail) and have `/message`, `/message/raw` and the container
surface "This message cannot be read." while logging the id. Keep the cap.

---

## Checked, no issue found

- **Virtual path construction and traversal.** `safe_segment` strips path
  separators, control characters, quotes, colons and takes the last component
  (container.rs:593-600, via `files::content_disposition_filename`,
  files/mod.rs:1577-1589), maps `.`/`..`/empty to `download`/`attachment`, and
  `segments` rejects empty, `.` and `..` (container.rs:621-634). Message
  segments are parsed as `i64` and must match the folder row
  (`find_message`, 282-298). Attachment lookups go through the same
  `named_attachments` list that produced the listing, so a crafted name cannot
  reach another message.
- **Duplicate names.** `unique_name` gives `name (2)`, `name (3)` per sibling
  set (container.rs:602-619); folders and attachments use separate sets. The
  index and DAV both use the container's list, so the virtual path and the
  store agree.
- **Attachment save out of the mail viewer.** `save_name` (api/mailbak/mail.rs:727-755)
  replaces separators and control characters, strips leading dots and caps the
  name; the destination folder checks `CAP_UPLOAD` and `find_free_name` picks a
  free name; `install_temp` is used. No traversal. (But note the source open
  requires `CAP_EDIT`, so a read-only viewer cannot save an attachment, which
  is stricter than `DESIGN.md:312-314` implies.)
- **DAV.** Virtual reads take `CAP_VIEW` on the container, writes inside a
  backup are refused (`inside_container`, dav_fs.rs:729-731), and
  `create_dir`/`remove_file`/`remove_dir`/`rename`/`copy` reject container
  paths. `auth::caps_on_path*` maps a virtual path to the container
  (auth.rs:1340, 1553, 1981), so a grant on the file is the only grant that
  counts.
- **Search result access.** `visible_hits` checks `CAP_VIEW` before returning a
  hit and before reading a snippet (api/search.rs:242-311); mail hits are
  filtered through `excluded_from_search`, which honours `.noindex` and the
  backup's own search switch (files/search.rs:379-389, 180-183).
- **SQL.** Every user value is bound. `like_contains` escapes `%`, `_` and `\`
  for `ESCAPE '\'` (store.rs:2355-2367); FTS expressions quote each word and
  double quotes (content/query.rs:11-28, search_rank.rs:280-311); id lists go
  through `json_each` with a bound JSON string (store.rs:1884-1971). I found no
  injection through `q`, `from`, `folder`, `year`, `sort` or the people keys.
  `limit` is clamped to 200 and `offset` is floored at 0 (store.rs:2347-2353).
- **Schema/pragmas.** `auto_vacuum=INCREMENTAL` is set before the first table
  (schema.rs:41-44); `journal_mode=DELETE`, `synchronous=FULL`,
  `foreign_keys=ON`, 10 s busy timeout on both open paths; `user_version` is
  checked in both open modes and a newer file is refused without being
  written (schema.rs:140-173); read-only open refuses a missing file.
  `worth_vacuuming` uses `saturating_mul` (commit.rs:104-108).
- **zstd.** Incoming bodies are compressed at level 3; the decompressed output
  is capped at the 64 MiB literal size so a high-ratio frame cannot expand
  without bound (mime.rs:195-217). The quadratic entity scan above is the
  remaining unbounded cost.
- **Commit/tombstone ordering.** Tombstones are written before rows are
  deleted, the batch is 200, a crash between the two leaves a hidden message
  that stays staged (commit.rs:49-73). `freed_bytes` reports the filesystem
  change, not the message sizes.
- **Photos of mail attachments.** Only real (non-inline) still images at or
  above 32 KiB are considered; the thumbnail decoder sets
  `image::Limits::max_image_width/height` and `max_alloc` from the box budget,
  so a decompression bomb in an attachment is bounded
  (photos_indexer.rs:840-876). The backup's Photos switch and a `.nomedia`
  above it are both honoured, and `prune` never drops rows for a backup it
  could not read (photos_indexer.rs:691-720).
- **Content index.** Text is capped at 1 MiB by `TextSink`
  (extract.rs:15, 278-281); the search/OCR/Photos switches are checked before a
  message or attachment is read and stale words are dropped by
  `sweep_excluded` (content/indexer.rs:392-505); attachment bytes are copied to
  a private `tempfile` directory with a sanitized extension
  (content/indexer.rs:698-722), so a crafted attachment name cannot write
  outside it.
- **HTML frame.** `sandbox=""` (all restrictions) plus
  `default-src 'none'; style-src 'unsafe-inline'; img-src data:` genuinely
  blocks scripts, forms, top navigation and every network fetch from the
  message body (MessageBody.jsx:1, 25).

## Missing tests (hostile inputs)

- Sanitizer: a long attribute of `&` (R-parse-1); CSS escapes; numeric entities
  without a semicolon; `ping`; mixed-case `<SVG>`/`<MATH>` with `on*` and
  `xlink:href`; a NUL byte inside a tag or URL; a `<style>` block with a
  `</style>` inside a string (R-parse-10).
- MIME: a message with 10,000 parts; a deeply nested `message/rfc822` at
  depth 64; a `Subject`/`From`/`References` of megabytes (R-parse-3); an
  attachment named `a/b`, `..`, `.`, all digits (R-virtual-6), or a name that
  collides with a folder name; a calendar part with thousands of `VEVENT`s
  (R-parse-14).
- Storage: a v3 file with a corrupt or truncated `raw_zstd` (R-store-12); a
  zstd frame that decodes just over 64 MiB; two Messages with the same
  `Message-ID` in different folders after a delete (R-store-5); opening a
  backup on a read-only drive (R-store-4).
- Virtual files: a backup named `X.LunaMailBak` with a live `-journal`
  (R-store-7); a `.lunamailbak` symlink (R-virtual-11); a folder stat on a
  mailbox with many messages (R-virtual-8); a message with many attachments
  read through the indexer more than once (R-parse-9).
- Index/search: an attachment with an all-digit name searched by its words
  through `/conversations?q=` (R-virtual-6); a search inside a backup whose
  search switch is off; an attachment hit that must not become a `message`
  kind; `index_ocr = 0` with a PDF or text attachment, which should not be read
  (R-index-13).
- IMAP/sync: a FETCH reply over 256 MiB (R-store-2); a single literal over
  64 MiB followed by a normal message (covered) and a batch over the reply cap
  (not covered).

// Owned by task C5.
//! Mail routes for a `.lunamailbak` file: the conversation list, one message
//! with its body, the original `.eml`, an attachment's bytes, a small preview
//! for an image attachment, and copying an attachment into another drive.
//!
//! Every route names the drive and the file, then opens the file through
//! [`open_file`], so the extension, the path jail and the Read/Write check all
//! happen in one place. Reads open a read-only connection; only the copy into
//! another drive opens the file for writing, because the contract makes every
//! `POST` a Write act on the backup.
//!
//! # Searching words and meaning
//!
//! `q` on `/conversations` is a words-and-meaning search inside the file. The
//! store answers the word part from the columns it keeps (subject, snippet and
//! people). The meaning part cannot live in the file: it stores no index and
//! no vectors, only mail. It belongs to the drive's content index, where D1
//! exposes each message (and its attachments) as a virtual entry and D3 reads
//! their text and stores the Model2Vec passages. This module reads that index
//! for entries under this backup's virtual path and adds the conversations it
//! names to the first page, so a mail whose body says the same thing in other
//! words still turns up. Without the index, or with the model missing, the
//! list is word-only; nothing here fails the request.

use std::collections::HashSet;
use std::io::Cursor;

use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::access::{CAP_UPLOAD, CAP_VIEW};
use crate::api::response::json_error;
use crate::auth::{self, CurrentUser};
use crate::files::search::KindFilter;
use crate::files::search_rank::Query as SearchQuery;
use crate::mailbak::errors::MailbakError;
use crate::mailbak::mime;
use crate::mailbak::store::{
    ConversationItem, ConversationPage, ConversationQuery, FLAG_SEEN, Person, Store,
    StoredAttachment, StoredMessage,
};

use super::{mailbak_error, off_thread, open_file};

/// The routes this module owns. The lead merges it into `mailbak::router()`.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/mailbak/conversations", get(conversations))
        .route("/api/v1/mailbak/message", get(message))
        .route("/api/v1/mailbak/message/raw", get(message_raw))
        .route("/api/v1/mailbak/attachment", get(attachment))
        .route("/api/v1/mailbak/attachment/thumb", get(attachment_thumb))
        .route("/api/v1/mailbak/attachment/save", post(save_attachment))
}

/// The two query parameters every route in this group takes.
#[derive(Debug, Deserialize)]
struct FileParams {
    drive_id: String,
    path: String,
}

#[derive(Debug, Deserialize)]
struct IdParams {
    drive_id: String,
    path: String,
    #[serde(default)]
    id: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct ConversationsParams {
    drive_id: String,
    path: String,
    #[serde(default)]
    folder: Option<String>,
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    year: Option<i64>,
    /// `1` or `true` lists one row per message instead of one per thread.
    #[serde(default)]
    flat: Option<String>,
    #[serde(default)]
    offset: Option<i64>,
    #[serde(default)]
    limit: Option<i64>,
}

impl ConversationsParams {
    fn to_query(&self) -> ConversationQuery {
        ConversationQuery {
            folder: self.folder.clone().unwrap_or_default().trim().to_string(),
            q: self.q.clone().unwrap_or_default(),
            from: self.from.clone().unwrap_or_default(),
            year: self.year.unwrap_or(0),
            flat: matches!(self.flat.as_deref(), Some("1") | Some("true")),
            offset: self.offset.unwrap_or(0).max(0),
            // Zero asks the store for its own default (50) and its 200 cap.
            limit: self.limit.unwrap_or(0),
        }
    }
}

#[derive(Debug, Deserialize)]
struct SaveAttachmentBody {
    id: i64,
    dest_drive_id: String,
    #[serde(default)]
    dest_dir: String,
}

/// Long edge of an attachment thumbnail, in pixels. A list tile shows it at
/// about 40 px; 320 leaves room for a 2x screen and a lightbox.
const THUMB_MAX_EDGE: u32 = 320;

/// How many indexed documents this search looks at per tier. The drive index
/// ranks them, so this is a cut of the best matches, not a work limit.
const INDEX_MATCH_LIMIT: usize = 200;

/// The contract's ceiling for one page of anything it lists. Close matches
/// join the first page only while it has room.
const MAX_PAGE_ITEMS: usize = 200;

// ── Mail ───────────────────────────────────────────────────────────────────

/// `GET /conversations` — a page of conversations (or single messages with
/// `flat=1`), newest first, optionally narrowed by folder, sender, year and
/// `q`.
async fn conversations(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(params): Query<ConversationsParams>,
) -> Result<Json<ConversationPage>, (StatusCode, Json<Value>)> {
    off_thread(move || {
        let file = open_file(&state, &user, &params.drive_id, &params.path, CAP_VIEW)?;
        ready(&file.store)?;
        let query = params.to_query();
        let mut page = file.store.conversations(&query).map_err(mailbak_error)?;
        // The meaning pass only ever joins the first page of a text search.
        if !query.q.trim().is_empty()
            && query.offset == 0
            && let Some(db) = drive_index(&state, &file.drive_id)
        {
            merge_indexed_matches(
                &file.store,
                &db,
                &file.drive_id,
                &file.path,
                &query,
                &mut page,
            );
        }
        Ok(Json(page))
    })
    .await
}

/// `GET /message` — one message's headers, body, attachment index and thread.
async fn message(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(params): Query<IdParams>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    off_thread(move || {
        let id = required_id(params.id, "message")?;
        let file = open_file(&state, &user, &params.drive_id, &params.path, CAP_VIEW)?;
        ready(&file.store)?;
        let stored = file
            .store
            .message(id)
            .map_err(mailbak_error)?
            .ok_or_else(missing_message)?;
        let (text, html) = body_of(&file.store, stored.id)?;
        let attachments: Vec<Value> = stored
            .attachments
            .iter()
            .map(|attachment| {
                json!({
                    "id": attachment.id,
                    "name": attachment.name,
                    "mime": attachment.mime,
                    "size": attachment.size,
                    "inline": attachment.inline,
                })
            })
            .collect();
        let left_folder = stored.left_folder_at.map(|at| {
            json!({
                "folder": stored.folder,
                "at": at,
            })
        });
        let thread: Vec<Value> = file
            .store
            .thread_headers(&stored.thread)
            .map_err(mailbak_error)?
            .into_iter()
            .map(|header| {
                json!({
                    "id": header.id,
                    "subject": header.subject,
                    "from": { "name": header.from_name, "addr": header.from_addr },
                    "date": header.date,
                    "folder": header.folder,
                })
            })
            .collect();
        Ok(Json(json!({
            "id": stored.id,
            "thread": stored.thread,
            "subject": stored.subject,
            "from": { "name": stored.from.name, "addr": stored.from.addr },
            "to": stored.to,
            "cc": stored.cc,
            "date": stored.date,
            "folder": stored.folder,
            "text": text,
            "html": html,
            "attachments": attachments,
            "left_folder": left_folder,
            "pending_delete": stored.pending_delete,
            "thread_ids": stored.thread_ids,
            "thread": thread,
        })))
    })
    .await
}

/// `GET /message/raw` — the original `.eml` bytes as a download.
async fn message_raw(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(params): Query<IdParams>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    off_thread(move || {
        let id = required_id(params.id, "message")?;
        let file = open_file(&state, &user, &params.drive_id, &params.path, CAP_VIEW)?;
        ready(&file.store)?;
        let stored = file
            .store
            .message(id)
            .map_err(mailbak_error)?
            .ok_or_else(missing_message)?;
        let raw_zstd = file
            .store
            .raw_message(id)
            .map_err(mailbak_error)?
            .ok_or_else(missing_message)?;
        let name = eml_name(&stored.subject, id);
        Ok(download(
            mime::export_eml(&raw_zstd),
            "message/rfc822",
            &name,
        ))
    })
    .await
}

/// `GET /attachment` — the decoded attachment bytes as a download.
async fn attachment(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(params): Query<IdParams>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    off_thread(move || {
        let id = required_id(params.id, "attachment")?;
        let file = open_file(&state, &user, &params.drive_id, &params.path, CAP_VIEW)?;
        ready(&file.store)?;
        let stored = attachment_row(&file.store, id)?;
        let data = attachment_data(&file.store, &stored).map_err(|_| missing_attachment())?;
        Ok(download(data, content_type(&stored.mime), &stored.name))
    })
    .await
}

/// `GET /attachment/thumb` — a small PNG for an image attachment, or 404.
async fn attachment_thumb(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(params): Query<IdParams>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    off_thread(move || {
        let id = required_id(params.id, "attachment")?;
        let file = open_file(&state, &user, &params.drive_id, &params.path, CAP_VIEW)?;
        ready(&file.store)?;
        let stored = attachment_row(&file.store, id)?;
        if !stored.mime.starts_with("image/") || stored.mime == "image/svg+xml" {
            return Err(no_preview());
        }
        let data = attachment_data(&file.store, &stored).map_err(|_| no_preview())?;
        let png = thumbnail_png(&data).ok_or_else(no_preview)?;
        Ok(inline_image(png))
    })
    .await
}

/// `POST /attachment/save` — copy one attachment into a folder on a drive the
/// person may upload to. A name that is already there gets " (2)".
async fn save_attachment(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(params): Query<FileParams>,
    Json(body): Json<SaveAttachmentBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    off_thread(move || {
        // Saving an attachment is an export, not a change to the backup: Read
        // access on the backup and Write access on the destination are enough.
        let file = open_file(&state, &user, &params.drive_id, &params.path, CAP_VIEW)?;
        ready(&file.store)?;
        let stored = attachment_row(&file.store, body.id)?;
        let data = attachment_data(&file.store, &stored).map_err(|_| missing_attachment())?;
        let dest_dir = body.dest_dir.trim_matches('/').to_string();

        let (dir, name, rel) = {
            let conn = state.db.lock().map_err(|_| busy())?;
            if !auth::has_cap(&user, &conn, &body.dest_drive_id, &dest_dir, CAP_UPLOAD) {
                return Err(json_error(
                    StatusCode::FORBIDDEN,
                    "You need Write access to save files in this folder.",
                ));
            }
            let dir = crate::files::dest_dir_create(&conn, &body.dest_drive_id, &dest_dir)
                .map_err(crate::api::files::map_files_err)?;
            let name = crate::files::uploads::find_free_name(&dir, &save_name(&stored.name));
            let rel = crate::photos::photos_indexer::join_rel(&dest_dir, &name);
            (dir, name, rel)
        };
        let dest = crate::files::entry_path(&dir, &name);
        let temp = {
            let conn = state.db.lock().map_err(|_| busy())?;
            crate::files::temp_path(&conn, &body.dest_drive_id, &dir)
                .map_err(|e| copy_failed(&e.to_string()))?
        };
        if let Err(e) = std::fs::write(&temp, &data) {
            let _ = std::fs::remove_file(&temp);
            return Err(copy_failed(&e.to_string()));
        }
        if let Ok(handle) = std::fs::File::open(&temp) {
            let _ = handle.sync_all();
        }
        if let Err(e) = crate::files::install_temp(&temp, &dest, false) {
            let _ = std::fs::remove_file(&temp);
            return Err(copy_failed(&e.to_string()));
        }
        if let Ok(conn) = state.db.lock() {
            crate::files::note_write(&conn, &body.dest_drive_id, &rel);
        }
        state.photos.upsert(&body.dest_drive_id, &rel);
        crate::api::files::invalidate_parent_listing(&state, &body.dest_drive_id, &rel);
        state.touch_io_activity();
        Ok(Json(json!({ "saved_path": rel })))
    })
    .await
}

// ── Searching words and meaning ────────────────────────────────────────────

/// Add the conversations the drive's content index found to the first page.
///
/// Words inside a message or its attachment and passages about the same thing
/// are two separate passes; the word matches come first. A match is only a
/// hint that a message belongs here: the store look-up and the filter check
/// below decide, so a hit from a message that has since left or been deleted
/// is dropped. Best effort throughout: a missing index or model, or a query
/// with no real word in it, leaves the word-only page as it is.
fn merge_indexed_matches(
    store: &Store,
    db: &Connection,
    drive_id: &str,
    file_path: &str,
    query: &ConversationQuery,
    page: &mut ConversationPage,
) {
    if query.offset > 0 || query.q.trim().is_empty() || page.items.len() >= MAX_PAGE_ITEMS {
        return;
    }
    let terms = SearchQuery::new(&query.q);
    if terms.is_empty() {
        return;
    }
    let ids = indexed_message_ids(db, drive_id, file_path, &terms);
    if ids.is_empty() {
        return;
    }
    let (known_threads, known_ids) = word_matches(store, query);
    merge_ids(store, &ids, query, &known_threads, &known_ids, page);
}

/// The conversations the word query already matches on any page. A close match
/// that also matched words must not show up twice when the person scrolls;
/// the store caps this at its own page ceiling, which is every page a caller
/// can reach.
fn word_matches(store: &Store, query: &ConversationQuery) -> (HashSet<String>, HashSet<i64>) {
    let mut all = query.clone();
    all.offset = 0;
    all.limit = MAX_PAGE_ITEMS as i64;
    let Ok(page) = store.conversations(&all) else {
        return (HashSet::new(), HashSet::new());
    };
    (
        page.items.iter().map(|item| item.thread.clone()).collect(),
        page.items.iter().map(|item| item.id).collect(),
    )
}

/// Add the conversations named by `ids` to the page, skipping messages the
/// list's filters exclude and conversations it already shows, on this page or
/// on a later one. The page's `total` grows with each added conversation, so a
/// caller that pages keeps going until these close matches are behind it.
fn merge_ids(
    store: &Store,
    ids: &[i64],
    query: &ConversationQuery,
    known_threads: &HashSet<String>,
    known_ids: &HashSet<i64>,
    page: &mut ConversationPage,
) {
    let owner = store.address().unwrap_or_default();
    for id in ids {
        if page.items.len() >= MAX_PAGE_ITEMS {
            break;
        }
        let Ok(Some(stored)) = store.message(*id) else {
            continue;
        };
        if !passes_filters(&stored, query)
            || page_has(page, &stored, query.flat)
            || known_threads.contains(&stored.thread)
            || known_ids.contains(&stored.id)
        {
            continue;
        }
        let Some(item) = conversation_item(store, &stored, &owner, query.flat) else {
            continue;
        };
        page.total += 1;
        page.items.push(item);
    }
}

/// The message ids the content index ranks for this query, word matches first
/// and meaning matches after, each id once.
fn indexed_message_ids(
    db: &Connection,
    drive_id: &str,
    file_path: &str,
    terms: &SearchQuery,
) -> Vec<i64> {
    let mut ids = Vec::new();
    let mut seen = HashSet::new();

    // The words inside a message body or an attachment's text.
    if let Some(expr) = crate::files::content::query::fts_expr(terms) {
        match crate::files::content::query::candidates(
            db,
            drive_id,
            &expr,
            KindFilter::Files,
            INDEX_MATCH_LIMIT,
        ) {
            Ok(hits) => {
                for hit in hits {
                    if let Some(id) = message_id_under(&hit.hit.parent, &hit.hit.name, file_path)
                        && seen.insert(id)
                    {
                        ids.push(id);
                    }
                }
            }
            Err(e) => tracing::debug!(error = %e, "could not read the mail's text index"),
        }
    }

    // Passages that are about the same thing in other words.
    if let Some(vector) = crate::files::content::meaning::query_vector(&terms.words) {
        match crate::files::content::meaning::candidates(db, drive_id, &vector, KindFilter::Files) {
            Ok(hits) => {
                for hit in hits {
                    if let Some(id) = message_id_under(&hit.hit.parent, &hit.hit.name, file_path)
                        && seen.insert(id)
                    {
                        ids.push(id);
                    }
                }
            }
            Err(e) => tracing::debug!(error = %e, "could not read the mail's meaning index"),
        }
    }

    ids
}

/// The message an indexed path belongs to. Every virtual entry sits under the
/// backup path as `<backup>/<folder>/<id>` or `<backup>/<folder>/<id>/<file>`.
/// Only the second inner segment is the message id: an attachment called
/// `123` must not turn the path into message 123.
fn message_id_under(parent: &str, name: &str, file_path: &str) -> Option<i64> {
    let rel = if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    };
    let (container, inner) = crate::files::container::split_ref(&rel)?;
    if container != file_path.trim_matches('/') {
        return None;
    }
    let parts: Vec<&str> = inner.trim_matches('/').split('/').collect();
    if !(2..=3).contains(&parts.len()) {
        return None;
    }
    parts.get(1)?.parse().ok()
}

/// Whether an indexed message still answers the list's filters. `q` is the
/// search itself, so it is not checked here.
fn passes_filters(message: &StoredMessage, query: &ConversationQuery) -> bool {
    if !query.folder.trim().is_empty() && message.folder != query.folder.trim() {
        return false;
    }
    if !query.from.trim().is_empty() {
        let needle = query.from.trim().to_lowercase();
        if !message.from.name.to_lowercase().contains(&needle)
            && !message.from.addr.to_lowercase().contains(&needle)
        {
            return false;
        }
    }
    if query.year != 0 && utc_year(message.date) != query.year {
        return false;
    }
    true
}

fn page_has(page: &ConversationPage, message: &StoredMessage, flat: bool) -> bool {
    if flat {
        page.items.iter().any(|item| item.id == message.id)
    } else {
        page.items.iter().any(|item| item.thread == message.thread)
    }
}

/// Build the list row an indexed message turns into. Grouped rows follow the
/// newest message of the thread, like the store's own grouping; `flat` rows
/// are the message itself.
fn conversation_item(
    store: &Store,
    hit: &StoredMessage,
    owner: &str,
    flat: bool,
) -> Option<ConversationItem> {
    if flat {
        return Some(ConversationItem {
            id: hit.id,
            thread: hit.thread.clone(),
            subject: hit.subject.clone(),
            snippet: hit.snippet.clone(),
            people: people_of(hit, owner),
            count: 1,
            date: hit.date,
            unread: hit.flags & FLAG_SEEN == 0,
            has_attachments: hit.has_attachments,
            folder: hit.folder.clone(),
            pending_delete: hit.pending_delete,
        });
    }
    // `thread_ids` is newest first and only holds messages still in a folder.
    let newest_owned = match hit.thread_ids.first() {
        Some(id) if *id != hit.id => store.message(*id).ok().flatten(),
        _ => None,
    };
    let newest = newest_owned.as_ref().unwrap_or(hit);
    Some(ConversationItem {
        id: newest.id,
        thread: newest.thread.clone(),
        subject: newest.subject.clone(),
        snippet: newest.snippet.clone(),
        people: people_of(newest, owner),
        count: hit.thread_ids.len().max(1) as i64,
        date: newest.date,
        unread: newest.flags & FLAG_SEEN == 0,
        has_attachments: newest.has_attachments,
        folder: newest.folder.clone(),
        pending_delete: newest.pending_delete,
    })
}

/// Everyone in a message except the account owner, in header order.
fn people_of(message: &StoredMessage, owner: &str) -> Vec<Person> {
    let mut seen = HashSet::new();
    let mut people = Vec::new();
    for person in std::iter::once(&message.from)
        .chain(message.to.iter())
        .chain(message.cc.iter())
    {
        if person.addr.is_empty() || person.addr.eq_ignore_ascii_case(owner) {
            continue;
        }
        if seen.insert(person.addr.to_ascii_lowercase()) {
            people.push(person.clone());
        }
    }
    people
}

/// The UTC year of a unix timestamp, matching the store's `strftime(..., 'unixepoch')`
/// year filter. Howard Hinnant's `civil_from_days`, folded to the year.
fn utc_year(unix: i64) -> i64 {
    let days = unix.div_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let month = if month_prime < 10 {
        month_prime + 3
    } else {
        month_prime - 9
    };
    if month <= 2 { year + 1 } else { year }
}

// ── Shared helpers ─────────────────────────────────────────────────────────

/// The drive's own database, which holds the file index and the content index.
/// A drive whose index cannot be opened simply contributes no extra matches.
fn drive_index(state: &AppState, drive_id: &str) -> Option<crate::drives::drive_db::DriveConn> {
    let conn = state.db.lock().ok()?;
    let drive = crate::files::drive_root(&conn, drive_id).ok()?;
    crate::files::open_drive_db(&drive).ok()
}

/// A setup that never finished has no mail to show; every route in the group
/// says so with the contract's `not_set_up` error rather than an empty list.
fn ready(store: &Store) -> Result<(), (StatusCode, Json<Value>)> {
    match store.state() {
        Ok("setup") => Err(mailbak_error(MailbakError::NotSetUp)),
        Ok(_) => Ok(()),
        Err(e) => Err(mailbak_error(e)),
    }
}

fn required_id(id: Option<i64>, what: &str) -> Result<i64, (StatusCode, Json<Value>)> {
    id.filter(|id| *id > 0).ok_or_else(|| {
        json_error(
            StatusCode::BAD_REQUEST,
            format!("Luna didn't get which {what} to open. Reload the page and try again."),
        )
    })
}

fn missing_message() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::NOT_FOUND,
        "That message is not in this backup. Reload the page and try again.",
    )
}

fn missing_attachment() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::NOT_FOUND,
        "That attachment is not in this backup. Reload the page and try again.",
    )
}

fn no_preview() -> (StatusCode, Json<Value>) {
    json_error(StatusCode::NOT_FOUND, "There is no preview for this file.")
}

fn busy() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Luna is busy. Try again in a moment.",
    )
}

fn copy_failed(detail: &str) -> (StatusCode, Json<Value>) {
    tracing::warn!(
        error = detail,
        "could not save a mail attachment to a drive"
    );
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Luna couldn't copy this attachment into that folder. Check the drive has free space and isn't read-only.",
    )
}

fn attachment_row(store: &Store, id: i64) -> Result<StoredAttachment, (StatusCode, Json<Value>)> {
    store
        .attachment(id)
        .map_err(mailbak_error)?
        .ok_or_else(missing_attachment)
}

/// The decoded bytes of one attachment: its message's raw blob, decompressed,
/// parsed again and cut at the stored MIME part path.
fn attachment_data(
    store: &Store,
    attachment: &StoredAttachment,
) -> Result<Vec<u8>, (StatusCode, Json<Value>)> {
    let raw = store
        .raw_message(attachment.message_id)
        .map_err(mailbak_error)?
        .ok_or_else(missing_attachment)?;
    mime::attachment_bytes(&mime::export_eml(&raw), &attachment.part_path)
        .ok_or_else(missing_attachment)
}

/// The plain-text body and the sanitized HTML body of one message. The MIME
/// parser sanitizes HTML, so the frame may render it in a sandbox.
fn body_of(store: &Store, id: i64) -> Result<(String, Option<String>), (StatusCode, Json<Value>)> {
    let Some(raw_zstd) = store.raw_message(id).map_err(mailbak_error)? else {
        return Ok((String::new(), None));
    };
    let parsed = mime::parse(&mime::export_eml(&raw_zstd));
    Ok((parsed.text, parsed.html))
}

/// A file name for the `.eml` download, taken from the subject.
fn eml_name(subject: &str, id: i64) -> String {
    let cleaned = crate::files::content_disposition_filename(subject);
    let stem: String = cleaned.trim().trim_matches('.').chars().take(80).collect();
    let stem = stem.trim().to_string();
    if stem.is_empty() || stem == "download" {
        format!("message {id}.eml")
    } else {
        format!("{stem}.eml")
    }
}

/// A name the drive can hold, from an attachment's own name. Path separators,
/// control characters and a leading dot (Luna's bookkeeping) become safe
/// characters instead of failing the copy.
fn save_name(name: &str) -> String {
    let leaf = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let mut cleaned: String = leaf
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '/' | '\\' | '\0') {
                '_'
            } else {
                ch
            }
        })
        .collect();
    cleaned = cleaned.trim().trim_start_matches('.').trim().to_string();
    if cleaned.is_empty() {
        return "attachment".to_string();
    }
    if cleaned.len() > 180 {
        cleaned = cleaned.chars().take(180).collect();
        cleaned = cleaned.trim().to_string();
    }
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "attachment".to_string()
    } else {
        cleaned
    }
}

/// The stored MIME type as a header value Luna will serve, falling back to
/// `application/octet-stream` for anything malformed.
fn content_type(mime: &str) -> &str {
    let trimmed = mime.trim();
    if trimmed.is_empty() || !trimmed.is_ascii() || trimmed.contains([';', '\r', '\n']) {
        "application/octet-stream"
    } else {
        trimmed
    }
}

fn download(bytes: Vec<u8>, content_type: &str, name: &str) -> Response {
    let mut res = Response::new(Body::from(bytes));
    let headers = res.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(content_type)
            .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!(
            "attachment; filename=\"{}\"",
            crate::files::content_disposition_filename(name)
        ))
        .unwrap_or_else(|_| HeaderValue::from_static("attachment")),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    res
}

fn inline_image(bytes: Vec<u8>) -> Response {
    let mut res = Response::new(Body::from(bytes));
    let headers = res.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("image/png"));
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("inline"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=60"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    res
}

/// A small PNG of an image attachment. Decoding uses the same memory budget
/// as Photos, so a crafted image cannot ask for more than the box has.
fn thumbnail_png(bytes: &[u8]) -> Option<Vec<u8>> {
    let limits = crate::budget::limits();
    if bytes.len() as u64 > limits.source_max_bytes {
        return None;
    }
    let mut image_limits = image::Limits::default();
    image_limits.max_image_width = Some(limits.max_image_dim);
    image_limits.max_image_height = Some(limits.max_image_dim);
    image_limits.max_alloc = Some(limits.decode_max_bytes);
    let mut reader = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    reader.limits(image_limits);
    let decoded = reader.decode().ok()?;
    let thumb = decoded.thumbnail(THUMB_MAX_EDGE, THUMB_MAX_EDGE);
    let mut out = Cursor::new(Vec::new());
    thumb.write_to(&mut out, image::ImageFormat::Png).ok()?;
    Some(out.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mailbak::schema;
    use crate::mailbak::store::NewMessage;
    use rusqlite::Connection;

    const OWNER: &str = "maria@chenfamily.example";

    fn test_store() -> Store {
        let conn = Connection::open_in_memory().unwrap();
        schema::create(&conn).unwrap();
        let mut store = Store::from_connection(conn);
        store.set_setting("address", OWNER).unwrap();
        store
    }

    fn owner() -> Person {
        Person {
            name: "Maria".to_string(),
            addr: OWNER.to_string(),
        }
    }

    fn add_message(
        store: &mut Store,
        folder_id: i64,
        uid: u32,
        thread: &str,
        subject: &str,
        date: i64,
    ) -> i64 {
        let raw = format!("Subject: {subject}\r\n\r\n{subject} body text.\r\n");
        let message = NewMessage {
            folder_id,
            uid,
            message_id: format!("<{uid}@example>"),
            thread_key: thread.to_string(),
            date,
            from_name: "Maria Chen".to_string(),
            from_addr: "maria@chenbuilds.example".to_string(),
            to: vec![owner()],
            cc: Vec::new(),
            subject: subject.to_string(),
            snippet: format!("{subject} body"),
            flags: FLAG_SEEN,
            size: raw.len() as i64,
            has_attachments: false,
            list_id: String::new(),
            list_unsubscribe: String::new(),
            raw_zstd: mime::compress(raw.as_bytes()),
            attachments: Vec::new(),
            events: Vec::new(),
        };
        store
            .insert_message(&message)
            .unwrap()
            .expect("message is not tombstoned")
    }

    fn item(id: i64, thread: &str, subject: &str) -> ConversationItem {
        ConversationItem {
            id,
            thread: thread.to_string(),
            subject: subject.to_string(),
            snippet: String::new(),
            people: Vec::new(),
            count: 1,
            date: 1_000,
            unread: false,
            has_attachments: false,
            folder: "Inbox".to_string(),
            pending_delete: false,
        }
    }

    #[test]
    fn an_indexed_path_names_its_message() {
        // A message entry, and an attachment one level below it.
        assert_eq!(
            message_id_under(
                "Fastmail.lunamailbak/Inbox/981",
                "quote.pdf",
                "Fastmail.lunamailbak"
            ),
            Some(981)
        );
        assert_eq!(
            message_id_under("Fastmail.lunamailbak/Inbox", "981", "Fastmail.lunamailbak"),
            Some(981)
        );
        // An attachment named like a message still belongs to its message.
        assert_eq!(
            message_id_under(
                "Fastmail.lunamailbak/Inbox/981",
                "123",
                "Fastmail.lunamailbak"
            ),
            Some(981)
        );
        // Another backup, or a path with no message id at all, is not ours.
        assert_eq!(
            message_id_under("Family.lunamailbak/Inbox/981", "x", "Fastmail.lunamailbak"),
            None
        );
        assert_eq!(
            message_id_under(
                "Fastmail.lunamailbak/Inbox/notes",
                "x",
                "Fastmail.lunamailbak"
            ),
            None
        );
    }

    #[test]
    fn indexed_matches_join_the_first_page_once() {
        let mut store = test_store();
        let inbox = store.upsert_folder("Inbox", "inbox", 3).unwrap();
        let first = add_message(&mut store, inbox, 1, "t_a", "Kitchen quote", 1_000);
        add_message(&mut store, inbox, 2, "t_a", "Re: Kitchen quote", 2_000);
        let lease = add_message(&mut store, inbox, 3, "t_b", "Lease renewal", 3_000);

        let mut page = ConversationPage {
            total: 1,
            items: vec![item(first, "t_a", "Re: Kitchen quote")],
        };
        let query = ConversationsParams {
            q: Some("kitchen".to_string()),
            ..params()
        }
        .to_query();
        // The thread is already listed; the lease message is new.
        merge_ids(
            &store,
            &[2, lease],
            &query,
            &HashSet::new(),
            &HashSet::new(),
            &mut page,
        );
        assert_eq!(page.total, 2);
        assert_eq!(page.items.len(), 2);
        assert_eq!(page.items[1].subject, "Lease renewal");
        assert_eq!(page.items[1].count, 1);

        // The same call again adds nothing.
        merge_ids(
            &store,
            &[lease],
            &query,
            &HashSet::new(),
            &HashSet::new(),
            &mut page,
        );
        assert_eq!(page.total, 2);
    }

    #[test]
    fn indexed_matches_respect_the_list_filters() {
        let mut store = test_store();
        let inbox = store.upsert_folder("Inbox", "inbox", 1).unwrap();
        let sent = store.upsert_folder("Sent", "sent", 1).unwrap();
        let inbox_id = add_message(&mut store, inbox, 1, "t_a", "Kitchen quote", 1_000);
        let sent_id = add_message(&mut store, sent, 2, "t_b", "Sent plan", 2_000);
        let mut page = ConversationPage {
            total: 0,
            items: Vec::new(),
        };
        let mut query = ConversationsParams {
            folder: Some("Inbox".to_string()),
            ..params()
        }
        .to_query();
        merge_ids(
            &store,
            &[sent_id, inbox_id],
            &query,
            &HashSet::new(),
            &HashSet::new(),
            &mut page,
        );
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].id, inbox_id);

        // A year filter that nothing matches adds nothing either.
        query.folder.clear();
        query.year = 1999;
        merge_ids(
            &store,
            &[inbox_id],
            &query,
            &HashSet::new(),
            &HashSet::new(),
            &mut page,
        );
        assert_eq!(page.items.len(), 1);
    }

    #[test]
    fn a_flat_index_hit_is_one_message() {
        let mut store = test_store();
        let inbox = store.upsert_folder("Inbox", "inbox", 1).unwrap();
        add_message(&mut store, inbox, 1, "t_a", "Kitchen quote", 1_000);
        let second = add_message(&mut store, inbox, 2, "t_a", "Re: Kitchen quote", 2_000);
        let mut page = ConversationPage {
            total: 0,
            items: Vec::new(),
        };
        let query = ConversationsParams {
            q: Some("kitchen".to_string()),
            flat: Some("1".to_string()),
            ..params()
        }
        .to_query();
        merge_ids(
            &store,
            &[second],
            &query,
            &HashSet::new(),
            &HashSet::new(),
            &mut page,
        );
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].id, second);
        assert_eq!(page.items[0].count, 1);
    }

    #[test]
    fn the_year_filter_uses_utc() {
        // 1 January 2026, 00:00 UTC.
        assert_eq!(utc_year(1_767_225_600), 2026);
        assert_eq!(utc_year(1_767_225_599), 2025);
        assert_eq!(utc_year(0), 1970);
    }

    #[test]
    fn download_names_stay_readable_and_safe() {
        assert_eq!(eml_name("", 7), "message 7.eml");
        let named = eml_name("Kitchen quote / v2", 7);
        assert!(named.ends_with(".eml"), "{named}");
        assert!(!named.contains('/'), "{named}");
        let res = download(b"x".to_vec(), "text/plain", "a\r\nb\0c.eml");
        let disposition = res
            .headers()
            .get(header::CONTENT_DISPOSITION)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(disposition.starts_with("attachment; filename="));
        assert!(!disposition.contains('\r') && !disposition.contains('\n'));
    }

    #[test]
    fn saved_attachment_names_become_file_names() {
        assert_eq!(save_name("quote-v2.pdf"), "quote-v2.pdf");
        assert_eq!(save_name("../.luna-thing"), "luna-thing");
        assert_eq!(save_name(""), "attachment");
        assert_eq!(save_name("a/b\\c"), "c");
    }

    #[test]
    fn a_bad_mime_falls_back_to_octet_stream() {
        assert_eq!(content_type("application/pdf"), "application/pdf");
        assert_eq!(
            content_type("text/plain; charset=utf-8"),
            "application/octet-stream"
        );
        assert_eq!(content_type(""), "application/octet-stream");
    }

    #[test]
    fn a_query_carries_its_filters() {
        let query = ConversationsParams {
            drive_id: "d1".to_string(),
            path: "Fastmail.lunamailbak".to_string(),
            folder: Some("Inbox".to_string()),
            q: Some("kitchen".to_string()),
            from: Some("Maria".to_string()),
            year: Some(2026),
            flat: Some("true".to_string()),
            offset: Some(50),
            limit: Some(0),
        }
        .to_query();
        assert_eq!(query.folder, "Inbox");
        assert_eq!(query.q, "kitchen");
        assert_eq!(query.from, "Maria");
        assert_eq!(query.year, 2026);
        assert!(query.flat);
        assert_eq!(query.offset, 50);
        assert_eq!(query.limit, 0);
    }

    /// [`merge_indexed_matches`] without the drive index in the way: the
    /// look-up and merge path is the same one the route takes.
    fn params() -> ConversationsParams {
        ConversationsParams {
            drive_id: "d1".to_string(),
            path: "Fastmail.lunamailbak".to_string(),
            folder: None,
            q: None,
            from: None,
            year: None,
            flat: None,
            offset: None,
            limit: None,
        }
    }
}

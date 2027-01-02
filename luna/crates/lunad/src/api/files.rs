use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Extension, Multipart, Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;

use crate::AppState;
use crate::api::response::{json_error, json_error_code};
use crate::files::{self, FileEntry, FilesError};

type ApiError = (StatusCode, Json<Value>);

// A destination folder path never needs to come close to this.
const MAX_PATH_FIELD_BYTES: usize = 4 * 1024;

/// Reads a multipart text field with a hard cap so an oversized field cannot
/// exhaust memory before validation. A mid-stream read error, truncation, or
/// invalid UTF-8 fails the whole field rather than accepting a partial destination.
async fn read_bounded_text(
    field: &mut axum::extract::multipart::Field<'_>,
    max: usize,
) -> Result<String, (StatusCode, Json<Value>)> {
    let mut buf: Vec<u8> = Vec::with_capacity(128);
    while let Some(chunk) = field.chunk().await.map_err(|_| {
        json_error(
            StatusCode::BAD_REQUEST,
            "Luna couldn't read the upload destination.",
        )
    })? {
        if buf.len() + chunk.len() > max {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "That upload destination is too long.",
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    String::from_utf8(buf).map_err(|_| {
        json_error(
            StatusCode::BAD_REQUEST,
            "That upload destination is not valid text.",
        )
    })
}

#[derive(Deserialize)]
struct ListQuery {
    path: Option<String>,
}

#[derive(Deserialize)]
struct FilesListQuery {
    path: Option<String>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
struct ContentQuery {
    path: Option<String>,
    download: Option<String>,
}

#[derive(Deserialize)]
struct UploadQuery {
    path: Option<String>,
    overwrite: Option<String>,
    /// "1" saves a clash as `name (1).ext` beside the existing file.
    keep_both: Option<String>,
    /// Diagram saves name the last live edit in the file, same as EuroOffice
    /// `?coverage=` on an Editor.bin PUT. Absent for every other upload.
    coverage: Option<String>,
}

#[derive(Deserialize)]
struct MkdirBody {
    /// Relative path of the new folder (parent must already exist).
    path: String,
    /// Make the folder private to the person creating it.
    #[serde(default)]
    private: bool,
}

#[derive(Deserialize)]
struct CreateBody {
    /// Relative path of the new empty file (parent must already exist).
    path: String,
    /// Rejected: files are never private items — only folders are. A file
    /// inside a private folder is protected by the folder's boundary.
    #[serde(default)]
    private: bool,
}

#[derive(Deserialize)]
struct RenameBody {
    path: String,
    new_name: String,
}

#[derive(Deserialize)]
struct RestoreBody {
    path: String,
    dest: String,
    #[serde(default)]
    confirm_broaden: bool,
}

#[derive(Deserialize)]
struct PurgeBody {
    path: String,
}

pub fn router() -> Router<AppState> {
    // Multipart is streamed to disk, but the body limit still bounds DoS.
    // Sized from MemAvailable; floor matches the web client's 32 MiB switchover.
    let multipart_max = crate::budget::limits().multipart_upload_bytes;
    Router::new()
        .route("/api/v1/drives/{id}/files", get(list).delete(delete_entry))
        .route("/api/v1/drives/{id}/files/stat", get(stat_entry))
        .route("/api/v1/drives/{id}/files/resolve", get(resolve_entry))
        .route(
            "/api/v1/drives/{id}/files/photos-excluded",
            get(photos_excluded_get).put(photos_excluded_put),
        )
        .route("/api/v1/drives/{id}/files/mkdir", post(mkdir_entry))
        .route("/api/v1/drives/{id}/files/create", post(create_entry))
        .route("/api/v1/drives/{id}/files/rename", post(rename_entry))
        .route("/api/v1/drives/{id}/files/restore", post(restore_entry))
        .route("/api/v1/drives/{id}/files/purge", post(purge_entry))
        .route(
            "/api/v1/me/recents",
            get(get_recents).post(record_recent).delete(delete_recent),
        )
        .route("/api/v1/drives/{id}/files/content", get(content))
        .route(
            "/api/v1/drives/{id}/files/upload",
            post(upload).layer(DefaultBodyLimit::max(multipart_max)),
        )
}

/// Read size for streamed downloads. Each read is a hop to the blocking
/// pool; tokio's 4 KiB default meant ~27k hops a second at LAN speed on a
/// 4-core Atom.
pub(crate) const STREAM_CHUNK: usize = 256 * 1024;

/// Runs drive-touching work off the async runtime so a slow or hung drive
/// stalls one request, not every connection.
pub(crate) async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, (StatusCode, Json<Value>)> + Send + 'static,
) -> Result<T, (StatusCode, Json<Value>)> {
    tokio::task::spawn_blocking(f).await.unwrap_or_else(|_| {
        Err(json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't read that. Try again.",
        ))
    })
}

/// Zero-allocation case-insensitive comparison for sorting directory previews.
fn cmp_ignore_case(a: &str, b: &str) -> std::cmp::Ordering {
    let mut a_chars = a.chars().flat_map(char::to_lowercase);
    let mut b_chars = b.chars().flat_map(char::to_lowercase);
    loop {
        match (a_chars.next(), b_chars.next()) {
            (Some(ac), Some(bc)) => match ac.cmp(&bc) {
                std::cmp::Ordering::Equal => continue,
                ord => return ord,
            },
            (None, Some(_)) => return std::cmp::Ordering::Less,
            (Some(_), None) => return std::cmp::Ordering::Greater,
            (None, None) => return std::cmp::Ordering::Equal,
        }
    }
}

fn cmp_preview_entry(a: &FileEntry, b: &FileEntry) -> std::cmp::Ordering {
    let a_name = a.original_name.as_deref().unwrap_or(&a.name);
    let b_name = b.original_name.as_deref().unwrap_or(&b.name);
    a.hidden
        .cmp(&b.hidden)
        .then_with(|| (a.kind != "dir").cmp(&(b.kind != "dir")))
        .then_with(|| cmp_ignore_case(a_name, b_name))
        .then_with(|| a_name.cmp(b_name))
}

/// Caps a directory listing when a caller asks for a bounded preview (`?limit=N`).
/// When truncation happens, visible entries stay ahead of dotfiles and folders
/// stay first (matching the browser's default A-Z order), and `X-Luna-Truncated: 1`
/// tells the client a full fetch is still needed when the user opens the folder.
fn apply_list_limit(entries: &mut Vec<FileEntry>, limit: Option<usize>) -> HeaderMap {
    let mut headers = HeaderMap::new();
    let Some(max) = limit.filter(|&n| n > 0) else {
        return headers;
    };
    if entries.len() > max {
        entries.select_nth_unstable_by(max, cmp_preview_entry);
        entries.truncate(max);
        entries.sort_by(cmp_preview_entry);
        headers.insert(
            header::HeaderName::from_static("x-luna-truncated"),
            header::HeaderValue::from_static("1"),
        );
    }
    headers
}

async fn list(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Query(query): Query<FilesListQuery>,
) -> Result<(HeaderMap, Json<Vec<FileEntry>>), (StatusCode, Json<Value>)> {
    blocking(move || list_sync(state, user, id, query)).await
}

/// Canonicalize a request path: `a//b` ≡ `a/b`, `.` folds away, `..` and
/// `\` are refused outright. Grants, private rows and the path jail all
/// answer on this one form, so nothing is checked under one spelling and
/// opened under another.
fn request_path(raw: &str) -> Result<String, (StatusCode, Json<Value>)> {
    files::canonical_rel(raw).map_err(map_files_err)
}

fn list_sync(
    state: AppState,
    user: crate::auth::CurrentUser,
    id: String,
    query: FilesListQuery,
) -> Result<(HeaderMap, Json<Vec<FileEntry>>), (StatusCode, Json<Value>)> {
    let rel = request_path(&query.path.unwrap_or_default())?;
    if rel == files::TRASH_API_ALIAS || rel.starts_with(&format!("{}/", files::TRASH_API_ALIAS)) {
        let Json(mut entries) = list_trash_view(&state, &user, &id, &rel)?;
        let headers = apply_list_limit(&mut entries, query.limit);
        return Ok((headers, Json(entries)));
    }
    check_inspect(&state, &user, &id, &rel)?;
    // Guest file-link parity: listing a file the member may read yields a
    // one-entry listing, so a deep link to a granted file (`?path=<file>`)
    // resolves instead of failing with "not a folder".
    if !rel.is_empty()
        && let Some(entry) = file_list_entry(&state, &user, &id, &rel)?
    {
        return Ok((HeaderMap::new(), Json(vec![entry])));
    }
    let mut entries = visible_entries(&state, &user, &id, &rel)?;
    let headers = apply_list_limit(&mut entries, query.limit);
    Ok((headers, Json(entries)))
}

/// `list?path=<file>` on a file: a one-entry listing like the public share
/// page returns for file links. `None` when `rel` is a directory (or does
/// not exist — the error propagates as the usual 404). The file itself still
/// needs real read rights: an upload-only member's exact grant row resolves
/// folders as a landing, but a file listing is disclosure.
fn file_list_entry(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    id: &str,
    rel: &str,
) -> Result<Option<FileEntry>, (StatusCode, Json<Value>)> {
    // Read-your-writes: an upload still in RAM may not be on the drive yet.
    if let Some(dirty) = state.ram_cache.get_dirty(id, rel) {
        check_access(state, user, id, rel, crate::access::CAP_VIEW)?;
        return Ok(Some(FileEntry {
            hidden: dirty.name.starts_with('.'),
            name: dirty.name,
            kind: "file".into(),
            size: dirty.bytes.len() as u64,
            modified: dirty.modified,
            saving: true,
            save_failed: false,
            original_name: None,
            original_path: None,
            link_target: None,
            caps: stamped_caps(state, user, id, rel),
            private: false,
            in_private: false,
        }));
    }
    let drive = drive_row(state, id).map_err(map_files_err)?;
    // Only whether this path is a folder is needed here; counting the folder's
    // children would walk the whole listing a second time (and a child leaving
    // mid-walk must not make the folder itself look missing).
    let stat = files::stat_kind_at(&drive, rel).map_err(map_files_err)?;
    if stat.kind == "dir" {
        return Ok(None);
    }
    check_access(state, user, id, rel, crate::access::CAP_VIEW)?;
    Ok(Some(FileEntry {
        hidden: stat.hidden,
        name: stat.name,
        kind: stat.kind,
        size: stat.size,
        modified: stat.modified,
        saving: false,
        save_failed: false,
        original_name: None,
        original_path: None,
        link_target: stat.link_target,
        caps: stamped_caps(state, user, id, rel),
        private: stat.private,
        in_private: stat.in_private,
    }))
}

/// The user's own capability string on a path — stamped onto entries and
/// stats so the UI renders affordances off the server's answer, never its
/// own permission math.
fn stamped_caps(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    drive_id: &str,
    rel: &str,
) -> String {
    crate::db::with_db(
        &state.db,
        || FilesError::UnknownDrive,
        |conn| {
            Ok(crate::access::caps_to_str(crate::auth::caps_on_path(
                user, conn, drive_id, rel,
            )))
        },
    )
    .unwrap_or_default()
}

/// `GET files?path=.luna-trash…` — trash browses like a regular folder.
/// The root needs a write grant somewhere on the drive (same as the trash
/// endpoint); deeper paths need edit rights on the item's original
/// location. Entries are annotated with `original_name`/`original_path`
/// and, for non-admins, filtered to origins they could have edited.
fn list_trash_view(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    id: &str,
    rel: &str,
) -> Result<Json<Vec<FileEntry>>, (StatusCode, Json<Value>)> {
    if rel == files::TRASH_API_ALIAS {
        check_trash_list(state, user, id)?;
    } else {
        check_trash_item(state, user, id, rel)?;
    }
    let drive = drive_row(state, id).map_err(map_files_err)?;
    // Trash is found by the `.luna-<uuid>` prefix the drive's microdb names, so
    // a drive whose microdb went missing would list an empty trash and say
    // there is nothing in it while the person's deleted files sit right there.
    // Rebuild it first (the same repair "remove this drive, then add it again"
    // does), then read the real directory.
    crate::db::with_db(
        &state.db,
        || FilesError::UnknownDrive,
        |conn| files::ensure_drive_db(conn, id),
    )
    .map_err(map_files_err)?;
    let mut entries = files::list_trash_dir_at(&drive, rel).map_err(map_files_err)?;
    // Trash metadata is read from the drive's own files, so do it before
    // the global lock is taken.
    let meta = files::trash_meta_map(std::path::Path::new(&drive.mount_point));

    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    let top_level = rel == files::TRASH_API_ALIAS;
    let ctx = crate::auth::InspectCtx::new(user, &conn, id);
    // Path under the trash root this listing represents ("" at the root).
    let under_root = rel
        .strip_prefix(&format!("{}/", files::TRASH_API_ALIAS))
        .unwrap_or("");

    entries.retain_mut(|entry| {
        // The child's trash-root-relative path: `{entry}` at the top,
        // `{entry}/sub/...` deeper. trash_meta is keyed on `{entry}`; the
        // rest inherits the entry's original path.
        let child = if under_root.is_empty() {
            entry.name.clone()
        } else {
            format!("{under_root}/{}", entry.name)
        };
        let (entry_name, rest) = match child.split_once('/') {
            Some((e, r)) => (e, Some(r)),
            None => (child.as_str(), None),
        };
        let entry_meta = meta.get(entry_name);
        let original = entry_meta.map(|m| match rest {
            Some(rest) => format!("{}/{rest}", m.original_path),
            None => m.original_path.clone(),
        });
        // Everyone filters by origin caps. Only entries with no origin
        // metadata at all stay admin-visible (their provenance is
        // unknowable anyway).
        // A private item in the trash answers to its own owner at its trash
        // path, never to the Admin role or to where it used to sit. That
        // holds for private rows repathed into trash AND for ordinary
        // children whose trash_meta recorded the private folder they were
        // deleted from.
        let protected = entry.private || entry_meta.is_some_and(|m| !m.private_owner.is_empty());
        let trash_path = format!("{}/{child}", files::TRASH_API_ALIAS);
        let visible = if protected {
            crate::auth::caps_on_path_in(user, &conn, &ctx, &trash_path) & crate::access::CAP_EDIT
                == crate::access::CAP_EDIT
        } else {
            match original.as_deref() {
                Some(o) => {
                    crate::auth::caps_on_path_in(user, &conn, &ctx, o) & crate::access::CAP_EDIT
                        == crate::access::CAP_EDIT
                }
                None => user.role == "admin",
            }
        };
        if !visible {
            return false;
        }
        // Trash inherits the origin's access row, so the caller's caps on
        // a trashed entry are their caps on where it came from — the same
        // rule `caps_on_path` applies to `.luna-trash` paths.
        entry.caps = crate::access::caps_to_str(if protected {
            crate::auth::caps_on_path_in(user, &conn, &ctx, &trash_path)
        } else {
            match original.as_deref() {
                Some(o) => crate::auth::caps_on_path_in(user, &conn, &ctx, o),
                None => crate::access::CAP_MANAGE,
            }
        });
        entry.original_path = original;
        if top_level {
            // The on-disk name carries a `{nonce}-` prefix; the original
            // path's basename is the true pre-trash name, with the
            // nonce-strip as fallback when metadata is gone.
            entry.original_name = Some(match entry.original_path.as_deref() {
                Some(orig) => orig.rsplit('/').next().unwrap_or(orig).to_string(),
                None => files::original_name_from_trash(&entry.name),
            });
        }
        true
    });
    Ok(Json(entries))
}

/// One folder's entries filtered to what `user` may browse — the same rows
/// the `list` endpoint returns.
/// Top-level folder count, file count and shortcut folder names for the
/// the Home card — taken from the same listing the Files page shows, so
/// private folders appear under their real names and nothing the caller
/// can't open is counted.
pub(crate) fn root_summary(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    id: &str,
) -> Result<(u64, u64, Vec<String>), ApiError> {
    let entries = visible_entries(state, user, id, "")?;
    let folders = entries.iter().filter(|e| e.kind == "dir").count() as u64;
    let files = entries.len() as u64 - folders;
    let shortcuts = crate::drives::summary::shortcuts_from_names(
        entries
            .into_iter()
            .filter(|e| e.kind == "dir")
            .map(|e| e.name),
    );
    Ok((folders, files, shortcuts))
}

fn visible_entries(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    id: &str,
    rel: &str,
) -> Result<Vec<FileEntry>, (StatusCode, Json<Value>)> {
    // The central lock covers only the drive lookup; reading the drive
    // happens without it, so a slow drive can't stall other requests.
    let drive = drive_row(state, id).map_err(map_files_err)?;
    let mut entries = files::list_dir_with_cache_at(&drive, rel, Some(&state.ram_cache))
        .map_err(map_files_err)?;
    {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna's index is busy. Try again.",
            )
        })?;
        let parent = crate::access::normalize_subject_path(rel);
        let ctx = crate::auth::InspectCtx::new(user, &conn, id);
        // Admins see everything except other people's private items.
        if user.role != "admin" || entries.iter().any(|e| e.private) {
            entries.retain(|entry| {
                if user.role == "admin" && !entry.private {
                    return true;
                }
                let child = if parent.is_empty() {
                    entry.name.clone()
                } else {
                    format!("{parent}/{}", entry.name)
                };
                // Strict inspection, not the WebDAV ancestor walk: an entry that
                // is only an ancestor of a deeper grant stays hidden, so the
                // chain down to a deep grant never appears in listings.
                crate::auth::can_inspect_path_in(user, &conn, &ctx, &child)
            });
        }
        // Stamp every visible entry with the caller's own capabilities —
        // the UI renders affordances off this, never off its own math.
        for entry in &mut entries {
            let child = if parent.is_empty() {
                entry.name.clone()
            } else {
                format!("{parent}/{}", entry.name)
            };
            entry.caps =
                crate::access::caps_to_str(crate::auth::caps_on_path_in(user, &conn, &ctx, &child));
        }
    }
    Ok(entries)
}

/// Can `user` change (rename/move/delete) `path` on this drive?
fn can_write(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    drive_id: &str,
    path: &str,
) -> Result<bool, (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    Ok(crate::auth::has_cap(
        user,
        &conn,
        drive_id,
        path,
        crate::access::CAP_EDIT,
    ))
}

#[derive(serde::Serialize)]
struct Resolved {
    drive_id: String,
    path: String,
    kind: String,
}

/// Where a moved or renamed file went. Only asked for paths that no longer
/// exist; follows the forwarding trail (see `files::forwarding`) and
/// answers with the first place something really is. Every miss — no
/// trail, trail ends in trash, or the new location isn't one this user may
/// see — is the same 404, so this never reveals paths the caller can't
/// already open.
async fn resolve_entry(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Query(query): Query<ListQuery>,
) -> Result<Json<Resolved>, (StatusCode, Json<Value>)> {
    blocking(move || resolve_entry_sync(state, user, id, query)).await
}

fn resolve_entry_sync(
    state: AppState,
    user: crate::auth::CurrentUser,
    id: String,
    query: ListQuery,
) -> Result<Json<Resolved>, (StatusCode, Json<Value>)> {
    let not_found = || {
        json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find where this file went. It may have been deleted.",
        )
    };
    let rel = request_path(&query.path.unwrap_or_default())?;
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    // The old path is still here: nothing to forward.
    if files::stat(&conn, &id, &rel).is_ok() {
        return Err(not_found());
    }
    let hit = files::forwarding::resolve(&conn, &id, &rel, |drive, path| {
        files::stat(&conn, drive, path).is_ok()
    })
    .map_err(|_| not_found())?;
    let Some((drive_id, path)) = hit else {
        return Err(not_found());
    };
    if files::is_internal_temp(&path)
        || !crate::auth::can_inspect_path(&user, &conn, &drive_id, &path)
    {
        return Err(not_found());
    }
    let kind = files::stat(&conn, &drive_id, &path)
        .map(|s| s.kind)
        .map_err(|_| not_found())?;
    Ok(Json(Resolved {
        drive_id,
        path,
        kind,
    }))
}

#[derive(Deserialize)]
struct RecordRecentBody {
    kind: Option<String>,
    #[serde(rename = "driveId", alias = "drive_id")]
    drive_id: String,
    path: Option<String>,
}

#[derive(Deserialize)]
struct DeleteRecentQuery {
    #[serde(rename = "driveId", alias = "drive_id")]
    drive_id: Option<String>,
    path: Option<String>,
}

async fn get_recents(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
) -> Result<Json<Vec<files::recents::RecentItem>>, (StatusCode, Json<Value>)> {
    blocking(move || get_recents_sync(state, user)).await
}

fn get_recents_sync(
    state: AppState,
    user: crate::auth::CurrentUser,
) -> Result<Json<Vec<files::recents::RecentItem>>, (StatusCode, Json<Value>)> {
    let busy = || {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    };
    let (drives, ready_drives): (Vec<crate::db::DriveRow>, std::collections::HashSet<String>) = {
        let conn = state.db.lock().map_err(|_| busy())?;
        let drives = crate::db::list_drives(&conn).map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't read drive status.",
            )
        })?;
        let ready: std::collections::HashSet<String> = drives
            .iter()
            .filter(|d| (d.state == "as_is" || d.state == "readonly") && !d.mount_point.is_empty())
            .map(|d| d.id.clone())
            .collect();
        (drives, ready)
    };
    let known_drives: std::collections::HashSet<String> =
        drives.iter().map(|d| d.id.clone()).collect();

    // Open each ready drive's microdb outside the central lock and read its
    // rows for this user.
    let mut drive_dbs: std::collections::HashMap<String, rusqlite::Connection> =
        std::collections::HashMap::new();
    let mut rows: Vec<(String, String, String, i64)> = Vec::new();
    for drive in drives.iter().filter(|d| ready_drives.contains(&d.id)) {
        match files::open_drive_db(drive) {
            Ok(dconn) => match files::recents::list_for_user(&dconn, &user.id) {
                Ok(mut found) => {
                    rows.append(&mut found);
                    drive_dbs.insert(drive.id.clone(), dconn);
                }
                Err(_) => continue,
            },
            Err(_) => continue,
        }
    }
    rows.sort_by(|a, b| b.3.cmp(&a.3));

    let conn = state.db.lock().map_err(|_| busy())?;
    let mut items = Vec::new();
    let mut to_delete: Vec<(String, String)> = Vec::new();
    let mut to_update: Vec<(String, String, String, String, String, i64)> = Vec::new();

    // Return everything the daemon keeps; the Home card shows the same list.
    let limit = files::recents::RECENTS_LIMIT_PER_USER;

    // Every row (already capped per drive) is checked so stale ones get
    // pruned, and up to RECENTS_LIMIT_PER_USER items are returned.
    for (drive_id, path, kind, at) in rows {
        if !known_drives.contains(&drive_id) {
            to_delete.push((drive_id, path));
            continue;
        }
        // A drive that is only temporarily not ready keeps its rows.
        if !ready_drives.contains(&drive_id) {
            continue;
        }
        // Whole drives are never recents. Prune any row an older version left.
        if path.is_empty() || kind == "drive" {
            to_delete.push((drive_id, path));
            continue;
        }

        if files::stat(&conn, &drive_id, &path).is_ok() {
            if items.len() < limit && crate::auth::can_inspect_path(&user, &conn, &drive_id, &path)
            {
                items.push(files::recents::RecentItem {
                    kind,
                    drive_id,
                    path,
                    at,
                });
            }
            continue;
        }

        let hit = files::forwarding::resolve(&conn, &drive_id, &path, |d, p| {
            files::stat(&conn, d, p).is_ok()
        });

        match hit {
            Ok(Some((new_drive, new_path)))
                if ready_drives.contains(&new_drive)
                    && crate::auth::can_inspect_path(&user, &conn, &new_drive, &new_path) =>
            {
                to_update.push((
                    drive_id,
                    path,
                    new_drive.clone(),
                    new_path.clone(),
                    kind.clone(),
                    at,
                ));
                if items.len() < limit {
                    items.push(files::recents::RecentItem {
                        kind,
                        drive_id: new_drive,
                        path: new_path,
                        at,
                    });
                }
            }
            _ => {
                to_delete.push((drive_id, path));
            }
        }
    }
    drop(conn);

    // Apply deletes and retargeted rows in one transaction per drive.
    let mut deletes_by_drive: std::collections::HashMap<String, Vec<(String, String)>> =
        std::collections::HashMap::new();
    let mut upserts_by_drive: std::collections::HashMap<
        String,
        Vec<(String, String, String, i64)>,
    > = std::collections::HashMap::new();
    for (drive_id, path) in to_delete {
        deletes_by_drive
            .entry(drive_id.clone())
            .or_default()
            .push((drive_id, path));
    }
    for (old_d, old_p, new_d, new_p, new_kind, at) in to_update {
        deletes_by_drive
            .entry(old_d.clone())
            .or_default()
            .push((old_d, old_p));
        upserts_by_drive
            .entry(new_d.clone())
            .or_default()
            .push((new_d, new_p, new_kind, at));
    }
    for (drive_id, deletes) in deletes_by_drive {
        if let Some(dconn) = drive_dbs.get(&drive_id) {
            let upserts = upserts_by_drive.remove(&drive_id).unwrap_or_default();
            if let Err(error) = files::recents::apply_changes(dconn, &user.id, &deletes, &upserts)
            {
                tracing::debug!(drive = %drive_id, error = %error, "could not prune recents");
            }
        }
    }
    for (drive_id, upserts) in upserts_by_drive {
        if let Some(dconn) = drive_dbs.get(&drive_id)
            && let Err(error) =
                files::recents::apply_changes(dconn, &user.id, &[], &upserts)
        {
            tracing::debug!(drive = %drive_id, error = %error, "could not update recents");
        }
    }
    items.sort_by(|a, b| b.at.cmp(&a.at));
    let mut seen = std::collections::HashSet::new();
    items.retain(|item| seen.insert((item.kind.clone(), item.drive_id.clone(), item.path.clone())));
    items.truncate(limit);

    Ok(Json(items))
}

async fn record_recent(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Json(body): Json<RecordRecentBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let path = request_path(&body.path.unwrap_or_default())?;
    if path.is_empty() {
        // Opening a drive root is not a recent item — there is nothing to save.
        return Ok(Json(json!({ "ok": true })));
    }
    let save_failed = || {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't save that recent item.",
        )
    };
    let drive = {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna's index is busy. Try again.",
            )
        })?;
        if !crate::auth::can_inspect_path(&user, &conn, &body.drive_id, &path) {
            return Err(json_error(
                StatusCode::FORBIDDEN,
                "You don't have permission to open this.",
            ));
        }
        files::drive_root(&conn, &body.drive_id).ok()
    };
    let Some(drive) = drive else {
        return Err(save_failed());
    };
    let drive_conn = files::open_drive_db(&drive).map_err(|_| save_failed())?;
    let kind = body.kind.as_deref().unwrap_or("file");
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    files::recents::record(
        &drive_conn,
        &user.id,
        &body.drive_id,
        &path,
        kind,
        now_ms,
    )
    .map_err(|_| save_failed())?;
    Ok(Json(json!({ "ok": true })))
}

async fn delete_recent(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Query(query): Query<DeleteRecentQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let busy = || {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    };
    if let (Some(drive_id), Some(path)) = (query.drive_id, query.path) {
        // Recents key on the canonical path — the removal must spell it
        // the same way the record did, or it silently matches nothing.
        let path = request_path(&path)?;
        let drive = {
            let conn = state.db.lock().map_err(|_| busy())?;
            files::drive_root(&conn, &drive_id).ok()
        };
        if let Some(drive) = drive {
            let drive_conn = files::open_drive_db(&drive).map_err(|_| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Luna couldn't remove that recent item.",
                )
            })?;
            files::recents::remove(&drive_conn, &user.id, &path).map_err(|_| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Luna couldn't remove that recent item.",
                )
            })?;
        }
    } else {
        let drives = {
            let conn = state.db.lock().map_err(|_| busy())?;
            crate::db::list_drives(&conn).map_err(|_| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Luna couldn't clear recents.",
                )
            })?
        };
        for drive in drives {
            if !matches!(drive.state.as_str(), "as_is" | "readonly")
                || drive.mount_point.is_empty()
            {
                continue;
            }
            let Ok(drive_conn) = files::open_drive_db(&drive) else {
                continue;
            };
            if let Err(error) = files::recents::clear_user(&drive_conn, &user.id) {
                tracing::warn!(
                    drive = %drive.id,
                    error = %error,
                    "could not clear recents on a drive"
                );
            }
        }
    }
    Ok(Json(json!({ "ok": true })))
}

async fn stat_entry(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Query(query): Query<ListQuery>,
) -> Result<Json<files::FileStat>, (StatusCode, Json<Value>)> {
    blocking(move || stat_entry_sync(state, user, id, query)).await
}

fn stat_entry_sync(
    state: AppState,
    user: crate::auth::CurrentUser,
    id: String,
    query: ListQuery,
) -> Result<Json<files::FileStat>, (StatusCode, Json<Value>)> {
    let rel = request_path(&query.path.unwrap_or_default())?;
    let in_trash =
        rel == files::TRASH_API_ALIAS || rel.starts_with(&format!("{}/", files::TRASH_API_ALIAS));

    // Luna's own bookkeeping (index db, photos, trash root) is not a
    // user file — never stat it.
    if !in_trash && files::is_internal_temp(&rel) {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find that file or folder.",
        ));
    }

    // Authorize before the drive is touched: an ungranted path answers the
    // same 403 whether it exists or not — stat must not be an existence
    // oracle. A granted path that is missing still gets its honest 404.
    if in_trash {
        if rel == files::TRASH_API_ALIAS {
            check_trash_list(&state, &user, &id)?;
        } else {
            check_trash_item(&state, &user, &id, &rel)?;
        }
    } else {
        check_inspect(&state, &user, &id, &rel)?;
    }

    // An upload still in RAM may not exist on the drive yet — answer from the
    // dirty overlay first, same as content serving does.
    if let Some(dirty) = state.ram_cache.get_dirty(&id, &rel) {
        let writable = can_write(&state, &user, &id, &rel)?;
        return Ok(Json(files::FileStat {
            hidden: dirty.name.starts_with('.'),
            name: dirty.name,
            kind: "file".into(),
            size: dirty.bytes.len() as u64,
            modified: dirty.modified,
            created: None,
            link_target: None,
            children: None,
            saving: true,
            writable,
            trashed_from: None,
            original_name: None,
            totals: None,
            caps: stamped_caps(&state, &user, &id, &rel),
            private: false,
            in_private: false,
        }));
    }

    // Authorized above; resolution now only reports whether it exists.
    let drive = drive_row(&state, &id).map_err(map_files_err)?;
    let virtual_entry =
        files::mailbak_virtual_at(std::path::Path::new(&drive.mount_point), &rel).is_some();
    let mut stat = files::stat_at(&drive, &rel).map_err(map_files_err)?;

    // A browsed folder counts only the children this user can see — the
    // unfiltered filesystem count would leak restricted siblings.
    if !in_trash && stat.kind == "dir" {
        let entries = visible_entries(&state, &user, &id, &rel)?;
        let mut counts = files::ChildCounts {
            dirs: 0,
            files: 0,
            other: 0,
        };
        for entry in &entries {
            match entry.kind.as_str() {
                "dir" => counts.dirs += 1,
                "file" => counts.files += 1,
                _ => counts.other += 1,
            }
        }
        stat.children = Some(counts);
    }

    // One lock for the request-context fields — trash origin, writable, and
    // the per-directory read lens the totals walk uses.
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    if in_trash {
        let original = files::trash_original_path(&conn, &id, &rel).map_err(map_files_err)?;
        stat.trashed_from = original.filter(|p| !p.is_empty());
        // Restoring needs write access where the item originally lived.
        stat.writable = match &stat.trashed_from {
            Some(orig) => crate::auth::has_cap(&user, &conn, &id, orig, crate::access::CAP_EDIT),
            None => user.role == "admin",
        };
        // Top-level trash entries show their pre-trash name, not the
        // on-disk `{nonce}-` form.
        if rel
            .strip_prefix(&format!("{}/", files::TRASH_API_ALIAS))
            .is_some_and(|rest| !rest.contains('/'))
        {
            stat.original_name = Some(match stat.trashed_from.as_deref() {
                Some(orig) => orig.rsplit('/').next().unwrap_or(orig).to_string(),
                None => files::original_name_from_trash(&stat.name),
            });
        }
        // `stat.name` is the display name everywhere trash browses like a
        // folder: the alias root reads "Trash", a top-level entry its
        // pre-trash name, nested paths their real leaf name.
        stat.name = match rel.strip_prefix(&format!("{}/", files::TRASH_API_ALIAS)) {
            None => String::from("Trash"),
            Some(rest) if rest.contains('/') => rest.rsplit('/').next().unwrap_or(rest).to_string(),
            Some(rest) => stat
                .original_name
                .clone()
                .unwrap_or_else(|| files::original_name_from_trash(rest)),
        };
    } else {
        // A virtual entry is read-only: a backup is changed through the mail
        // API, never through the file layer.
        stat.writable = !virtual_entry
            && crate::auth::has_cap(&user, &conn, &id, &rel, crate::access::CAP_EDIT);
    }
    stat.caps = crate::access::caps_to_str(crate::auth::caps_on_path(&user, &conn, &id, &rel));

    // The trash root mixes every user's deleted items — raw child counts and
    // totals would disclose them, even to admins. A specific entry's aggregates are fine: everything under
    // it shares one origin.
    if in_trash && rel == files::TRASH_API_ALIAS {
        stat.children = None;
    }

    // Read the drive row under the lock, then drop the lock before any drive
    // IO. Trash never reads the index, but its root has no totals at all.
    let totals_drive =
        if stat.kind == "dir" && !virtual_entry && !(in_trash && rel == files::TRASH_API_ALIAS) {
            files::drive_root(&conn, &id).ok()
        } else {
            None
        };
    drop(conn);

    // Recursive totals for folders. The index answers instantly when every
    // subdir is still mtime-fresh; a bounded filesystem walk covers the rest
    // (trash is never indexed, so it always walks). Either way only the
    // directories this user may read count toward the total. The lock is
    // taken briefly per directory, never across the walk.
    if stat.kind == "dir" {
        let mut include = |p: &str| {
            in_trash
                || state
                    .db
                    .lock()
                    .map(|c| crate::auth::has_cap(&user, &c, &id, p, crate::access::CAP_VIEW))
                    .unwrap_or(false)
        };
        stat.totals = match totals_drive {
            None => None,
            Some(drive) if in_trash => files::folder_totals(&drive, &rel, &mut include)
                .ok()
                .flatten(),
            Some(drive) => files::open_drive_db(&drive)
                .ok()
                .and_then(|index_conn| {
                    crate::files::index::folder_totals_indexed(
                        &index_conn,
                        std::path::Path::new(&drive.mount_point),
                        &id,
                        &rel,
                        &mut include,
                    )
                })
                .or_else(|| {
                    files::folder_totals(&drive, &rel, &mut include)
                        .ok()
                        .flatten()
                }),
        };
    }
    Ok(Json(stat))
}

async fn content(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Query(query): Query<ContentQuery>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let rel = request_path(&query.path.unwrap_or_default())?;
    let in_trash = files::is_trash_api(&rel);
    // Trash is read-only, not unreadable: items open and download, gated by
    // edit rights on the path they were deleted from. The root uses the
    // same "could edit something here" bar as the listing.
    if rel == files::TRASH_API_ALIAS {
        check_trash_list(&state, &user, &id)?;
    } else if in_trash {
        check_trash_item(&state, &user, &id, &rel)?;
    } else {
        check_access(&state, &user, &id, &rel, crate::access::CAP_VIEW)?;
    }
    let drive = drive_row(&state, &id).map_err(map_files_err)?;
    // A message or attachment inside an email backup is read from its
    // container and served from memory; nothing exists on the drive.
    if let Some((container_rel, inner)) =
        files::mailbak_virtual_at(std::path::Path::new(&drive.mount_point), &rel)
    {
        let root = std::path::PathBuf::from(&drive.mount_point);
        let (container_rel, inner) = (container_rel.to_string(), inner.to_string());
        let (entry, bytes) = blocking(move || {
            let container = files::container::Container::open_in_drive(&root, &container_rel)
                .map_err(|err| map_files_err(files::mailbak_files_err(err)))?;
            let entry = container
                .stat(&inner)
                .map_err(|err| map_files_err(files::mailbak_files_err(err)))?
                .ok_or_else(|| {
                    json_error_code(
                        StatusCode::NOT_FOUND,
                        "not_found",
                        "This file doesn't exist anymore.",
                    )
                })?;
            let bytes = container
                .read(&inner)
                .map_err(|err| map_files_err(files::mailbak_files_err(err)))?;
            Ok::<_, (StatusCode, Json<Value>)>((entry, bytes))
        })
        .await?;
        return serve_virtual_bytes(entry, bytes, query.download.as_deref(), headers);
    }
    let resolved = {
        let rel = rel.clone();
        blocking(move || Ok(files::resolve_any_at(&drive, &rel, in_trash))).await?
    };
    let (_path, meta) = resolved.map_err(|err| match err {
        FilesError::Path(luna_core::path::PathError::NotFound(_)) => json_error_code(
            StatusCode::NOT_FOUND,
            "not_found",
            "This file doesn't exist anymore.",
        ),
        FilesError::Io(ref e) if e.kind() == std::io::ErrorKind::NotFound => json_error_code(
            StatusCode::NOT_FOUND,
            "not_found",
            "This file doesn't exist anymore.",
        ),
        other => map_files_err(other),
    })?;
    if meta.is_dir() {
        if query.download.as_deref() != Some("1") {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "That's a folder. Use Download to save it as a zip file.",
            ));
        }
        return serve_folder_zip(state, user, id, rel, in_trash).await;
    }
    if !meta.is_file() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Luna can only download files and folders.",
        ));
    }
    serve_file_content(state, id, rel, query.download.as_deref(), headers, in_trash).await
}

async fn serve_folder_zip(
    state: AppState,
    user: crate::auth::CurrentUser,
    id: String,
    rel: String,
    in_trash: bool,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let archive_base = if in_trash {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna's index is busy. Try again.",
            )
        })?;
        if rel == files::TRASH_API_ALIAS {
            "trash".to_string()
        } else {
            files::trash_api_leaf(&conn, &id, &rel)
                .ok()
                .flatten()
                .unwrap_or_else(|| files::zip_archive_basename(&rel))
        }
    } else {
        files::zip_archive_basename(&rel)
    };
    let zip_name = format!("{archive_base}.zip");
    let is_admin = user.role == "admin";
    let tmp = tempfile::NamedTempFile::new().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't prepare that folder download. Try again.",
        )
    })?;
    let tmp_path = tmp.path().to_path_buf();

    let build_result = tokio::task::spawn_blocking({
        let state = state.clone();
        let id = id.clone();
        let rel = rel.clone();
        let user = user.clone();
        let tmp_path = tmp_path.clone();
        move || {
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(&tmp_path)
                .map_err(files::FilesError::Io)?;
            // Only the lookup holds the database lock; the walk and
            // compression below run without it, taking it for one
            // permission check per entry.
            let plan = crate::db::with_db(
                &state.db,
                || FilesError::UnknownDrive,
                |conn| files::zip_plan(conn, &id, &rel, in_trash),
            )?;
            let db = state.db.clone();
            if in_trash {
                // Mirror list_trash_view + check_trash_item: a zip of the
                // trash root — or of one entry — only ships children whose
                // ORIGIN the caller could still edit. Entries with no
                // recorded origin stay admin-only, like the listing.
                files::write_zip_from_plan(plan, &mut file, |child| {
                    let Ok(conn) = db.lock() else {
                        return false;
                    };
                    // A private item (or anything inside one) answers at its
                    // current trash path, never to where it used to sit.
                    if crate::auth::inside_private(&conn, &id, child) {
                        return crate::auth::has_cap(
                            &user,
                            &conn,
                            &id,
                            child,
                            crate::access::CAP_EDIT,
                        );
                    }
                    let origin = files::trash_original_path(&conn, &id, child).ok().flatten();
                    match origin {
                        Some(o) => {
                            !o.is_empty()
                                && crate::auth::has_cap(
                                    &user,
                                    &conn,
                                    &id,
                                    &o,
                                    crate::access::CAP_EDIT,
                                )
                        }
                        None => is_admin,
                    }
                })
            } else {
                files::write_zip_from_plan(plan, &mut file, |child| {
                    db.lock()
                        .is_ok_and(|conn| crate::auth::can_inspect_path(&user, &conn, &id, child))
                })
            }
        }
    })
    .await
    .map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't prepare that folder download. Try again.",
        )
    })?;

    match build_result {
        Ok(_) => {}
        Err(files::FilesError::Io(ref io))
            if io.kind() == std::io::ErrorKind::InvalidInput
                && io.to_string().contains("folder too large") =>
        {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "That folder has too many files to download as one zip. Download smaller folders instead.",
            ));
        }
        Err(other) => return Err(map_files_err(other)),
    }

    let async_file = tokio::fs::File::open(&tmp_path).await.map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't prepare that folder download. Try again.",
        )
    })?;
    let len = async_file.metadata().await.map(|m| m.len()).unwrap_or(0);
    let stream = ReaderStream::with_capacity(async_file, STREAM_CHUNK);
    // Keep the temp file alive until the response body finishes streaming.
    let body = Body::from_stream(ZipBody { stream, _keep: tmp });

    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/zip")
        .header(header::CONTENT_LENGTH, len.to_string())
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "private, no-store")
        .header(
            header::CONTENT_DISPOSITION,
            format!(
                "attachment; filename=\"{}\"",
                files::content_disposition_filename(&zip_name)
            ),
        )
        .body(body)
        .unwrap())
}

struct ZipBody {
    stream: ReaderStream<tokio::fs::File>,
    _keep: tempfile::NamedTempFile,
}

impl futures_util::Stream for ZipBody {
    type Item = Result<bytes::Bytes, std::io::Error>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        std::pin::Pin::new(&mut self.stream).poll_next(cx)
    }
}

/// Serve one virtual file from an email backup. The bytes come from the
/// container, so there is no path to open and no range support; the answer
/// still carries the same headers a real file does.
pub(crate) fn serve_virtual_bytes(
    entry: crate::files::container::VirtualEntry,
    bytes: Vec<u8>,
    download: Option<&str>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let name = entry.name;
    let mime = if entry.mime.is_empty() {
        mime_guess::from_path(&name)
            .first_or_octet_stream()
            .to_string()
    } else {
        entry.mime
    };
    let disposition = if download == Some("1") || !files::inline_safe(&mime) {
        "attachment"
    } else {
        "inline"
    };
    let etag = format!("\"{:x}-{:x}\"", bytes.len(), entry.modified.max(0) as u64);
    if let Some(if_none_match) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        && if_none_match
            .split(',')
            .any(|candidate| candidate.trim() == etag)
    {
        return Ok(Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag)
            .body(Body::empty())
            .unwrap());
    }
    // A virtual file is served whole from the backup. Never advertise byte
    // ranges that this path does not honour: a player or PDF reader that asks
    // for one would otherwise get the full body under a 200.
    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, bytes.len().to_string())
        .header(header::ETAG, etag)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "private, no-store")
        .header(
            header::CONTENT_DISPOSITION,
            format!(
                "{disposition}; filename=\"{}\"",
                files::content_disposition_filename(&name)
            ),
        )
        .body(Body::from(bytes))
        .unwrap())
}

async fn serve_file_content(
    state: AppState,
    id: String,
    rel: String,
    download: Option<&str>,
    headers: HeaderMap,
    in_trash: bool,
) -> Result<Response, (StatusCode, Json<Value>)> {
    // Read-your-writes: prefer in-flight dirty bytes over USB.
    if let Some(dirty) = state.ram_cache.get_dirty(&id, &rel) {
        let total = dirty.bytes.len() as u64;
        let modified = dirty.modified as u64;
        let etag = format!("\"{total:x}-{modified:x}\"");
        if let Some(if_none_match) = headers
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok())
            && if_none_match.split(',').any(|c| c.trim() == etag)
        {
            return Ok(Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .header(header::ETAG, etag)
                .body(Body::empty())
                .unwrap());
        }
        let name = dirty.name.clone();
        let mime = mime_guess::from_path(&name).first_or_octet_stream();
        let disposition = if download == Some("1") || !files::inline_safe(mime.as_ref()) {
            "attachment"
        } else {
            "inline"
        };
        return Ok(Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime.as_ref())
            .header(header::CONTENT_LENGTH, total.to_string())
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::ETAG, etag)
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(header::CACHE_CONTROL, "private, no-store")
            .header(
                header::CONTENT_DISPOSITION,
                format!(
                    "{disposition}; filename=\"{}\"",
                    files::content_disposition_filename(&name)
                ),
            )
            .body(Body::from(dirty.bytes.to_vec()))
            .unwrap());
    }

    let drive = drive_row(&state, &id).map_err(map_files_err)?;
    let (path, meta) = {
        let (drive, rel) = (drive.clone(), rel.clone());
        blocking(move || files::file_path_at(&drive, &rel, in_trash).map_err(map_files_err)).await?
    };
    // open_verified works on real on-disk paths — the `.luna-trash` API
    // alias does not exist on the drive.
    let real_rel = if in_trash {
        crate::db::with_db(
            &state.db,
            || FilesError::UnknownDrive,
            |conn| files::real_rel_path(conn, &id, &rel),
        )
        .map_err(map_files_err)?
    } else {
        rel.clone()
    };
    let total = meta.len();
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let etag = format!("\"{total:x}-{modified:x}\"");

    if let Some(if_none_match) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        && if_none_match.split(',').any(|c| c.trim() == etag)
    {
        return Ok(Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag)
            .body(Body::empty())
            .unwrap());
    }

    let mut file = {
        let drive = crate::db::with_db(
            &state.db,
            || FilesError::UnknownDrive,
            |conn| crate::files::drive_root(conn, &id),
        )
        .map_err(map_files_err)?;
        let root = std::path::PathBuf::from(&drive.mount_point);
        // Open the file against a re-verified descriptor so a mid-request
        // symlink swap on the drive cannot read outside the jail.
        let (file, _) = luna_core::path::open_verified(&root, &real_rel).map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't open this file. Try again.",
            )
        })?;
        tokio::fs::File::from_std(file)
    };

    let (status, stream_len, content_range) =
        match headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
            Some(spec) => match parse_range(spec, total) {
                Some((start, end)) => (
                    StatusCode::PARTIAL_CONTENT,
                    end - start + 1,
                    Some(format!("bytes {start}-{end}/{total}")),
                ),
                None => {
                    return Err(json_error(
                        StatusCode::RANGE_NOT_SATISFIABLE,
                        "Luna couldn't understand that download range.",
                    ));
                }
            },
            None => (StatusCode::OK, total, None),
        };

    if status == StatusCode::PARTIAL_CONTENT {
        let start = content_range
            .as_deref()
            .and_then(parse_range_start)
            .unwrap_or(0);
        file.seek(std::io::SeekFrom::Start(start))
            .await
            .map_err(|_| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Luna couldn't read this file. Try again.",
                )
            })?;
    }

    let stream = ReaderStream::with_capacity(file.take(stream_len), STREAM_CHUNK);
    let name = if in_trash {
        // The meta leaf is authoritative — a rename in trash retitles the
        // origin while the on-disk name keeps its `{nonce}-` prefix.
        crate::db::with_db(
            &state.db,
            || FilesError::UnknownDrive,
            |conn| files::trash_api_leaf(conn, &id, &rel),
        )
        .map_err(map_files_err)?
        .unwrap_or_else(|| String::from("download"))
    } else {
        files::leaf_of(&path).unwrap_or_else(|| String::from("download"))
    };
    if files::is_internal_temp(&name) {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find that file or folder.",
        ));
    }
    let mime = mime_guess::from_path(&name).first_or_octet_stream();
    let disposition = if download == Some("1") || !files::inline_safe(mime.as_ref()) {
        "attachment"
    } else {
        "inline"
    };

    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime.as_ref())
        .header(header::CONTENT_LENGTH, stream_len.to_string())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ETAG, etag)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "private, no-store")
        .header(
            header::CONTENT_DISPOSITION,
            format!(
                "{disposition}; filename=\"{}\"",
                files::content_disposition_filename(&name)
            ),
        );
    if let Some(range) = content_range {
        builder = builder.header(header::CONTENT_RANGE, range);
    }
    Ok(builder.body(Body::from_stream(stream)).unwrap())
}

/// Drop every cached view of a write's directory: the RAM listing plus the
/// indexed snapshot. The index's dir-mtime check cannot see writes that land
/// inside the filesystem's timestamp granularity (one second is common, two
/// on FAT32), so the row must be forgotten outright — not left to look fresh.
pub(crate) fn invalidate_parent_listing(state: &AppState, drive_id: &str, rel: &str) {
    // `.luna-trash` is an API alias — listings key on the real
    // `{prefix}-trash` path, so resolve before evicting or nothing clears.
    let real = state
        .db
        .lock()
        .ok()
        .and_then(|conn| files::real_rel_path(&conn, drive_id, rel).ok())
        .unwrap_or_else(|| rel.to_string());
    let parent = real.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
    state.ram_cache.invalidate_listing(drive_id, parent);
    state.ram_cache.invalidate_listing_tree(drive_id, &real);
    if let Ok(conn) = state.db.lock() {
        files::note_write(&conn, drive_id, &real);
    }
}

async fn delete_entry(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Query(query): Query<ListQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let rel = request_path(&query.path.unwrap_or_default())?;
    check_access(&state, &user, &id, &rel, crate::access::CAP_EDIT)?;
    // The "someone else's private items" guard runs inside the same drive
    // lock and DB lock as the delete itself: a private item created between
    // a separate check and the unlink can no longer be destroyed unseen.
    enum Deleted {
        Trashed(String),
        HoldsPrivate,
    }
    let outcome = {
        let drive = id.clone();
        let path = rel.clone();
        let user = user.clone();
        let guard = state.db.drive_lock(&drive).lock_owned().await;
        let state = state.clone();
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            crate::db::with_db(
                &state.db,
                || FilesError::UnknownDrive,
                |conn| {
                    let held = files::private_held(conn, &drive, &path);
                    if !held.is_empty() {
                        return Err(FilesError::HoldsPrivate(held));
                    }
                    if crate::auth::holds_unreachable_private(&user, conn, &drive, &path) {
                        return Ok(Deleted::HoldsPrivate);
                    }
                    files::delete_to_trash(conn, &drive, &path).map(Deleted::Trashed)
                },
            )
        })
        .await
        .unwrap_or_else(|_| Err(FilesError::Io(std::io::Error::other("task failed"))))
    };
    let trash_path = match outcome {
        Ok(Deleted::Trashed(path)) => path,
        Ok(Deleted::HoldsPrivate) => {
            return Err(json_error(
                StatusCode::FORBIDDEN,
                "This folder holds private items that only their owners can delete.",
            ));
        }
        Err(FilesError::HoldsPrivate(items)) => {
            return Err(holds_private_response(&state, &user, &items));
        }
        Err(e) => return Err(map_files_err(e)),
    };
    // An email backup that leaves Files stops syncing and forgets its saved
    // password. Restoring it asks the person to sign in again.
    if let Ok(conn) = state.db.lock() {
        crate::mailbak::registry::forget(&conn, &id, &rel, &state.data_dir);
    }
    state.photos.remove(&id, &rel);
    // Eagerly drop album refs so shared albums update without waiting on the indexer.
    if let Ok(conn) = state.db.lock()
        && let Ok(drives) = crate::db::list_drives(&conn)
    {
        let mounts: Vec<(String, std::path::PathBuf)> = drives
            .into_iter()
            .filter(|d| d.state == "as_is" && !d.mount_point.is_empty())
            .map(|d| (d.id, std::path::PathBuf::from(d.mount_point)))
            .collect();
        crate::photos::purge_album_item_refs_on_mounts(&mounts, &id, &rel);
    }
    invalidate_parent_listing(&state, &id, &rel);
    state.ram_cache.invalidate_thumb(&id, &rel);
    state.ram_cache.remove_dirty(&id, &rel);
    state.touch_io_activity();
    Ok(Json(json!({ "ok": true, "trash_path": trash_path })))
}

/// The folder a path sits in ("" for the drive root).
fn parent_of(rel: &str) -> &str {
    rel.rsplit_once('/').map(|(p, _)| p).unwrap_or("")
}

#[derive(Deserialize)]
struct PhotosExcludedBody {
    path: String,
    excluded: bool,
    /// `"photos"` (the default) keeps the folder out of the gallery only;
    /// `"all"` keeps it, and everything under it, out of every index.
    scope: Option<String>,
}

/// The on-disk folder behind `rel`, once it is known to be a folder.
fn photos_folder_root(
    state: &AppState,
    id: &str,
    rel: &str,
) -> Result<std::path::PathBuf, (StatusCode, Json<Value>)> {
    let drive = drive_row(state, id).map_err(map_files_err)?;
    let stat = files::stat_kind_at(&drive, rel).map_err(map_files_err)?;
    if stat.kind != "dir" {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Only folders can be excluded.",
        ));
    }
    Ok(std::path::PathBuf::from(drive.mount_point))
}

/// The folder's own Photos (`.nomedia`) and Search (`.noindex`) markers,
/// and whether a folder above carries either one.
struct FolderExclusions {
    photos_excluded: bool,
    photos_inherited: bool,
    search_excluded: bool,
    search_inherited: bool,
}

fn folder_exclusions(root: &std::path::Path, rel: &str) -> FolderExclusions {
    let own = root.join(crate::private::disk_rel(root, rel));
    FolderExclusions {
        photos_excluded: crate::photos::folder_excluded(&own),
        photos_inherited: crate::photos::rel_dir_excluded(root, parent_of(rel)),
        search_excluded: crate::photos::folder_index_excluded(&own),
        search_inherited: crate::photos::rel_dir_index_excluded(root, parent_of(rel)),
    }
}

/// Whether this folder, or one above it, is kept out of the Photos gallery
/// or Search. The wire fields `all_excluded` and `all_inherited` report
/// the Search marker.
async fn photos_excluded_get(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Query(query): Query<ListQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    blocking(move || {
        let rel = request_path(&query.path.unwrap_or_default())?;
        check_inspect(&state, &user, &id, &rel)?;
        let root = photos_folder_root(&state, &id, &rel)?;
        let ex = folder_exclusions(&root, &rel);
        let photos = ex.photos_excluded;
        Ok(Json(json!({
            "excluded": photos,
            "inherited": ex.photos_inherited && !photos,
            "photos_excluded": ex.photos_excluded,
            "photos_inherited": ex.photos_inherited,
            "all_excluded": ex.search_excluded,
            "all_inherited": ex.search_inherited,
        })))
    })
    .await
}

/// Change a folder's Photos or Search exclusion, including subfolders.
async fn photos_excluded_put(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Json(body): Json<PhotosExcludedBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let rel = request_path(&body.path)?;
    let search = match body.scope.as_deref() {
        None | Some("photos") => false,
        Some("search" | "all") => true,
        Some(_) => {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "Choose Photos or Search.",
            ));
        }
    };
    check_access(&state, &user, &id, &rel, crate::access::CAP_EDIT)?;
    let (st, did, drel, excluded) = (state.clone(), id.clone(), rel.clone(), body.excluded);
    let ex = blocking(move || {
        let root = photos_folder_root(&st, &did, &drel)?;
        let change = if search {
            crate::photos::set_folder_index_excluded(&root, &drel, excluded)
        } else {
            crate::photos::set_folder_excluded(&root, &drel, excluded)
        };
        change.map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't change this folder. Check that the drive isn't full or read-only.",
            )
        })?;
        Ok(folder_exclusions(&root, &drel))
    })
    .await?;
    if !search {
        state.photos.rescan(&id);
    }
    Ok(Json(json!({
        "ok": true,
        "excluded": body.excluded,
        "photos_excluded": ex.photos_excluded,
        "photos_inherited": ex.photos_inherited,
        "all_excluded": ex.search_excluded,
        "all_inherited": ex.search_inherited,
    })))
}

async fn mkdir_entry(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Json(body): Json<MkdirBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let rel = request_path(&body.path)?;
    if rel.is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Choose a name for the new folder.",
        ));
    }
    // Authorized on the folder it goes in, so a name taken by someone's
    // private item answers the same conflict for everyone.
    check_access(
        &state,
        &user,
        &id,
        parent_of(&rel),
        crate::access::CAP_UPLOAD,
    )?;
    let (drive, path, owner) = (
        id.clone(),
        rel.clone(),
        body.private.then(|| user.id.clone()),
    );
    with_db_blocking(&state, move |conn| {
        files::mkdir_as(conn, &drive, &path, owner.as_deref())
    })
    .await
    .map_err(|e| match e {
        FilesError::Io(ref io) if io.kind() == std::io::ErrorKind::AlreadyExists => json_error(
            StatusCode::CONFLICT,
            "A file or folder with this name is already here. Choose another name.",
        ),
        FilesError::Io(ref io) if io.kind() == std::io::ErrorKind::NotFound => json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find the parent folder. Open it and try again.",
        ),
        other => map_files_err(other),
    })?;
    invalidate_parent_listing(&state, &id, &rel);
    state.touch_io_activity();
    Ok(Json(json!({ "ok": true, "path": rel })))
}

async fn create_entry(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Json(body): Json<CreateBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let rel = request_path(&body.path)?;
    if rel.is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Choose a name for the new file.",
        ));
    }
    if body.private {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Only folders can be private. Put this file in a private folder instead.",
        ));
    }
    check_access(
        &state,
        &user,
        &id,
        parent_of(&rel),
        crate::access::CAP_UPLOAD,
    )?;
    let (drive, path) = (id.clone(), rel.clone());
    with_db_blocking(&state, move |conn| files::create(conn, &drive, &path))
        .await
        .map_err(|e| match e {
            FilesError::Io(ref io) if io.kind() == std::io::ErrorKind::AlreadyExists => json_error(
                StatusCode::CONFLICT,
                "A file or folder with this name is already here. Choose another name.",
            ),
            FilesError::Io(ref io) if io.kind() == std::io::ErrorKind::NotFound => json_error(
                StatusCode::NOT_FOUND,
                "Luna can't find the parent folder. Open it and try again.",
            ),
            FilesError::Io(ref io) if io.kind() == std::io::ErrorKind::InvalidInput => {
                json_error(StatusCode::BAD_REQUEST, "Choose a name for the new file.")
            }
            other => map_files_err(other),
        })?;
    invalidate_parent_listing(&state, &id, &rel);
    state.touch_io_activity();
    Ok(Json(json!({ "ok": true, "path": rel })))
}

async fn rename_entry(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Json(body): Json<RenameBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let rel = request_path(&body.path)?;
    check_access(&state, &user, &id, &rel, crate::access::CAP_EDIT)?;
    let parent = rel.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
    let new_rel = crate::photos::photos_indexer::join_rel(parent, &body.new_name);
    let (drive, path, new_name, moved_to) = (
        id.clone(),
        rel.clone(),
        body.new_name.clone(),
        new_rel.clone(),
    );
    // One locked change: rename, then see whether a folder moved.
    let renamed_dir = changing(&state, &id, move |conn| {
        files::rename(conn, &drive, &path, &new_name)?;
        let root = std::path::PathBuf::from(&files::drive_root(conn, &drive)?.mount_point);
        Ok(files::resolve_child(&root, &moved_to).is_ok_and(|p| p.is_dir()))
    })
    .await
    .map_err(|e| match e {
        FilesError::Io(ref io) if io.kind() == std::io::ErrorKind::AlreadyExists => json_error(
            StatusCode::CONFLICT,
            "A file or folder with this name is already here. Choose another name.",
        ),
        other => map_files_err(other),
    })?;
    if renamed_dir {
        state.photos.rescan(&id);
    } else {
        state.photos.rename(&id, &rel, &new_rel);
    }
    invalidate_parent_listing(&state, &id, &rel);
    invalidate_parent_listing(&state, &id, &new_rel);
    state.ram_cache.invalidate_thumb(&id, &rel);
    state.touch_io_activity();
    Ok(Json(json!({ "ok": true })))
}

async fn restore_entry(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Json(body): Json<RestoreBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let path = request_path(&body.path)?;
    let dest = request_path(&body.dest)?;
    check_trash_item(&state, &user, &id, &path)?;
    check_access(&state, &user, &id, &dest, crate::access::CAP_UPLOAD)?;
    if !body.confirm_broaden {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna's index is busy. Try again.",
            )
        })?;
        let parent = dest.rsplit_once('/').map_or("", |(p, _)| p);
        if crate::api::jobs::broadens_access(&conn, &id, &path, &id, parent) {
            return Err(crate::api::response::json_error_code(
                StatusCode::CONFLICT,
                "broadens_access",
                "Restoring here lets everyone with access to this folder open it.",
            ));
        }
    }
    let (drive, path2, dest2) = (id.clone(), path.clone(), dest.clone());
    changing(&state, &id, move |conn| {
        files::restore_from_trash(conn, &drive, &path2, &dest2)
    })
    .await
    .map_err(|e| match e {
        FilesError::Io(ref io) if io.kind() == std::io::ErrorKind::AlreadyExists => json_error(
            StatusCode::CONFLICT,
            "A file or folder with this name is already there. Choose another name.",
        ),
        FilesError::Io(ref io) if io.kind() == std::io::ErrorKind::InvalidInput => json_error(
            StatusCode::BAD_REQUEST,
            "Luna can restore only a whole item from the trash, to a folder outside the trash.",
        ),
        other => map_files_err(other),
    })?;
    state.photos.upsert(&id, &dest);
    invalidate_parent_listing(&state, &id, &dest);
    state.touch_io_activity();
    Ok(Json(json!({ "ok": true })))
}

async fn purge_entry(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Json(body): Json<PurgeBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let path = request_path(&body.path)?;
    if path == files::TRASH_API_ALIAS {
        // Empty trash. Everyone purges only the entries they can see (their
        // own origins); admins see every entry.
        let Json(entries) = list_trash_view(&state, &user, &id, &path)?;
        let mut rels = Vec::new();
        // The first folder kept back because private items sit inside it;
        // everything else is still emptied, then the person is told.
        let mut kept_back = None;
        for entry in entries {
            let rel = format!("{}/{}", files::TRASH_API_ALIAS, entry.name);
            // A folder with private items inside stays; they have to be
            // moved or deleted by their owners first.
            if let Err(refusal) = check_no_foreign_private(&state, &user, &id, &rel) {
                kept_back.get_or_insert(refusal);
                continue;
            }
            rels.push(rel);
        }
        let guard = state.db.drive_lock(&id).lock_owned().await;
        let drive = drive_row(&state, &id).map_err(map_files_err)?;
        blocking(move || {
            // Held by the delete itself, so a dropped request can't free it early.
            let _guard = guard;
            for rel in &rels {
                match files::purge_trash_at(&drive, &id, rel) {
                    Ok(()) => {}
                    // A second "empty trash" got there first.
                    Err(FilesError::Io(ref io)) if io.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(map_files_err(e)),
                }
            }
            match kept_back {
                Some(refusal) => Err(refusal),
                None => Ok(Json(json!({ "ok": true }))),
            }
        })
        .await
    } else {
        check_trash_item(&state, &user, &id, &path)?;
        check_no_foreign_private(&state, &user, &id, &path)?;
        let guard = state.db.drive_lock(&id).lock_owned().await;
        let drive = drive_row(&state, &id).map_err(map_files_err)?;
        blocking(move || {
            let _guard = guard;
            files::purge_trash_at(&drive, &id, &path).map_err(|e| match e {
                FilesError::HoldsPrivate(items) => holds_private_response(&state, &user, &items),
                FilesError::Io(ref io) if io.kind() == std::io::ErrorKind::InvalidInput => {
                    json_error(
                        StatusCode::BAD_REQUEST,
                        "Luna only permanently removes files that are already in the trash.",
                    )
                }
                other => map_files_err(other),
            })?;
            Ok(Json(json!({ "ok": true })))
        })
        .await
    }
}

async fn upload(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Query(query): Query<UploadQuery>,
    mut multipart: Multipart,
) -> Result<Json<FileEntry>, (StatusCode, Json<Value>)> {
    let query_path = request_path(&query.path.unwrap_or_default())?;
    let mut dest_rel = query_path.clone();
    check_access(&state, &user, &id, &dest_rel, crate::access::CAP_UPLOAD)?;
    let overwrite = query.overwrite.as_deref() == Some("1");
    // Overwrite wins over keep-both when both are asked for.
    let keep_both = query.keep_both.as_deref() == Some("1") && !overwrite;

    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|_| json_error(StatusCode::BAD_REQUEST, "Luna couldn't read this upload."))?
    {
        match field.name() {
            Some("path") => {
                dest_rel =
                    request_path(&read_bounded_text(&mut field, MAX_PATH_FIELD_BYTES).await?)?;
                if !query_path.is_empty() && dest_rel != query_path {
                    return Err(json_error(
                        StatusCode::FORBIDDEN,
                        "This upload names a different folder than the one it was sent to.",
                    ));
                }
                check_access(&state, &user, &id, &dest_rel, crate::access::CAP_UPLOAD)?;
            }
            Some("file") => {
                check_access(&state, &user, &id, &dest_rel, crate::access::CAP_UPLOAD)?;
                let original = field.file_name().unwrap_or("file").to_string();
                // A name this drive's format can't hold is refused first,
                // naming the character, before anything is written.
                let drive_root = crate::db::with_db(
                    &state.db,
                    || FilesError::UnknownDrive,
                    |conn| files::drive_root(conn, &id),
                )
                .map_err(map_files_err)?;
                files::fsrules::rules_at(std::path::Path::new(&drive_root.mount_point))
                    .check_name(original.trim())
                    .map_err(|p| map_files_err(p.into()))?;
                let mut name = files::uploads::checked_name(&original)
                    .map_err(crate::api::uploads::map_upload_err)?;
                let dir = crate::db::with_db(
                    &state.db,
                    || FilesError::UnknownDrive,
                    |conn| files::dest_dir_create(conn, &id, &dest_rel),
                )
                .map_err(map_files_err)?;
                let mut dest = files::entry_path(&dir, &name);
                // Only a destination that existed — and passed the EDIT
                // check — at this decision point may be replaced. Anything
                // that lands between here and install_temp is covered by the
                // atomic no-overwrite install below, not by the caller's
                // `overwrite` flag.
                let mut may_overwrite = false;
                if dest.exists() {
                    if keep_both {
                        // Keep both: the new file takes the next free name.
                        name = crate::files::uploads::find_free_name(&dir, &name);
                        dest = files::entry_path(&dir, &name);
                    } else if !overwrite {
                        return Err(crate::api::uploads::name_clash(Some(
                            crate::files::uploads::existing_kind(&dir, &name),
                        )));
                    } else {
                        // Overwriting is an edit, not an upload: a drop-only
                        // member cannot replace a file that is already there.
                        let file_rel = crate::photos::photos_indexer::join_rel(&dest_rel, &name);
                        if !can_write(&state, &user, &id, &file_rel)? {
                            return Err(json_error(
                                StatusCode::FORBIDDEN,
                                "You don't have permission to change this file.",
                            ));
                        }
                        may_overwrite = true;
                    }
                }

                let rel = crate::photos::photos_indexer::join_rel(&dest_rel, &name);
                let snapshot_existing = |dest: &std::path::Path| {
                    if !(may_overwrite && dest.exists()) {
                        return;
                    }
                    let root = std::path::Path::new(&drive_root.mount_point);
                    let author_id = user.id.clone();
                    if let Err(err) = crate::office::versions::checkpoint_before_write(
                        root,
                        &rel,
                        dest,
                        &author_id,
                        &user.username,
                        false,
                    ) {
                        tracing::warn!(error = %err, "office version snapshot failed");
                    }
                };
                let max_dirty =
                    crate::budget::cache_budget_from(crate::budget::meminfo().available_bytes)
                        .dirty_max_file_bytes;
                let temp = crate::db::with_db(
                    &state.db,
                    || FilesError::UnknownDrive,
                    |conn| files::temp_path(conn, &id, &dir),
                )
                .map_err(map_files_err)?;

                match buffer_field_up_to(&mut field, max_dirty, &temp).await {
                    Ok(Some(bytes)) => {
                        snapshot_existing(&dest);
                        if state
                            .ram_cache
                            .accept_dirty(&id, &rel, &name, bytes.clone(), may_overwrite)
                            .is_ok()
                        {
                            let size = bytes.len() as u64;
                            let modified = std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .map(|d| d.as_secs() as i64)
                                .unwrap_or(0);
                            invalidate_parent_listing(&state, &id, &rel);
                            if may_overwrite {
                                state.ram_cache.invalidate_thumb(&id, &rel);
                            }
                            let flush_state = state.clone();
                            let flush_id = id.clone();
                            let flush_rel = rel.clone();
                            let flush_user = user.id.clone();
                            let flush_coverage = query.coverage.clone();
                            let flush_overwrite = may_overwrite;
                            let rt = tokio::runtime::Handle::current();
                            tokio::task::spawn_blocking(move || {
                                let mount = {
                                    let Ok(conn) = flush_state.db.lock() else {
                                        flush_state.ram_cache.mark_failed(&flush_id, &flush_rel);
                                        return;
                                    };
                                    match crate::files::drive_root(&conn, &flush_id) {
                                        Ok(d) => std::path::PathBuf::from(d.mount_point),
                                        Err(_) => {
                                            flush_state
                                                .ram_cache
                                                .mark_failed(&flush_id, &flush_rel);
                                            return;
                                        }
                                    }
                                };
                                match flush_state
                                    .ram_cache
                                    .flush_dirty_to_disk(&flush_id, &flush_rel, &mount)
                                {
                                    Ok(true) => {}
                                    // Eject or memory pressure landed it
                                    // first; a delete or failure left
                                    // nothing on the drive to announce.
                                    Ok(false) => {
                                        if flush_state.ram_cache.save_failed(&flush_id, &flush_rel)
                                            || !mount
                                                .join(&*files::real_rel(&mount, &flush_rel))
                                                .is_file()
                                        {
                                            return;
                                        }
                                    }
                                    Err(e) => {
                                        if let Ok(conn) = flush_state.db.lock() {
                                            files::note_write_failure(
                                                &conn,
                                                &flush_id,
                                                &e.to_string(),
                                            );
                                        }
                                        flush_state.ram_cache.mark_failed(&flush_id, &flush_rel);
                                        return;
                                    }
                                }
                                if flush_overwrite {
                                    crate::photos::invalidate_thumb_files(
                                        &mount, &flush_id, &flush_rel,
                                    );
                                    flush_state
                                        .ram_cache
                                        .invalidate_thumb(&flush_id, &flush_rel);
                                }
                                flush_state.photos.upsert(&flush_id, &flush_rel);
                                flush_state.touch_io_activity();
                                // The save is durable NOW — only here may
                                // the collab room compact its op backlog to
                                // the uploader's claimed coverage. Firing
                                // this at accept_dirty time would drop ops
                                // the disk never received.
                                rt.spawn(async move {
                                    crate::api::collab::note_diagram_saved(
                                        &flush_state,
                                        &flush_id,
                                        &flush_rel,
                                        &flush_user,
                                        flush_coverage.as_deref(),
                                    )
                                    .await;
                                });
                            });
                            state.touch_io_activity();
                            return Ok(Json(FileEntry {
                                name,
                                kind: "file".into(),
                                size,
                                modified,
                                hidden: false,
                                saving: true,
                                save_failed: false,
                                original_name: None,
                                original_path: None,
                                link_target: None,
                                caps: String::new(),
                                private: false,
                                in_private: false,
                            }));
                        }
                        // Dirty accept refused — durable write of the buffered bytes.
                        if let Err(e) = tokio::fs::write(&temp, &bytes).await {
                            let _ = tokio::fs::remove_file(&temp).await;
                            if let Ok(conn) = state.db.lock() {
                                files::note_write_failure(&conn, &id, &e.to_string());
                            }
                            return Err(json_error(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                format!(
                                    "Luna couldn't save this file. {}",
                                    plain_upload_error(&anyhow::Error::from(e))
                                ),
                            ));
                        }
                        if let Ok(f) = std::fs::File::open(&temp) {
                            let _ = f.sync_all();
                        }
                    }
                    Ok(None) => {
                        // Already fully spilled to `temp` by buffer_field_up_to.
                        snapshot_existing(&dest);
                    }
                    Err(e) => {
                        let _ = tokio::fs::remove_file(&temp).await;
                        if let Ok(conn) = state.db.lock() {
                            files::note_write_failure(&conn, &id, &e.to_string());
                        }
                        return Err(json_error(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            format!("Luna couldn't save this file. {}", plain_upload_error(&e)),
                        ));
                    }
                }

                if let Err(e) = files::install_temp(&temp, &dest, may_overwrite) {
                    let _ = tokio::fs::remove_file(&temp).await;
                    if let Ok(conn) = state.db.lock() {
                        files::note_write_failure(&conn, &id, &e.to_string());
                    }
                    return Err(json_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!(
                            "Luna couldn't finish saving this file. {}",
                            plain_upload_error(&anyhow::Error::from(e))
                        ),
                    ));
                }
                let meta = std::fs::symlink_metadata(&dest).map_err(|_| {
                    json_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "The file saved, but Luna couldn't confirm it.",
                    )
                })?;
                let modified = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0);
                if may_overwrite {
                    crate::photos::invalidate_thumb_files(
                        std::path::Path::new(&drive_root.mount_point),
                        &id,
                        &rel,
                    );
                    state.ram_cache.invalidate_thumb(&id, &rel);
                }
                state.photos.upsert(&id, &rel);
                invalidate_parent_listing(&state, &id, &rel);
                state.touch_io_activity();
                crate::api::collab::note_diagram_saved(
                    &state,
                    &id,
                    &rel,
                    &user.id,
                    query.coverage.as_deref(),
                )
                .await;
                return Ok(Json(FileEntry {
                    name,
                    kind: "file".into(),
                    size: meta.len(),
                    modified,
                    hidden: false,
                    saving: false,
                    save_failed: false,
                    original_name: None,
                    original_path: None,
                    link_target: None,
                    caps: stamped_caps(&state, &user, &id, &rel),
                    private: false,
                    in_private: false,
                }));
            }
            _ => {}
        }
    }

    Err(json_error(
        StatusCode::BAD_REQUEST,
        "Choose a file to upload first.",
    ))
}

/// Buffer a multipart field up to `max` bytes.
///
/// - `Ok(Some(bytes))` — entire field fit in memory
/// - `Ok(None)` — exceeded `max`; `spill` holds all bytes read so far (including
///   the overflowing chunk). Caller must append the rest of the field to `spill`.
async fn buffer_field_up_to(
    field: &mut axum::extract::multipart::Field<'_>,
    max: u64,
    spill: &std::path::Path,
) -> anyhow::Result<Option<Vec<u8>>> {
    let mut buf = Vec::new();
    while let Some(chunk) = field.chunk().await? {
        if (buf.len() as u64).saturating_add(chunk.len() as u64) > max {
            let mut out = tokio::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(spill)
                .await?;
            out.write_all(&buf).await?;
            out.write_all(&chunk).await?;
            while let Some(more) = field.chunk().await? {
                out.write_all(&more).await?;
            }
            out.flush().await?;
            out.sync_all().await?;
            return Ok(None);
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(Some(buf))
}

/// Refuse to delete a folder that holds private items only their owners can
/// change — deleting it would destroy them.
fn check_no_foreign_private(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    drive_id: &str,
    path: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    let held = files::private_held(&conn, drive_id, path);
    if !held.is_empty() {
        return Err(holds_private_body(&conn, user, &held));
    }
    if crate::auth::holds_unreachable_private(user, &conn, drive_id, path) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "This folder holds private items that only their owners can delete.",
        ));
    }
    Ok(())
}

/// The refusal for deleting a folder that holds private items, worded for
/// who is asking. An Admin is told whose items they are; the items' own
/// owner is told which; anyone else learns nothing about what is inside.
pub(crate) fn holds_private_response(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    items: &[crate::private::Item],
) -> (StatusCode, Json<Value>) {
    match state.db.lock() {
        Ok(conn) => holds_private_body(&conn, user, items),
        Err(_) => json_error_code(
            StatusCode::FORBIDDEN,
            "holds_private",
            files::HOLDS_PRIVATE_MSG,
        ),
    }
}

fn holds_private_body(
    conn: &rusqlite::Connection,
    user: &crate::auth::CurrentUser,
    items: &[crate::private::Item],
) -> (StatusCode, Json<Value>) {
    let generic = || {
        json_error_code(
            StatusCode::FORBIDDEN,
            "holds_private",
            files::HOLDS_PRIVATE_MSG,
        )
    };
    if user.role == "admin" {
        let mut owners: Vec<String> = Vec::new();
        for item in items {
            let name = match crate::db::get_user(conn, &item.owner) {
                Ok(Some(u)) if !u.display_name.trim().is_empty() => u.display_name,
                Ok(Some(u)) => u.username,
                _ => "a deleted account".to_string(),
            };
            if !owners.contains(&name) {
                owners.push(name);
            }
        }
        owners.sort();
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": format!(
                    "This folder holds private items belonging to {}. They have to move or delete them first.",
                    owners.join(", ")
                ),
                "code": "holds_private",
                "owners": owners,
            })),
        );
    }
    if !items.is_empty() && items.iter().all(|i| i.owner == user.id) {
        let mut names: Vec<String> = items.iter().map(|i| i.name().to_string()).collect();
        names.sort();
        names.dedup();
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": format!(
                    "This folder holds your private items {}. Move or delete them first.",
                    names.join(", ")
                ),
                "code": "holds_private",
                "items": names,
            })),
        );
    }
    generic()
}

fn check_trash_list(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    drive_id: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    if crate::auth::has_write_on_drive(user, &conn, drive_id) {
        Ok(())
    } else {
        Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have permission to open the trash on this drive.",
        ))
    }
}

fn check_trash_item(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    drive_id: &str,
    trash_rel: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    let trash_rel = files::canonical_rel(trash_rel).map_err(map_files_err)?;
    if !trash_rel.starts_with(".luna-trash/") {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Luna only works with files that are already in the trash.",
        ));
    }
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    // A private item in the trash answers to its owner alone, Admin or not.
    if crate::auth::inside_private(&conn, drive_id, &trash_rel) {
        return if crate::auth::has_cap(user, &conn, drive_id, &trash_rel, crate::access::CAP_EDIT) {
            Ok(())
        } else {
            Err(json_error(
                StatusCode::NOT_FOUND,
                "Luna can't find that file or folder.",
            ))
        };
    }
    let original =
        files::trash_original_path(&conn, drive_id, &trash_rel).map_err(map_files_err)?;
    // Admins reach everything.
    if user.role == "admin" {
        return Ok(());
    }
    let Some(original_path) = original.filter(|p| !p.is_empty()) else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find that file or folder.",
        ));
    };
    if crate::auth::has_cap(
        user,
        &conn,
        drive_id,
        &original_path,
        crate::access::CAP_EDIT,
    ) {
        Ok(())
    } else {
        Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find that file or folder.",
        ))
    }
}

/// The HTTP surface's strict read gate: `path` must be inside a grant the
/// member can read, exactly the granted path (so an upload-only member's
/// landing resolves), or the drive root for a member holding any row on the
/// drive. Unlike WebDAV's [`can_browse_path`] walk, ancestors of a deep
/// grant stay closed — the chain to a deep file is not the member's to see.
fn check_inspect(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    drive_id: &str,
    path: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    if crate::auth::can_inspect_path(user, &conn, drive_id, path) {
        Ok(())
    } else {
        Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have permission to open this.",
        ))
    }
}

fn check_access(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    drive_id: &str,
    path: &str,
    cap: crate::access::Caps,
) -> Result<(), (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    if crate::auth::has_cap(user, &conn, drive_id, path, cap) {
        Ok(())
    } else if cap == crate::access::CAP_UPLOAD {
        Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have permission to save here.",
        ))
    } else if cap != crate::access::CAP_VIEW {
        Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have permission to change this.",
        ))
    } else {
        Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have permission to open this.",
        ))
    }
}

/// The drive's row, read under a brief hold of the central lock.
fn drive_row(state: &AppState, id: &str) -> Result<crate::db::DriveRow, FilesError> {
    crate::db::with_db(
        &state.db,
        || FilesError::UnknownDrive,
        |conn| files::drive_root(conn, id),
    )
}

/// [`crate::db::with_db`] on a background thread, so a slow drive stalls this
/// request and not the async runtime.
async fn with_db_blocking<T: Send + 'static>(
    state: &AppState,
    f: impl FnOnce(&rusqlite::Connection) -> Result<T, FilesError> + Send + 'static,
) -> Result<T, FilesError> {
    let state = state.clone();
    tokio::task::spawn_blocking(move || {
        crate::db::with_db(&state.db, || FilesError::UnknownDrive, f)
    })
    .await
    .unwrap_or_else(|_| Err(FilesError::Io(std::io::Error::other("task failed"))))
}

/// [`with_db_blocking`] holding the drive's mutation lock for the whole
/// change (see `Db::drive_lock`). Changes to one drive queue; the lock rides
/// into the thread so a dropped request can't release it early.
async fn changing<T: Send + 'static>(
    state: &AppState,
    drive_id: &str,
    f: impl FnOnce(&rusqlite::Connection) -> Result<T, FilesError> + Send + 'static,
) -> Result<T, FilesError> {
    let guard = state.db.drive_lock(drive_id).lock_owned().await;
    let state = state.clone();
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        crate::db::with_db(&state.db, || FilesError::UnknownDrive, f)
    })
    .await
    .unwrap_or_else(|_| Err(FilesError::Io(std::io::Error::other("task failed"))))
}

pub(crate) fn map_files_err(err: FilesError) -> (StatusCode, Json<Value>) {
    // A path error that is really the drive refusing a name reads the same.
    let err = match err {
        FilesError::Path(luna_core::path::PathError::Io(e)) => FilesError::Io(e),
        other => other,
    };
    match err {
        FilesError::UnknownDrive => json_error_code(
            StatusCode::NOT_FOUND,
            "unknown_drive",
            "Luna can't find this drive. Make sure it is plugged in, or unplug it and plug it in again.",
        ),
        // The drive is plugged in and busy: wait, don't unplug.
        FilesError::Erasing => json_error_code(
            StatusCode::CONFLICT,
            "drive_erasing",
            files::DRIVE_ERASING_MSG,
        ),
        // The drive is adopted and mounted, but its on-drive database could not
        // be rebuilt (read-only, or no space).
        FilesError::MissingDriveDb => json_error_code(
            StatusCode::INTERNAL_SERVER_ERROR,
            "missing_drive_db",
            files::MISSING_DRIVE_DB_MSG,
        ),
        FilesError::Path(
            luna_core::path::PathError::Absolute | luna_core::path::PathError::Escape,
        ) => json_error(StatusCode::BAD_REQUEST, "Luna can't open that path."),
        FilesError::Path(luna_core::path::PathError::NotFound(_)) => json_error_code(
            StatusCode::NOT_FOUND,
            "not_found",
            "Luna can't find that file or folder.",
        ),
        FilesError::Io(e) if e.kind() == std::io::ErrorKind::NotFound => json_error_code(
            StatusCode::NOT_FOUND,
            "not_found",
            "Luna can't find that file or folder.",
        ),
        FilesError::Io(e) if e.kind() == std::io::ErrorKind::NotADirectory => {
            json_error(StatusCode::BAD_REQUEST, "That path is not a folder.")
        }
        FilesError::Io(e) if e.kind() == std::io::ErrorKind::InvalidInput => {
            json_error(StatusCode::BAD_REQUEST, "Luna can't open that path.")
        }
        FilesError::Io(ref e) if files::fsrules::problem_of(e).is_some() => {
            let p = files::fsrules::problem_of(e).expect("checked");
            json_error_code(StatusCode::BAD_REQUEST, p.code(), p.to_string())
        }
        // A name the drive itself refuses (too long, or characters its
        // format can't hold) is the name's fault, not the drive's.
        FilesError::Io(e) if e.kind() == std::io::ErrorKind::InvalidFilename => json_error(
            StatusCode::BAD_REQUEST,
            "This drive can't use that name. Try a shorter name without special characters.",
        ),
        FilesError::Io(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded
            ) =>
        {
            json_error(
                StatusCode::INSUFFICIENT_STORAGE,
                "This drive is full. Free up some space and try again.",
            )
        }
        FilesError::Io(e) if e.kind() == std::io::ErrorKind::ReadOnlyFilesystem => json_error(
            StatusCode::CONFLICT,
            "This drive is read-only right now, so Luna can't change it.",
        ),
        FilesError::HoldsPrivate(_) => json_error_code(
            StatusCode::FORBIDDEN,
            "holds_private",
            files::HOLDS_PRIVATE_MSG,
        ),
        other => {
            // Without this the reason for the 500 is nowhere in the log.
            tracing::warn!(error = ?other, "a file operation failed on a drive");
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't use this drive. Make sure it is plugged in, or unplug it and plug it in again.",
            )
        }
    }
}

fn plain_upload_error(err: &anyhow::Error) -> String {
    let text = err.to_string();
    if text.contains("No space left") || text.contains("no space") {
        "This drive is full, so free up space or choose another drive.".into()
    } else if text.contains("Read-only") || text.contains("read-only") {
        "This drive is read-only.".into()
    } else if text.contains("Operation not permitted")
        || text.contains("(os error 1)")
        || text.contains("Permission denied")
        || text.contains("not supported")
    {
        "The drive refused the file, so unplug the drive, plug it in again, and save again.".into()
    } else {
        "Make sure the drive is plugged in and try again.".into()
    }
}

pub(crate) fn parse_range(spec: &str, total: u64) -> Option<(u64, u64)> {
    let rest = spec.strip_prefix("bytes=")?;
    if rest.contains(',') {
        return None;
    }
    let (start_s, end_s) = rest.split_once('-')?;
    if start_s.is_empty() {
        // suffix range: last N bytes
        let n: u64 = end_s.parse().ok()?;
        if n == 0 || total == 0 {
            return None;
        }
        let start = total.saturating_sub(n);
        return Some((start, total - 1));
    }
    let start: u64 = start_s.parse().ok()?;
    let end: u64 = if end_s.is_empty() {
        total.checked_sub(1)?
    } else {
        end_s.parse().ok()?
    };
    if start > end || start >= total {
        return None;
    }
    Some((start, end.min(total - 1)))
}

fn parse_range_start(content_range: &str) -> Option<u64> {
    let rest = content_range.strip_prefix("bytes ")?;
    let (start, _) = rest.split_once('-')?;
    start.parse().ok()
}

#[cfg(test)]
mod disconnected_drive_tests {
    use super::*;
    use crate::drives::DriveManager;
    use crate::drives::mount::shared_mock;

    fn state_with_disconnected_drive() -> (
        tempfile::TempDir,
        AppState,
        crate::auth::CurrentUser,
        crate::auth::CurrentUser,
    ) {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let root = dir.path().join("drive");
        std::fs::create_dir_all(&root).unwrap();
        let prefix = luna_core::marker::pick_prefix(&root).unwrap();
        crate::drives::drive_db::create(
            &root,
            &luna_core::marker::Marker::new("d1", "Vault"),
            &prefix,
        )
        .unwrap();
        crate::db::upsert_drive(
            &conn,
            "d1",
            "Vault",
            "as_is",
            "ext4",
            "sdb",
            root.to_str().unwrap(),
        )
        .unwrap();
        crate::db::set_drive_encrypted(&conn, "d1", true).unwrap();
        crate::db::set_drive_disconnected(&conn, "d1").unwrap();
        let member = crate::auth::CurrentUser {
            id: "u1".into(),
            username: "Sam".into(),
            role: "member".into(),
        };
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "d1".into(),
                path: String::new(),
                album_id: String::new(),
                user_id: member.id.clone(),
                caps: crate::access::CAP_VIEW | crate::access::CAP_EDIT | crate::access::CAP_UPLOAD,
                created_by: "admin".into(),
            },
        )
        .unwrap();
        let admin = crate::auth::CurrentUser {
            id: "u2".into(),
            username: "Max".into(),
            role: "admin".into(),
        };
        let manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
        let state = AppState::new(conn, manager, dir.path());
        (dir, state, member, admin)
    }

    fn assert_unknown_drive(result: Result<Vec<FileEntry>, ApiError>) {
        let (status, body) = result.unwrap_err();
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body.0["code"], "unknown_drive");
        assert_eq!(
            body.0["error"],
            "Luna can't find this drive. Make sure it is plugged in, or unplug it and plug it in again."
        );
    }

    #[test]
    fn disconnected_drive_listing_and_row_answer_404_unknown_drive() {
        let (_dir, state, member, admin) = state_with_disconnected_drive();
        for user in [&member, &admin] {
            assert_unknown_drive(visible_entries(&state, user, "d1", ""));
            let err = drive_row(&state, "d1").unwrap_err();
            assert!(matches!(err, FilesError::UnknownDrive));
            let (status, body) = map_files_err(err);
            assert_eq!(status, StatusCode::NOT_FOUND);
            assert_eq!(body.0["code"], "unknown_drive");
        }
    }

    #[test]
    fn permission_gates_answer_403_never_423_on_a_disconnected_drive() {
        let (_dir, state, member, _admin) = state_with_disconnected_drive();
        let stranger = crate::auth::CurrentUser {
            id: "u3".into(),
            username: "Lee".into(),
            role: "member".into(),
        };
        for user in [&member, &stranger] {
            let (status, _) = check_inspect(&state, user, "d1", "").unwrap_err();
            assert_eq!(status, StatusCode::FORBIDDEN);
            let (status, _) =
                check_access(&state, user, "d1", "", crate::access::CAP_VIEW).unwrap_err();
            assert_eq!(status, StatusCode::FORBIDDEN);
        }
    }

    #[test]
    fn disconnecting_a_drive_keeps_its_recent_items_instead_of_deleting_them() {
        let (dir, state, member, _admin) = state_with_disconnected_drive();
        let root = dir.path().join("drive");
        {
            let conn = crate::drives::drive_db::open(&root).unwrap();
            conn.execute(
                "INSERT INTO user_recents (user_id, drive_id, path, kind, accessed_at)
                 VALUES (?1, 'd1', 'Notes', 'dir', 100)",
                [&member.id],
            )
            .unwrap();
        }
        let Json(items) = get_recents_sync(state.clone(), member.clone()).unwrap();
        assert!(items.is_empty(), "recents are hidden while disconnected");

        let drive_conn = crate::drives::drive_db::open(&root).unwrap();
        let count: i64 = drive_conn
            .query_row(
                "SELECT count(*) FROM user_recents WHERE drive_id = 'd1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            count, 1,
            "a disconnected drive is only temporarily unavailable"
        );
    }

    #[test]
    fn apply_list_limit_truncates_visible_dirs_first_and_marks_header() {
        let entry = |name: &str, kind: &str, hidden: bool| FileEntry {
            name: name.to_string(),
            kind: kind.to_string(),
            size: 0,
            modified: 0,
            hidden,
            saving: false,
            save_failed: false,
            original_name: None,
            original_path: None,
            link_target: None,
            caps: String::new(),
            private: false,
            in_private: false,
        };
        let mut items = vec![
            entry(".hidden-dir", "dir", true),
            entry("z.txt", "file", false),
            entry("b-dir", "dir", false),
            entry("a.txt", "file", false),
            entry("a-dir", "dir", false),
        ];

        let headers = apply_list_limit(&mut items, Some(10));
        assert!(headers.get("x-luna-truncated").is_none());
        assert_eq!(items.len(), 5);

        let headers = apply_list_limit(&mut items, Some(3));
        assert_eq!(
            headers
                .get("x-luna-truncated")
                .and_then(|v| v.to_str().ok()),
            Some("1")
        );
        let names: Vec<&str> = items.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["a-dir", "b-dir", "a.txt"]);
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod http_tests;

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
struct ContentQuery {
    path: Option<String>,
    download: Option<String>,
}

#[derive(Deserialize)]
struct DeleteQuery {
    path: Option<String>,
    /// Client-generated operation id. Replaying it after a lost answer returns
    /// the recorded result instead of deleting again at a possibly reused path.
    op: Option<String>,
    /// Size from the photo row. A file of a different size at the path is a
    /// replacement, not the photo this delete was started for.
    size: Option<u64>,
    /// Identity token captured from the photo row when it was listed. The
    /// server rebuilds it from the index entry, so a same-size replacement
    /// cannot inherit a stale selection.
    ident: Option<String>,
    /// Generation returned with the listing's identity capture. It names the
    /// exact file the listed row described, not just its metadata.
    generation: Option<String>,
}

#[derive(Deserialize)]
struct PhotoIdentityQuery {
    path: Option<String>,
    /// Token built from the listed photo row. The capture is bound to that row.
    ident: Option<String>,
}

#[derive(Deserialize)]
struct ReceiptQuery {
    op: Option<String>,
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
        .route(
            "/api/v1/drives/{id}/files/photo-identity",
            get(photo_identity_capture),
        )
        .route(
            "/api/v1/drives/{id}/files/delete-receipt",
            get(delete_receipt),
        )
        .route("/api/v1/drives/{id}/files/resolve", get(resolve_entry))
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

async fn list(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Query(query): Query<ListQuery>,
) -> Result<Json<Vec<FileEntry>>, (StatusCode, Json<Value>)> {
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
    query: ListQuery,
) -> Result<Json<Vec<FileEntry>>, (StatusCode, Json<Value>)> {
    let rel = request_path(&query.path.unwrap_or_default())?;
    if rel == files::TRASH_API_ALIAS || rel.starts_with(&format!("{}/", files::TRASH_API_ALIAS)) {
        return list_trash_view(&state, &user, &id, &rel);
    }
    check_inspect(&state, &user, &id, &rel)?;
    // Guest file-link parity: listing a file the member may read yields a
    // one-entry listing, so a deep link to a granted file (`?path=<file>`)
    // resolves instead of failing with "not a folder".
    if !rel.is_empty()
        && let Some(entry) = file_list_entry(&state, &user, &id, &rel)?
    {
        return Ok(Json(vec![entry]));
    }
    Ok(Json(visible_entries(&state, &user, &id, &rel)?))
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
    let stat = files::stat_at(&drive, rel).map_err(map_files_err)?;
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
/// dashboard card — taken from the same listing the Files page shows, so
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
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;

    let drives = crate::db::list_drives(&conn).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't read drive status.",
        )
    })?;
    let known_drives: std::collections::HashSet<String> =
        drives.iter().map(|d| d.id.clone()).collect();
    let ready_drives: std::collections::HashSet<String> = drives
        .into_iter()
        .filter(|d| (d.state == "as_is" || d.state == "readonly") && !d.mount_point.is_empty())
        .map(|d| d.id)
        .collect();

    let mut stmt = conn
        .prepare(
            "SELECT drive_id, path, kind, accessed_at
             FROM user_recents
             WHERE user_id = ?1
             ORDER BY accessed_at DESC",
        )
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't read your recents.",
            )
        })?;

    let rows: Vec<(String, String, String, i64)> = stmt
        .query_map(rusqlite::params![user.id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't read your recents.",
            )
        })?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't read your recents.",
            )
        })?;

    let mut items = Vec::new();
    let mut to_delete = Vec::new();
    let mut to_update = Vec::new();

    // Every row (already capped at RECENTS_LIMIT_PER_USER) is checked so stale
    // ones get pruned, but at most 10 items are returned.
    for (drive_id, path, kind, at) in rows {
        if !known_drives.contains(&drive_id) {
            to_delete.push((drive_id, path));
            continue;
        }
        // A drive that is only temporarily not ready keeps its rows.
        if !ready_drives.contains(&drive_id) {
            continue;
        }

        if path.is_empty() {
            if crate::auth::has_drive_access(&user, &conn, &drive_id) && items.len() < 10 {
                items.push(files::recents::RecentItem {
                    kind: "drive".into(),
                    drive_id,
                    path,
                    at,
                });
            }
            continue;
        }

        if files::stat(&conn, &drive_id, &path).is_ok() {
            if items.len() < 10 && crate::auth::can_inspect_path(&user, &conn, &drive_id, &path) {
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
                if items.len() < 10 {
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

    for (old_d, old_p, new_d, new_p, new_kind, at) in to_update {
        let _ = conn.execute(
            "DELETE FROM user_recents WHERE user_id = ?1 AND drive_id = ?2 AND path = ?3",
            rusqlite::params![user.id, old_d, old_p],
        );
        let _ = conn.execute(
            "INSERT INTO user_recents (user_id, drive_id, path, kind, accessed_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(user_id, drive_id, path) DO UPDATE SET
                accessed_at = max(user_recents.accessed_at, excluded.accessed_at)",
            rusqlite::params![user.id, new_d, new_p, new_kind, at],
        );
    }
    for (d, p) in to_delete {
        let _ = conn.execute(
            "DELETE FROM user_recents WHERE user_id = ?1 AND drive_id = ?2 AND path = ?3",
            rusqlite::params![user.id, d, p],
        );
    }

    let mut seen = std::collections::HashSet::new();
    items.retain(|item| seen.insert((item.kind.clone(), item.drive_id.clone(), item.path.clone())));
    items.truncate(10);

    Ok(Json(items))
}

async fn record_recent(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Json(body): Json<RecordRecentBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    let path = request_path(&body.path.unwrap_or_default())?;
    if path.is_empty() {
        if !matches!(crate::db::get_drive(&conn, &body.drive_id), Ok(Some(_))) {
            return Err(json_error(
                StatusCode::NOT_FOUND,
                "Luna can't find that drive.",
            ));
        }
        if !crate::auth::has_drive_access(&user, &conn, &body.drive_id) {
            return Err(json_error(
                StatusCode::FORBIDDEN,
                "You don't have permission to open this.",
            ));
        }
    } else if !crate::auth::can_inspect_path(&user, &conn, &body.drive_id, &path) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have permission to open this.",
        ));
    }
    let kind = body
        .kind
        .as_deref()
        .unwrap_or(if path.is_empty() { "drive" } else { "file" });
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    files::recents::record(&conn, &user.id, &body.drive_id, &path, kind, now_ms).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't save that recent item.",
        )
    })?;
    Ok(Json(json!({ "ok": true })))
}

async fn delete_recent(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Query(query): Query<DeleteRecentQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    if let (Some(drive_id), Some(path)) = (query.drive_id, query.path) {
        // Recents key on the canonical path — the removal must spell it
        // the same way the record did, or it silently matches nothing.
        let path = request_path(&path)?;
        files::recents::remove(&conn, &user.id, &drive_id, &path).map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't remove that recent item.",
            )
        })?;
    } else {
        files::recents::clear_user(&conn, &user.id).map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't clear recents.",
            )
        })?;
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
        stat.writable = crate::auth::has_cap(&user, &conn, &id, &rel, crate::access::CAP_EDIT);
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
    let totals_drive = if stat.kind == "dir" && !(in_trash && rel == files::TRASH_API_ALIAS) {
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

/// A move older than the client's retry window cannot be replayed safely: its
/// receipt may have been pruned to a tombstone, and a replacement may now sit
/// at the original path. Refuse instead of turning the retry into a new delete.
const EXPIRED_RECEIPT_MESSAGE: &str =
    "Luna can't check that move anymore. Refresh Photos and try again.";
/// Stable code so a client can treat an expiry that arrives mid-batch as one
/// blocked photo instead of a failure of the whole batch.
const EXPIRED_RECEIPT_CODE: &str = "expired_receipt";

fn expired_receipt_error() -> ApiError {
    json_error_code(
        StatusCode::CONFLICT,
        EXPIRED_RECEIPT_CODE,
        EXPIRED_RECEIPT_MESSAGE,
    )
}

/// Hash a file outside the global database mutex. A missing file carries no
/// proof; the identity checks under the lock refuse to replay it either way.
async fn hash_without_db_lock(
    path: Option<std::path::PathBuf>,
) -> Result<Option<files::SourceContent>, FilesError> {
    let Some(path) = path else {
        return Ok(None);
    };
    match tokio::task::spawn_blocking(move || files::source_content_at(&path)).await {
        Ok(Ok(content)) => Ok(content),
        Ok(Err(FilesError::Io(e))) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        // The confined resolver reports a missing source here rather than an
        // io error from opening the joined path.
        Ok(Err(FilesError::Path(luna_core::path::PathError::NotFound(_)))) => Ok(None),
        Ok(Err(e)) => Err(e),
        Err(_) => Err(FilesError::Io(std::io::Error::other("task failed"))),
    }
}

/// Test-only hook: revoke a user's grants between the outside CAP_EDIT check
/// and the commit lock, proving the locked recheck still guards the rename.
#[cfg(test)]
static TEST_REVOKE_DURING_SOURCE_READ: std::sync::LazyLock<
    std::sync::Mutex<Option<(std::path::PathBuf, String)>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(None));

/// Revoke `user_id`'s grants as soon as the unlocked source read starts.
#[cfg(test)]
pub fn revoke_grants_during_source_read(db_path: &std::path::Path, user_id: &str) {
    *TEST_REVOKE_DURING_SOURCE_READ.lock().unwrap() =
        Some((db_path.to_path_buf(), user_id.to_string()));
}

#[cfg(test)]
pub fn clear_revoke_during_source_read() {
    *TEST_REVOKE_DURING_SOURCE_READ.lock().unwrap() = None;
}

/// Fingerprint the entry a delete is about to move. Only the path lookup holds
/// the DB lock; reading a large video on a slow drive runs unlocked. The
/// identity is rechecked under the lock before the receipt is committed.
async fn source_content_for(
    state: &AppState,
    drive_id: &str,
    rel: &str,
) -> Result<Option<files::SourceContent>, FilesError> {
    let (drive, rel) = (drive_id.to_string(), rel.to_string());
    let path = with_db_blocking(state, move |conn| {
        files::source_disk_path(conn, &drive, &rel)
    })
    .await?;
    #[cfg(test)]
    if let Some((db_path, user_id)) = TEST_REVOKE_DURING_SOURCE_READ.lock().unwrap().as_ref() {
        let conn = rusqlite::Connection::open(db_path).unwrap();
        conn.execute(
            "DELETE FROM access_members WHERE user_id = ?1",
            rusqlite::params![user_id],
        )
        .unwrap();
    }
    hash_without_db_lock(Some(path)).await
}

/// Fingerprint the entry a receipt says its move landed on, with no DB lock
/// held during the content read.
async fn receipt_content_for(
    state: &AppState,
    receipt: &crate::db::DeleteReceipt,
) -> Result<Option<files::SourceContent>, FilesError> {
    let (drive, rel, trash_path) = (
        receipt.drive_id.clone(),
        receipt.path.clone(),
        receipt.trash_path.clone(),
    );
    let path = with_db_blocking(state, move |conn| {
        files::trash_entry_disk_path(conn, &drive, &rel, &trash_path)
    })
    .await?;
    hash_without_db_lock(path).await
}

/// Fingerprint the Trash entry a purge is about to destroy, with no database
/// lock held during the read. The note written before the purge revalidates
/// this proof under the lock, so a replacement swapped in during the read
/// cannot settle a receipt it does not belong to.
async fn purge_content_for(
    state: &AppState,
    drive_id: &str,
    trash_rel: &str,
) -> Result<Option<files::SourceContent>, FilesError> {
    // Only a verified incomplete receipt can lose proof when this entry is
    // destroyed. Ask that under a short DB lock before reading any bytes: an
    // unreadable entry with no receipt must not stop the rest of Empty Trash.
    let (drive, rel) = (drive_id.to_string(), trash_rel.to_string());
    let (proof_drive, proof_rel) = (drive.clone(), rel.clone());
    if !with_db_blocking(state, move |conn| {
        files::purge_needs_content(conn, &proof_drive, &proof_rel)
    })
    .await?
    {
        return Ok(None);
    }
    let path = match with_db_blocking(state, move |conn| {
        files::source_disk_path(conn, &drive, &rel)
    })
    .await
    {
        Ok(path) => path,
        // A second purge may have removed the entry after the listing. That
        // is the same benign NotFound the purge itself ignores.
        Err(FilesError::Path(luna_core::path::PathError::NotFound(_))) => return Ok(None),
        Err(FilesError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    hash_without_db_lock(Some(path)).await
}

/// Record the identity of a photo while its listed row is still current. The
/// browser calls this as a listing page arrives and again before a delete; the
/// returned generation is kept with the listed row and sent back on DELETE, so
/// a same-size, same-second replacement cannot inherit the capture.
async fn photo_identity_capture(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Query(query): Query<PhotoIdentityQuery>,
) -> Result<Json<Value>, ApiError> {
    let rel = request_path(&query.path.unwrap_or_default())?;
    let Some(token) = query.ident.filter(|s| !s.is_empty()) else {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Luna couldn't check that photo.",
        ));
    };
    check_access(&state, &user, &id, &rel, crate::access::CAP_VIEW)?;
    let (drive, path) = (id.clone(), rel.clone());
    let disk_path = with_db_blocking(&state, move |conn| {
        files::source_disk_path(conn, &drive, &path)
    })
    .await
    .map_err(map_files_err)?;
    let proof = hash_without_db_lock(Some(disk_path))
        .await
        .map_err(map_files_err)?;
    let Some(proof) = proof else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find that photo anymore.",
        ));
    };
    let generation = with_db_blocking(&state, move |conn| {
        files::capture_photo_identity(conn, &id, &rel, &token, &proof)
    })
    .await
    .map_err(map_files_err)?;
    Ok(Json(json!({ "ok": true, "generation": generation })))
}

/// What a receipt reconciliation can report under the database lock.
enum Reconcile {
    /// Settled: the trash path when the move is complete, otherwise none.
    Done(Option<String>),
    /// A landed entry is present but needs a fingerprint. Hashing it here
    /// would hold the global mutex while a large file is read; collect the
    /// proof outside the lock and try again.
    NeedProof,
}

/// Reconcile a receipt whose move may have landed. The metadata work after the
/// rename (private row, provenance, grants, previews) must finish before the
/// receipt is marked complete, or a later replay would treat the repair as
/// done when a crash skipped it.
fn reconcile_delete_receipt(
    conn: &rusqlite::Connection,
    receipt: &crate::db::DeleteReceipt,
    content: Option<&files::SourceContent>,
) -> Result<Reconcile, FilesError> {
    if !receipt.completed && !receipt.trash_path.is_empty() {
        match files::trash_entry_matches_with_content(
            conn,
            &receipt.drive_id,
            &receipt.path,
            &receipt.trash_path,
            &receipt.op_id,
            &receipt.snapshot,
            content,
        )? {
            files::TrashEntryMatch::NeedContent => return Ok(Reconcile::NeedProof),
            files::TrashEntryMatch::No => {}
            files::TrashEntryMatch::Yes => {
                // Repair the records of the item this receipt moved, never
                // whatever else may now sit at its original path. The one
                // unlocked fingerprint serves both checks, so a landed entry
                // is not read twice here.
                files::repair_trash_move_with_content(
                    conn,
                    &receipt.drive_id,
                    &receipt.path,
                    &receipt.trash_path,
                    &receipt.op_id,
                    &receipt.snapshot,
                    content,
                )?;
                files::clear_pending_photo_cleanup(conn, &receipt.op_id)?;
                files::clear_trash_form_staging(conn, &receipt.op_id)?;
                crate::db::finish_delete_receipt(conn, &receipt.op_id, &receipt.trash_path)
                    .map_err(FilesError::Db)?;
                return Ok(Reconcile::Done(Some(receipt.trash_path.clone())));
            }
        }
    }
    Ok(Reconcile::Done(
        receipt.completed.then_some(receipt.trash_path.clone()),
    ))
}

/// An album home that was away during a delete still owns a membership after
/// the client's operation id expires. Process that recorded cleanup without
/// using the expired id to authorise another move. A still-away home keeps the
/// pending row for a later replay.
fn reconcile_expired_cleanup(
    conn: &rusqlite::Connection,
    op_id: &str,
    user_id: &str,
) -> Result<(), FilesError> {
    // A staged form outlives receipt pruning to guard its answers. Once the
    // client can no longer retry, resolve it here so the form is not blocked
    // for ever by an operation nobody can finish.
    let _ = files::reconcile_expired_form_staging(conn, op_id, user_id);
    let Some(pending) = files::pending_photo_cleanup(conn, op_id)? else {
        return Ok(());
    };
    // The receipt's own payload is cleared at expiry, so the pending row is
    // the authority for its drive and path. Only the user who started the move
    // may drive its cleanup.
    if pending.user_id != user_id {
        return Ok(());
    }
    let _ = files::reconcile_pending_photo_cleanup(conn, &pending.drive_id, op_id);
    Ok(())
}

/// A receipt answers a replay before any permission check: the delete that
/// created it may already have revoked the caller's grant on the original path,
/// and the Trash entry may be hidden from them as well. An incomplete receipt
/// whose planned destination now holds an entry means the daemon stopped after
/// the rename and before the completion; repair and finish it here instead of
/// deleting a replacement that may since occupy the original path.
async fn replayed_delete(
    state: &AppState,
    user: &crate::auth::CurrentUser,
    drive_id: &str,
    path: &str,
    op_id: &str,
    content: Option<&files::SourceContent>,
) -> Result<Option<String>, (StatusCode, Json<Value>)> {
    if op_id.is_empty() || op_id.len() > 128 {
        return Ok(None);
    }
    let (op, user_id, drive, rel) = (
        op_id.to_string(),
        user.id.clone(),
        drive_id.to_string(),
        path.to_string(),
    );
    // A short lock reads the receipt; the landed file is hashed after it is
    // released, then the identity is rechecked in the commit lock below.
    let op_for_read = op.clone();
    let receipt = with_db_blocking(state, move |conn| {
        crate::db::get_delete_receipt(conn, &op_for_read).map_err(FilesError::Db)
    })
    .await
    .map_err(map_files_err)?;
    let Some(receipt) = receipt else {
        // A pruned receipt leaves no row, but the client's timestamp-prefixed
        // id still says when the operation started. Refuse an expired id
        // rather than turning this replay into a fresh delete of a replacement.
        return if crate::db::operation_id_expired(op_id) {
            Err(expired_receipt_error())
        } else {
            Ok(None)
        };
    };
    if receipt.expired() {
        let (op_in, user_in) = (op.clone(), user_id.clone());
        with_db_blocking(state, move |conn| {
            reconcile_expired_cleanup(conn, &op_in, &user_in)
        })
        .await
        .map_err(map_files_err)?;
        return Err(expired_receipt_error());
    }
    if receipt.user_id != user_id || receipt.drive_id != drive || receipt.path != rel {
        return Ok(None);
    }
    let mut content = content.cloned();
    for attempt in 0..2 {
        let (op_in, user_id_in, drive_in, rel_in) =
            (op.clone(), user_id.clone(), drive.clone(), rel.clone());
        let content_in = content.clone();
        let outcome = with_db_blocking(state, move |conn| {
            // Re-read under the commit lock: a concurrent retry may have
            // settled this receipt while the content read was running.
            let Some(current) =
                crate::db::get_delete_receipt(conn, &op_in).map_err(FilesError::Db)?
            else {
                return Ok(Reconcile::Done(None));
            };
            if current.expired() {
                reconcile_expired_cleanup(conn, &op_in, &user_id_in)?;
                return Ok(Reconcile::Done(None));
            }
            if current.user_id != user_id_in
                || current.drive_id != drive_in
                || current.path != rel_in
            {
                return Ok(Reconcile::Done(None));
            }
            reconcile_delete_receipt(conn, &current, content_in.as_ref())
        })
        .await
        .map_err(map_files_err)?;
        match outcome {
            // The entry landed after the first fingerprint read. Hashing it
            // under the lock would stall every other database request, so
            // collect the proof unlocked and reconcile once more.
            Reconcile::NeedProof if attempt == 0 => {
                content = receipt_content_for(state, &receipt)
                    .await
                    .map_err(map_files_err)?;
            }
            Reconcile::NeedProof => return Ok(None),
            Reconcile::Done(result) => return Ok(result),
        }
    }
    Ok(None)
}

/// `GET .../files/delete-receipt?op=<id>` — the safe home for a lost delete
/// answer. No grant on the original path is needed: a Member's direct grant is
/// revoked by the move, and the Trash listing may no longer show the entry.
/// Receipts are scoped to the caller and the drive, so this leaks no paths.
async fn delete_receipt(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Query(query): Query<ReceiptQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let Some(op) = query.op.filter(|s| !s.is_empty() && s.len() <= 128) else {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Luna couldn't check that move.",
        ));
    };
    let (user_id, drive) = (user.id.clone(), id.clone());
    let op_for_read = op.clone();
    let receipt = with_db_blocking(&state, move |conn| {
        crate::db::get_delete_receipt(conn, &op_for_read).map_err(FilesError::Db)
    })
    .await
    .map_err(map_files_err)?;
    let Some(receipt) = receipt else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find that move.",
        ));
    };
    if receipt.expired() {
        let (op_in, user_in) = (op.clone(), user_id.clone());
        with_db_blocking(&state, move |conn| {
            reconcile_expired_cleanup(conn, &op_in, &user_in)
        })
        .await
        .map_err(map_files_err)?;
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find that move.",
        ));
    }
    if receipt.user_id != user_id || receipt.drive_id != drive {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find that move.",
        ));
    }
    if receipt.completed {
        // A settled move answers before any filesystem work: the Trash entry
        // may have been replaced or become unreadable since the move landed.
        return Ok(Json(json!({
            "completed": true,
            "path": receipt.path,
            "trash_path": receipt.trash_path,
        })));
    }
    let mut content = receipt_content_for(&state, &receipt)
        .await
        .map_err(map_files_err)?;
    let mut found = None;
    for attempt in 0..2 {
        let (op_in, user_id_in, drive_in) = (op.clone(), user_id.clone(), drive.clone());
        let content_in = content.clone();
        let outcome = with_db_blocking(&state, move |conn| {
            let Some(current) =
                crate::db::get_delete_receipt(conn, &op_in).map_err(FilesError::Db)?
            else {
                return Ok(None);
            };
            if current.expired() {
                reconcile_expired_cleanup(conn, &op_in, &user_id_in)?;
                return Ok(None);
            }
            if current.user_id != user_id_in || current.drive_id != drive_in {
                return Ok(None);
            }
            // Use the same reconciliation as a replay: a move whose answer was
            // lost may be on disk already, and a Member who lost the grant
            // cannot see the Trash entry to settle it themselves. The first
            // probe must report the completed outcome.
            let reconcile = reconcile_delete_receipt(conn, &current, content_in.as_ref())?;
            Ok(Some((
                current.path.clone(),
                current.trash_path.clone(),
                matches!(reconcile, Reconcile::Done(Some(_))),
                reconcile,
            )))
        })
        .await
        .map_err(map_files_err)?;
        match outcome {
            // An entry landed after the fingerprint read; retry with a proof
            // collected outside the database mutex.
            Some((_, _, _, Reconcile::NeedProof)) if attempt == 0 => {
                content = receipt_content_for(&state, &receipt)
                    .await
                    .map_err(map_files_err)?;
            }
            Some((path, trash_path, completed, Reconcile::NeedProof))
            | Some((path, trash_path, completed, Reconcile::Done(_))) => {
                found = Some((path, trash_path, completed));
                break;
            }
            None => break,
        }
    }
    match found {
        Some((path, trash_path, completed)) => Ok(Json(json!({
            "completed": completed,
            "path": path,
            "trash_path": trash_path,
        }))),
        None => Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find that move.",
        )),
    }
}

async fn delete_entry(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Query(query): Query<DeleteQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let rel = request_path(&query.path.unwrap_or_default())?;
    let op = query.op.filter(|s| !s.is_empty() && s.len() <= 128);
    // Look the receipt up before any file is opened. A replay this caller owns
    // may hash without CAP_EDIT -- the original delete revoked that grant --
    // but a fresh delete, or an id belonging to someone else, must be
    // authorized first. A settled receipt needs no filesystem work at all.
    let receipt = match op.as_deref() {
        Some(op_id) => {
            let owned_op = op_id.to_string();
            with_db_blocking(&state, move |conn| {
                crate::db::get_delete_receipt(conn, &owned_op).map_err(FilesError::Db)
            })
            .await
            .map_err(map_files_err)?
        }
        None => None,
    };
    let owned_by_caller =
        |r: &crate::db::DeleteReceipt| r.user_id == user.id && r.drive_id == id && r.path == rel;
    let owned = receipt
        .as_ref()
        .is_some_and(|r| !r.completed && !r.expired() && owned_by_caller(r));
    let settled = receipt
        .as_ref()
        .is_some_and(|r| (r.completed || r.expired()) && owned_by_caller(r));
    // No receipt, or a receipt that belongs to another file or person, gives
    // this caller no shortcut: authorize before any work at all.
    if !owned && !settled {
        check_access(&state, &user, &id, &rel, crate::access::CAP_EDIT)?;
    }
    // Fingerprint the entry a receipt says it moved to, outside the DB lock.
    // Hashing the landed entry needs no grant on the original path and lets a
    // replay settle without ever looking at a replacement there.
    let mut receipt_content = match receipt.as_ref() {
        Some(r) if owned => receipt_content_for(&state, r)
            .await
            .map_err(map_files_err)?,
        _ => None,
    };
    // Replay first, before resolving or hashing the source: a DELETE whose
    // rename landed can answer from the receipt even when the original path
    // is gone. Otherwise the source lookup could 404 after a successful move.
    if let Some(op_id) = op.as_deref()
        && let Some(trash_path) =
            replayed_delete(&state, &user, &id, &rel, op_id, receipt_content.as_ref()).await?
    {
        return Ok(Json(json!({
            "ok": true, "trash_path": trash_path, "receipt": "completed",
        })));
    }
    // The receipt did not settle, so this request will read and move the
    // original entry again. A retry needs Write even when the receipt belongs
    // to the caller: the first move may have revoked that grant before it
    // stopped, and reconciliation must not reopen the path for them.
    if owned && !settled {
        check_access(&state, &user, &id, &rel, crate::access::CAP_EDIT)?;
    }
    // Hash outside the DB lock, but only when a proof can still matter. A
    // completed or expired receipt settles without reading an unreadable
    // replacement, and an id past its window can never authorize a new move.
    let expired_id = op.as_deref().is_some_and(crate::db::operation_id_expired);
    let mut source_content = if (op.is_some() && !settled && !expired_id) || query.ident.is_some() {
        source_content_for(&state, &id, &rel)
            .await
            .map_err(map_files_err)?
    } else {
        None
    };
    // The "someone else's private items" guard runs inside the same drive
    // lock and DB lock as the delete itself: a private item created between
    // a separate check and the unlink can no longer be destroyed unseen.
    enum Deleted {
        Trashed(String),
        /// A concurrent replay won the drive lock while this request waited.
        Receipt(String),
        /// The operation id belongs to another file or person.
        WrongReceipt,
        /// The operation id outlived its receipt; a retry must not delete.
        ExpiredReceipt,
        /// The path no longer holds the file this operation was started for.
        Changed,
        /// The move landed but photo/album cleanup failed. No receipt owns this
        /// move, so report the landed trash path and keep the caches coherent
        /// instead of failing after the rename with no way to repair.
        CleanupPending(String),
        /// A landed entry appeared after the proof read; collect a fingerprint
        /// outside the locks and retry the whole operation once.
        NeedProof,
        /// An unlocked source read found no file, but a regular file is there
        /// now. Hashing it under the global lock would stall every other
        /// database request, so ask for a fresh proof outside the lock.
        NeedSourceProof,
        /// The caller lost Write while the unlocked proof was being read.
        NoWrite,
        HoldsPrivate,
        /// A different operation has a form's answers staged for this path and
        /// has not finished moving the document.
        StagingPending,
    }
    let mut retried_proof = false;
    let mut retried_source_proof = false;
    let outcome = loop {
        let drive = id.clone();
        let path = rel.clone();
        let op_in = op.clone();
        let size = query.size;
        let ident_in = query.ident.clone();
        let gen_in = query.generation.clone();
        let user = user.clone();
        let source_for_attempt = source_content.clone();
        let proof = receipt_content.clone();
        let guard = state.db.drive_lock(&drive).lock_owned().await;
        let loop_state = state.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            let _guard = guard;
            crate::db::with_db(
                &loop_state.db,
                || FilesError::UnknownDrive,
                |conn| {
                    let mut recorded_trash: Option<String> = None;
                    if let Some(op_id) = op_in.as_deref() {
                        match crate::db::get_delete_receipt(conn, op_id).map_err(FilesError::Db)? {
                            Some(r) if r.expired() => {
                                reconcile_expired_cleanup(conn, op_id, &user.id)?;
                                return Ok(Deleted::ExpiredReceipt);
                            }
                            Some(r)
                                if r.user_id != user.id
                                    || r.drive_id != drive
                                    || r.path != path =>
                            {
                                return Ok(Deleted::WrongReceipt);
                            }
                            // A replay won the drive lock while this request
                            // waited, or the daemon stopped after the rename
                            // with the receipt still incomplete. Reconcile
                            // through the same repair as every other replay,
                            // and only then mark the move complete.
                            Some(r) => {
                                recorded_trash = Some(r.trash_path.clone());
                                match reconcile_delete_receipt(conn, &r, proof.as_ref())? {
                                    Reconcile::Done(Some(trash_path)) => {
                                        return Ok(Deleted::Receipt(trash_path));
                                    }
                                    Reconcile::NeedProof => return Ok(Deleted::NeedProof),
                                    Reconcile::Done(None) => {}
                                }
                                // Reconciliation settled nothing, so the
                                // source identity may still decide this replay.
                                // A regular file that appeared after the
                                // unlocked read must be fingerprinted outside
                                // the lock, never here.
                                if !r.completed
                                    && source_for_attempt.is_none()
                                    && files::source_needs_proof(conn, &drive, &path)?
                                {
                                    return Ok(Deleted::NeedSourceProof);
                                }
                                // No landed entry: the daemon stopped before
                                // the rename. Resume only if the file still
                                // at this path is the one the receipt saw.
                                // A same-size replacement must not inherit
                                // this receipt or overwrite its snapshot.
                                if !r.completed
                                    && !files::source_identity_matches_with_content(
                                        conn,
                                        &drive,
                                        &path,
                                        &r.snapshot,
                                        source_for_attempt.as_ref(),
                                    )?
                                {
                                    return Ok(Deleted::Changed);
                                }
                            }
                            None => {
                                // The tombstone may already have been pruned.
                                // A timestamp-prefixed id past the window must
                                // still refuse, or this retry deletes a
                                // replacement at the original path.
                                if crate::db::operation_id_expired(op_id) {
                                    reconcile_expired_cleanup(conn, op_id, &user.id)?;
                                    return Ok(Deleted::ExpiredReceipt);
                                }
                            }
                        }
                    }
                    // A form delete that stopped after staging left its answers
                    // and uploads at a Trash candidate while the document is
                    // still here. Moving it with a different operation (or
                    // none) would strand those companions, and a restore could
                    // not bring them back with the document. The staging row
                    // outlives receipt pruning, so only the operation that owns
                    // it may continue its own retry.
                    if files::form_delete_staging_pending(conn, &drive, &path, op_in.as_deref())? {
                        return Ok(Deleted::StagingPending);
                    }
                    // A fresh receipt-backed delete also needs the unlocked
                    // proof: a regular file that appeared after the read must
                    // not be hashed while the database mutex is held.
                    if op_in.is_some()
                        && source_for_attempt.is_none()
                        && files::source_needs_proof(conn, &drive, &path)?
                    {
                        return Ok(Deleted::NeedSourceProof);
                    }
                    // A grant revoked while the unlocked proof was read must
                    // not authorize this move. Recheck under the same lock as
                    // the rename, after any receipt reconciliation settled.
                    if !crate::auth::has_cap(&user, conn, &drive, &path, crate::access::CAP_EDIT) {
                        return Ok(Deleted::NoWrite);
                    }
                    // Identity precondition: a reused path that now holds a
                    // different file must not be trashed by a stale operation.
                    if let Some(expected) = size {
                        match files::stat(conn, &drive, &path) {
                            Ok(stat) if stat.size == expected => {}
                            Ok(_) => return Ok(Deleted::Changed),
                            Err(e) => return Err(e),
                        }
                    }
                    if let Some(expected) = ident_in.as_deref() {
                        // The generation came back with the listed row. A
                        // token alone describes copyable metadata; looking up
                        // the capture by generation ties this delete to the
                        // exact file that row described.
                        let generation = gen_in.as_deref().filter(|g| !g.is_empty());
                        if !files::photo_identity_matches(
                            conn,
                            &drive,
                            &path,
                            expected,
                            generation,
                            source_for_attempt.as_ref(),
                        )? {
                            // The listed row, its capture or the file now at
                            // the path no longer agree. Deleting here would
                            // trash a same-size replacement.
                            return Ok(Deleted::Changed);
                        }
                    }
                    let held = files::private_held(conn, &drive, &path);
                    if !held.is_empty() {
                        return Err(FilesError::HoldsPrivate(held));
                    }
                    if crate::auth::holds_unreachable_private(&user, conn, &drive, &path) {
                        return Ok(Deleted::HoldsPrivate);
                    }
                    // The moved entry's kind decides which previews to drop.
                    let was_dir = files::stat(conn, &drive, &path).is_ok_and(|s| s.kind == "dir");
                    if let Some(op_id) = op_in.as_deref() {
                        // Name the destination before the rename, so a crash
                        // after the move still leaves a receipt a replay can
                        // recognise instead of deleting a replacement here.
                        // A retry resumes the candidate this receipt already
                        // named: form companions may have been staged there
                        // before the earlier attempt stopped, and a fresh
                        // prefix would strand them under the old entry.
                        let prefix = match recorded_trash
                            .as_deref()
                            .map(|recorded| {
                                files::trash_prefix_from_recorded_path(
                                    conn, &drive, &path, recorded,
                                )
                            })
                            .transpose()?
                            .flatten()
                        {
                            Some(prefix) => prefix,
                            None => files::trash_entry_prefix(op_id),
                        };
                        let planned = files::planned_trash_path(conn, &drive, &path, &prefix)?;
                        // Capture the source before the rename: an interrupted
                        // move can then be repaired by identity and by the
                        // exact rows and grants this item owned, never by
                        // whatever later occupies the original path.
                        let snapshot = files::trash_move_snapshot_with_content(
                            conn,
                            &drive,
                            &path,
                            source_for_attempt.as_ref(),
                        )?;
                        // Record which generation owned this path's photo
                        // rows before the rename. A replay can then remove the
                        // old favorites and album refs even when a replacement
                        // has taken the original path.
                        files::record_photo_cleanup_owner(
                            conn,
                            &drive,
                            op_id,
                            &path,
                            source_for_attempt.as_ref(),
                        )?;
                        crate::db::begin_delete_receipt_with_snapshot(
                            conn, op_id, &user.id, &drive, &path, size, &planned, &snapshot,
                        )
                        .map_err(FilesError::Db)?;
                        // Record the cleanup intent before the rename. The
                        // receipt payload is dropped at expiry; a crash after
                        // the move must not leave a landed delete with no way
                        // to finish an album home's cleanup. The replay checks
                        // the named entry and the source generation, so an
                        // intent left by a failed rename is harmless.
                        files::note_pending_photo_cleanup(
                            conn,
                            op_id,
                            &user.id,
                            &drive,
                            &path,
                        )?;
                        let trash_path = files::delete_to_trash_with_destination(
                            conn,
                            &drive,
                            &path,
                            Some(&prefix),
                            true,
                            Some(op_id),
                            |planned| {
                                crate::db::set_delete_receipt_path(conn, op_id, planned)
                                    .map_err(FilesError::Db)?;
                                files::note_pending_photo_cleanup_entry(conn, op_id, planned)
                            },
                        )?;
                        // Run the snapshot-aware cleanup before completing the
                        // receipt, as a replay does. A deferred rename can leave
                        // a membership at an earlier path; purging only the
                        // current path would let it survive when the album home
                        // comes back before the receipt settles. The reconcile
                        // also refuses to settle while a recorded home is away.
                        // A failure leaves the receipt incomplete for a replay.
                        files::reconcile_photo_cleanup_after_delete(
                            conn,
                            &drive,
                            &path,
                            was_dir,
                            op_id,
                        )?;
                        crate::db::finish_delete_receipt(conn, op_id, &trash_path)
                            .map_err(FilesError::Db)?;
                        files::clear_pending_photo_cleanup(conn, op_id)?;
                        files::clear_trash_form_staging(conn, op_id)?;
                        return Ok(Deleted::Trashed(trash_path));
                    }
                    let trash_path = files::delete_to_trash(conn, &drive, &path)?;
                    // Without a receipt there is nothing to replay this step.
                    // The rename has already landed, so a failed album drive
                    // must not turn a successful move into a failure that a
                    // retry cannot repair. Report the move and the pending
                    // cleanup separately; cache invalidation still runs.
                    if let Err(e) = files::cleanup_photo_after_move(conn, &drive, &path, was_dir) {
                        tracing::warn!(?e, drive = %drive, path = %path, "photo cleanup pending after delete");
                        return Ok(Deleted::CleanupPending(trash_path));
                    }
                    Ok(Deleted::Trashed(trash_path))
                },
            )
        })
        .await
        .unwrap_or_else(|_| Err(FilesError::Io(std::io::Error::other("task failed"))));
        if matches!(outcome, Ok(Deleted::NeedProof)) && !retried_proof {
            // The entry landed between the outside-lock fingerprint read and
            // this lock. Read its bytes with no locks held, then redo the
            // whole operation with the fresh proof.
            retried_proof = true;
            if let Some(op_id) = op.as_deref() {
                let owned_op = op_id.to_string();
                let fresh_receipt = with_db_blocking(&state, move |conn| {
                    crate::db::get_delete_receipt(conn, &owned_op).map_err(FilesError::Db)
                })
                .await
                .map_err(map_files_err)?;
                receipt_content = match fresh_receipt {
                    Some(r) => receipt_content_for(&state, &r)
                        .await
                        .map_err(map_files_err)?,
                    None => None,
                };
            }
            continue;
        }
        if matches!(outcome, Ok(Deleted::NeedSourceProof)) && !retried_source_proof {
            // A source appeared after the first unlocked read. Fingerprint it
            // now, still with no database lock held, and retry once: the
            // receipt's snapshot then decides whether it is the same entry.
            retried_source_proof = true;
            source_content = source_content_for(&state, &id, &rel)
                .await
                .map_err(map_files_err)?;
            continue;
        }
        break outcome;
    };
    let (trash_path, replayed, cleanup_pending) = match outcome {
        Ok(Deleted::Trashed(path)) => (path, false, false),
        Ok(Deleted::CleanupPending(path)) => (path, false, true),
        // A concurrent replay must not run the post-delete cleanup again: a
        // replacement photo may already be indexed at this path.
        Ok(Deleted::Receipt(path)) => (path, true, false),
        Ok(Deleted::WrongReceipt) => {
            return Err(json_error(
                StatusCode::CONFLICT,
                "That move belongs to a different file. Refresh Photos and try again.",
            ));
        }
        Ok(Deleted::ExpiredReceipt) => return Err(expired_receipt_error()),
        Ok(Deleted::NeedProof) => {
            return Err(json_error(
                StatusCode::CONFLICT,
                "Luna couldn't check that move. Refresh Photos and try again.",
            ));
        }
        Ok(Deleted::NeedSourceProof) => {
            return Err(json_error(
                StatusCode::CONFLICT,
                "This photo changed while Luna was checking it. Refresh Photos and try again.",
            ));
        }
        Ok(Deleted::NoWrite) => {
            return Err(json_error(
                StatusCode::FORBIDDEN,
                "You don't have permission to change this.",
            ));
        }
        Ok(Deleted::Changed) => {
            return Err(json_error(
                StatusCode::CONFLICT,
                "This photo has changed since you opened it. Refresh Photos and try again.",
            ));
        }
        Ok(Deleted::HoldsPrivate) => {
            return Err(json_error(
                StatusCode::FORBIDDEN,
                "This folder holds private items that only their owners can delete.",
            ));
        }
        Ok(Deleted::StagingPending) => {
            return Err(json_error(
                StatusCode::CONFLICT,
                "This form is still being moved to the trash. Try again in a moment.",
            ));
        }
        Err(FilesError::HoldsPrivate(items)) => {
            return Err(holds_private_response(&state, &user, &items));
        }
        Err(e) => return Err(map_files_err(e)),
    };
    if !replayed {
        // The checked photo/album cleanup and receipt completion already ran
        // inside the drive lock, before the file became visible as a finished
        // move. Only the in-memory caches remain to be dropped here.
        state.photos.remove(&id, &rel);
        invalidate_parent_listing(&state, &id, &rel);
        state.ram_cache.invalidate_thumb(&id, &rel);
        state.ram_cache.remove_dirty(&id, &rel);
        state.touch_io_activity();
    }
    let mut body = json!({ "ok": true, "trash_path": trash_path });
    if replayed {
        body["receipt"] = json!("completed");
    }
    if cleanup_pending {
        body["cleanup"] = json!("pending");
    }
    Ok(Json(body))
}

/// The folder a path sits in ("" for the drive root).
fn parent_of(rel: &str) -> &str {
    rel.rsplit_once('/').map(|(p, _)| p).unwrap_or("")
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
        // Hash every entry before the database lock is held; only the short
        // path lookup runs under the lock, and the note rechecks the proof.
        let mut proofs = Vec::with_capacity(rels.len());
        for rel in &rels {
            proofs.push(
                purge_content_for(&state, &id, rel)
                    .await
                    .map_err(map_files_err)?,
            );
        }
        let guard = state.db.drive_lock(&id).lock_owned().await;
        let drive = drive_row(&state, &id).map_err(map_files_err)?;
        let db = state.db.clone();
        blocking(move || {
            // Held by the delete itself, so a dropped request can't free it early.
            let _guard = guard;
            for (rel, proof) in rels.iter().zip(proofs) {
                // A verified entry proves its pending delete landed. Record
                // that before destroying the proof: a crash between rename and
                // bookkeeping must not make replay doubt a completed move once
                // Trash is emptied. If the note cannot be written, keep the
                // entry so a later purge can still save the proof.
                {
                    let conn = db.lock().map_err(|_| {
                        json_error(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "Luna couldn't open its index before removing this entry. Try again.",
                        )
                    })?;
                    files::note_landed_cleanups_for_purge(&conn, &id, rel, proof.as_ref())
                        .map_err(map_files_err)?;
                }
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
        // Collect the fingerprint outside the database lock; the note below
        // revalidates it before settling any incomplete receipt.
        let proof = purge_content_for(&state, &id, &path)
            .await
            .map_err(map_files_err)?;
        let guard = state.db.drive_lock(&id).lock_owned().await;
        let drive = drive_row(&state, &id).map_err(map_files_err)?;
        blocking(move || {
            let _guard = guard;
            // Keep the proof of a landed move before the entry disappears. A
            // crash after the rename but before the delete recorded it leaves
            // only this file to witness the move. The entry is verified against
            // the recorded owner, and an unwritable note stops the purge so the
            // proof survives for the next attempt.
            {
                let conn = state.db.lock().map_err(|_| {
                    json_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Luna couldn't open its index before removing this entry. Try again.",
                    )
                })?;
                files::note_landed_cleanups_for_purge(&conn, &id, &path, proof.as_ref())
                    .map_err(map_files_err)?;
            }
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

/// Would this overwrite replace a form whose delete is still staged?
///
/// The staging journal remembers the document's identity. A different document
/// at that path makes expiry recovery clear the journal without moving the
/// staged answers back, so an overwrite must not commit while the row is live.
/// Every save path checks: the RAM accept, that buffer's later flush, and the
/// direct disk install.
fn form_staging_blocks_overwrite(
    state: &AppState,
    drive_id: &str,
    rel: &str,
) -> Result<bool, FilesError> {
    let conn = state
        .db
        .lock()
        .map_err(|_| FilesError::Db(anyhow::anyhow!("Luna's index is busy")))?;
    files::form_delete_staging_pending(&conn, drive_id, rel, None)
}

fn staged_form_save_conflict() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::CONFLICT,
        "This form is still being moved to the trash. Try again in a moment.",
    )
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
                let mut name = files::safe_name(&original).map_err(|_| {
                    json_error(
                        StatusCode::BAD_REQUEST,
                        "That file name can't be used. Try renaming it.",
                    )
                })?;
                // Same bar as `files::create`: `.part`-style and Luna-namespace
                // leaves mint files no listing can ever show.
                if files::is_internal_temp(&name) {
                    return Err(json_error(
                        StatusCode::BAD_REQUEST,
                        "That file name can't be used. Try renaming it.",
                    ));
                }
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
                        // Accepting a dirty buffer is this save's commit: the
                        // background flush will replace the document on disk.
                        if may_overwrite
                            && form_staging_blocks_overwrite(&state, &id, &rel)
                                .map_err(map_files_err)?
                        {
                            return Err(staged_form_save_conflict());
                        }
                        // Background and pressure flushes have no request
                        // context, so the cache needs the central DB to check
                        // the staging journal at its own disk commit.
                        state.ram_cache.bind_staging_db(&state.db);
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
                            let flush_state = state.clone();
                            let flush_id = id.clone();
                            let flush_rel = rel.clone();
                            let flush_user = user.id.clone();
                            let flush_coverage = query.coverage.clone();
                            let rt = tokio::runtime::Handle::current();
                            tokio::task::spawn_blocking(move || {
                                let mount = {
                                    let Ok(conn) = flush_state.db.lock() else {
                                        flush_state.ram_cache.mark_failed(&flush_id, &flush_rel);
                                        return;
                                    };
                                    // A delete can stage the form after its
                                    // buffer was accepted. Check again just
                                    // before the disk commit and drop the
                                    // buffer if a staged move owns this path:
                                    // landing it would make expiry recovery
                                    // clear the journal without restoring the
                                    // companions.
                                    match files::form_delete_staging_pending(
                                        &conn, &flush_id, &flush_rel, None,
                                    ) {
                                        Ok(false) => {}
                                        Ok(true) | Err(_) => {
                                            flush_state
                                                .ram_cache
                                                .mark_failed(&flush_id, &flush_rel);
                                            return;
                                        }
                                    }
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

                // Direct-to-disk saves commit here. A staged form's document
                // must stay the one the journal recorded, or recovery clears
                // the journal while the answers remain in Trash.
                if may_overwrite
                    && form_staging_blocks_overwrite(&state, &id, &rel).map_err(map_files_err)?
                {
                    let _ = tokio::fs::remove_file(&temp).await;
                    return Err(staged_form_save_conflict());
                }
                // Install under the DB lock so a delete cannot stage this
                // form between the check above and the disk commit. The guard
                // lives in the shared disk-commit helper: every overwrite,
                // including flushes with no request context, goes through it.
                let installed = crate::db::with_db(
                    &state.db,
                    || FilesError::UnknownDrive,
                    |conn| {
                        files::install_temp_checked(&conn, &id, &rel, &temp, &dest, may_overwrite)
                    },
                );
                if let Err(e) = installed {
                    let _ = tokio::fs::remove_file(&temp).await;
                    if files::is_form_staging_busy(&e) {
                        return Err(staged_form_save_conflict());
                    }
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
        // 423 Locked is the honest status: the drive is there, and the client
        // should ask for a password rather than retry. The UI keys off `code`.
        FilesError::Locked => {
            json_error_code(StatusCode::LOCKED, "drive_locked", files::DRIVE_LOCKED_MSG)
        }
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
        // A form whose answers are still staged at a Trash candidate. Moving
        // it now would strand them; a later retry resolves the same move.
        FilesError::Io(e) if e.kind() == std::io::ErrorKind::ResourceBusy => json_error(
            StatusCode::CONFLICT,
            "This form is still being moved to the trash. Try again in a moment.",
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
mod tests;

#[cfg(test)]
mod http_tests;

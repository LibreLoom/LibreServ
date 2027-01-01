//! Luna Forms: `.lunaform` files shared through respond links (the
//! link-only `CAP_RESPOND` capability in `crate::access`). A respond link
//! lets anyone with the URL open the form and insert one row into the form's
//! answers database — a hidden `.<name>.lunaform.responses.sqlite` sidecar —
//! but never read other people's answers back (a respondent can only
//! re-fetch their own record by presenting the edit secret they were issued
//! at submit time).
//!
//! All respond-permission logic lives here so it stays small and can ride
//! whatever sharing rework lands: link resolution is self-contained, and
//! `shares.rs`' public GET only needs to hand `(drive_id, path)` over when a
//! resolved link carries `CAP_RESPOND`.
//!
//! Access to answers is deliberately two-layered, and this is the decided
//! model — not an oversight:
//!
//! - Reading answers — the Responses list, summary, export, usage, and the
//!   SQLite download/editor — requires `CAP_VIEW`. Read means read the
//!   answers.
//! - Changing them — delete, clear, and saving the SQLite editor — requires
//!   `CAP_EDIT`. View-only members and view links can open the form; view
//!   links cannot read its answers through the guest routes.
//! - Respond links are the exception: public routes never expose answers,
//!   so a guest with only `CAP_RESPOND` never reads anyone's answers.

use argon2::password_hash::rand_core::RngCore;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Multipart, Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::io::Write;
use std::net::SocketAddr;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path as FsPath, PathBuf};

use crate::AppState;
use crate::api::response::{json_error, json_error_code};
use crate::auth::{self, CurrentUser};
use crate::db;

mod formula;
mod logic;
mod query;
mod shape;
pub(crate) mod store;
mod stripe;
mod stripe_key;
mod xlsx;
use store::{FormStore, InsertPaid, response_json};

/// Share permission for answer links: the public page renders the form and
/// `POST /s/{token}/respond` inserts one answer. Respondents may
/// also upload a photo or PDF (`POST /s/{token}/respond-file`) and load a
/// picture the form already references (`GET /s/{token}/form-image`). No file
/// listing, no other downloads.
///
/// Attachments and question pictures live in the form's files folder (see
/// [`form_files_dir`]): a Luna-owned name, so listings, search, Photos, zips,
/// WebDAV, and the files API never show it. Only the form routes here read
/// it, with the same access as the answers themselves.
pub const PERMISSION_RESPOND: &str = "respond";

/// Form documents are `<name>.lunaform` JSON envelopes.
pub const FORM_FILE_SUFFIX: &str = ".lunaform";

/// Answers live next to the form in a hidden SQLite sidecar:
/// `.name.lunaform.responses.sqlite`. See [`store`] for the schema and the
/// snapshot rules. The old JSONL family is not read.
///
/// Highest `.lunaform` envelope version this build understands. The browser
/// (`FORM_DOC_VERSION` in `web/src/lib/formDocument.js`) writes the same number;
/// the two move together.
const FORM_DOC_VERSION: i64 = 4;

/// A form is a hand-editable JSON file — refuse absurdly large ones.
const MAX_FORM_BYTES: u64 = 1024 * 1024;

/// A respondent gets the exact form they loaded for this long. The token is
/// sealed to this Luna and bound to the link, so a version is not a reusable
/// capability for another form.
const FORM_VERSION_TTL_SECS: i64 = 7 * 24 * 60 * 60;
/// Small clock allowance when checking a token's issue time.
const FORM_VERSION_SKEW_SECS: i64 = 5 * 60;
/// Snapshots live twice the token window, so a token issued near the end of
/// the window still finds the file it names. The token itself still expires
/// after [`FORM_VERSION_TTL_SECS`].
const FORM_VERSION_SNAPSHOT_TTL_SECS: i64 = FORM_VERSION_TTL_SECS * 2;
/// Folder inside the form's own files folder holding frozen versions.
const FORM_VERSION_DIR: &str = ".versions";
/// Cap the snapshots per form even if a form is edited very often. The byte
/// cap matters more for a large form: a respondent cannot mint versions, but
/// an editor scripting saves must not grow the folder without end.
const FORM_VERSION_MAX_FILES: usize = 64;
const FORM_VERSION_MAX_BYTES: u64 = 32 * 1024 * 1024;
/// Seal purpose for a frozen form version.
const FORM_VERSION_PURPOSE: &str = "form-version";
/// Answer payloads are small — a long-text essay is still kilobytes.
const RESPOND_BODY_BYTES: usize = 256 * 1024;
/// One text answer, in bytes. Far past any real essay; a submission is not a
/// file upload.
const MAX_ANSWER_TEXT_BYTES: usize = 32 * 1024;
/// Every answer on one submission, as JSON. Under [`RESPOND_BODY_BYTES`] so a
/// request that parses can always be stored.
const MAX_ANSWER_PAYLOAD_BYTES: usize = 128 * 1024;
/// One photo or PDF attached to an answer.
const MAX_UPLOAD_BYTES: usize = 10 * 1024 * 1024;
/// A picture shown on a question, already on the drive.
const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
/// Sanity cap on distinct question ids in one submission.
const MAX_ANSWER_KEYS: usize = 500;
/// `true` when a share path names a form document (case-insensitive ext).
pub fn is_form_path(path: &str) -> bool {
    path.to_ascii_lowercase().ends_with(FORM_FILE_SUFFIX)
}

/// Namespaced bucket key so respond limits don't share a raw-IP bucket with
/// login/DAV/share limiters — same convention as `public_limits.rs`. Each
/// endpoint gets its own bucket: a form with a few file questions spends
/// one upload per attachment and must still be able to send.
fn respond_key(kind: &str, ip: &str) -> String {
    crate::rate_limit::ip_key(&format!("form_respond_{kind}"), ip)
}

/// One form's answer budget, shared by every address. The path is hashed so a
/// form's location never lands in the rate-limit table; the bucket is still
/// per form, whatever address the submissions come from. A distributed flood
/// therefore cannot spend a form's whole `maxResponses` budget before the
/// people it was sent to arrive.
fn form_key(drive_id: &str, path: &str) -> String {
    let tag = blake3::hash(format!("{drive_id}\n{path}").as_bytes()).to_hex();
    format!("form_respond:form:{tag}")
}

/// The respondent's address for rate limiting. Behind Luna Connect every
/// request arrives from loopback, so the forwarded client IP is what tells
/// respondents apart (`client_ip` only trusts those headers from loopback).
fn respondent_ip(addr: &SocketAddr, headers: &HeaderMap) -> String {
    crate::api::auth::client_ip(addr, headers).to_string()
}

fn form_gone() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::NOT_FOUND,
        "This form moved or was deleted. Reload the page and try again.",
    )
}

fn too_many_tries() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::TOO_MANY_REQUESTS,
        "Too many tries from this network just now. Wait a minute and try again.",
    )
}

fn form_busy() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::TOO_MANY_REQUESTS,
        "This form is busy. Wait a moment and try again.",
    )
}

/// Upload and picture routes carry the file body; everything else is small.
const PICTURE_BODY_BYTES: usize = MAX_IMAGE_BYTES as usize + 64 * 1024;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/s/{token}/respond",
            get(respond_lookup)
                .post(respond_submit)
                .layer(DefaultBodyLimit::max(RESPOND_BODY_BYTES)),
        )
        .route(
            "/s/{token}/respond-file",
            post(respond_upload).layer(DefaultBodyLimit::max(MAX_UPLOAD_BYTES + 64 * 1024)),
        )
        .route("/s/{token}/form-image", get(respond_image))
        .route("/api/v1/forms/file", get(member_form_file))
        .route("/s/{token}/form-file", get(guest_form_file))
        .route(
            "/api/v1/forms/responses",
            get(member_form_responses).delete(member_delete_response),
        )
        .route(
            "/api/v1/forms/responses/delete",
            post(member_delete_responses).layer(DefaultBodyLimit::max(RESPOND_BODY_BYTES)),
        )
        .route(
            "/api/v1/forms/payment-key",
            get(member_payment_key)
                .put(member_save_payment_key)
                .delete(member_delete_payment_key)
                .layer(DefaultBodyLimit::max(PAYMENT_KEY_BODY_BYTES)),
        )
        .route(
            "/s/{token}/payment-key",
            get(guest_payment_key)
                .put(guest_save_payment_key)
                .delete(guest_delete_payment_key)
                .layer(DefaultBodyLimit::max(PAYMENT_KEY_BODY_BYTES)),
        )
        .route(
            "/s/{token}/payment-intent",
            post(respond_payment_intent).layer(DefaultBodyLimit::max(RESPOND_BODY_BYTES)),
        )
        .route("/api/v1/forms/summary", get(member_form_summary))
        .route("/api/v1/forms/export", get(member_form_export))
        .route("/api/v1/forms/usage", get(member_form_usage))
        .route(
            "/api/v1/forms/sqlite",
            get(member_form_sqlite)
                .put(member_save_sqlite)
                .layer(DefaultBodyLimit::max(
                    store::MAX_EDITOR_BYTES as usize + 64 * 1024,
                )),
        )
        .route(
            "/s/{token}/responses",
            get(guest_form_responses).delete(guest_delete_response),
        )
        .route(
            "/s/{token}/responses/delete",
            post(guest_delete_responses).layer(DefaultBodyLimit::max(RESPOND_BODY_BYTES)),
        )
        .route("/s/{token}/summary", get(guest_form_summary))
        .route("/s/{token}/export", get(guest_form_export))
        .route("/api/v1/forms/picture", post(member_copy_picture))
        .route(
            "/api/v1/forms/picture-upload",
            post(member_upload_picture).layer(DefaultBodyLimit::max(PICTURE_BODY_BYTES)),
        )
        .route("/s/{token}/form-picture", post(guest_copy_picture))
        .route(
            "/s/{token}/form-picture-upload",
            post(guest_upload_picture).layer(DefaultBodyLimit::max(PICTURE_BODY_BYTES)),
        )
}

/// One lock per form. Answers writes on different forms never wait on each
/// other, and a slow edit on one form cannot stall every other form's intake.
fn form_write_lock(path: &FsPath) -> std::sync::Arc<std::sync::Mutex<()>> {
    static LOCKS: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<PathBuf, std::sync::Arc<std::sync::Mutex<()>>>>,
    > = std::sync::OnceLock::new();
    let map = LOCKS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let mut map = map.lock().unwrap_or_else(|p| p.into_inner());
    map.entry(path.to_path_buf())
        .or_insert_with(|| std::sync::Arc::new(std::sync::Mutex::new(())))
        .clone()
}

/// The name a form file goes by. A private form sits on disk under its
/// `.luna-` name; its companions are named after the real one.
fn leaf_name(path: &FsPath) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    if crate::drives::layout::Layout::is_luna_name(name) {
        return crate::private::name_for_disk(name);
    }
    Some(name.to_string())
}

/// Is the file at this on-disk path a form document?
pub fn is_form_file(path: &FsPath) -> bool {
    leaf_name(path).is_some_and(|n| is_form_path(&n))
}

/// Resolve a respond link on the same rails as every other `/s/` link —
/// `access::resolve_public_link` owns token lookup, expiry, and password +
/// proof-cookie auth — then narrow to `CAP_RESPOND` on a path subject.
fn resolve_respond_link(
    state: &AppState,
    addr: &SocketAddr,
    token: &str,
    headers: &HeaderMap,
) -> Result<(db::AccessLinkRow, Option<String>), (StatusCode, Json<Value>)> {
    let (link, proof) = crate::api::access::resolve_public_link(state, addr, token, headers)?;
    if link.subject_kind != crate::access::KIND_PATH || link.caps & crate::access::CAP_RESPOND == 0
    {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "This link doesn't open a form.",
        ));
    }
    Ok((link, proof))
}

/// Resolve the link's form file. Respond links are only valid on a real
/// `.lunaform` file — anything else was minted before the file moved or the
/// rules tightened.
fn resolve_form_file(
    conn: &rusqlite::Connection,
    drive_id: &str,
    path: &str,
) -> Result<PathBuf, (StatusCode, Json<Value>)> {
    if !is_form_path(path) {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "This form isn't available right now.",
        ));
    }
    let (path, meta) = crate::files::resolve_any(conn, drive_id, path).map_err(|_| {
        json_error(
            StatusCode::NOT_FOUND,
            "This form isn't available right now.",
        )
    })?;
    if !meta.is_file() {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "This form isn't available right now.",
        ));
    }
    Ok(path)
}

/// A resolved form file and the hidden folder that holds its files.
struct FormLoc {
    drive_id: String,
    path: PathBuf,
    files: PathBuf,
    /// The answer database, already resolved for trash and private forms.
    db: PathBuf,
}

/// The form's files folder: `{drive prefix}-form-{hash}` beside the form.
/// The `.luna-<uuid>` prefix makes it Luna bookkeeping everywhere files are
/// listed or served (`files::is_internal_temp`), and it sits next to the
/// form so backups, which walk the whole tree, cover it.
/// The hash of the form's file name keeps two forms in one folder apart and
/// the name short. The name is derived from the form's *file name*, so
/// anything that renames, moves, trashes, or restores a form must call
/// [`repath_form_files`] in the same step or the folder is orphaned; folder
/// moves need nothing because the folder travels inside its parent.
pub fn files_dir_for(root: &FsPath, form_path: &FsPath) -> Option<PathBuf> {
    files_dir_named(root, form_path, &leaf_name(form_path)?)
}

fn files_dir_named(root: &FsPath, form_path: &FsPath, name: &str) -> Option<PathBuf> {
    let layout = crate::drives::layout::Layout::detect(root)?;
    Some(form_path.parent()?.join(format!(
        "{}-form-{}",
        layout.prefix(),
        form_files_dir_hash(name)
    )))
}

/// The 16-hex tag a form's files folder carries, from the form's file name.
/// Shared with the backup walker, which must match folders to their forms.
pub(crate) fn form_files_dir_hash(name: &str) -> String {
    blake3::hash(name.as_bytes()).to_hex()[..16].to_string()
}

/// Where the form's answers database sits. Normally the hidden
/// `.<name>.lunaform.responses.sqlite` sibling; for a top-level trash entry
/// it is a Luna-owned name beside the files folder so the trash list never
/// shows it.
pub fn responses_db_for(root: &FsPath, form_path: &FsPath) -> Option<PathBuf> {
    store::db_path_for_root(root, form_path)
}

/// Compatibility alias for old call sites; the answers are a SQLite file now.
pub fn responses_file_for(root: &FsPath, form_path: &FsPath) -> Option<PathBuf> {
    responses_db_for(root, form_path)
}

fn move_if_present(from: &FsPath, to: &FsPath) {
    if from != to
        && std::fs::symlink_metadata(from).is_ok()
        && let Err(e) = crate::files::rename_noreplace(from, to)
    {
        tracing::warn!(from = %from.display(), to = %to.display(), error = %e, "form files did not follow the form");
    }
}

/// A form file was renamed, moved, trashed, or restored from `from` to `to`:
/// carry its files folder and answers file along. No-op when `from` is not
/// a form.
pub fn repath_form_files(from_root: &FsPath, from: &FsPath, to_root: &FsPath, to: &FsPath) {
    let (Some(from_name), Some(to_name)) = (leaf_name(from), leaf_name(to)) else {
        return;
    };
    repath_form_files_named(from_root, from, &from_name, to_root, to, &to_name);
}

/// [`repath_form_files`] with the names given, for a private form whose
/// disk name says nothing about what it is called.
pub fn repath_form_files_named(
    from_root: &FsPath,
    from: &FsPath,
    from_name: &str,
    to_root: &FsPath,
    to: &FsPath,
    to_name: &str,
) {
    if !is_form_path(from_name) {
        return;
    }
    // A private item's files folder is named from the real form name, not
    // its `.luna-` disk name or a trash entry name; `files_dir_for` uses the
    // same rule, so purge and later reads find what this move places.
    let folder_name = |path: &FsPath, fallback: &str| {
        let disk = path.file_name().and_then(|n| n.to_str());
        if disk.is_some_and(crate::drives::layout::Layout::is_luna_name) {
            leaf_name(path).unwrap_or_else(|| fallback.to_string())
        } else {
            fallback.to_string()
        }
    };
    let from_folder = folder_name(from, from_name);
    let to_folder = folder_name(to, to_name);
    let lock = form_write_lock(from);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if let (Some(a), Some(b)) = (
        files_dir_named(from_root, from, &from_folder),
        files_dir_named(to_root, to, &to_folder),
    ) {
        move_if_present(&a, &b);
    }
    if let (Some(a), Some(b)) = (
        store::db_path_for_root(from_root, from),
        store::db_path_for_root(to_root, to),
    ) {
        store::move_db_files(&a, &b);
    }
}

/// A form file is being deleted for good: remove its files folder, answers
/// file, and every numbered answers segment so they don't keep using drive
/// space. No-op for non-forms. The form's sealed Stripe key sits in the files
/// folder, so it goes with it.
pub fn remove_form_files(root: &FsPath, form_path: &FsPath) {
    if !leaf_name(form_path).is_some_and(|n| is_form_path(&n)) {
        return;
    }
    let lock = form_write_lock(form_path);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(dir) = files_dir_for(root, form_path) {
        let _ = std::fs::remove_dir_all(dir);
    }
    if let Some(file) = responses_db_for(root, form_path) {
        store::remove_db_files(&file);
    }
}

/// [`resolve_form_file`] plus the form's files folder.
fn resolve_form(
    conn: &rusqlite::Connection,
    drive_id: &str,
    path: &str,
) -> Result<FormLoc, (StatusCode, Json<Value>)> {
    let path = resolve_form_file(conn, drive_id, path)?;
    let drive = crate::files::drive_root(conn, drive_id).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't find where this form keeps files.",
        )
    })?;
    let root = FsPath::new(&drive.mount_point);
    let files = files_dir_for(root, &path).ok_or_else(|| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't find where this form keeps files.",
        )
    })?;
    let db = store::db_path_for_root(root, &path).ok_or_else(|| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't find where this form keeps its answers.",
        )
    })?;
    Ok(FormLoc {
        drive_id: drive_id.to_string(),
        path,
        files,
        db,
    })
}

/// Read and parse the form document. Returns the raw JSON object so
/// forward-compatible fields (new settings keys, question config shapes)
/// pass straight through to the SPA untouched.
fn read_form_document(path: &FsPath) -> Result<Map<String, Value>, (StatusCode, Json<Value>)> {
    let meta = std::fs::metadata(path).map_err(|_| {
        json_error(
            StatusCode::NOT_FOUND,
            "This form isn't available right now.",
        )
    })?;
    if meta.len() > MAX_FORM_BYTES {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "This form file is too large for Luna to open.",
        ));
    }
    let bytes = std::fs::read(path).map_err(|_| {
        json_error(
            StatusCode::NOT_FOUND,
            "This form isn't available right now.",
        )
    })?;
    parse_form_bytes(&bytes)
}

/// Parse and validate one form document, whether it came from the live file
/// or from a frozen version snapshot.
fn parse_form_bytes(bytes: &[u8]) -> Result<Map<String, Value>, (StatusCode, Json<Value>)> {
    if bytes.len() > MAX_FORM_BYTES as usize {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "This form file is too large for Luna to open.",
        ));
    }
    let doc: Value = serde_json::from_slice(bytes).map_err(|_| {
        json_error(
            StatusCode::BAD_REQUEST,
            "This form file is damaged. Ask the person who shared it to check it.",
        )
    })?;
    let obj = doc.as_object().cloned().ok_or_else(|| {
        json_error(
            StatusCode::BAD_REQUEST,
            "This form file is damaged. Ask the person who shared it to check it.",
        )
    })?;
    // A newer envelope might mean shapes we can't safely serve or score —
    // refuse rather than guess.
    let version = obj.get("version").and_then(|v| v.as_i64()).unwrap_or(1);
    if version > FORM_DOC_VERSION {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "This form was made with a newer version of Luna. Ask the person who shared it to update Luna.",
        ));
    }
    Ok(obj)
}

/// A signed reference to one frozen form document.
#[derive(Debug, Serialize, Deserialize)]
struct FormVersion {
    link_id: String,
    hash: String,
    /// The form's payment tag at issue time. Empty when it had no key. A
    /// payment route refuses an old version after the key changes.
    form_tag: String,
    issued_at: i64,
}

fn form_version_dir(form: &FormLoc) -> PathBuf {
    form.files.join(FORM_VERSION_DIR)
}

fn form_version_gone() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::CONFLICT,
        "This form changed. Reload it and try again.",
    )
}

fn form_payment_changed() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::CONFLICT,
        "This form's payment setup changed. Reload it and try again.",
    )
}

fn internal_form_error() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Luna could not open this form right now. Try again.",
    )
}

/// Freeze one form document. The file is addressed by its own hash and is
/// never overwritten; a missing or corrupt snapshot fails closed.
fn save_form_version(
    form: &FormLoc,
    hash: &str,
    bytes: &[u8],
) -> Result<(), (StatusCode, Json<Value>)> {
    let dir = form_version_dir(form);
    std::fs::create_dir_all(&dir).map_err(|e| {
        tracing::warn!(error = %e, path = %dir.display(), "could not create the form version folder");
        internal_form_error()
    })?;
    let path = dir.join(format!("{hash}.json"));
    if let Ok(meta) = std::fs::symlink_metadata(&path)
        && meta.file_type().is_symlink()
    {
        return Err(internal_form_error());
    }
    // Refresh an unchanged snapshot at most hourly, so a form that stays the
    // same for a long time does not get pruned out from under a fresh token.
    let fresh = std::fs::metadata(&path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .is_some_and(|age| age < std::time::Duration::from_secs(60 * 60));
    if !fresh {
        crate::secrets::write_private_file(&path, bytes).map_err(|e| {
            tracing::warn!(error = %e, path = %path.display(), "could not write a form version");
            internal_form_error()
        })?;
        // Prune on a write, not on every page load: a shared link can be
        // fetched by anyone, and each fetch must not scan the folder.
        prune_form_versions(&dir);
        crate::drives::ram_cache::note_drive_write(&form.drive_id);
    }
    Ok(())
}

/// Best effort: drop snapshots past the retention window, then the oldest
/// files above the per-form count or byte cap, always keeping the newest.
/// The live version is re-saved on the next load.
fn prune_form_versions(dir: &FsPath) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let cutoff = std::time::SystemTime::now().checked_sub(std::time::Duration::from_secs(
        FORM_VERSION_SNAPSHOT_TTL_SECS as u64,
    ));
    let mut kept: Vec<(std::time::SystemTime, PathBuf, u64)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let modified = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        if cutoff.is_some_and(|cutoff| modified < cutoff) {
            let _ = std::fs::remove_file(&path);
            continue;
        }
        kept.push((modified, path, meta.len()));
    }
    if kept.len() <= 1 {
        return;
    }
    kept.sort_by_key(|(modified, _, _)| *modified);
    let mut excess = kept.len().saturating_sub(FORM_VERSION_MAX_FILES);
    let mut total: u64 = kept.iter().map(|(_, _, size)| size).sum();
    for (_, path, size) in &kept {
        if excess == 0 && total <= FORM_VERSION_MAX_BYTES {
            break;
        }
        // Never remove the newest snapshot: its token is the one just issued.
        if total <= *size && excess == 0 {
            break;
        }
        let _ = std::fs::remove_file(path);
        total = total.saturating_sub(*size);
        excess = excess.saturating_sub(1);
    }
}

/// A sealed token naming one frozen form version for one respond link.
fn form_version_token(
    state: &AppState,
    link: &db::AccessLinkRow,
    hash: &str,
    form_tag: &str,
) -> Result<String, (StatusCode, Json<Value>)> {
    let payload = FormVersion {
        link_id: link.id.clone(),
        hash: hash.to_string(),
        form_tag: form_tag.to_string(),
        issued_at: crate::db::now_unix(),
    };
    let bytes = serde_json::to_vec(&payload).map_err(|_| internal_form_error())?;
    let sealed =
        crate::secrets::seal(&state.data_dir, FORM_VERSION_PURPOSE, &bytes).map_err(|e| {
            tracing::warn!(error = %e, "could not seal a form version");
            internal_form_error()
        })?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sealed))
}

/// Open a token and check it belongs to this link and is still inside the
/// seven-day window. A forged, expired or foreign token is `None`.
fn open_form_version(
    state: &AppState,
    link: &db::AccessLinkRow,
    token: &str,
) -> Result<Option<FormVersion>, (StatusCode, Json<Value>)> {
    let Ok(sealed) =
        base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(token.trim().as_bytes())
    else {
        return Ok(None);
    };
    let opened =
        crate::secrets::open(&state.data_dir, FORM_VERSION_PURPOSE, &sealed).map_err(|e| {
            tracing::warn!(error = %e, "could not open a form version token");
            internal_form_error()
        })?;
    let Some(opened) = opened else {
        return Ok(None);
    };
    let Ok(version) = serde_json::from_slice::<FormVersion>(&opened) else {
        return Ok(None);
    };
    if version.link_id != link.id {
        return Ok(None);
    }
    let now = crate::db::now_unix();
    if version.issued_at > now.saturating_add(FORM_VERSION_SKEW_SECS)
        || version.issued_at < now.saturating_sub(FORM_VERSION_TTL_SECS)
    {
        return Ok(None);
    }
    Ok(Some(version))
}

/// Load the frozen document a token names. The hash is checked against the
/// bytes, so a changed snapshot is refused rather than trusted.
fn load_form_version(
    form: &FormLoc,
    version: &FormVersion,
) -> Result<Map<String, Value>, (StatusCode, Json<Value>)> {
    let well_formed =
        version.hash.len() == 64 && version.hash.bytes().all(|b| b.is_ascii_hexdigit());
    if !well_formed {
        return Err(form_version_gone());
    }
    let path = form_version_dir(form).join(format!("{}.json", version.hash));
    let meta = std::fs::symlink_metadata(&path).map_err(|_| form_version_gone())?;
    if meta.file_type().is_symlink() {
        return Err(form_version_gone());
    }
    let bytes = std::fs::read(&path).map_err(|_| form_version_gone())?;
    let actual = blake3::hash(&bytes).to_hex().to_string();
    if actual != version.hash {
        return Err(form_version_gone());
    }
    parse_form_bytes(&bytes)
}

/// The current form's payment tag, or empty when it has no usable key.
fn current_form_payment_tag(state: &AppState, form: &FormLoc) -> String {
    match load_payment_key(state, form) {
        Ok(Some(stored))
            if stripe_key::key_mode(stored.key.as_str()) != stripe_key::KeyMode::Invalid =>
        {
            payment_form_tag(&stored.form_tag)
        }
        Ok(_) => String::new(),
        Err(error) => {
            tracing::warn!(error = ?error, "could not read a form's payment key while freezing its version");
            String::new()
        }
    }
}

/// Whether the form is still accepting answers. Missing `settings.collecting`
/// counts as collecting — old forms predate the flag.
fn form_is_collecting(doc: &Map<String, Value>) -> bool {
    doc.get("settings")
        .and_then(|s| s.get("collecting"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

/// Whether answers may be changed after sending. Unlike `responseLimit`
/// (a device-cookie expectation-setter) this is a real rule — the server
/// refuses edit-shaped submissions outright. Missing `settings.allowEdits`
/// counts as allowed — old forms predate the flag.
fn form_allows_edits(doc: &Map<String, Value>) -> bool {
    doc.get("settings")
        .and_then(|s| s.get("allowEdits"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

fn form_setting<'a>(doc: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    doc.get("settings").and_then(|s| s.get(key))
}

/// `YYYY-MM-DD` after which the form stops. Empty or missing means no date.
fn form_close_on(doc: &Map<String, Value>) -> Option<&str> {
    let date = form_setting(doc, "closeOn").and_then(|v| v.as_str())?;
    if date.len() == 10 && date.as_bytes()[4] == b'-' && date.as_bytes()[7] == b'-' {
        Some(date)
    } else {
        None
    }
}

/// Unique answers the form will take. Missing, zero, or junk means no cap.
fn form_max_responses(doc: &Map<String, Value>) -> Option<u64> {
    let n = form_setting(doc, "maxResponses")?.as_u64()?;
    if n == 0 { None } else { Some(n) }
}

fn local_ymd(unix: i64) -> String {
    let Some(tm) = crate::time::local_tm(unix) else {
        return String::new();
    };
    format!(
        "{:04}-{:02}-{:02}",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday
    )
}

/// Longest owner-typed message Luna will show, in characters. Longer text is
/// cut here so a pasted essay cannot fill the respondent's screen.
const MAX_SETTING_TEXT_CHARS: usize = 500;

/// A text setting the owner typed (a message), trimmed and capped at 500
/// characters. Empty, missing, or not text means "use Luna's own wording".
fn form_str_setting<'a>(doc: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    let text = form_setting(doc, key)?.as_str()?.trim();
    let end = text
        .char_indices()
        .nth(MAX_SETTING_TEXT_CHARS)
        .map_or(text.len(), |(index, _)| index);
    let capped = text[..end].trim_end();
    if capped.is_empty() {
        None
    } else {
        Some(capped)
    }
}

/// What a respondent reads when the form is not collecting. The owner's
/// `closedMessage` wins over Luna's wording for both ways of being closed.
fn closed_text(doc: &Map<String, Value>, fallback: String) -> String {
    form_str_setting(doc, "closedMessage")
        .map(str::to_string)
        .unwrap_or(fallback)
}

/// What a respondent reads when the form has taken all the answers it can.
/// The owner's `fullMessage` wins over Luna's wording.
fn full_text(doc: &Map<String, Value>) -> String {
    form_str_setting(doc, "fullMessage")
        .map(str::to_string)
        .unwrap_or_else(|| "This form has all the answers it can take.".to_string())
}

/// Auto-delete never reaches past ten years. Mirrors `AUTO_DELETE_MAX_DAYS`
/// in `web/src/lib/formDocument.js`.
const AUTO_DELETE_MAX_DAYS: u32 = 3650;

/// Whole days after which an answer is removed. Missing, zero, negative or
/// junk means never. Numbers and numeric strings count, like the browser's
/// `canonicalSettings`.
fn form_auto_delete_days(doc: &Map<String, Value>) -> Option<u32> {
    let raw = form_setting(doc, "autoDeleteDays")?;
    let days = match raw {
        Value::Number(n) => n.as_f64()?,
        Value::String(text) => text.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    if !days.is_finite() || days <= 0.0 {
        return None;
    }
    let whole = days.floor().min(f64::from(AUTO_DELETE_MAX_DAYS)) as u32;
    (whole > 0).then_some(whole)
}

/// Answers sent before this unix time are past their keep-for window.
fn auto_delete_cutoff(now_unix: i64, days: u32) -> i64 {
    now_unix.saturating_sub(i64::from(days).saturating_mul(86_400))
}

/// Collecting switched off, or the close date has passed.
/// The answer cap is separate — someone with an edit link can still change
/// an answer.
fn hard_closed_message(doc: &Map<String, Value>) -> Option<String> {
    if !form_is_collecting(doc) {
        return Some(closed_text(
            doc,
            "This form isn't collecting answers anymore.".into(),
        ));
    }
    if let Some(date) = form_close_on(doc) {
        let today = local_ymd(crate::db::now_unix());
        if today.as_str() > date {
            return Some(closed_text(
                doc,
                format!("This form stopped taking answers after {date}."),
            ));
        }
    }
    None
}

/// How long a form file must go unedited before auto-delete acts on it. The
/// builder saves its settings as the owner types, so a half-typed number (the
/// `7` on the way to `730`) must never act. Every settings change rewrites the
/// form file, so its modified time is the proof: no memory is kept, and a
/// restart cannot lose or restart the wait.
const AUTO_DELETE_SETTLE: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Answers removed per purge transaction. A form may hold the whole 512 MiB
/// quota; loading every old answer at once can abort the daemon on a thin
/// client. A batch keeps the peak to one small group and lets the next sweep
/// finish the rest.
const AUTO_DELETE_BATCH: usize = 50;

/// Has this form file been left alone for at least [`AUTO_DELETE_SETTLE`]?
fn auto_delete_settled(path: &FsPath, now: std::time::SystemTime) -> bool {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .is_ok_and(|modified| {
            now.duration_since(modified)
                .is_ok_and(|age| age >= AUTO_DELETE_SETTLE)
        })
}

/// Remove answers older than the form's `autoDeleteDays`, with their
/// attachments, and return how many answers went. It runs under the form's
/// write lock, like every other change, and only once the form has stayed
/// unedited for [`AUTO_DELETE_SETTLE`]. Only [`sweep_auto_delete`] calls it:
/// reading a form, or answering it, never deletes anything.
/// Best effort: a failure is logged and the caller carries on.
fn apply_auto_delete(form: &FormLoc, now: std::time::SystemTime) -> usize {
    if !auto_delete_settled(&form.path, now) {
        return 0;
    }
    let lock = form_write_lock(&form.path);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    // Read under the lock, so the setting acted on is the one on disk now.
    let Ok(doc) = read_form_document(&form.path) else {
        return 0;
    };
    let Some(days) = form_auto_delete_days(&doc) else {
        return 0;
    };
    let cutoff = auto_delete_cutoff(crate::db::now_unix(), days);
    let Ok(Some(mut store)) = open_store(&form.db) else {
        return 0;
    };
    let mut removed_count = 0;
    loop {
        match store.purge_older_than(cutoff, AUTO_DELETE_BATCH) {
            Ok(removed) if removed.is_empty() => {
                if removed_count > 0 {
                    store::remove_db_backup(&form.db);
                    crate::drives::ram_cache::note_drive_write(&form.drive_id);
                }
                return removed_count;
            }
            Ok(removed) => {
                removed_count += removed.len();
                for record in &removed {
                    let names = record_attachments(&doc, &response_json(record));
                    remove_attachments(&doc, &form.files, names.iter());
                }
                if removed.len() < AUTO_DELETE_BATCH {
                    store::remove_db_backup(&form.db);
                    if removed_count > 0 {
                        crate::drives::ram_cache::note_drive_write(&form.drive_id);
                    }
                    return removed_count;
                }
            }
            Err(e) => {
                tracing::warn!(error = %e, path = %form.path.display(), "could not remove old form answers");
                if removed_count > 0 {
                    crate::drives::ram_cache::note_drive_write(&form.drive_id);
                }
                return removed_count;
            }
        }
    }
}

/// Every form file under `dir`, skipping the trash, symlinks and hidden
/// folders. A private form's file has a hidden `.luna-` name but is still a
/// form, so hidden files are tested like any other.
fn collect_form_files(dir: &FsPath, trash: &str, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 32 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if kind.is_dir() {
            if name != trash && !name.starts_with('.') {
                collect_form_files(&path, trash, depth + 1, out);
            }
        } else if kind.is_file() && is_form_file(&path) {
            out.push(path);
        }
    }
}

/// Auto-delete for every form on every mounted drive: the background sweep
/// behind "Delete old answers automatically". A form is swept only if it
/// already has answers and its file has been unedited for
/// [`AUTO_DELETE_SETTLE`]. Returns how many answers were removed.
pub fn sweep_auto_delete(state: &AppState, now: std::time::SystemTime) -> usize {
    let drives = {
        let Ok(conn) = state.db.lock() else {
            return 0;
        };
        crate::db::list_drives(&conn).unwrap_or_default()
    };
    let mut removed = 0;
    for drive in drives {
        // A locked, erasing or missing drive has no readable mount.
        let root = {
            let Ok(conn) = state.db.lock() else {
                return removed;
            };
            match crate::files::drive_root(&conn, &drive.id) {
                Ok(d) => PathBuf::from(d.mount_point),
                Err(_) => continue,
            }
        };
        let Some(layout) = crate::drives::layout::Layout::detect(&root) else {
            continue;
        };
        let mut forms = Vec::new();
        collect_form_files(&root, &layout.trash_name(), 0, &mut forms);
        for path in forms {
            let (Some(files), Some(db)) = (
                files_dir_for(&root, &path),
                store::db_path_for_root(&root, &path),
            ) else {
                continue;
            };
            if !db.is_file() {
                continue;
            }
            let form = FormLoc {
                drive_id: drive.id.clone(),
                path,
                files,
                db,
            };
            removed += apply_auto_delete(&form, now);
        }
    }
    if removed > 0 {
        state.touch_io_activity();
    }
    removed
}

fn form_questions(doc: &Map<String, Value>) -> Vec<&Value> {
    doc.get("questions")
        .and_then(|q| q.as_array())
        .map(|list| list.iter().collect())
        .unwrap_or_default()
}

/// Is this form item an answer slot? Headings, section breaks, text blocks,
/// dividers, pictures and videos are layout: they take no answer, so they
/// never become a column in a summary or an export.
fn is_input_item(q: &Value) -> bool {
    let qtype = q.get("type").and_then(Value::as_str).unwrap_or("");
    !logic::is_layout_type(qtype)
}

/// Removes a payment question's `publishableKey` unless it is a real `pk_`
/// key. The whole question list goes to every respondent, so a secret or
/// restricted key pasted into that field must never travel with it.
fn strip_unsafe_publishable_keys(body: &mut Map<String, Value>) {
    let Some(Value::Array(questions)) = body.get_mut("questions") else {
        return;
    };
    for question in questions {
        if let Some(Value::Object(config)) = question.get_mut("config")
            && config
                .get("publishableKey")
                .is_some_and(|k| !k.as_str().is_some_and(stripe_key::publishable_key_ok))
        {
            config.remove("publishableKey");
        }
    }
}

/// A password question's starting answer is never published. The builder no
/// longer offers one; this also covers a hand-edited form.
fn strip_password_prefills(body: &mut Map<String, Value>) {
    let Some(Value::Array(questions)) = body.get_mut("questions") else {
        return;
    };
    for question in questions {
        if let Some(obj) = question.as_object_mut()
            && obj.get("type").and_then(Value::as_str) == Some("password")
        {
            obj.remove("prefill");
        }
    }
}

/// Can every payment question actually take money? It needs the saved secret
/// key and the matching publishable key in the form document.
fn payment_setup_ready(body: &Map<String, Value>, form_tag: &str) -> bool {
    if form_tag.is_empty() {
        return false;
    }
    let Some(Value::Array(questions)) = body.get("questions") else {
        return false;
    };
    let mut payments = questions
        .iter()
        .filter(|question| question.get("type").and_then(Value::as_str) == Some("payment"))
        .peekable();
    if payments.peek().is_none() {
        return false;
    }
    payments.all(|question| {
        question
            .pointer("/config/publishableKey")
            .and_then(Value::as_str)
            .is_some_and(stripe_key::publishable_key_ok)
    })
}

/// `GET /s/{token}` for a respond link: hand the SPA the form document as
/// `kind: "form"`. Never response data, never edit hashes — the form file
/// doesn't contain them and we whitelist the envelope keys anyway. Call this
/// once the link is known to carry `CAP_RESPOND`.
pub fn public_form_document(
    state: &AppState,
    ip: &str,
    link: &db::AccessLinkRow,
) -> Result<Response, (StatusCode, Json<Value>)> {
    // Every open re-reads the answers to count them, so a page-refresh loop is
    // bounded per address like the answer routes themselves.
    if !state.form_respond_limiter.allow(&respond_key("page", ip)) {
        return Err(too_many_tries());
    }
    let form = {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't open this form right now. Try again.",
            )
        })?;
        resolve_form(&conn, &link.drive_id, &link.path)?
    };
    let bytes = std::fs::read(&form.path).map_err(|_| {
        json_error(
            StatusCode::NOT_FOUND,
            "This form isn't available right now.",
        )
    })?;
    let doc = parse_form_bytes(&bytes)?;
    let hash = blake3::hash(&bytes).to_hex().to_string();
    save_form_version(&form, &hash, &bytes)?;
    let form_tag = current_form_payment_tag(state, &form);
    let form_version = form_version_token(state, link, &hash, &form_tag)?;
    let mut body = Map::new();
    for key in [
        "version",
        "title",
        "description",
        "settings",
        "variables",
        "questions",
    ] {
        if let Some(v) = doc.get(key) {
            body.insert(key.to_string(), v.clone());
        }
    }
    strip_unsafe_publishable_keys(&mut body);
    strip_password_prefills(&mut body);
    let count = open_store_read(&form.db)?
        .map(|store| store.live_count())
        .transpose()
        .map_err(|_| answers_io_err())?
        .unwrap_or(0);
    let closed = hard_closed_message(&doc);
    let full = form_max_responses(&doc).is_some_and(|max| count >= max);
    let has_payment = !question_ids_of_type(&doc, "payment").is_empty();
    if closed.is_none() && has_payment && !payment_setup_ready(&body, &form_tag) {
        return Err(json_error(
            StatusCode::CONFLICT,
            "This form isn't ready to take payments. Ask the person who shared it to finish the Stripe setup.",
        ));
    }
    Ok(Json(json!({
        "kind": "form",
        "permission": PERMISSION_RESPOND,
        "form": Value::Object(body),
        "form_version": form_version,
        "accepting": closed.is_none(),
        "full": full,
        "closed_message": closed.unwrap_or_else(|| {
            if full { full_text(&doc) } else { String::new() }
        }),
    }))
    .into_response())
}

#[derive(Deserialize)]
struct MemberResponsesQuery {
    drive_id: String,
    #[serde(default)]
    path: String,
    /// `count=1` returns `{count}` only (the file list's badge).
    #[serde(default)]
    count: Option<String>,
    /// Page start. The Responses tab asks for 100 at a time.
    #[serde(default)]
    offset: Option<usize>,
    #[serde(default)]
    limit: Option<usize>,
    /// DELETE: the response to remove.
    #[serde(default)]
    id: Option<String>,
    /// DELETE: `clear=1` removes every answer (owner-facing reset).
    #[serde(default)]
    clear: Option<String>,
}

#[derive(Deserialize)]
struct GuestResponsesQuery {
    #[serde(default)]
    path: String,
    #[serde(default)]
    count: Option<String>,
    #[serde(default)]
    offset: Option<usize>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    format: Option<String>,
    #[serde(default)]
    id: Option<String>,
}

/// Most `filter=` entries one request may carry.
const MAX_REQUEST_FILTERS: usize = 10;

/// The search, filters and date range of one responses request. Wraps
/// [`query::AnswerQuery`] (which the web client's day-based dates and
/// operators use) and adds `from`/`to` given as unix seconds.
#[derive(Debug, Default)]
struct ResponseParams {
    query: query::AnswerQuery,
    from_ts: Option<i64>,
    to_ts: Option<i64>,
}

impl ResponseParams {
    /// Read and check the request's `q`, `filter`, `from` and `to`. A
    /// malformed filter or date is a 400, never silently ignored.
    fn from_pairs(pairs: &[(String, String)]) -> Result<Self, (StatusCode, Json<Value>)> {
        let bad = || json_error(StatusCode::BAD_REQUEST, "Check the filter and try again.");
        let mut kept: Vec<(String, String)> = Vec::new();
        let mut out = ResponseParams::default();
        let mut filters = 0usize;
        for (key, value) in pairs {
            match key.as_str() {
                "filter" => {
                    filters += 1;
                    let mut parts = value.splitn(3, ':');
                    let id = parts.next().unwrap_or("");
                    let op = parts.next().unwrap_or("");
                    if filters > MAX_REQUEST_FILTERS || id.is_empty() || op.is_empty() {
                        return Err(bad());
                    }
                    kept.push((key.clone(), value.clone()));
                }
                "from" | "to" => {
                    let v = value.trim();
                    if v.is_empty() {
                        continue;
                    }
                    if v.bytes().all(|b| b.is_ascii_digit()) {
                        let secs: i64 = v.parse().map_err(|_| bad())?;
                        if key == "from" {
                            out.from_ts = Some(secs);
                        } else {
                            out.to_ts = Some(secs);
                        }
                    } else if query::AnswerQuery::from_pairs(&[(key.clone(), v.to_string())])
                        .is_empty()
                    {
                        return Err(bad());
                    } else {
                        kept.push((key.clone(), v.to_string()));
                    }
                }
                _ => kept.push((key.clone(), value.clone())),
            }
        }
        out.query = query::AnswerQuery::from_pairs(&kept);
        Ok(out)
    }

    fn is_empty(&self) -> bool {
        self.query.is_empty() && self.from_ts.is_none() && self.to_ts.is_none()
    }

    /// Keep the responses that pass every part, in order.
    fn retain(&self, rows: Vec<store::StoredResponse>, today: &str) -> Vec<store::StoredResponse> {
        let rows: Vec<_> = rows
            .into_iter()
            .filter(|r| {
                self.from_ts.is_none_or(|f| r.sent_at >= f)
                    && self.to_ts.is_none_or(|t| r.sent_at <= t)
            })
            .collect();
        query::retain_matching(rows, &self.query, today)
    }
}

fn wants_count(raw: &Option<String>) -> bool {
    matches!(raw.as_deref(), Some("1") | Some("true"))
}

fn page_params(offset: &Option<usize>, limit: &Option<usize>) -> (usize, usize) {
    (offset.unwrap_or(0), limit.unwrap_or(DEFAULT_RESPONSE_PAGE))
}

fn index_busy() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Luna couldn't open this form right now. Try again.",
    )
}

fn answers_io_err() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Luna couldn't read this form's answers. Try again.",
    )
}

/// Open a form's answer database when it exists. Reads never create the
/// sidecar; only a first answer or an editor save does.
fn open_store(db: &FsPath) -> Result<Option<FormStore>, (StatusCode, Json<Value>)> {
    if !db.is_file() {
        return Ok(None);
    }
    FormStore::open(db).map(Some).map_err(|e| {
        tracing::warn!(path = %db.display(), error = %e, "could not open form answers");
        answers_io_err()
    })
}

/// Read-only form store for the manager views and the respondent's own
/// answer. It works on a read-only drive and never changes the journal mode.
fn open_store_read(db: &FsPath) -> Result<Option<FormStore>, (StatusCode, Json<Value>)> {
    if !db.is_file() {
        return Ok(None);
    }
    FormStore::open_read(db).map(Some).map_err(|e| {
        tracing::warn!(path = %db.display(), error = %e, "could not read form answers");
        answers_io_err()
    })
}

/// Open a form's answer database, creating the sidecar when this is the
/// first answer.
fn open_store_or_create(db: &FsPath) -> Result<FormStore, (StatusCode, Json<Value>)> {
    FormStore::open(db).map_err(|e| {
        tracing::warn!(path = %db.display(), error = %e, "could not open form answers");
        answers_io_err()
    })
}

/// Managing a form (reading or deleting its answers, adding pictures) is a
/// CAP_EDIT act on the form file itself; a file-only grant is enough.
fn member_managed_form(
    state: &AppState,
    user: &CurrentUser,
    drive_id: &str,
    path: &str,
) -> Result<FormLoc, (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(|_| index_busy())?;
    if !auth::has_cap(user, &conn, drive_id, path, crate::access::CAP_EDIT) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "You need Write access to this form to do this.",
        ));
    }
    resolve_form(&conn, drive_id, path)
}

/// The guest side of `member_managed_form`: the link must carry CAP_EDIT
/// and the form must sit inside it.
fn guest_managed_form(
    state: &AppState,
    link: &db::AccessLinkRow,
    rel: &str,
) -> Result<(String, FormLoc), (StatusCode, Json<Value>)> {
    if link.caps & crate::access::CAP_EDIT == 0 {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "This link doesn't give Write access to this form.",
        ));
    }
    let path = crate::api::access::link_file(state, link, rel)?;
    let conn = state.db.lock().map_err(|_| index_busy())?;
    let form = resolve_form(&conn, &link.drive_id, &path)?;
    Ok((path, form))
}

/// `GET /api/v1/forms/responses` — collected answers for a member with
/// Read access. The list, summary, export and editor download all need
/// `CAP_VIEW`; delete, clear and saving need `CAP_EDIT`.
async fn member_form_responses(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<MemberResponsesQuery>,
    Query(pairs): Query<Vec<(String, String)>>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    if !state
        .form_read_limiter
        .allow(&crate::api::form_limits::response_read_key(&user.id))
    {
        return Err(too_many_tries());
    }
    let form = member_managed_form_view(&state, &user, &q.drive_id, &q.path)?;
    let (offset, limit) = page_params(&q.offset, &q.limit);
    let query = ResponseParams::from_pairs(&pairs)?;
    responses_response(&form.db, wants_count(&q.count), offset, limit, &query)
}

/// `DELETE /api/v1/forms/responses?drive_id=&path=&id=` — remove one
/// response (spam, a test run) and its attachments. `clear=1` resets the
/// form instead.
async fn member_delete_response(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<MemberResponsesQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let form = member_managed_form(&state, &user, &q.drive_id, &q.path)?;
    if q.clear.as_deref() == Some("1") {
        return clear_responses(&state, &form);
    }
    let done = delete_response(&state, &q.drive_id, &form, q.id.as_deref())?;
    Ok(done)
}

/// The Responses tab's summary query: per-question counts without shipping
/// every answer.
async fn member_form_summary(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<MemberResponsesQuery>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    if !state
        .form_read_limiter
        .allow(&crate::api::form_limits::response_read_key(&user.id))
    {
        return Err(too_many_tries());
    }
    let form = member_managed_form_view(&state, &user, &q.drive_id, &q.path)?;
    summary_response(&form.db, &form.path)
}

/// How much of its allowance a form is using, for the builder's storage
/// line. Read access is enough; it exposes sizes, not answers.
async fn member_form_usage(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<MemberResponsesQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    if !state
        .form_read_limiter
        .allow(&crate::api::form_limits::response_read_key(&user.id))
    {
        return Err(too_many_tries());
    }
    let form = member_managed_form_view(&state, &user, &q.drive_id, &q.path)?;
    let used = store::live_bytes(&form.db)
        .saturating_add(store::backup_bytes(&form.db))
        .saturating_add(dir_file_bytes(&form.files))
        .saturating_add(dir_file_bytes(&form.files.join(PENDING_DIR)));
    let space = crate::drives::summary::disk_space(form.files.parent().unwrap_or(&form.files));
    let (total, free) = space
        .map(|s| (s.total_bytes, s.free_bytes))
        .unwrap_or((0, 0));
    Ok(Json(json!({
        "used_bytes": used,
        "quota_bytes": crate::api::form_limits::form_quota_bytes(total),
        "free_bytes": free,
    })))
}

#[derive(Deserialize)]
struct MemberExportQuery {
    drive_id: String,
    path: String,
    #[serde(default)]
    format: Option<String>,
}

/// Download every answer as CSV or JSONL. Auth is the same as the manager
/// view; the browser uses a normal link so the session cookie is attached.
async fn member_form_export(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<MemberExportQuery>,
    Query(pairs): Query<Vec<(String, String)>>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    if !state
        .form_read_limiter
        .allow(&crate::api::form_limits::response_read_key(&user.id))
    {
        return Err(too_many_tries());
    }
    let form = member_managed_form_view(&state, &user, &q.drive_id, &q.path)?;
    let query = ResponseParams::from_pairs(&pairs)?;
    export_response(&form.db, &form.path, q.format.as_deref(), &query)
}

/// `GET /api/v1/forms/sqlite` — a consistent copy of the answers database
/// for the browser editor. `CAP_VIEW` is enough: Read members can read the
/// answers, and the editor refuses to save without `CAP_EDIT`.
async fn member_form_sqlite(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<MemberResponsesQuery>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    if !state
        .form_read_limiter
        .allow(&crate::api::form_limits::response_read_key(&user.id))
    {
        return Err(too_many_tries());
    }
    let form = member_managed_form_view(&state, &user, &q.drive_id, &q.path)?;
    let db = form.db.clone();
    if !db.is_file() {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "This form has no answers database yet.",
        ));
    }
    if store::db_bytes(&db) > store::MAX_EDITOR_BYTES {
        return Err(json_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "This form's answers are too large to edit in the browser. Use the Responses view.",
        ));
    }
    let lock = form_write_lock(&form.path);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    let bytes = store::read_snapshot(&db).map_err(|e| {
        tracing::warn!(path = %db.display(), error = %e, "could not snapshot form answers");
        answers_io_err()
    })?;
    if bytes.len() as u64 > store::MAX_EDITOR_BYTES {
        return Err(json_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "This form's answers are too large to edit in the browser. Use the Responses view.",
        ));
    }
    let revision = FormStore::open_read(&db)
        .and_then(|s| s.revision())
        .map_err(|_| answers_io_err())?;
    let mut res = axum::response::Response::new(axum::body::Body::from(bytes));
    let h = res.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/vnd.sqlite3"),
    );
    h.insert(
        header::CONTENT_DISPOSITION,
        export_attachment(&form.path, "sqlite"),
    );
    h.insert(
        header::HeaderName::from_static("x-form-revision"),
        HeaderValue::from_str(&revision.to_string()).unwrap_or(HeaderValue::from_static("0")),
    );
    Ok(no_store_headers(res))
}

#[derive(Deserialize)]
struct SaveSqliteQuery {
    drive_id: String,
    path: String,
    /// The revision the editor loaded. A mismatch means answers arrived
    /// while it was open; the server refuses to overwrite them.
    #[serde(default)]
    revision: Option<i64>,
}

/// `PUT /api/v1/forms/sqlite` — replace the answers database with the
/// browser editor's copy, but only when the revision still matches.
async fn member_save_sqlite(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<SaveSqliteQuery>,
    request: axum::extract::Request,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    // Check Write access before buffering the upload: a Read member should
    // not be able to make Luna hold a 16 MiB body just to refuse it.
    let form = member_managed_form(&state, &user, &q.drive_id, &q.path)?;
    let body = axum::body::to_bytes(
        request.into_body(),
        store::MAX_EDITOR_BYTES as usize + 64 * 1024,
    )
    .await
    .map_err(|_| {
        json_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "That database is too large for the browser editor.",
        )
    })?;
    if body.is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "There was no database in that save.",
        ));
    }
    if body.len() as u64 > store::MAX_EDITOR_BYTES {
        return Err(json_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "That database is too large for the browser editor.",
        ));
    }
    let db = form.db.clone();
    let lock = form_write_lock(&form.path);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if !form.path.is_file() {
        return Err(form_gone());
    }
    check_form_replacement(&form, body.len() as u64)?;
    let current = if db.is_file() {
        FormStore::open_read(&db)
            .and_then(|s| s.revision())
            .map_err(|_| answers_io_err())?
    } else {
        0
    };
    let Some(expected) = q.revision else {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Reload the answers database before saving it.",
        ));
    };
    if expected != current {
        return Err(json_error_code(
            StatusCode::CONFLICT,
            "revision_conflict",
            "This form got new answers while you were editing. Reload it before saving.",
        ));
    }
    store::install_upload(&db, &body, current + 1).map_err(|e| {
        tracing::warn!(path = %db.display(), error = %e, "could not install form answers");
        let detail = e.to_string().to_ascii_lowercase();
        if detail.contains("space")
            || detail.contains("permission")
            || detail.contains("read-only")
            || detail.contains("readonly")
        {
            json_error(
                StatusCode::INSUFFICIENT_STORAGE,
                "Luna couldn't save the database. Check the drive has free space and isn't read-only.",
            )
        } else {
            json_error(
                StatusCode::BAD_REQUEST,
                "That database is missing the answers tables Luna needs. Nothing was changed.",
            )
        }
    })?;
    crate::drives::ram_cache::note_drive_write(&form.drive_id);
    state.touch_io_activity();
    Ok(Json(json!({ "ok": true, "revision": current + 1 })))
}

/// Read access to the form itself, without needing `CAP_EDIT`.
fn member_managed_form_view(
    state: &AppState,
    user: &CurrentUser,
    drive_id: &str,
    path: &str,
) -> Result<FormLoc, (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(|_| index_busy())?;
    if !auth::has_cap(user, &conn, drive_id, path, crate::access::CAP_VIEW) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "You need Read access to this form to open its answers.",
        ));
    }
    resolve_form(&conn, drive_id, path)
}

/// `GET /s/{token}/responses` — same answers for a link guest whose link
/// carries CAP_EDIT on the form (or a folder containing it). View and
/// respond links can open the form but never read other people's answers
/// back — collected data is for the people running the form.
async fn guest_form_responses(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    headers: HeaderMap,
    Query(q): Query<GuestResponsesQuery>,
    Query(pairs): Query<Vec<(String, String)>>,
) -> Response {
    let ip = respondent_ip(&addr, &headers);
    crate::api::access::run_public(
        &state,
        &addr,
        &token,
        &headers,
        move |state, link| async move {
            if !state
                .form_respond_limiter
                .allow(&respond_key("responses", &ip))
            {
                return Err(too_many_tries());
            }
            let (_, form) = guest_managed_form(&state, &link, &q.path)?;
            let (offset, limit) = page_params(&q.offset, &q.limit);
            let query = ResponseParams::from_pairs(&pairs)?;
            responses_response(&form.db, wants_count(&q.count), offset, limit, &query)
        },
    )
    .await
}

/// `DELETE /s/{token}/responses?path=&id=` — the guest side of deleting.
async fn guest_delete_response(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    headers: HeaderMap,
    Query(q): Query<GuestResponsesQuery>,
) -> Response {
    let ip = respondent_ip(&addr, &headers);
    crate::api::access::run_public(
        &state,
        &addr,
        &token,
        &headers,
        move |state, link| async move {
            if !state
                .form_respond_limiter
                .allow(&respond_key("responses_delete", &ip))
            {
                return Err(too_many_tries());
            }
            let (_, form) = guest_managed_form(&state, &link, &q.path)?;
            delete_response(&state, &link.drive_id, &form, q.id.as_deref())
                .map(IntoResponse::into_response)
        },
    )
    .await
}

#[derive(Deserialize)]
struct BulkDeleteBody {
    #[serde(default)]
    drive_id: String,
    #[serde(default)]
    path: String,
    #[serde(default)]
    ids: Vec<String>,
}

/// `POST /api/v1/forms/responses/delete` — remove several responses (and
/// their attachments) in one step. The ids travel in the body so a long
/// selection never runs into URL limits.
async fn member_delete_responses(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Json(body): Json<BulkDeleteBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let form = member_managed_form(&state, &user, &body.drive_id, &body.path)?;
    let done = delete_responses(&state, &form, &body.ids)?;
    Ok(done)
}

/// `POST /s/{token}/responses/delete` — the guest side of the bulk delete.
async fn guest_delete_responses(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    headers: HeaderMap,
    Json(body): Json<BulkDeleteBody>,
) -> Response {
    let ip = respondent_ip(&addr, &headers);
    crate::api::access::run_public(
        &state,
        &addr,
        &token,
        &headers,
        move |state, link| async move {
            if !state
                .form_respond_limiter
                .allow(&respond_key("responses_delete", &ip))
            {
                return Err(too_many_tries());
            }
            let (_, form) = guest_managed_form(&state, &link, &body.path)?;
            delete_responses(&state, &form, &body.ids).map(IntoResponse::into_response)
        },
    )
    .await
}

/// `GET /s/{token}/summary` — the guest-side manager summary, for a link
/// that can already read the answers.
async fn guest_form_summary(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    headers: HeaderMap,
    Query(q): Query<GuestResponsesQuery>,
) -> Response {
    let ip = respondent_ip(&addr, &headers);
    crate::api::access::run_public(
        &state,
        &addr,
        &token,
        &headers,
        move |state, link| async move {
            if !state
                .form_respond_limiter
                .allow(&respond_key("summary", &ip))
            {
                return Err(too_many_tries());
            }
            let (_, form) = guest_managed_form(&state, &link, &q.path)?;
            summary_response(&form.db, &form.path)
        },
    )
    .await
}

/// `GET /s/{token}/export` — CSV/JSONL for a manager link.
async fn guest_form_export(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    headers: HeaderMap,
    Query(q): Query<GuestResponsesQuery>,
    Query(pairs): Query<Vec<(String, String)>>,
) -> Response {
    let ip = respondent_ip(&addr, &headers);
    crate::api::access::run_public(
        &state,
        &addr,
        &token,
        &headers,
        move |state, link| async move {
            if !state
                .form_respond_limiter
                .allow(&respond_key("export", &ip))
            {
                return Err(too_many_tries());
            }
            let (_, form) = guest_managed_form(&state, &link, &q.path)?;
            let query = ResponseParams::from_pairs(&pairs)?;
            export_response(&form.db, &form.path, q.format.as_deref(), &query)
        },
    )
    .await
}

fn delete_response(
    state: &AppState,
    _drive_id: &str,
    form: &FormLoc,
    id: Option<&str>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let id = id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| {
            json_error(
                StatusCode::BAD_REQUEST,
                "Luna didn't get which response to delete. Reload the page and try again.",
            )
        })?;
    let lock = form_write_lock(&form.path);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if !form.path.is_file() {
        return Err(form_gone());
    }
    let Some(mut store) = open_store(&form.db)? else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "That response is already gone. Reload the page to see the latest answers.",
        ));
    };
    let Some(record) = store.get(id).map_err(|_| answers_io_err())? else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "That response is already gone. Reload the page to see the latest answers.",
        ));
    };
    // Read the document before deleting: without its question list Luna
    // cannot tell an answer attachment from a question picture, and the
    // confirmation promises both the answer and its files go.
    let doc = read_form_document(&form.path)?;
    if !store.delete(id).map_err(|_| answers_io_err())? {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "That response is already gone. Reload the page to see the latest answers.",
        ));
    }
    crate::drives::ram_cache::note_drive_write(&form.drive_id);
    let names = record_attachments(&doc, &response_json(&record));
    remove_attachments(&doc, &form.files, names.iter());
    state.touch_io_activity();
    Ok(Json(json!({
        "ok": true,
        "revision": store.revision().unwrap_or(0),
    })))
}

/// Remove the named responses and their attachments under one lock. Ids that
/// are already gone are skipped, so deleting a stale selection still works;
/// `deleted` says how many were really removed. Each answer's attachments
/// come back from the store with the rows it removed, so only the files of
/// answers that were really removed are deleted.
fn delete_responses(
    state: &AppState,
    form: &FormLoc,
    ids: &[String],
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let ids: Vec<String> = ids
        .iter()
        .map(|id| id.trim())
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .collect();
    if ids.is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Luna didn't get which responses to delete. Reload the page and try again.",
        ));
    }
    if ids.len() > store::MAX_DELETE_MANY {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            format!("Pick up to {} answers at a time.", store::MAX_DELETE_MANY),
        ));
    }
    let lock = form_write_lock(&form.path);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if !form.path.is_file() {
        return Err(form_gone());
    }
    let Some(mut store) = open_store(&form.db)? else {
        return Ok(Json(json!({ "ok": true, "deleted": 0, "revision": 0 })));
    };
    // The document says which files are answer attachments and which are
    // question pictures, so read it before anything is deleted.
    let doc = read_form_document(&form.path)?;
    let removed = store.delete_many(&ids).map_err(|_| answers_io_err())?;
    if !removed.is_empty() {
        crate::drives::ram_cache::note_drive_write(&form.drive_id);
    }
    for record in &removed {
        let names = record_attachments(&doc, &response_json(record));
        remove_attachments(&doc, &form.files, names.iter());
    }
    state.touch_io_activity();
    Ok(Json(json!({
        "ok": true,
        "deleted": removed.len(),
        "revision": store.revision().unwrap_or(0),
    })))
}

/// Remove every answer and every respondent attachment, keeping question
/// pictures. The owner-facing reset behind the confirmation in the Responses
/// tab; the revision moves so an open editor cannot save over it.
fn clear_responses(
    state: &AppState,
    form: &FormLoc,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let lock = form_write_lock(&form.path);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if !form.path.is_file() {
        return Err(form_gone());
    }
    let Some(mut store) = open_store(&form.db)? else {
        return Ok(Json(json!({ "ok": true, "revision": 0 })));
    };
    // The form document says which files are question pictures, so a
    // damaged document must stop the reset rather than leave attachments
    // behind under a "cleared" message.
    let doc = read_form_document(&form.path)?;
    let names: Vec<String> = [
        std::fs::read_dir(&form.files).ok(),
        std::fs::read_dir(form.files.join(PENDING_DIR)).ok(),
    ]
    .into_iter()
    .flatten()
    .flat_map(|entries| entries.flatten())
    .filter_map(|entry| entry.file_name().to_str().map(str::to_string))
    .collect();
    store.clear().map_err(|_| answers_io_err())?;
    crate::drives::ram_cache::note_drive_write(&form.drive_id);
    // A reset must not leave the old answers behind in the editor's restore
    // snapshot.
    let mut backup = form.db.as_os_str().to_os_string();
    backup.push(".bak");
    let _ = std::fs::remove_file(PathBuf::from(backup));
    remove_attachments(&doc, &form.files, names.iter());
    for name in names {
        let _ = std::fs::remove_file(form.files.join(PENDING_DIR).join(name));
    }
    state.touch_io_activity();
    Ok(Json(json!({
        "ok": true,
        "revision": store.revision().unwrap_or(0),
    })))
}

/// The page size the Responses tab asks for by default, and the largest a
/// caller may request. A page is small enough to stay bounded on a phone.
const DEFAULT_RESPONSE_PAGE: usize = 100;
const MAX_RESPONSE_PAGE: usize = 500;

/// Collected answers, latest state of each live response, never the edit
/// hashes. `count_only` answers the file list's badge without shipping the
/// answers to the browser. `offset`/`limit` page the rest.
fn responses_response(
    db: &FsPath,
    count_only: bool,
    offset: usize,
    limit: usize,
    query: &ResponseParams,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let Some(store) = open_store_read(db)? else {
        let body = if count_only {
            json!({ "count": 0 })
        } else {
            json!({ "responses": [], "total": 0, "unfiltered_total": 0, "next_offset": Value::Null, "revision": 0 })
        };
        return Ok(no_store_headers(Json(body).into_response()));
    };
    let revision = store.revision().map_err(|_| answers_io_err())?;
    let limit = limit.clamp(1, MAX_RESPONSE_PAGE);
    // With nothing to narrow, the database pages and counts. With a search or
    // filter, walk the answers in order and keep the matches: a form's size
    // is bounded by its storage quota, so one pass stays cheap.
    let unfiltered_total = store.live_count().map_err(|_| answers_io_err())?;
    let (total, rows) = if query.is_empty() {
        let total = unfiltered_total;
        let rows = if count_only {
            Vec::new()
        } else {
            store.page(offset, limit).map_err(|_| answers_io_err())?
        };
        (total, rows)
    } else {
        let today = local_ymd(crate::db::now_unix());
        let mut matching = Vec::new();
        let mut at = 0usize;
        loop {
            let page = store.page(at, 500).map_err(|_| answers_io_err())?;
            if page.is_empty() {
                break;
            }
            at += page.len();
            matching.extend(query.retain(page, &today));
        }
        let total = matching.len() as u64;
        let rows: Vec<_> = matching.into_iter().skip(offset).take(limit).collect();
        (total, rows)
    };
    let body = if count_only {
        json!({ "count": total })
    } else {
        let next = offset.saturating_add(rows.len());
        let next_offset = if next < total as usize {
            Value::from(next)
        } else {
            Value::Null
        };
        json!({
            "responses": rows.iter().map(response_json).collect::<Vec<_>>(),
            "total": total,
            "unfiltered_total": unfiltered_total,
            "next_offset": next_offset,
            "revision": revision,
        })
    };
    Ok(no_store_headers(Json(body).into_response()))
}

/// Per-question counts for the Responses tab. One bounded query; the client
/// never has to hold every answer to draw the summary.
fn summary_response(
    db: &FsPath,
    form_path: &FsPath,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let Some(store) = open_store_read(db)? else {
        return Ok(no_store_headers(
            Json(json!({ "total": 0, "questions": [] })).into_response(),
        ));
    };
    let total = store.live_count().map_err(|_| answers_io_err())?;
    // Only choice-like questions (choice, dropdown, yes/no, number, checkbox,
    // switch, rating, scale and slider) need every distinct value. Free-text
    // questions must not ship tens of thousands of answers just to draw an
    // "answered" count. A matrix or ranking has far too many distinct answers
    // (n! orders, columns^rows picks), so the server folds those into totals
    // that are as large as the question, never as large as the response count.
    let doc = read_form_document(form_path).ok();
    let input_questions: Vec<&Value> = doc
        .as_ref()
        .map(|doc| {
            form_questions(doc)
                .into_iter()
                .filter(|q| is_input_item(q))
                .collect()
        })
        .unwrap_or_default();
    let mut summarizable: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut folded: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    for q in input_questions {
        let Some(id) = q.get("id").and_then(Value::as_str) else {
            continue;
        };
        match q.get("type").and_then(Value::as_str) {
            Some(
                "choice" | "multi_choice" | "dropdown" | "yes_no" | "number" | "agree" | "toggle"
                | "rating" | "scale" | "slider",
            ) => {
                summarizable.insert(id.to_string());
            }
            Some("matrix") => {
                let rows = config_labels(q, "rows", false);
                let columns = config_labels(q, "columns", false);
                let mut counts = vec![vec![0u64; columns.len()]; rows.len()];
                store
                    .for_each_answer(id, |value| {
                        let Some(picks) = value.as_object() else {
                            return;
                        };
                        for (r, row) in rows.iter().enumerate() {
                            let Some(pick) = picks.get(row).and_then(Value::as_str) else {
                                continue;
                            };
                            for (c, column) in columns.iter().enumerate() {
                                if column == pick {
                                    counts[r][c] += 1;
                                }
                            }
                        }
                    })
                    .map_err(|_| answers_io_err())?;
                folded.insert(
                    id.to_string(),
                    json!({ "matrix": { "rows": rows, "columns": columns, "counts": counts } }),
                );
            }
            Some("ranking") => {
                let options = config_labels(q, "options", true);
                let mut totals = vec![(0u64, 0u64); options.len()];
                store
                    .for_each_answer(id, |value| {
                        let Some(picks) = value.as_array() else {
                            return;
                        };
                        for (index, pick) in picks.iter().enumerate() {
                            let pick = csv_scalar(pick);
                            if let Some(at) = options.iter().position(|o| *o == pick) {
                                totals[at].0 += index as u64 + 1;
                                totals[at].1 += 1;
                            }
                        }
                    })
                    .map_err(|_| answers_io_err())?;
                let rows: Vec<Value> = options
                    .iter()
                    .zip(totals)
                    .map(|(label, (total, count))| {
                        json!({ "label": label, "total": total, "count": count })
                    })
                    .collect();
                folded.insert(id.to_string(), json!({ "ranking": { "rows": rows } }));
            }
            _ => {}
        }
    }
    let questions = store.summary(&summarizable).map_err(|_| answers_io_err())?;
    let questions: Vec<Value> = questions
        .into_iter()
        .map(|q| {
            let values: Vec<Value> = if summarizable.contains(&q.question_id) {
                q.values
                    .into_iter()
                    .map(|v| json!({ "value": v.value, "count": v.count }))
                    .collect()
            } else {
                Vec::new()
            };
            let mut entry = json!({
                "id": q.question_id,
                "answered": q.answered,
                "values": values,
            });
            if let Some(Value::Object(extra)) = folded.remove(&q.question_id) {
                entry.as_object_mut().unwrap().extend(extra);
            }
            entry
        })
        .collect();
    Ok(no_store_headers(
        Json(json!({ "total": total, "questions": questions })).into_response(),
    ))
}

/// The non-blank text entries of a question's `config` list (`rows`,
/// `columns` or `options`), like `matrixRows` and `answerOptions` in
/// `questionTypes.js`. `unique` drops repeats, as `answerOptions` does.
fn config_labels(question: &Value, key: &str, unique: bool) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let Some(list) = question
        .pointer(&format!("/config/{key}"))
        .and_then(Value::as_array)
    else {
        return out;
    };
    for label in list.iter().filter_map(Value::as_str) {
        if label.trim().is_empty() || (unique && out.iter().any(|seen| seen == label)) {
            continue;
        }
        out.push(label.to_string());
    }
    out
}

fn no_store_headers(mut res: Response) -> Response {
    let h = res.headers_mut();
    h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    h.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    res
}

/// A single download is capped so one export cannot exhaust a 2 GiB box.
const MAX_EXPORT_BYTES: usize = 64 * 1024 * 1024;

/// A per-form download name: the form's file stem, kept to plain ASCII, then
/// the export kind. A folder with several forms no longer fills with
/// `answers (1).csv`.
fn export_file_name(form_path: &FsPath, extension: &str) -> String {
    let stem = form_path
        .file_stem()
        .map(|stem| stem.to_string_lossy())
        .unwrap_or_default();
    let mut safe = String::with_capacity(stem.len());
    for ch in stem.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            safe.push(ch);
        } else {
            safe.push('-');
        }
    }
    let safe = safe.trim_matches(|ch| ch == '-' || ch == '.');
    let stem = if safe.is_empty() {
        "form"
    } else {
        &safe[..safe.len().min(60)]
    };
    format!("{stem}-responses.{extension}")
}

fn export_attachment(form_path: &FsPath, extension: &str) -> HeaderValue {
    HeaderValue::from_str(&format!(
        "attachment; filename=\"{}\"",
        export_file_name(form_path, extension)
    ))
    .unwrap_or_else(|_| HeaderValue::from_static("attachment"))
}

/// CSV or JSONL download of every live answer. The CSV columns follow the
/// form document; removed questions keep their answers in JSONL but have no
/// label here. Large exports are bounded by the form's storage quota.
fn export_response(
    db: &FsPath,
    form_path: &FsPath,
    format: Option<&str>,
    query: &ResponseParams,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let Some(store) = open_store_read(db)? else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "This form has no answers yet.",
        ));
    };
    let jsonl = format.is_some_and(|f| f.eq_ignore_ascii_case("jsonl"));
    if jsonl {
        let total = store.live_count().map_err(|_| answers_io_err())? as usize;
        let today = local_ymd(crate::db::now_unix());
        let mut out = Vec::new();
        let mut offset = 0usize;
        while offset < total {
            let page = store.page(offset, 500).map_err(|_| answers_io_err())?;
            if page.is_empty() {
                break;
            }
            offset += page.len();
            for rec in query.retain(page, &today) {
                serde_json::to_writer(&mut out, &response_json(&rec))
                    .map_err(|_| answers_io_err())?;
                out.push(b'\n');
            }
            if out.len() > MAX_EXPORT_BYTES {
                return Err(json_error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "This form is too large for one download. Delete some answers and try again.",
                ));
            }
        }
        let mut res = axum::response::Response::new(axum::body::Body::from(out));
        res.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/x-ndjson"),
        );
        res.headers_mut().insert(
            header::CONTENT_DISPOSITION,
            export_attachment(form_path, "jsonl"),
        );
        return Ok(no_store_headers(res));
    }

    let doc = read_form_document(form_path)?;
    let mut questions: Vec<(String, String, Value)> = form_questions(&doc)
        .into_iter()
        .filter(|q| is_input_item(q))
        .filter_map(|q| {
            let id = q.get("id").and_then(Value::as_str)?.to_string();
            let label = q
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or("Untitled question")
                .to_string();
            Some((id, label, q.clone()))
        })
        .collect();
    // A question removed from the form still has answers in old responses.
    // Keep its column instead of dropping it from every export.
    let known: Vec<String> = questions.iter().map(|(id, _, _)| id.clone()).collect();
    for id in store
        .unknown_question_ids(&known)
        .map_err(|_| answers_io_err())?
    {
        questions.push((id.clone(), format!("Removed question ({id})"), Value::Null));
    }
    let total = store.live_count().map_err(|_| answers_io_err())? as usize;
    let today = local_ymd(crate::db::now_unix());
    // The table, header first, holding only the rows the query keeps.
    let mut table: Vec<Vec<String>> = Vec::new();
    let mut header_row = vec!["id".to_string(), "sent_at".to_string()];
    header_row.extend(questions.iter().map(|(_, label, _)| label.clone()));
    table.push(header_row);
    let mut size = 0usize;
    let mut offset = 0usize;
    while offset < total {
        let page = store.page(offset, 500).map_err(|_| answers_io_err())?;
        if page.is_empty() {
            break;
        }
        offset += page.len();
        for rec in query.retain(page, &today) {
            let mut row = vec![rec.id.clone(), rec.sent_at.to_string()];
            row.extend(
                questions
                    .iter()
                    .map(|(id, _, question)| csv_value(question, rec.answers.get(id))),
            );
            size += row.iter().map(|cell| cell.len() + 1).sum::<usize>();
            if size > MAX_EXPORT_BYTES {
                return Err(json_error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "This form is too large for one download. Delete some answers and try again.",
                ));
            }
            table.push(row);
        }
    }
    let xlsx = format.is_some_and(|f| f.eq_ignore_ascii_case("xlsx"));
    if xlsx {
        // The header row is always pushed first, so the table is never empty.
        debug_assert!(!table.is_empty());
        // Columns after id and sent_at line up with `questions`.
        let rows: Vec<Vec<xlsx::XlsxCell>> = table[1..]
            .iter()
            .map(|row| {
                row.iter()
                    .enumerate()
                    .map(|(col, cell)| {
                        let numeric = col
                            .checked_sub(2)
                            .and_then(|i| questions.get(i))
                            .is_some_and(|(_, _, q)| is_numeric_question(q));
                        xlsx_cell(cell, numeric)
                    })
                    .collect()
            })
            .collect();
        let bytes = xlsx::build_xlsx(&table[0], &rows).map_err(|e| {
            tracing::warn!(error = %e, "could not build the answers spreadsheet");
            answers_io_err()
        })?;
        let mut res = axum::response::Response::new(axum::body::Body::from(bytes));
        res.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static(
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ),
        );
        res.headers_mut().insert(
            header::CONTENT_DISPOSITION,
            export_attachment(form_path, "xlsx"),
        );
        return Ok(no_store_headers(res));
    }
    let mut out = String::new();
    for row in &table {
        let cells: Vec<String> = row.iter().map(|cell| csv_cell(cell)).collect();
        out.push_str(&cells.join(","));
        out.push_str("\r\n");
    }
    let mut res = axum::response::Response::new(axum::body::Body::from(out));
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/csv; charset=utf-8"),
    );
    res.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        export_attachment(form_path, "csv"),
    );
    Ok(no_store_headers(res))
}

/// Number-picking questions, whose answers the spreadsheet stores as numbers
/// so they can be summed (the same kinds the results page totals), plus
/// automatic numbers.
fn is_numeric_question(question: &Value) -> bool {
    matches!(
        question.get("type").and_then(Value::as_str),
        Some("number" | "rating" | "scale" | "slider" | "auto_id")
    )
}

/// One spreadsheet cell from the CSV text. A numeric column keeps a number
/// only when it prints back to exactly the same text, so the spreadsheet and
/// the CSV always show the same value.
fn xlsx_cell(text: &str, numeric: bool) -> xlsx::XlsxCell {
    if text.is_empty() {
        return xlsx::XlsxCell::Empty;
    }
    if numeric
        && let Ok(n) = text.parse::<f64>()
        && n.is_finite()
        && n.to_string() == text
    {
        return xlsx::XlsxCell::Number(n);
    }
    xlsx::XlsxCell::Text(text.to_string())
}

/// One CSV cell, with formula injection neutralized the way the client does
/// it: a leading = + - @ (or tab/CR) is prefixed with an apostrophe.
fn csv_cell(value: &str) -> String {
    let mut text = value.to_string();
    if text
        .chars()
        .next()
        .is_some_and(|c| matches!(c, '=' | '+' | '-' | '@' | '\t' | '\r'))
    {
        text.insert(0, '\'');
    }
    if text.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text
    }
}

/// One CSV cell for an answer. It mirrors `formatAnswer` in
/// `web/src/components/files/forms/questionTypes.js` with a line break as the
/// separator, so the two stay in step:
///
/// - `ranking` writes "1. A" per line, in the order the respondent chose.
/// - `yes_no` writes "Yes" or "No" for the stored "yes" or "no".
/// - `agree` and `toggle` write "Yes" or "No" for a boolean.
/// - `date_range` writes "start to end", leaving out an empty side.
/// - `matrix` writes "Row: Column" per line, in the question's row order.
/// - Any other list writes one item per line. Text, such as a password, is
///   written exactly as stored.
fn csv_value(question: &Value, value: Option<&Value>) -> String {
    let kind = question.get("type").and_then(Value::as_str);
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => match (kind, s.as_str()) {
            (Some("yes_no"), "yes") => "Yes".to_string(),
            (Some("yes_no"), "no") => "No".to_string(),
            _ => s.clone(),
        },
        Some(Value::Bool(b)) if matches!(kind, Some("agree" | "toggle")) => {
            yes_or_no(*b).to_string()
        }
        Some(Value::Array(items)) if kind == Some("ranking") => items
            .iter()
            .enumerate()
            .map(|(i, item)| format!("{}. {}", i + 1, csv_scalar(item)))
            .collect::<Vec<_>>()
            .join("\n"),
        Some(Value::Array(items)) => items.iter().map(csv_scalar).collect::<Vec<_>>().join("\n"),
        Some(Value::Object(map)) if kind == Some("date_range") => ["start", "end"]
            .iter()
            .filter_map(|key| map.get(*key))
            .map(csv_scalar)
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join(" to "),
        Some(Value::Object(map)) => {
            // Rows follow the question's own order; any key it no longer lists
            // (a removed row) comes after, in stored order.
            let mut keys: Vec<&String> = Vec::new();
            if let Some(rows) = question.pointer("/config/rows").and_then(Value::as_array) {
                for row in rows.iter().filter_map(Value::as_str) {
                    if let Some(key) = map.keys().find(|key| key.as_str() == row)
                        && !keys.contains(&key)
                    {
                        keys.push(key);
                    }
                }
            }
            for key in map.keys() {
                if !keys.contains(&key) {
                    keys.push(key);
                }
            }
            keys.into_iter()
                .map(|row| format!("{row}: {}", csv_scalar(&map[row.as_str()])))
                .collect::<Vec<_>>()
                .join("\n")
        }
        Some(other) => other.to_string(),
    }
}

/// A single item inside a list or object answer, written as plain text.
fn csv_scalar(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn yes_or_no(value: bool) -> &'static str {
    if value { "Yes" } else { "No" }
}

/// Values Luna will store as an answer: strings, numbers, booleans, null, or
/// a list of those (multi_choice). Anything nested is dropped.
fn answer_value_ok(value: &Value) -> bool {
    match value {
        Value::String(_) | Value::Number(_) | Value::Bool(_) | Value::Null => true,
        Value::Array(items) => items
            .iter()
            .all(|item| matches!(item, Value::String(_) | Value::Number(_) | Value::Bool(_))),
        _ => false,
    }
}

/// A matrix or date-range answer: one level of named text values. Only a
/// type's own shape rule ([`shape::shape_ok`]) accepts it as an answer; a type
/// that takes no objects still refuses it in `validate_answers`.
fn answer_object_ok(value: &Value) -> bool {
    value
        .as_object()
        .is_some_and(|map| map.len() <= 100 && map.values().all(|v| v.is_string()))
}

/// Does this value count as filled in for this question? A non-empty string,
/// a non-empty list, a non-empty object (matrix or date range), or any scalar
/// counts. A single checkbox (`agree`) is answered only once it is ticked, so
/// a required terms box cannot be bypassed with `false`; the web form's
/// `isAnswered` says the same.
fn is_answered(question: &Value, value: Option<&Value>) -> bool {
    let blank = |v: Option<&Value>| {
        v.and_then(Value::as_str)
            .is_none_or(|s| s.trim().is_empty())
    };
    match question.get("type").and_then(Value::as_str) {
        // A required checkbox or switch means it must be on. Mirrors
        // `isAnswered` in `questionTypes.js`.
        Some("agree" | "toggle") => return value == Some(&Value::Bool(true)),
        // A range needs both ends.
        Some("date_range") => {
            return value
                .and_then(Value::as_object)
                .is_some_and(|range| !blank(range.get("start")) && !blank(range.get("end")));
        }
        // A ranking needs every option placed.
        Some("ranking") => {
            return value.and_then(Value::as_array).is_some_and(|items| {
                !items.is_empty() && items.len() == shape::config_list(question, "options").len()
            });
        }
        // A grid needs a pick in every row (or at least one, with no rows yet).
        Some("matrix") => {
            return value.and_then(Value::as_object).is_some_and(|picks| {
                let rows = shape::config_list(question, "rows");
                if rows.is_empty() {
                    !picks.is_empty()
                } else {
                    rows.iter().all(|row| !blank(picks.get(*row)))
                }
            });
        }
        _ => {}
    }
    match value {
        Some(Value::String(s)) => !s.trim().is_empty(),
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::Object(map)) => !object_is_blank(map),
        Some(Value::Null) | None => false,
        Some(_) => true,
    }
}

/// Whether a value was sent at all, so it must pass its type's check. Blank
/// text, an empty list, an empty object and null mean "no answer" and are
/// skipped when the question is optional. An unticked checkbox is a value:
/// it is checked as a boolean, so `"yes"` cannot slip past an optional `agree`.
fn has_value(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::String(s) => !s.trim().is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(map) => !object_is_blank(map),
        _ => true,
    }
}

/// An object with no entries, or whose entries are all blank text, holds no
/// answer: a cleared date range is `{start: "", end: ""}`. The web form's
/// `isAnswered` says the same.
fn object_is_blank(map: &serde_json::Map<String, Value>) -> bool {
    map.values()
        .all(|v| v.as_str().is_some_and(|s| s.trim().is_empty()))
}

/// Check a submission against the form's questions: unknown ids mean the
/// form changed under the respondent (say so and stop), required questions
/// need something, and each v1 type expects a particular shape. Unknown
/// *types* accept any flat value — a newer Luna's question collects whatever
/// it collects.
fn question_options(question: &Value) -> Vec<&str> {
    question
        .get("config")
        .and_then(|c| c.get("options"))
        .and_then(|o| o.as_array())
        .map(|list| {
            list.iter()
                .filter_map(|o| o.as_str())
                .filter(|o| !o.trim().is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn allows_other(question: &Value) -> bool {
    question
        .get("config")
        .and_then(|c| c.get("allowOther"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

fn email_ok(value: &str) -> bool {
    let value = value.trim();
    let mut parts = value.split('@');
    let local = parts.next().unwrap_or("");
    let domain = parts.next().unwrap_or("");
    parts.next().is_none()
        && !local.is_empty()
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && !value.contains(char::is_whitespace)
}

/// Server-minted attachment names: 16 hex chars and a photo/PDF extension.
fn upload_name_ok(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    stem.len() == 16
        && stem
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        && matches!(ext, "jpg" | "jpeg" | "png" | "gif" | "webp" | "pdf")
}

fn number_in_range(question: &Value, n: f64) -> bool {
    if !n.is_finite() {
        return false;
    }
    let min = question
        .get("config")
        .and_then(|c| c.get("min"))
        .and_then(|v| v.as_f64());
    let max = question
        .get("config")
        .and_then(|c| c.get("max"))
        .and_then(|v| v.as_f64());
    min.is_none_or(|m| n >= m) && max.is_none_or(|m| n <= m)
}

/// Question types whose answer names files Luna stored beside the form: a
/// file, several files, or a drawn signature (a PNG the browser uploads).
const FILE_TYPES: [&str; 3] = ["file", "multi_file", "signature"];

/// Question types whose value Luna makes up itself, never the respondent.
const GENERATED_TYPES: [&str; 2] = ["auto_id", "uuid"];

/// Drop answers to questions the form no longer has (the owner removed one
/// while someone was filling it in) and to numbered or ID questions, whose
/// value only Luna writes. Headings, pictures and section breaks take no
/// answer either: if the owner turned a question into one while someone was
/// filling the form in, or an edit link replays stored answers, the stale
/// value is dropped rather than failing the whole submit.
fn keep_known_answers(doc: &Map<String, Value>, answers: &mut Map<String, Value>) {
    let known: std::collections::HashSet<&str> = form_questions(doc)
        .into_iter()
        .filter(|q| {
            let qtype = q.get("type").and_then(|t| t.as_str()).unwrap_or("");
            !GENERATED_TYPES.contains(&qtype) && !logic::is_layout_type(qtype)
        })
        .filter_map(|q| q.get("id").and_then(|id| id.as_str()))
        .filter(|id| !id.is_empty())
        .collect();
    answers.retain(|key, _| known.contains(key.as_str()));
}

/// Remove answers to questions the respondent's logic hides or never reaches,
/// so a price never reads a value the form would not have shown. Submit must
/// run this same pass over its answers before it recomputes the amount.
fn drop_hidden_answers(doc: &Map<String, Value>, answers: &mut Map<String, Value>) {
    let owned = form_questions(doc);
    let today = local_ymd(crate::db::now_unix());
    let defs = doc
        .get("variables")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let variables = formula::evaluate_variables(defs, answers, &today);
    let states = logic::compute_flow(&owned, answers, &variables, &today);
    answers.retain(|id, _| states.get(id.as_str()).is_none_or(|state| state.visible));
}

/// Ids of the questions of one type, in form order.
fn question_ids_of_type(doc: &Map<String, Value>, wanted: &str) -> Vec<String> {
    form_questions(doc)
        .into_iter()
        .filter(|q| q.get("type").and_then(|t| t.as_str()) == Some(wanted))
        .filter_map(|q| q.get("id").and_then(|id| id.as_str()))
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .collect()
}

/// A question's own `config.maxLength`, when the form sets one. Only a
/// smaller limit matters: [`MAX_ANSWER_TEXT_BYTES`] always applies.
fn question_max_length(question: &Value) -> Option<usize> {
    question
        .get("config")
        .and_then(|c| c.get("maxLength"))
        .and_then(|v| v.as_u64())
        .filter(|n| *n > 0)
        .map(|n| n as usize)
}

/// Is this text too long for its question? The byte cap protects the drive;
/// a form's smaller `maxLength` counts characters, the way the person typing
/// sees it.
fn answer_text_too_long(question: &Value, text: &str) -> bool {
    text.len() > MAX_ANSWER_TEXT_BYTES
        || question_max_length(question).is_some_and(|max| text.chars().count() > max)
}

/// Name the question that is too long, or say it generally when the form has
/// no label for it. Never truncate an answer silently.
fn too_long_answer(question: &Value) -> (StatusCode, Json<Value>) {
    let label = question
        .get("label")
        .and_then(|l| l.as_str())
        .map(str::trim)
        .filter(|l| !l.is_empty());
    let message = match label {
        Some(label) => format!("\"{label}\" is too long to save. Shorten it and try again."),
        None => "One answer is too long to save. Shorten it and try again.".to_string(),
    };
    json_error(StatusCode::BAD_REQUEST, message)
}

/// Every answer on one submission, serialized the way it is stored. A request
/// body that parses must fit here or be refused, never cut.
fn answers_payload_len(answers: &Map<String, Value>) -> usize {
    serde_json::to_string(answers)
        .map(|text| text.len())
        .unwrap_or(usize::MAX)
}

/// The size and shape limits shared by submit and the payment-intent
/// preflight. Both must refuse the same answers, or a respondent can pay for
/// an answer the save will not take.
fn check_answer_limits(answers: &Map<String, Value>) -> Result<(), (StatusCode, Json<Value>)> {
    if answers.len() > MAX_ANSWER_KEYS
        || !answers
            .values()
            .all(|value| answer_value_ok(value) || answer_object_ok(value))
    {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Some answers are in a shape Luna can't store. Try again.",
        ));
    }
    if answers_payload_len(answers) > MAX_ANSWER_PAYLOAD_BYTES {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Those answers are too long to save. Shorten them and try again.",
        ));
    }
    Ok(())
}

/// `can_attach` decides whether this respondent may name a file in a file
/// answer (their own pending upload, or one already on the answer they're
/// editing). `None` skips that check — shape only.
/// The flow states for `answers`, after removing answers to questions the
/// flow hides, disables or never reaches. Variables are recomputed each round,
/// so an answer that only exists to hide a required question cannot keep doing
/// it. The set only shrinks, so this settles in at most one round per answer.
fn visible_answers(
    doc: &Map<String, Value>,
    answers: &mut Map<String, Value>,
    today: &str,
) -> std::collections::HashMap<String, logic::QuestionState> {
    let owned = form_questions(doc);
    let defs = doc
        .get("variables")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let max_rounds = answers.len().saturating_add(1);
    let mut rounds = 0;
    let mut states;
    loop {
        let variables = formula::evaluate_variables(defs, answers, today);
        states = logic::compute_flow(&owned, answers, &variables, today);
        let before = answers.len();
        answers.retain(|id, _| {
            states
                .get(id.as_str())
                .is_none_or(|state| state.visible && state.enabled)
        });
        rounds += 1;
        if answers.len() == before || rounds >= max_rounds {
            break;
        }
    }
    let variables = formula::evaluate_variables(defs, answers, today);
    logic::compute_flow(&owned, answers, &variables, today)
}

#[cfg(test)]
fn validate_answers(
    doc: &Map<String, Value>,
    answers: &Map<String, Value>,
    can_attach: Option<&dyn Fn(&str) -> bool>,
) -> Result<(), (StatusCode, Json<Value>)> {
    let mut answers = answers.clone();
    check_answers(doc, &mut answers, can_attach, false, true)
}

/// [`validate_answers`], with `awaiting_payment` set while the respondent has
/// not paid yet (the payment intent route). A visible payment question is then
/// not required, and a payment answer is not checked as paid.
///
/// Hidden, unreachable or disabled answers are removed before variables are
/// evaluated. A crafted submit could otherwise send an answer to a hidden
/// question, let a variable read it, and hide a required question or a
/// payment. The client already sends only shown, enabled answers.
fn check_answers(
    doc: &Map<String, Value>,
    answers: &mut Map<String, Value>,
    can_attach: Option<&dyn Fn(&str) -> bool>,
    awaiting_payment: bool,
    enforce_required: bool,
) -> Result<(), (StatusCode, Json<Value>)> {
    let owned = form_questions(doc);
    let known: std::collections::HashMap<&str, &Value> = owned
        .iter()
        .filter_map(|q| q.get("id").and_then(|id| id.as_str()).map(|id| (id, *q)))
        .collect();
    // Unknown ids are dropped by the caller (`keep_known_answers`) before we
    // get here — a question removed while someone was answering must not
    // cost them everything they typed.
    debug_assert!(answers.keys().all(|k| known.contains_key(k.as_str())));
    let today = local_ymd(crate::db::now_unix());
    // `compute_flow` also hides every block on a page the respondent never
    // reaches, so `visible` below already means "reachable".
    let states = visible_answers(doc, answers, &today);
    for question in &owned {
        let Some(id) = question.get("id").and_then(|i| i.as_str()) else {
            continue;
        };
        let qtype = question.get("type").and_then(|t| t.as_str()).unwrap_or("");
        let label = question
            .get("label")
            .and_then(|l| l.as_str())
            .filter(|l| !l.trim().is_empty())
            .unwrap_or("A question");
        // Headings, pictures and section breaks take no answer;
        // `keep_known_answers` already dropped any sent for one.
        if logic::is_layout_type(qtype) {
            continue;
        }
        if GENERATED_TYPES.contains(&qtype) {
            continue;
        }
        let state = states.get(id).copied().unwrap_or(logic::QuestionState {
            visible: true,
            required: false,
            enabled: true,
        });
        // A hidden, unreachable or disabled question is never required. A
        // value that was sent anyway still has to be a real answer: hiding
        // does not turn off type checks.
        // A payment is required whenever it is shown, whatever the form's
        // required flag says, unless the respondent is still on the way to paying.
        let payment_due = qtype == "payment" && !awaiting_payment;
        // While the respondent is on the way to paying, the payment itself
        // is never what is missing, even when the form marks it required.
        let required =
            enforce_required && state.required && !(qtype == "payment" && awaiting_payment);
        let enforced =
            state.visible && state.enabled && (required || (enforce_required && payment_due));
        let value = answers.get(id);
        let answered = is_answered(question, value);
        if enforced && !answered {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                format!("\"{label}\" still needs an answer."),
            ));
        }
        let Some(value) = value.filter(|value| has_value(value)) else {
            continue;
        };
        // Text is bounded before the shape checks so a multi-megabyte string
        // is refused without comparing it against every option.
        let too_long = value
            .as_str()
            .is_some_and(|text| answer_text_too_long(question, text))
            || value.as_array().is_some_and(|items| {
                items.iter().any(|item| {
                    item.as_str()
                        .is_some_and(|text| answer_text_too_long(question, text))
                })
            });
        if too_long {
            return Err(too_long_answer(question));
        }
        // A payment answer is only a Stripe payment id here. Whether that
        // payment is paid, for this amount and this form, is checked with
        // Stripe in `respond_submit_inner` before anything is saved.
        if qtype == "payment" {
            if state.visible && !awaiting_payment && !value.as_str().is_some_and(is_payment_id) {
                return Err(json_error(
                    StatusCode::BAD_REQUEST,
                    format!("Check \"{label}\". Pay again before sending."),
                ));
            }
            continue;
        }
        let name_ok = |name: &str| upload_name_ok(name) && can_attach.is_none_or(|ok| ok(name));
        // The type's own shape rule decides first, then the date window.
        // `None` means this build has no shape rule for the type, so the match
        // below checks it instead. `problem` is the sentence to show.
        let mut problem: Option<String> = None;
        let ok = match shape::check(question, qtype, value, &today, can_attach) {
            Some(result) => {
                problem = result;
                problem.is_none()
            }
            None => {
                let options = question_options(question);
                let other = allows_other(question);
                match qtype {
                    "multi_choice" => value.as_array().is_some_and(|items| {
                        items.iter().all(|i| i.is_string())
                            && (other
                                || options.is_empty()
                                || items
                                    .iter()
                                    .all(|i| i.as_str().is_some_and(|s| options.contains(&s))))
                    }),
                    "choice" | "dropdown" => {
                        value.is_string()
                            && (other
                                || options.is_empty()
                                || value.as_str().is_some_and(|s| options.contains(&s)))
                    }
                    "yes_no" => matches!(value.as_str(), Some("yes") | Some("no")),
                    "email" => value.as_str().is_some_and(email_ok),
                    "number" => value.as_f64().is_some_and(|n| number_in_range(question, n)),
                    "file" => value.as_str().is_some_and(name_ok),
                    // A type from a newer Luna — store whatever flat value came in.
                    _ => answer_value_ok(value),
                }
            }
        };
        if !ok {
            // An unsent attachment expires after an hour, so a file answer
            // that no longer matches needs the file again, not a new value.
            let message = if FILE_TYPES.contains(&qtype) {
                format!("Attach the file for \"{label}\" again.")
            } else if let Some(sentence) = problem {
                format!("Check \"{label}\". {sentence}")
            } else {
                format!("Check the answer for \"{label}\" and try again.")
            };
            return Err(json_error(StatusCode::BAD_REQUEST, message));
        }
    }
    Ok(())
}

/// A Stripe payment id as Stripe writes it: `pi_` then letters, digits or
/// underscores (`^pi_[A-Za-z0-9_]+$`).
fn is_payment_id(text: &str) -> bool {
    shape::payment_id_ok(text)
}

/// The payment questions the respondent's logic shows (visible and enabled).
fn visible_payments<'a>(
    doc: &'a Map<String, Value>,
    answers: &Map<String, Value>,
) -> Vec<&'a Value> {
    let owned = form_questions(doc);
    let today = local_ymd(crate::db::now_unix());
    let defs = doc
        .get("variables")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let variables = formula::evaluate_variables(defs, answers, &today);
    let states = logic::compute_flow(&owned, answers, &variables, &today);
    owned
        .iter()
        .copied()
        .filter(|q| q.get("type").and_then(Value::as_str) == Some("payment"))
        .filter(|q| {
            q.get("id")
                .and_then(Value::as_str)
                .and_then(|id| states.get(id))
                .is_some_and(|state| state.visible && state.enabled)
        })
        .collect()
}

/// The payment id a new response carries for the one payment its logic shows.
fn submitted_payment_id(doc: &Map<String, Value>, answers: &Map<String, Value>) -> Option<String> {
    let shown = visible_payments(doc, answers);
    let [only] = shown.as_slice() else {
        return None;
    };
    let id = only.get("id").and_then(Value::as_str)?;
    answers
        .get(id)
        .and_then(Value::as_str)
        .filter(|payment| is_payment_id(payment))
        .map(str::to_string)
}

/// Sets every payment answer to the payment a saved response was made with,
/// or removes it when that response has none. A paid answer can't change in
/// edit mode, so whatever the respondent sent for it is replaced here.
fn keep_saved_payment(
    doc: &Map<String, Value>,
    answers: &mut Map<String, Value>,
    saved: Option<&str>,
) {
    for id in question_ids_of_type(doc, "payment") {
        match saved {
            Some(payment) => {
                answers.insert(id, Value::String(payment.to_string()));
            }
            None => {
                answers.remove(&id);
            }
        }
    }
}

/// The one message for every way a payment can fail to check out. The reason
/// is logged, never shown, so Stripe's details stay on the server.
fn could_not_confirm() -> (StatusCode, Json<Value>) {
    // 402, so the page knows the payment is what to start again, not the answers.
    json_error(
        StatusCode::PAYMENT_REQUIRED,
        "Luna could not confirm this payment. If you were charged, try sending again.",
    )
}

/// Checks the payment a new response carries with Stripe, before anything is
/// saved: it must be paid, at this form's price and currency, for this form.
/// `Ok(None)` means the form shows no payment to this respondent. Only Stripe
/// is asked. Luna never creates a charge here.
async fn verify_new_payment(
    state: &AppState,
    form: &FormLoc,
    doc: &Map<String, Value>,
    answers: &Map<String, Value>,
    fallback_payment: Option<&str>,
) -> Result<Option<String>, (StatusCode, Json<Value>)> {
    let shown = visible_payments(doc, answers);
    let (question, payment_id) = match shown.as_slice() {
        [] => match fallback_payment {
            // The owner removed the payment question while the person was
            // paying. The intent still belongs to this form; keep it.
            Some(payment) => (None, payment.to_string()),
            None => return Ok(None),
        },
        [only] => {
            let question = *only;
            let question_id = question.get("id").and_then(Value::as_str).unwrap_or("");
            let payment = answers
                .get(question_id)
                .and_then(Value::as_str)
                .filter(|id| is_payment_id(id))
                .ok_or_else(could_not_confirm)?
                .to_string();
            (Some(question), payment)
        }
        _ => {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "This form has more than one payment. Luna can take one payment per response.",
            ));
        }
    };
    let stored = load_payment_key(state, form)?
        .filter(|s| stripe_key::key_mode(s.key.as_str()) != stripe_key::KeyMode::Invalid)
        .ok_or_else(no_payment_key)?;
    let tag = payment_form_tag(&stored.form_tag);
    let key = stored.key;
    let fetch_id = payment_id.clone();
    let fetched =
        tokio::task::spawn_blocking(move || stripe::fetch_intent(key.as_str(), &fetch_id))
            .await
            .map_err(|_| could_not_confirm())?;
    let intent = fetched.map_err(|err| {
        tracing::warn!(error = ?err, "could not fetch a form payment");
        could_not_confirm()
    })?;
    if let Some(question) = question {
        // The price comes from the answers that are shown, as the intent route
        // works it out. Hidden answers are kept on the response but never
        // priced.
        let mut priced = answers.clone();
        drop_hidden_answers(doc, &mut priced);
        let today = local_ymd(crate::db::now_unix());
        let (amount, currency) = payment_amount(question, doc, &priced, &today)
            .map_err(|message| json_error(StatusCode::BAD_REQUEST, message))?;
        stripe::check_intent(&intent, amount, &currency, &tag).map_err(|why| {
            tracing::warn!(reason = ?why, "a form payment did not match its form");
            could_not_confirm()
        })?;
    } else if intent.status != "succeeded" || intent.form.as_deref() != Some(tag.as_str()) {
        return Err(could_not_confirm());
    }
    Ok(Some(payment_id))
}

/// Check the payment a saved response was made with before an edit writes new
/// answers. The price is recomputed from the edited answers; a change that no
/// longer matches the charge is refused instead of silently underpaying.
async fn verify_saved_payment(
    state: &AppState,
    link: &db::AccessLinkRow,
    form: &FormLoc,
    doc: &Map<String, Value>,
    answers: &Map<String, Value>,
    payment_id: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    if !is_payment_id(payment_id) {
        return Err(could_not_confirm());
    }
    // The durable row is per form path. A copied form carries the same sealed
    // key and tag, but it must not reuse the original's saved payment.
    let recorded = {
        let conn = state.db.lock().map_err(|_| index_busy())?;
        crate::db::get_form_payment(&conn, payment_id).map_err(|_| save_err())?
    };
    let Some(recorded) = recorded else {
        return Err(could_not_confirm());
    };
    if recorded.drive_id != link.drive_id || recorded.path != link.path {
        return Err(could_not_confirm());
    }
    let stored = load_payment_key(state, form)?
        .filter(|s| stripe_key::key_mode(s.key.as_str()) != stripe_key::KeyMode::Invalid)
        .ok_or_else(no_payment_key)?;
    let tag = payment_form_tag(&stored.form_tag);
    let key = stored.key;
    let fetch_id = payment_id.to_string();
    let fetched =
        tokio::task::spawn_blocking(move || stripe::fetch_intent(key.as_str(), &fetch_id))
            .await
            .map_err(|_| could_not_confirm())?;
    let intent = fetched.map_err(|err| {
        tracing::warn!(error = ?err, "could not fetch a saved form payment");
        could_not_confirm()
    })?;
    let shown = visible_payments(doc, answers);
    if let [only] = shown.as_slice() {
        let question = *only;
        let mut priced = answers.clone();
        drop_hidden_answers(doc, &mut priced);
        let today = local_ymd(crate::db::now_unix());
        let (amount, currency) = payment_amount(question, doc, &priced, &today)
            .map_err(|message| json_error(StatusCode::BAD_REQUEST, message))?;
        stripe::check_intent(&intent, amount, &currency, &tag).map_err(|why| {
            if matches!(
                why,
                stripe::PayCheck::AmountChanged | stripe::PayCheck::CurrencyChanged
            ) {
                json_error(
                    StatusCode::BAD_REQUEST,
                    "This change changes the price. Start a new payment.",
                )
            } else {
                tracing::warn!(reason = ?why, "a saved form payment did not match its form");
                could_not_confirm()
            }
        })?;
    } else if intent.status != "succeeded" || intent.form.as_deref() != Some(tag.as_str()) {
        return Err(could_not_confirm());
    }
    Ok(())
}

/// The answer to a paid submit whose payment a response already holds. Only
/// the same answers count as a retry: success is returned with the saved
/// response's id and no new edit secret (the first attempt's was never
/// returned again). Anything else is a different response trying to reuse the
/// payment, and is refused without revealing the saved response.
fn replay_response(
    store: &FormStore,
    doc: &Map<String, Value>,
    existing_id: &str,
    answers: &Map<String, Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let mut luna_filled = question_ids_of_type(doc, "auto_id");
    luna_filled.extend(question_ids_of_type(doc, "uuid"));
    let own = |map: &Map<String, Value>| -> Map<String, Value> {
        map.iter()
            .filter(|(id, _)| !luna_filled.contains(id))
            .map(|(id, value)| (id.clone(), value.clone()))
            .collect()
    };
    let saved = store.get(existing_id).map_err(|_| save_err())?;
    match saved {
        Some(rec) if own(&rec.answers) == own(answers) => Ok(Json(json!({
            "ok": true,
            "id": rec.id,
            "edit_token": Value::Null,
            "revision": store.revision().unwrap_or(0),
            "generated": {},
        }))),
        _ => Err(json_error(
            StatusCode::CONFLICT,
            "This payment already went with a different response. Ask the form's owner for help if you were charged.",
        )),
    }
}

/// The edit secret or response id does not match a saved answer on this form.
/// Shared by the read before the lock and the write under it.
fn edit_mismatch() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::FORBIDDEN,
        "This edit link doesn't match a saved answer on this form.",
    )
}

fn save_err() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Luna couldn't save the answers. Try again.",
    )
}

/// The saved answer a submit amends, if the respondent presented its edit
/// secret. A target id without its matching secret is refused.
fn edit_target(
    store: &FormStore,
    response_id: Option<&str>,
    presented_hash: Option<&str>,
) -> Result<Option<store::StoredResponse>, (StatusCode, Json<Value>)> {
    let wanted = response_id.map(str::trim).filter(|id| !id.is_empty());
    match (presented_hash, wanted) {
        (Some(hash), Some(id)) => match store.get(id).map_err(|_| save_err())? {
            Some(rec) if rec.edit_hash == hash => Ok(Some(rec)),
            _ => Err(edit_mismatch()),
        },
        (Some(hash), None) => match store.find_by_edit_hash(hash).map_err(|_| save_err())? {
            Some(id) => store.get(&id).map_err(|_| save_err()),
            None => Ok(None),
        },
        (None, Some(_)) => Err(edit_mismatch()),
        (None, None) => Ok(None),
    }
}

fn new_response_id() -> String {
    let mut bytes = [0u8; 16];
    argon2::password_hash::rand_core::OsRng.fill_bytes(&mut bytes);
    // 128 bits: a collision must never merge two people's answers.
    let hex = blake3::hash(&bytes).to_hex().to_string();
    format!("r_{}", &hex[..32])
}

fn hash_edit_token(token: &str) -> String {
    blake3::hash(token.as_bytes()).to_hex().to_string()
}

fn new_edit_token() -> String {
    let mut bytes = [0u8; 18];
    argon2::password_hash::rand_core::OsRng.fill_bytes(&mut bytes);
    base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, bytes)
}

#[derive(Deserialize)]
struct RespondSubmit {
    answers: Value,
    /// Per-response secret the respondent holds (cookie + edit link). Only
    /// used to identify an existing answer being amended — new submissions
    /// always get a fresh server-minted secret. The file only ever stores
    /// its blake3 hash.
    edit_token: Option<String>,
    /// Present when the respondent is re-editing a known response.
    response_id: Option<String>,
    /// The frozen form the browser loaded. When present, answers are checked
    /// against this version, not the current file.
    #[serde(default)]
    form_version: Option<String>,
}

#[derive(Deserialize)]
struct RespondLookup {
    edit_token: Option<String>,
}

/// `POST /s/{token}/respond` — insert one answer row into the sibling
/// `.<name>.lunaform.responses.sqlite`. Re-submits with a matching edit
/// secret keep the same response id.
async fn respond_submit(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    headers: HeaderMap,
    Json(body): Json<RespondSubmit>,
) -> Response {
    let resolved = resolve_respond_link(&state, &addr, &token, &headers);
    let (link_id, proof, res) = match resolved {
        Err(e) => (String::new(), None, Err(e)),
        Ok((link, proof)) => {
            let ip = respondent_ip(&addr, &headers);
            let res = respond_submit_inner(&state, &ip, &link, body)
                .await
                .map(IntoResponse::into_response);
            (link.id.clone(), proof, res)
        }
    };
    crate::api::access::finish_public(res, &link_id, proof, &headers)
}

async fn respond_submit_inner(
    state: &AppState,
    ip: &str,
    link: &db::AccessLinkRow,
    body: RespondSubmit,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    if !state.form_respond_limiter.allow(&respond_key("submit", ip)) {
        return Err(too_many_tries());
    }
    // Per form, from every address together: one respondent must not be able
    // to spend the form's whole answer budget and close it for everyone.
    if !state
        .form_submit_limiter
        .allow(&form_key(&link.drive_id, &link.path))
    {
        return Err(form_busy());
    }
    let form = {
        let conn = state.db.lock().map_err(|_| index_busy())?;
        resolve_form(&conn, &link.drive_id, &link.path)?
    };
    let form_path = form.path.clone();
    let current_doc = read_form_document(&form_path)?;
    let version = match body
        .form_version
        .as_deref()
        .filter(|token| !token.trim().is_empty())
    {
        Some(token) => match open_form_version(state, link, token)? {
            Some(version) => Some(version),
            None => return Err(form_version_gone()),
        },
        None => None,
    };
    let doc = match &version {
        Some(version) => load_form_version(&form, version)?,
        None => current_doc.clone(),
    };
    if let Some(version) = &version
        && !version.form_tag.is_empty()
        && current_form_payment_tag(state, &form) != version.form_tag
    {
        return Err(form_payment_changed());
    }
    let allow_edits = form_allows_edits(&doc);
    // When the form disallows changes, anything that smells like an edit —
    // a presented edit secret or a target response id — is refused before
    // it can reach the response file.
    if !allow_edits
        && (body
            .edit_token
            .as_deref()
            .is_some_and(|t| !t.trim().is_empty())
            || body
                .response_id
                .as_deref()
                .is_some_and(|id| !id.trim().is_empty()))
    {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "This form doesn't let you change answers after you send them.",
        ));
    }
    // Keep the payment id even if the owner removed its question: the charge
    // already happened, and the response must still record it.
    let fallback_payment = body.answers.as_object().and_then(|map| {
        map.values().find_map(|value| {
            value
                .as_str()
                .filter(|text| is_payment_id(text))
                .map(str::to_string)
        })
    });
    let mut answers = match body.answers {
        Value::Object(map) => map,
        _ => {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "Those answers didn't come through whole. Try sending them again.",
            ));
        }
    };
    check_answer_limits(&answers)?;
    keep_known_answers(&doc, &mut answers);
    check_answer_limits(&answers)?;

    // A presented secret only ever identifies an existing answer to amend —
    // a new submission always gets a fresh server-minted secret, so a client
    // can't store a weak or reused token. With edits refused the minted
    // secret is throwaway: it keeps the record shape and is never handed back.
    let presented_token = body
        .edit_token
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty());
    let presented_hash = presented_token.map(hash_edit_token);

    let pending = form.files.join(PENDING_DIR);
    if sweep_pending(&pending) {
        crate::drives::ram_cache::note_drive_write(&form.drive_id);
    }
    // Before the lock: which saved answer this submit amends, the answers as
    // the lock will check them, and the Stripe check a new paid response
    // needs. Nothing is charged or saved until that check has passed.
    let pre_edit = match open_store_read(&form.db)? {
        Some(store) => edit_target(
            &store,
            body.response_id.as_deref(),
            presented_hash.as_deref(),
        )?,
        None => None,
    };
    if let Some(rec) = &pre_edit {
        keep_saved_payment(&doc, &mut answers, rec.payment_id.as_deref());
        // Refuse an edit to a closed form before re-checking its payment: the
        // owner stopped collecting, so a saved paid answer stays as it was.
        if let Some(message) = hard_closed_message(&current_doc) {
            return Err(json_error(StatusCode::FORBIDDEN, message));
        }
    }
    // A paid response that is already saved answers a retry before anything
    // else: its attachments moved out of the pending folder the first time,
    // so checking them again would refuse a respondent who only needs a reply.
    if pre_edit.is_none()
        && let Some(payment) = submitted_payment_id(&doc, &answers)
        && let Some(store) = open_store_read(&form.db)?
        && let Some(existing) = store.find_by_payment(&payment).map_err(|_| save_err())?
    {
        return replay_response(&store, &doc, &existing, &answers);
    }
    let pre_previous = pre_edit
        .as_ref()
        .map(|rec| record_attachments(&doc, &response_json(rec)))
        .unwrap_or_default();
    let pre_can_attach =
        |name: &str| pre_previous.contains(name) || regular_file(&pending.join(name));
    // An edit keeps the payment its saved response already holds, and the
    // check below re-verifies that charge against the edited price.
    check_answers(
        &doc,
        &mut answers,
        Some(&pre_can_attach),
        pre_edit.is_some(),
        true,
    )?;
    let verified_payment = if let Some(saved) = &pre_edit {
        match saved.payment_id.as_deref() {
            Some(payment) => {
                verify_saved_payment(state, link, &form, &doc, &answers, payment).await?;
                Some(payment.to_string())
            }
            None => None,
        }
    } else {
        verify_new_payment(state, &form, &doc, &answers, fallback_payment.as_deref()).await?
    };
    // A new Stripe-confirmed response is the one exception to "not
    // collecting": the money has already moved. An edit is not an exception:
    // the owner has stopped collecting, so even a paid saved response stays
    // as it was sent.
    if let Some(message) = hard_closed_message(&current_doc)
        && (pre_edit.is_some() || verified_payment.is_none())
    {
        return Err(json_error(StatusCode::FORBIDDEN, message));
    }
    // Cap check, secret match, attachment claim and write are one step under
    // this form's lock. Other forms never wait on it.
    let (response_id, edit_token, is_new, revision, generated) = {
        let lock = form_write_lock(&form_path);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        if !form_path.is_file() {
            return Err(form_gone());
        }
        let mut store = open_store_or_create(&form.db)?;
        let editing = edit_target(
            &store,
            body.response_id.as_deref(),
            presented_hash.as_deref(),
        )?;
        let editing_id = editing.as_ref().map(|rec| rec.id.clone());
        let is_new = editing_id.is_none();
        // A new response with a shown payment is only saved with the payment
        // Stripe confirmed before the lock.
        if is_new && verified_payment.is_none() && !visible_payments(&doc, &answers).is_empty() {
            return Err(could_not_confirm());
        }
        // A payment Stripe confirmed that a response already holds is a retry
        // (a double send or a reload). It is answered before the cap, so a
        // form that filled with this very response still reports success.
        if is_new
            && let Some(payment) = verified_payment.as_deref()
            && let Some(existing) = store.find_by_payment(payment).map_err(|_| save_err())?
        {
            return replay_response(&store, &doc, &existing, &answers);
        }
        // The cap does not apply to a response whose payment is already
        // confirmed: the respondent has paid, so refusing now would take
        // their money for nothing. The intent route stops new payments once
        // the form is full, so only a payment started earlier gets past it.
        if is_new
            && verified_payment.is_none()
            && let Some(max) = form_max_responses(&current_doc)
        {
            let live = store.live_count().map_err(|_| save_err())?;
            if live >= max {
                return Err(json_error(StatusCode::FORBIDDEN, full_text(&current_doc)));
            }
        }
        let (response_id, edit_hash, edit_token) = match editing_id.clone() {
            // An amendment keeps the secret the respondent already holds.
            Some(id) => (
                id,
                presented_hash.unwrap_or_default(),
                presented_token.unwrap_or_default().to_string(),
            ),
            None => {
                let token = new_edit_token();
                (new_response_id(), hash_edit_token(&token), token)
            }
        };
        // Files the answer may name: this respondent's own pending uploads
        // (their names are secrets only the uploader got back), or — when
        // editing — files already on this answer. Never another answer's
        // file or a question picture.
        let previous_files = editing_id
            .as_deref()
            .and_then(|id| store.get(id).ok().flatten())
            .map(|rec| record_attachments(&doc, &response_json(&rec)))
            .unwrap_or_default();
        if let Some(rec) = &editing {
            keep_saved_payment(&doc, &mut answers, rec.payment_id.as_deref());
        }
        let can_attach =
            |name: &str| previous_files.contains(name) || regular_file(&pending.join(name));
        check_answers(
            &doc,
            &mut answers,
            Some(&can_attach),
            editing.is_some(),
            true,
        )?;
        let new_files = attachments_in(&doc, &answers);
        claims_fit_questions(&doc, &answers, &previous_files, &pending)?;
        check_form_room(&form, answers_payload_len(&answers) as u64)?;
        // Claim the pending uploads before the answer is written, so a
        // stored answer never names a file the sweep could still remove.
        let mut claimed: Vec<&String> = Vec::new();
        // Best effort: put claimed files back so the respondent can retry.
        let release = |claimed: &[&String]| {
            for name in claimed {
                let _ = std::fs::rename(form.files.join(name), pending.join(name));
            }
        };
        for name in new_files.difference(&previous_files) {
            if std::fs::rename(pending.join(name), form.files.join(name)).is_err() {
                release(&claimed);
                return Err(json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Luna couldn't keep that attachment. Attach it again and send.",
                ));
            }
            claimed.push(name);
        }
        let at = crate::db::now_unix();
        // Numbered and ID questions are Luna's to fill: a new response gets
        // the next number and a fresh ID, and an edit keeps what it had.
        let mut generated: Map<String, Value> = Map::new();
        // Set when an earlier attempt already saved this payment.
        let mut replayed: Option<String> = None;
        let number_ids = question_ids_of_type(&doc, "auto_id");
        let uuid_ids = question_ids_of_type(&doc, "uuid");
        let written = if is_new {
            for id in &uuid_ids {
                answers.insert(id.clone(), Value::String(new_uuid()));
            }
            match verified_payment.as_deref() {
                Some(payment) => store
                    .insert_paid(&response_id, &edit_hash, at, &answers, &number_ids, payment)
                    .and_then(|outcome| {
                        match outcome {
                            InsertPaid::Inserted => {
                                generated = store
                                    .get(&response_id)?
                                    .map(|rec| {
                                        generated_values(&rec.answers, &number_ids, &uuid_ids)
                                    })
                                    .unwrap_or_default();
                            }
                            InsertPaid::AlreadySaved(existing) => replayed = Some(existing),
                        }
                        Ok(())
                    }),
                None => store
                    .insert_with_numbers(&response_id, &edit_hash, at, &answers, &number_ids)
                    .map(|stored| {
                        generated = generated_values(&stored, &number_ids, &uuid_ids);
                    }),
            }
        } else {
            let before = editing_id
                .as_deref()
                .and_then(|id| store.get(id).ok().flatten())
                .map(|rec| response_json(&rec))
                .and_then(|rec| rec.get("answers").and_then(|a| a.as_object()).cloned())
                .unwrap_or_default();
            generated = generated_values(&before, &number_ids, &uuid_ids);
            for (id, value) in &generated {
                answers.insert(id.clone(), value.clone());
            }
            store.update(&response_id, at, &answers)
        };
        if let Err(e) = written {
            release(&claimed);
            tracing::warn!(error = %e, path = %form_path.display(), "could not save form answer");
            return Err(save_err());
        }
        if let Some(existing) = replayed {
            if let Some(payment) = verified_payment.as_deref() {
                link_form_payment(state, payment, &existing);
            }
            // The attachments this retry claimed belong to no saved answer,
            // so they go back to waiting and expire with the rest.
            release(&claimed);
            return replay_response(&store, &doc, &existing, &answers);
        }
        crate::drives::ram_cache::note_drive_write(&form.drive_id);
        if let Some(payment) = verified_payment.as_deref() {
            link_form_payment(state, payment, &response_id);
        }
        // An edit that swapped or removed a file drops the old one.
        let dropped: Vec<String> = previous_files.difference(&new_files).cloned().collect();
        remove_attachments(&doc, &form.files, dropped.iter());
        state.touch_io_activity();
        (
            response_id,
            edit_token,
            is_new,
            store.revision().unwrap_or(0),
            generated,
        )
    };
    if is_new {
        // Open builders refresh their Responses tab; nothing is shown.
        let room_key = crate::office::collab::CollabHub::room_key(&link.drive_id, &link.path);
        state
            .collab
            .broadcast(&room_key, crate::office::collab::ServerEvent::FormResponse)
            .await;
    }
    Ok(Json(json!({
        "ok": true,
        "id": response_id,
        // Edit-link material only exists when the form allows changes: the
        // client may have omitted the secret, so hand back the one in use.
        "edit_token": if allow_edits { Value::String(edit_token) } else { Value::Null },
        "revision": revision,
        // The numbers and IDs Luna filled in, by question id, so the thank-you
        // page can show them.
        "generated": Value::Object(generated),
    })))
}

/// A fresh random ID for a `uuid` question: a version 4 UUID in the usual
/// 8-4-4-4-12 hex form, drawn from the OS random source.
fn new_uuid() -> String {
    let mut bytes = [0u8; 16];
    argon2::password_hash::rand_core::OsRng.fill_bytes(&mut bytes);
    // Version 4 (random) and the RFC 4122 variant bits.
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// The values Luna wrote for the numbered and ID questions, read from a
/// stored answer set.
fn generated_values(
    answers: &Map<String, Value>,
    number_ids: &[String],
    uuid_ids: &[String],
) -> Map<String, Value> {
    number_ids
        .iter()
        .chain(uuid_ids)
        .filter_map(|id| answers.get(id).map(|v| (id.clone(), v.clone())))
        .collect()
}

/// `GET /s/{token}/respond?edit_token=…` — a returning respondent re-fetches
/// their own answers (and only theirs) by presenting the edit secret. This
/// is what makes the copyable edit link work on a different device.
async fn respond_lookup(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    Query(query): Query<RespondLookup>,
    headers: HeaderMap,
) -> Response {
    let resolved = resolve_respond_link(&state, &addr, &token, &headers);
    let (link_id, proof, res) = match resolved {
        Err(e) => (String::new(), None, Err(e)),
        Ok((link, proof)) => {
            let ip = respondent_ip(&addr, &headers);
            let res =
                respond_lookup_inner(&state, &ip, &link, query).map(IntoResponse::into_response);
            (link.id.clone(), proof, res)
        }
    };
    crate::api::access::finish_public(res, &link_id, proof, &headers)
}

fn respond_lookup_inner(
    state: &AppState,
    ip: &str,
    link: &db::AccessLinkRow,
    query: RespondLookup,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    if !state.form_respond_limiter.allow(&respond_key("lookup", ip)) {
        return Err(too_many_tries());
    }
    let edit_token = query.edit_token.filter(|t| !t.is_empty()).ok_or_else(|| {
        json_error(
            StatusCode::BAD_REQUEST,
            "That edit link is incomplete. Ask for the full link and try again.",
        )
    })?;
    let form = {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't open this form right now. Try again.",
            )
        })?;
        resolve_form(&conn, &link.drive_id, &link.path)?
    };
    // The lookup only exists to power edit mode — when the form disallows
    // changes there is nothing to come back for.
    let doc = read_form_document(&form.path)?;
    if !form_allows_edits(&doc) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "This form doesn't let you change answers after you send them.",
        ));
    }
    let edit_hash = hash_edit_token(&edit_token);
    let Some(store) = open_store_read(&form.db)? else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find answers for that edit link.",
        ));
    };
    let Some(id) = store
        .find_by_edit_hash(&edit_hash)
        .map_err(|_| answers_io_err())?
    else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find answers for that edit link.",
        ));
    };
    let Some(record) = store.get(&id).map_err(|_| answers_io_err())? else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find answers for that edit link.",
        ));
    };
    let mut answers = record.answers;
    // A payment answer is a Stripe payment id. Guests never get it back.
    for id in question_ids_of_type(&doc, "payment") {
        answers.remove(&id);
    }
    Ok(Json(json!({
        "ok": true,
        "id": id,
        "answers": Value::Object(answers),
    })))
}

/// Uploads wait here until the answer that names them is sent.
const PENDING_DIR: &str = "pending";
/// An upload nobody sent an answer for is removed after this long.
const PENDING_TTL: std::time::Duration = std::time::Duration::from_secs(60 * 60);
/// Unsent uploads on one form, together. Enough for many people answering
/// at once; past it new uploads wait until older ones are sent or expire.
const MAX_PENDING_BYTES: u64 = 256 * 1024 * 1024;

/// A plain file (not a symlink, not a folder) at `path`.
fn regular_file(path: &FsPath) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_file())
}

/// Remove unsent uploads older than [`PENDING_TTL`], and anything in the
/// pending folder that isn't a plain file.
fn sweep_pending(pending: &FsPath) -> bool {
    let Ok(entries) = std::fs::read_dir(pending) else {
        return false;
    };
    let now = std::time::SystemTime::now();
    let mut removed = false;
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() {
            removed |= std::fs::remove_file(&path).is_ok();
            continue;
        }
        let expired = meta
            .modified()
            .ok()
            .and_then(|at| now.duration_since(at).ok())
            .is_some_and(|age| age > PENDING_TTL);
        if expired {
            removed |= std::fs::remove_file(&path).is_ok();
        }
    }
    removed
}

/// Bytes in the plain files directly inside `dir`.
fn dir_file_bytes(dir: &FsPath) -> u64 {
    std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .filter_map(|e| std::fs::symlink_metadata(e.path()).ok())
                .filter(|m| m.file_type().is_file())
                .map(|m| m.len())
                .sum()
        })
        .unwrap_or(0)
}

/// Pictures named on the form's questions — never removed with an answer
/// and never claimable by one.
fn question_images(doc: &Map<String, Value>) -> std::collections::HashSet<String> {
    form_questions(doc)
        .into_iter()
        .filter_map(|q| q.get("image").and_then(|v| v.as_str()))
        .map(str::to_string)
        .collect()
}

/// File names an answer set points at, from the form's file questions.
fn attachments_in(
    doc: &Map<String, Value>,
    answers: &Map<String, Value>,
) -> std::collections::HashSet<String> {
    form_questions(doc)
        .into_iter()
        .filter(|q| {
            q.get("type")
                .and_then(|t| t.as_str())
                .is_some_and(|t| FILE_TYPES.contains(&t))
        })
        .filter_map(|q| q.get("id").and_then(|id| id.as_str()))
        .filter_map(|id| answers.get(id))
        .flat_map(|value| match value {
            // A multiple-file answer names several uploads.
            Value::Array(items) => items.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>(),
            other => other.as_str().into_iter().collect(),
        })
        .filter(|name| upload_name_ok(name))
        .map(str::to_string)
        .collect()
}

/// A newly claimed upload must still suit the question that names it: its
/// kind and size are checked against that question's rules, so a file sent
/// for one question can't be used as another question's answer.
fn claims_fit_questions(
    doc: &Map<String, Value>,
    answers: &Map<String, Value>,
    previous: &std::collections::HashSet<String>,
    pending: &FsPath,
) -> Result<(), (StatusCode, Json<Value>)> {
    for q in form_questions(doc) {
        let Some(kinds) = FileKinds::for_question(q) else {
            continue;
        };
        let Some(value) = q
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| answers.get(id))
        else {
            continue;
        };
        let names: Vec<&str> = match value {
            Value::Array(items) => items.iter().filter_map(Value::as_str).collect(),
            other => other.as_str().into_iter().collect(),
        };
        for name in names {
            if previous.contains(name) || !upload_name_ok(name) {
                continue;
            }
            if kinds.ext_of(name).is_none() {
                return Err(json_error(StatusCode::BAD_REQUEST, kinds.refusal()));
            }
            let size = std::fs::metadata(pending.join(name)).map_or(0, |m| m.len());
            if size > upload_limit(q) as u64 {
                return Err(too_large_for(upload_limit(q)));
            }
        }
    }
    Ok(())
}

/// [`attachments_in`] for a stored record.
fn record_attachments(
    doc: &Map<String, Value>,
    record: &Value,
) -> std::collections::HashSet<String> {
    match record.get("answers") {
        Some(Value::Object(answers)) => attachments_in(doc, answers),
        _ => std::collections::HashSet::new(),
    }
}

/// Delete attachments from the form's files folder. Question pictures stay.
fn remove_attachments<'a>(
    doc: &Map<String, Value>,
    files: &FsPath,
    names: impl Iterator<Item = &'a String>,
) {
    let keep = question_images(doc);
    for name in names {
        if keep.contains(name) || !upload_name_ok(name) {
            continue;
        }
        let path = files.join(name);
        if regular_file(&path) {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn upload_ext(filename: &str) -> Option<&'static str> {
    let ext = filename.rsplit('.').next()?.to_ascii_lowercase();
    match ext.as_str() {
        "jpg" | "jpeg" => Some("jpg"),
        "png" => Some("png"),
        "gif" => Some("gif"),
        "webp" => Some("webp"),
        "pdf" => Some("pdf"),
        _ => None,
    }
}

fn new_upload_name(ext: &str) -> String {
    let mut bytes = [0u8; 8];
    argon2::password_hash::rand_core::OsRng.fill_bytes(&mut bytes);
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{hex}.{ext}")
}

/// `POST /s/{token}/respond-file` — store one photo or PDF beside the form.
/// The answer later names the file Luna minted; the client never picks the path.
async fn respond_upload(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Response {
    let resolved = resolve_respond_link(&state, &addr, &token, &headers);
    let (link_id, proof, res) = match resolved {
        Err(e) => (String::new(), None, Err(e)),
        Ok((link, proof)) => {
            let ip = respondent_ip(&addr, &headers);
            let res = respond_upload_inner(&state, &ip, &link, &mut multipart)
                .await
                .map(IntoResponse::into_response);
            (link.id.clone(), proof, res)
        }
    };
    crate::api::access::finish_public(res, &link_id, proof, &headers)
}

async fn respond_upload_inner(
    state: &AppState,
    ip: &str,
    link: &db::AccessLinkRow,
    multipart: &mut Multipart,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    if !state.form_respond_limiter.allow(&respond_key("upload", ip)) {
        return Err(too_many_tries());
    }
    if !state
        .form_upload_ip_limiter
        .allow(&crate::api::form_limits::form_upload_ip_key(ip))
    {
        return Err(too_many_tries());
    }
    if !state
        .form_upload_limiter
        .allow(&crate::api::form_limits::form_upload_key(
            &link.drive_id,
            &link.path,
        ))
    {
        return Err(form_busy());
    }
    let form = {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't open this form right now. Try again.",
            )
        })?;
        resolve_form(&conn, &link.drive_id, &link.path)?
    };
    let doc = read_form_document(&form.path)?;
    if hard_closed_message(&doc).is_some() {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "This form isn't collecting answers anymore.",
        ));
    }
    // Attachments only exist to answer a file question — a form without one
    // takes no uploads, so the link can't be used as free storage.
    let has_file_question = form_questions(&doc).iter().any(|q| {
        q.get("type")
            .and_then(|t| t.as_str())
            .is_some_and(|t| FILE_TYPES.contains(&t))
    });
    if !has_file_question {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "This form doesn't ask for files.",
        ));
    }
    let (question_id, picked) = read_upload_parts(multipart, MAX_UPLOAD_BYTES).await?;
    let (filename, bytes) =
        picked.ok_or_else(|| json_error(StatusCode::BAD_REQUEST, "Choose a file to attach."))?;
    // Every upload is bound to one question and must suit that question's own
    // rules. Submitting re-checks the same rules (see `claims_fit_questions`).
    let id = question_id.as_deref().ok_or_else(|| {
        json_error(
            StatusCode::BAD_REQUEST,
            "Choose which question this file answers.",
        )
    })?;
    let question = form_questions(&doc)
        .into_iter()
        .find(|q| q.get("id").and_then(Value::as_str) == Some(id))
        .ok_or_else(|| json_error(StatusCode::BAD_REQUEST, "That question isn't on this form."))?;
    let kinds = FileKinds::for_question(question)
        .ok_or_else(|| json_error(StatusCode::BAD_REQUEST, "This question doesn't take files."))?;
    let ext = kinds
        .ext_of(&filename)
        .ok_or_else(|| json_error(StatusCode::BAD_REQUEST, kinds.refusal()))?;
    let (limit, refusal) = (upload_limit(question), kinds.refusal());
    if bytes.len() > limit {
        return Err(too_large_for(limit));
    }
    if bytes.is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "That file was empty. Choose another one and try again.",
        ));
    }
    if !content_matches(ext, &bytes) {
        return Err(json_error(StatusCode::BAD_REQUEST, refusal));
    }
    // The quota check and the write are one step, so two uploads cannot both
    // squeeze into the last few bytes of a form's allowance.
    let lock = form_write_lock(&form.path);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if !form.path.is_file() {
        return Err(form_gone());
    }
    // Unsent: it waits in `pending` until an answer names it, and expires
    // if none does — an upload without an answer can't keep space.
    let pending = form.files.join(PENDING_DIR);
    if sweep_pending(&pending) {
        crate::drives::ram_cache::note_drive_write(&form.drive_id);
    }
    let incoming = bytes.len() as u64;
    if dir_file_bytes(&pending).saturating_add(incoming) > MAX_PENDING_BYTES {
        return Err(json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Too many files are waiting to be sent on this form. Attach it again in an hour.",
        ));
    }
    check_form_room(&form, incoming)?;
    ensure_real_dir(&form.files)?;
    let name = write_new_file(state, &form.drive_id, &pending, ext, &bytes)?;
    Ok(Json(json!({ "ok": true, "name": name })))
}

/// A checked file: its minted extension and its bytes.
type PickedFile = (&'static str, Vec<u8>);

const PICTURE_KIND_MESSAGE: &str = "Choose a photo: JPG, PNG, GIF, or WebP.";

fn picture_ext(filename: &str) -> Option<&'static str> {
    upload_ext(filename).filter(|ext| *ext != "pdf")
}

/// The bytes really are the kind of file the extension says. The name is
/// minted from the extension, so this keeps a renamed page or script from
/// sitting in the uploads folder as a "photo".
fn content_matches(ext: &str, bytes: &[u8]) -> bool {
    match ext {
        "jpg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        "png" => bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
        "gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        "pdf" => bytes.starts_with(b"%PDF-"),
        _ => false,
    }
}

/// The first `file` part of a multipart body, capped at `max` bytes, with
/// the extension `ext_of` allows for its file name.
async fn read_multipart_file(
    multipart: &mut Multipart,
    max: usize,
    ext_of: fn(&str) -> Option<&'static str>,
    wrong_kind_message: &'static str,
) -> Result<PickedFile, (StatusCode, Json<Value>)> {
    let torn = || {
        json_error(
            StatusCode::BAD_REQUEST,
            "That file didn't come through whole. Try choosing it again.",
        )
    };
    let wrong_kind = || json_error(StatusCode::BAD_REQUEST, wrong_kind_message);
    while let Some(mut field) = multipart.next_field().await.map_err(|_| torn())? {
        if field.name() != Some("file") {
            continue;
        }
        let filename = field.file_name().unwrap_or("").to_string();
        let Some(ext) = ext_of(&filename) else {
            return Err(wrong_kind());
        };
        let mut bytes = Vec::new();
        while let Some(chunk) = field.chunk().await.map_err(|_| torn())? {
            if bytes.len().saturating_add(chunk.len()) > max {
                return Err(json_error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    format!(
                        "That file is over {} MB. Choose a smaller one.",
                        max / (1024 * 1024)
                    ),
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.is_empty() {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "That file was empty. Choose another one and try again.",
            ));
        }
        if !content_matches(ext, &bytes) {
            return Err(wrong_kind());
        }
        return Ok((ext, bytes));
    }
    Err(json_error(
        StatusCode::BAD_REQUEST,
        "Choose a file to attach.",
    ))
}

/// The files one question takes, from its type and `config.allowedFiles`.
#[derive(Clone, Copy)]
enum FileKinds {
    Images,
    Pdf,
    Both,
    PngOnly,
}

impl FileKinds {
    /// The rule for an attachment-owning question, or `None` for any other type.
    fn for_question(question: &Value) -> Option<Self> {
        let config = question.get("config");
        match question.get("type").and_then(Value::as_str)? {
            "signature" => Some(Self::PngOnly),
            "file" | "multi_file" => Some(
                match config
                    .and_then(|c| c.get("allowedFiles"))
                    .and_then(Value::as_str)
                {
                    Some("images") => Self::Images,
                    Some("pdf") => Self::Pdf,
                    _ => Self::Both,
                },
            ),
            _ => None,
        }
    }

    /// The extension a file name may carry under this rule.
    fn ext_of(self, filename: &str) -> Option<&'static str> {
        upload_ext(filename).filter(|ext| match self {
            Self::Images => *ext != "pdf",
            Self::Pdf => *ext == "pdf",
            Self::Both => true,
            Self::PngOnly => *ext == "png",
        })
    }

    /// The plain sentence a refused file gets.
    fn refusal(self) -> &'static str {
        match self {
            Self::Images => "This question only takes images.",
            Self::Pdf => "This question only takes PDF files.",
            Self::Both => "This question only takes images or PDF files.",
            Self::PngOnly => "This question only takes PNG images.",
        }
    }
}

/// The largest file a question takes: its `config.maxFileMb` when that is a
/// positive number, never more than the [`MAX_UPLOAD_BYTES`] cap.
fn upload_limit(question: &Value) -> usize {
    question
        .get("config")
        .and_then(|c| c.get("maxFileMb"))
        .and_then(Value::as_f64)
        .filter(|mb| mb.is_finite() && *mb > 0.0)
        .map_or(MAX_UPLOAD_BYTES, |mb| {
            ((mb * 1024.0 * 1024.0) as usize).min(MAX_UPLOAD_BYTES)
        })
}

fn too_large_for(limit: usize) -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::PAYLOAD_TOO_LARGE,
        format!(
            "That file is over {} MB. Choose a smaller one.",
            limit as f64 / (1024.0 * 1024.0)
        ),
    )
}

/// Every part of an upload body: the optional `question_id` text part (in any
/// position) and the first `file` part, each capped at `max` bytes.
async fn read_upload_parts(
    multipart: &mut Multipart,
    max: usize,
) -> Result<(Option<String>, Option<PickedUpload>), (StatusCode, Json<Value>)> {
    let torn = || {
        json_error(
            StatusCode::BAD_REQUEST,
            "That file didn't come through whole. Try choosing it again.",
        )
    };
    let mut question_id = None;
    let mut picked = None;
    while let Some(mut field) = multipart.next_field().await.map_err(|_| torn())? {
        let name = field.name().map(str::to_string);
        let filename = field.file_name().unwrap_or("").to_string();
        if name.as_deref() == Some("question_id") {
            let text = field.text().await.map_err(|_| torn())?;
            question_id = Some(text.trim().to_string()).filter(|id| !id.is_empty());
            continue;
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = field.chunk().await.map_err(|_| torn())? {
            if bytes.len().saturating_add(chunk.len()) > max {
                return Err(too_large_for(max));
            }
            bytes.extend_from_slice(&chunk);
        }
        if name.as_deref() == Some("file") && picked.is_none() {
            picked = Some((filename, bytes));
        }
    }
    Ok((question_id, picked))
}

/// A file as the browser named it, and its bytes.
type PickedUpload = (String, Vec<u8>);

/// Everything on one form — answers database, sent attachments, pictures,
/// and unsent uploads — stays under the form quota, and the drive keeps a
/// reserve.
fn check_form_room(form: &FormLoc, incoming: u64) -> Result<(), (StatusCode, Json<Value>)> {
    // Pending uploads are anonymous and expire; counting them here let one
    // visitor's half-finished attempt close the form for everyone. The pending
    // folder has its own byte cap, and a claimed attachment is counted once it
    // lands in the form's files folder.
    let used = store::live_bytes(&form.db)
        .saturating_add(store::backup_bytes(&form.db))
        .saturating_add(dir_file_bytes(&form.files));
    check_quota(form, used, incoming)
}

/// The editor replaces the whole database, so its own bytes do not count
/// twice against the form's allowance.
fn check_form_replacement(form: &FormLoc, new_db: u64) -> Result<(), (StatusCode, Json<Value>)> {
    // The previous database becomes `.bak` during install, so the save must
    // fit both the new copy and that restore point.
    let used = dir_file_bytes(&form.files)
        .saturating_add(dir_file_bytes(&form.files.join(PENDING_DIR)))
        .saturating_add(store::db_bytes(&form.db))
        .saturating_add(new_db);
    check_quota(form, used, 0)
}

fn check_quota(form: &FormLoc, used: u64, incoming: u64) -> Result<(), (StatusCode, Json<Value>)> {
    let space = crate::drives::summary::disk_space(form.files.parent().unwrap_or(&form.files));
    let (total, free) = space
        .map(|s| (s.total_bytes, s.free_bytes))
        .unwrap_or((0, 0));
    crate::api::form_limits::room_for_upload(
        used,
        incoming,
        crate::api::form_limits::form_quota_bytes(total),
        free,
    )
    .map_err(|e| {
        let status = match e {
            crate::api::form_limits::QuotaError::FileTooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            crate::api::form_limits::QuotaError::FormFull
            | crate::api::form_limits::QuotaError::DriveLow => StatusCode::INSUFFICIENT_STORAGE,
        };
        json_error(status, e.message())
    })
}

/// Refuse a folder that's been replaced by a symlink or a file.
fn ensure_real_dir(dir: &FsPath) -> Result<(), (StatusCode, Json<Value>)> {
    if let Ok(meta) = std::fs::symlink_metadata(dir)
        && !meta.file_type().is_dir()
    {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Luna couldn't save that file to this form.",
        ));
    }
    Ok(())
}

/// Write `bytes` into `dir` under a fresh server-minted name, refusing a
/// symlinked folder and never following or overwriting an existing entry.
fn write_new_file(
    state: &AppState,
    drive_id: &str,
    dir: &FsPath,
    ext: &str,
    bytes: &[u8],
) -> Result<String, (StatusCode, Json<Value>)> {
    let save_err = || {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't save that file. Try again.",
        )
    };
    ensure_real_dir(dir)?;
    std::fs::create_dir_all(dir).map_err(|_| save_err())?;
    ensure_real_dir(dir)?;
    let name = new_upload_name(ext);
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(dir.join(&name))
        .and_then(|mut file| {
            file.write_all(bytes)?;
            file.sync_all()
        })
        .map_err(|_| save_err())?;
    crate::drives::ram_cache::note_drive_write(drive_id);
    state.touch_io_activity();
    Ok(name)
}

#[derive(Deserialize)]
struct FormImageQuery {
    /// The picture's name inside the form's uploads folder.
    name: String,
}

/// `GET /s/{token}/form-image?name=` — a picture on one of the form's
/// questions. Pictures are copied into the form's uploads folder when the
/// editor adds them (`/api/v1/forms/picture`), so a respond link can only
/// ever show files that sit beside the form — never anything else on the
/// drive, whatever path someone types into the form file.
async fn respond_image(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    Query(query): Query<FormImageQuery>,
    headers: HeaderMap,
) -> Response {
    let resolved = resolve_respond_link(&state, &addr, &token, &headers);
    let (link_id, proof, res) = match resolved {
        Err(e) => (String::new(), None, Err(e)),
        Ok((link, proof)) => {
            let res =
                respond_image_inner(&state, &link, &query.name).map(IntoResponse::into_response);
            (link.id.clone(), proof, res)
        }
    };
    crate::api::access::finish_public(res, &link_id, proof, &headers)
}

fn respond_image_inner(
    state: &AppState,
    link: &db::AccessLinkRow,
    name: &str,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let missing = || json_error(StatusCode::NOT_FOUND, "That picture isn't on this form.");
    let name = name.trim();
    if !upload_name_ok(name) || name.ends_with(".pdf") {
        return Err(missing());
    }
    let form = {
        let conn = state.db.lock().map_err(|_| index_busy())?;
        resolve_form(&conn, &link.drive_id, &link.path)?
    };
    let doc = read_form_document(&form.path)?;
    if !question_images(&doc).contains(name) {
        return Err(missing());
    }
    serve_form_file(&form, name).map_err(|_| missing())
}

/// One file from the form's files folder: photos inline, PDFs as a
/// download. Callers decide who may see `name`.
fn serve_form_file(form: &FormLoc, name: &str) -> Result<Response, (StatusCode, Json<Value>)> {
    let missing = || {
        json_error(
            StatusCode::NOT_FOUND,
            "That file isn't on this form anymore.",
        )
    };
    if !upload_name_ok(name) {
        return Err(missing());
    }
    let path = form.files.join(name);
    let meta = std::fs::symlink_metadata(&path).map_err(|_| missing())?;
    if !meta.file_type().is_file() || meta.len() > MAX_IMAGE_BYTES {
        return Err(missing());
    }
    let (content_type, disposition) = match name.rsplit('.').next().unwrap_or("") {
        "jpg" | "jpeg" => ("image/jpeg", "inline"),
        "png" => ("image/png", "inline"),
        "gif" => ("image/gif", "inline"),
        "webp" => ("image/webp", "inline"),
        "pdf" => ("application/pdf", "attachment"),
        _ => return Err(missing()),
    };
    let bytes = std::fs::read(&path).map_err(|_| missing())?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, content_type)
        .header(
            header::CONTENT_DISPOSITION,
            format!("{disposition}; filename=\"{name}\""),
        )
        // Question pictures are minted once and never overwritten, so a
        // respondent opening the form repeatedly should reuse them. The URL
        // still stays private to the link.
        .header(header::CACHE_CONTROL, "private, max-age=3600")
        .header(header::ETAG, format!("\"{:x}-{:x}\"", meta.len(), modified))
        .header(header::REFERRER_POLICY, "no-referrer")
        .header("x-content-type-options", "nosniff")
        .body(axum::body::Body::from(bytes))
        .unwrap())
}

#[derive(Deserialize)]
struct MemberFormFileQuery {
    drive_id: String,
    path: String,
    name: String,
}

#[derive(Deserialize)]
struct GuestFormFileQuery {
    #[serde(default)]
    path: String,
    name: String,
}

/// `GET /api/v1/forms/file?drive_id=&path=&name=` — a question picture for
/// anyone who can open the form; an attachment only for people who can
/// manage its answers (the same access as the responses themselves).
async fn member_form_file(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<MemberFormFileQuery>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let name = q.name.trim();
    let form = {
        let conn = state.db.lock().map_err(|_| index_busy())?;
        if !auth::has_cap(&user, &conn, &q.drive_id, &q.path, crate::access::CAP_VIEW) {
            return Err(json_error(
                StatusCode::FORBIDDEN,
                "You don't have access to this form.",
            ));
        }
        resolve_form(&conn, &q.drive_id, &q.path)?
    };
    let doc = read_form_document(&form.path)?;
    if question_images(&doc).contains(name) {
        return serve_form_file(&form, name);
    }
    // A file answer is part of reading the answers, so Read access is enough.
    // Only a name that really appears in an answer is served this way; any
    // other file in the form folder still needs Write.
    let file_questions: Vec<String> = form_questions(&doc)
        .into_iter()
        .filter(|question| {
            matches!(
                question.get("type").and_then(Value::as_str),
                Some("file" | "multi_file" | "signature")
            )
        })
        .filter_map(|question| question.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .collect();
    if let Ok(Some(store)) = open_store_read(&form.db)
        && store.has_attachment(name, &file_questions).unwrap_or(false)
    {
        return serve_form_file(&form, name);
    }
    let form = member_managed_form(&state, &user, &q.drive_id, &q.path)?;
    serve_form_file(&form, name)
}

/// `GET /s/{token}/form-file?path=&name=` — the guest side: pictures for a
/// link that can view the form, attachments only when it can edit it.
async fn guest_form_file(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    headers: HeaderMap,
    Query(q): Query<GuestFormFileQuery>,
) -> Response {
    crate::api::access::run_public(
        &state,
        &addr,
        &token,
        &headers,
        move |state, link| async move {
            let name = q.name.trim().to_string();
            let rel = crate::api::access::link_file(&state, &link, &q.path)?;
            let form = {
                let conn = state.db.lock().map_err(|_| index_busy())?;
                resolve_form(&conn, &link.drive_id, &rel)?
            };
            let doc = read_form_document(&form.path)?;
            if question_images(&doc).contains(&name) {
                return serve_form_file(&form, &name);
            }
            let (_, form) = guest_managed_form(&state, &link, &q.path)?;
            serve_form_file(&form, &name)
        },
    )
    .await
}

/// A Stripe key is under 200 bytes; the body only needs room for the JSON around it.
const PAYMENT_KEY_BODY_BYTES: usize = 4 * 1024;
/// Longest key `stripe_key` stores (its own limit, checked here for a plain message).
const PAYMENT_KEY_MAX_LEN: usize = 200;
/// The form's sealed Stripe key. It sits in the form's files folder, so it
/// travels with the form on a move, rename or restore, and deleting the form
/// deletes it. It is not an upload name, so clearing answers never removes it.
/// A copy job skips it, so a copy made by hand asks for its own key. The key
/// is sealed by this Luna and never written in the clear.
pub(crate) const PAYMENT_KEY_FILE: &str = stripe_key::KEY_FILE;

#[derive(Deserialize)]
struct PaymentKeyBody {
    #[serde(default)]
    key: String,
}

#[derive(Deserialize)]
struct PaymentKeyQuery {
    #[serde(default)]
    path: String,
}

fn payment_key_unreadable() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Luna couldn't read the Stripe key setup for this form. Try again.",
    )
}

/// The form's saved Stripe key, if there is one this Luna can open.
fn load_payment_key(
    state: &AppState,
    form: &FormLoc,
) -> Result<Option<stripe_key::Stored>, (StatusCode, Json<Value>)> {
    stripe_key::load_key(&state.data_dir, &form.files).map_err(|_| payment_key_unreadable())
}

/// `{ saved, mode }` for the form's key. The key itself never leaves Luna.
fn payment_key_status(
    state: &AppState,
    form: &FormLoc,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let none = || Json(json!({ "saved": false, "mode": null }));
    Ok(
        match load_payment_key(state, form)?.map(|s| stripe_key::key_mode(s.key.as_str())) {
            Some(stripe_key::KeyMode::Test) => Json(json!({ "saved": true, "mode": "test" })),
            Some(stripe_key::KeyMode::Live) => Json(json!({ "saved": true, "mode": "live" })),
            _ => none(),
        },
    )
}

fn save_payment_key(
    state: &AppState,
    form: &FormLoc,
    key: &str,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    if key.is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Paste your Stripe key before saving.",
        ));
    }
    let plausible = key.len() <= PAYMENT_KEY_MAX_LEN
        && key.starts_with("rk_")
        && matches!(
            stripe_key::key_mode(key),
            stripe_key::KeyMode::Test | stripe_key::KeyMode::Live
        );
    if !plausible {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "That does not look like a Stripe key. It should start with rk_live_ or rk_test_.",
        ));
    }
    // The browser key on the payment question must be the same mode as the
    // secret key, or the card widget cannot confirm the intent this Luna makes.
    let doc = read_form_document(&form.path)?;
    if let Some(publishable) = form_questions(&doc)
        .into_iter()
        .find(|question| question.get("type").and_then(Value::as_str) == Some("payment"))
        .and_then(|question| question.pointer("/config/publishableKey"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|key| stripe_key::publishable_key_ok(key))
        && stripe_key::publishable_mode(publishable) != stripe_key::key_mode(key)
    {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "That Stripe key is for a different mode than the publishable key on this form. Use the matching test or live key.",
        ));
    }
    {
        let lock = form_write_lock(&form.path);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        if !form.path.is_file() {
            return Err(form_gone());
        }
        // The store's own errors are fixed sentences and never contain the key.
        stripe_key::save_key(&state.data_dir, &form.files, key).map_err(|e| {
            tracing::warn!("could not save a form's Stripe key: {e}");
            json_error(
                StatusCode::BAD_REQUEST,
                "That Stripe key could not be saved. Copy it again from Stripe and try again.",
            )
        })?;
    }
    crate::drives::ram_cache::note_drive_write(&form.drive_id);
    payment_key_status(state, form)
}

fn delete_payment_key(form: &FormLoc) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let lock = form_write_lock(&form.path);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    stripe_key::delete_key(&form.files).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't remove the Stripe key. Try again.",
        )
    })?;
    crate::drives::ram_cache::note_drive_write(&form.drive_id);
    Ok(Json(json!({ "saved": false, "mode": null })))
}

/// `GET /api/v1/forms/payment-key?drive_id=&path=` — whether a Stripe key is
/// saved and for which mode. Payment setup is an owner matter, so this needs
/// Write access even to look.
async fn member_payment_key(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<MemberResponsesQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let form = member_managed_form(&state, &user, &q.drive_id, &q.path)?;
    payment_key_status(&state, &form)
}

/// `PUT /api/v1/forms/payment-key?drive_id=&path=` with `{ key }`.
async fn member_save_payment_key(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<MemberResponsesQuery>,
    Json(body): Json<PaymentKeyBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let form = member_managed_form(&state, &user, &q.drive_id, &q.path)?;
    save_payment_key(&state, &form, &body.key)
}

/// `DELETE /api/v1/forms/payment-key?drive_id=&path=`.
async fn member_delete_payment_key(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<MemberResponsesQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let form = member_managed_form(&state, &user, &q.drive_id, &q.path)?;
    delete_payment_key(&form)
}

/// `GET /s/{token}/payment-key?path=` — the guest side, for a link with Write.
async fn guest_payment_key(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    headers: HeaderMap,
    Query(q): Query<PaymentKeyQuery>,
) -> Response {
    crate::api::access::run_public(
        &state,
        &addr,
        &token,
        &headers,
        move |state, link| async move {
            let (_, form) = guest_managed_form(&state, &link, &q.path)?;
            payment_key_status(&state, &form).map(IntoResponse::into_response)
        },
    )
    .await
}

/// `PUT /s/{token}/payment-key?path=` with `{ key }`.
async fn guest_save_payment_key(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    headers: HeaderMap,
    Query(q): Query<PaymentKeyQuery>,
    Json(body): Json<PaymentKeyBody>,
) -> Response {
    crate::api::access::run_public(
        &state,
        &addr,
        &token,
        &headers,
        move |state, link| async move {
            let (_, form) = guest_managed_form(&state, &link, &q.path)?;
            save_payment_key(&state, &form, &body.key).map(IntoResponse::into_response)
        },
    )
    .await
}

/// `DELETE /s/{token}/payment-key?path=`.
async fn guest_delete_payment_key(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    headers: HeaderMap,
    Query(q): Query<PaymentKeyQuery>,
) -> Response {
    crate::api::access::run_public(
        &state,
        &addr,
        &token,
        &headers,
        move |state, link| async move {
            let (_, form) = guest_managed_form(&state, &link, &q.path)?;
            delete_payment_key(&form).map(IntoResponse::into_response)
        },
    )
    .await
}

/// What the respondent is shown when the amount cannot be worked out.
const AMOUNT_REFUSED: &str = "Luna could not work out the amount to pay.";

/// The amount to charge, in the currency's smallest unit, and the lowercase
/// currency code. A fixed price is the stored `config.amountMinor`. A formula
/// runs here over the answers the server kept, and its result is read as
/// whole currency units (scaled by the exponent from
/// `shape::currency_exponent`). The client never sends the amount, so nothing it sends can change
/// the price beyond the answers a formula reads.
fn payment_amount(
    question: &Value,
    doc: &Map<String, Value>,
    answers: &Map<String, Value>,
    today: &str,
) -> Result<(i64, String), &'static str> {
    let config = question.get("config");
    let text = |key: &str| {
        config
            .and_then(|c| c.get(key))
            .and_then(Value::as_str)
            .map(str::trim)
    };
    let currency = text("currency")
        .filter(|c| !c.is_empty())
        .map(str::to_ascii_lowercase)
        .ok_or(AMOUNT_REFUSED)?;
    // Only currencies Luna supports have an exponent; the same table the
    // browser mirrors decides how a formula result scales.
    let exponent = shape::currency_exponent(&currency).ok_or(AMOUNT_REFUSED)?;
    let minor = if text("amountMode") == Some("formula") {
        let source = text("amountFormula").unwrap_or("");
        let defs = doc
            .get("variables")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let variables = formula::evaluate_variables(defs, answers, today);
        let Value::Number(n) = formula::evaluate_expression(source, answers, &variables, today)
            .map_err(|_| AMOUNT_REFUSED)?
        else {
            return Err(AMOUNT_REFUSED);
        };
        let major = n.as_f64().filter(|f| f.is_finite()).ok_or(AMOUNT_REFUSED)?;
        let scaled = (major * 10f64.powi(exponent as i32)).round();
        if !(1.0..=shape::MAX_AMOUNT_MINOR as f64).contains(&scaled) {
            return Err(AMOUNT_REFUSED);
        }
        scaled as i64
    } else {
        config
            .and_then(|c| c.get("amountMinor"))
            .and_then(Value::as_i64)
            .ok_or(AMOUNT_REFUSED)?
    };
    if !shape::amount_minor_ok(minor) {
        return Err(AMOUNT_REFUSED);
    }
    Ok((minor, currency))
}

/// The form tag written into a payment's Stripe metadata. It hashes the form's
/// stable key id (the one its Stripe key is stored under), so a rename, a move
/// or a new respond link keeps the tag, and the id never reaches Stripe as is.
/// The submit side recomputes it from the saved key's form tag the same way.
fn payment_form_tag(form_tag: &str) -> String {
    blake3::hash(format!("payment-form\n{form_tag}").as_bytes())
        .to_hex()
        .to_string()
}

/// Record a Stripe intent before the respondent can pay it. The row is the
/// durable part: a closed, filled or even deleted form cannot lose the charge.
fn link_form_payment(state: &AppState, intent_id: &str, response_id: &str) {
    let Ok(conn) = state.db.lock() else {
        return;
    };
    if let Err(error) =
        crate::db::set_form_payment_response(&conn, intent_id, response_id, "succeeded")
    {
        tracing::warn!(error = %error, "could not tie a form payment to its response");
    }
}

fn record_form_payment(
    state: &AppState,
    drive_id: &str,
    path: &str,
    intent: &stripe::Intent,
    tag: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    let now = crate::db::now_unix();
    let payment = crate::db::FormPayment {
        intent_id: intent.id.clone(),
        form_tag: tag.to_string(),
        drive_id: drive_id.to_string(),
        path: path.to_string(),
        amount: intent.amount,
        currency: intent.currency.clone(),
        status: intent.status.clone(),
        response_id: None,
        created_at: now,
        updated_at: now,
    };
    let conn = state.db.lock().map_err(|_| index_busy())?;
    crate::db::save_form_payment(&conn, &payment).map_err(|error| {
        tracing::warn!(error = %error, "could not record a form payment");
        save_err()
    })
}

/// Where Stripe sends a redirect payment method back to. The form page
/// rehydrates the saved intent and finishes the answer.
fn payment_return_url(
    headers: &HeaderMap,
    token: &str,
    secure: bool,
    session: Option<&str>,
) -> Option<String> {
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())?
        .trim();
    if host.is_empty()
        || host.bytes().any(|byte| {
            matches!(
                byte,
                b'/' | b'\\' | b'?' | b'#' | b' ' | b'\t' | b'\r' | b'\n'
            )
        })
    {
        return None;
    }
    let scheme = if secure { "https" } else { "http" };
    let mut url = format!(
        "{scheme}://{host}/s/{}?payment_return=1",
        urlencoding_encode(token)
    );
    if let Some(session) = session.filter(|value| payment_session_ok(value)) {
        url.push_str("&payment_session=");
        url.push_str(&urlencoding_encode(session));
    }
    Some(url)
}

/// A tab's payment-session name: a short opaque token the browser made. It is
/// not a secret, only a storage namespace, so a plain charset is enough.
fn payment_session_ok(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

/// The token is URL-safe already; this keeps a hand-made link from breaking
/// the return URL without pulling in a new dependency.
fn urlencoding_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// True when the request reached Luna over https, or the page was opened on
/// this machine (`localhost`), where a secure page is not needed to try a payment.
fn payment_link_is_secure(headers: &HeaderMap) -> bool {
    if auth::request_is_https(headers) {
        return true;
    }
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let name = match host.strip_prefix('[') {
        Some(rest) => rest.split(']').next().unwrap_or(""),
        None => host.split(':').next().unwrap_or(""),
    };
    matches!(
        name.to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "::1"
    )
}

fn no_payment_key() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::BAD_REQUEST,
        "This form needs a Stripe key before it can take payments.",
    )
}

fn stripe_error(err: stripe::StripeError) -> (StatusCode, Json<Value>) {
    let status = match err {
        stripe::StripeError::BadAmount => StatusCode::BAD_REQUEST,
        _ => StatusCode::BAD_GATEWAY,
    };
    json_error(status, err.message())
}

#[derive(Deserialize)]
struct PaymentIntentBody {
    /// The answers so far. Only a formula price reads them, and the server
    /// keeps only the form's own questions before it does.
    #[serde(default)]
    answers: Value,
    /// A payment this browser already started for this form. When it is still
    /// open at the same price, it is handed back instead of starting a second.
    #[serde(default)]
    intent_id: Option<String>,
    /// The frozen form the browser loaded, so the price is the one it showed.
    #[serde(default)]
    form_version: Option<String>,
    /// A random name for this tab's saved payments. The Stripe return URL
    /// carries it, so a redirect payment finds its intent even if the tab's
    /// session storage did not survive the trip.
    #[serde(default)]
    payment_session: Option<String>,
}

/// `POST /s/{token}/payment-intent` — start a Stripe payment for this respond
/// link. The amount is worked out here from the form. The response carries the
/// client secret the page confirms the card with, and the publishable key.
async fn respond_payment_intent(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    headers: HeaderMap,
    Json(body): Json<PaymentIntentBody>,
) -> Response {
    let resolved = resolve_respond_link(&state, &addr, &token, &headers);
    let (link_id, proof, res) = match resolved {
        Err(e) => (String::new(), None, Err(e)),
        Ok((link, proof)) => {
            let ip = respondent_ip(&addr, &headers);
            let secure = payment_link_is_secure(&headers);
            let return_url =
                payment_return_url(&headers, &token, secure, body.payment_session.as_deref());
            let res = payment_intent_inner(
                &state,
                &ip,
                &link,
                secure,
                body.answers,
                body.intent_id,
                body.form_version,
                return_url,
            )
            .await
            .map(IntoResponse::into_response);
            (link.id.clone(), proof, res)
        }
    };
    crate::api::access::finish_public(res, &link_id, proof, &headers)
}

/// A fresh payment is only started while the form is collecting and has room.
/// An intent the browser already holds is rehydrated before this check.
fn check_new_payment_allowed(
    current_doc: &Map<String, Value>,
    content_doc: &Map<String, Value>,
    form: &FormLoc,
) -> Result<(), (StatusCode, Json<Value>)> {
    if let Some(message) = hard_closed_message(current_doc) {
        return Err(json_error(StatusCode::FORBIDDEN, message));
    }
    // The frozen version decides whether it has a payment question; the live
    // form only decides whether it is still collecting and has room.
    if question_ids_of_type(content_doc, "payment").is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "This form has no payment.",
        ));
    }
    if let Some(max) = form_max_responses(current_doc) {
        let count = open_store_read(&form.db)?
            .map(|store| store.live_count())
            .transpose()
            .map_err(|_| answers_io_err())?
            .unwrap_or(0);
        // Nobody has paid yet, so a full form refuses here. A payment started
        // before the form filled is still saved by the submit (see there).
        if count >= max {
            return Err(json_error(StatusCode::FORBIDDEN, full_text(current_doc)));
        }
    }
    Ok(())
}

/// A paid intent can come back even when the payment question was removed
/// from the form. The central record says it belongs to this form, and Stripe
/// says it was paid; the client needs no Stripe element to finish.
async fn rehydrate_paid_intent(
    state: &AppState,
    link: &db::AccessLinkRow,
    form: &FormLoc,
    intent_id: Option<&str>,
) -> Result<Option<Json<Value>>, (StatusCode, Json<Value>)> {
    let Some(earlier) = intent_id.filter(|id| is_payment_id(id)) else {
        return Ok(None);
    };
    let recorded = {
        let conn = state.db.lock().map_err(|_| index_busy())?;
        crate::db::get_form_payment(&conn, earlier).map_err(|_| save_err())?
    };
    let Some(recorded) = recorded else {
        return Ok(None);
    };
    let stored = match load_payment_key(state, form)? {
        Some(stored)
            if stripe_key::key_mode(stored.key.as_str()) != stripe_key::KeyMode::Invalid =>
        {
            stored
        }
        _ => return Ok(None),
    };
    let tag = payment_form_tag(&stored.form_tag);
    if recorded.form_tag != tag || recorded.drive_id != link.drive_id || recorded.path != link.path
    {
        return Ok(None);
    }
    let key = stored.key;
    let fetch_id = earlier.to_string();
    let fetched =
        tokio::task::spawn_blocking(move || stripe::fetch_intent(key.as_str(), &fetch_id))
            .await
            .map_err(|_| could_not_confirm())?;
    let found = match fetched {
        Ok(found) => found,
        Err(stripe::StripeError::Unexpected | stripe::StripeError::BadPaymentId) => {
            return Ok(None);
        }
        Err(err) => return Err(stripe_error(err)),
    };
    if found.status != "succeeded" {
        return Ok(None);
    }
    record_form_payment(state, &link.drive_id, &link.path, &found, &tag)?;
    Ok(Some(Json(json!({
        "id": found.id,
        "paid": true,
        "client_secret": found.client_secret,
        "amount": found.amount,
        "currency": found.currency,
        "publishable_key": "",
    }))))
}

// The handler's fields come straight from the public request body; grouping
// them into a struct only for clippy would hide which values the caller owns.
#[allow(clippy::too_many_arguments)]
async fn payment_intent_inner(
    state: &AppState,
    ip: &str,
    link: &db::AccessLinkRow,
    secure: bool,
    answers: Value,
    intent_id: Option<String>,
    form_version: Option<String>,
    return_url: Option<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    if !state
        .form_respond_limiter
        .allow(&respond_key("payment", ip))
    {
        return Err(too_many_tries());
    }
    // Every intent is a charge attempt, so it spends the form's shared budget too.
    if !state
        .form_submit_limiter
        .allow(&form_key(&link.drive_id, &link.path))
    {
        return Err(form_busy());
    }
    if !secure {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Payments only work on secure (https) links.",
        ));
    }
    let form = {
        let conn = state.db.lock().map_err(|_| index_busy())?;
        match resolve_form(&conn, &link.drive_id, &link.path) {
            Ok(form) => form,
            Err(err) => {
                // The form was deleted while a payment was open. The charge is
                // already in the central record; say so instead of pretending
                // nothing happened.
                if intent_id.as_deref().is_some_and(is_payment_id)
                    && let Ok(Some(_)) =
                        crate::db::get_form_payment(&conn, intent_id.as_deref().unwrap_or(""))
                {
                    return Err(json_error(
                        StatusCode::GONE,
                        "This form is no longer available. Your payment was recorded; the form owner can find it in Stripe.",
                    ));
                }
                return Err(err);
            }
        }
    };
    let current_doc = read_form_document(&form.path)?;
    let version = match form_version
        .as_deref()
        .filter(|token| !token.trim().is_empty())
    {
        Some(token) => match open_form_version(state, link, token)? {
            Some(version) => Some(version),
            None => return Err(form_version_gone()),
        },
        None => None,
    };
    let doc = match &version {
        Some(version) => load_form_version(&form, version)?,
        None => current_doc.clone(),
    };
    if let Some(version) = &version
        && !version.form_tag.is_empty()
        && current_form_payment_tag(state, &form) != version.form_tag
    {
        return Err(form_payment_changed());
    }
    let has_earlier = intent_id.as_deref().is_some_and(is_payment_id);
    // A payment this browser already started may be rehydrated even after the
    // form closes or fills. Only a fresh payment is refused here.
    if !has_earlier {
        check_new_payment_allowed(&current_doc, &doc, &form)?;
    }
    let mut answers = match answers {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    check_answer_limits(&answers)?;
    keep_known_answers(&doc, &mut answers);
    check_answer_limits(&answers)?;
    // The same checks and hidden-answer removal the submit uses, so the price
    // shown here is the one a submit works out from these answers. Required
    // answers on later pages are not enforced yet: the person is only starting
    // the payment, and a required payment before those pages must not deadlock.
    let pending = form.files.join(PENDING_DIR);
    if sweep_pending(&pending) {
        crate::drives::ram_cache::note_drive_write(&form.drive_id);
    }
    let can_attach = |name: &str| regular_file(&pending.join(name));
    check_answers(&doc, &mut answers, Some(&can_attach), true, false)?;
    claims_fit_questions(&doc, &answers, &std::collections::HashSet::new(), &pending)?;
    check_form_room(&form, answers_payload_len(&answers) as u64)?;
    // Fail before the charge if the answer database cannot be opened for
    // writing. A payment must never buy a response the save will refuse.
    let had_db = form.db.is_file();
    drop(open_store_or_create(&form.db)?);
    if !had_db {
        crate::drives::ram_cache::note_drive_write(&form.drive_id);
    }
    // Only a payment the respondent's logic shows can be charged: the submit
    // asks for no payment for a hidden one.
    let question = match visible_payments(&doc, &answers).as_slice() {
        [] => {
            if let Some(answer) =
                rehydrate_paid_intent(state, link, &form, intent_id.as_deref()).await?
            {
                return Ok(answer);
            }
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "This form takes no payment for these answers.",
            ));
        }
        [only] => *only,
        _ => {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "This form has more than one payment. Luna can take one payment per response.",
            ));
        }
    };
    drop_hidden_answers(&doc, &mut answers);
    let stored = load_payment_key(state, &form)?
        .filter(|s| stripe_key::key_mode(s.key.as_str()) != stripe_key::KeyMode::Invalid)
        .ok_or_else(no_payment_key)?;
    let key = stored.key;
    let publishable = question
        .get("config")
        .and_then(|c| c.get("publishableKey"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|k| stripe_key::publishable_key_ok(k))
        .ok_or_else(no_payment_key)?
        .to_string();
    let today = local_ymd(crate::db::now_unix());
    let (amount, currency) = payment_amount(question, &doc, &answers, &today)
        .map_err(|message| json_error(StatusCode::BAD_REQUEST, message))?;
    let response_currency = currency.clone();
    let tag = payment_form_tag(&stored.form_tag);
    // A payment this browser already started comes back as it is, so a reload
    // or a second try never charges twice. Anything that no longer fits this
    // form and price is left alone and a new payment starts below.
    if let Some(earlier) = intent_id.as_deref().filter(|id| is_payment_id(id)) {
        let fetch_key = key.clone();
        let fetch_id = earlier.to_string();
        let fetched = tokio::task::spawn_blocking(move || {
            stripe::fetch_intent(fetch_key.as_str(), &fetch_id)
        })
        .await
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna could not start the payment. Try again.",
            )
        })?;
        // Only an answer from Stripe that this payment is not usable starts a
        // new one. A timeout or an outage must not hand a respondent who may
        // already have paid a second payment.
        let found = match fetched {
            Ok(found) => Some(found),
            Err(stripe::StripeError::Unexpected | stripe::StripeError::BadPaymentId) => None,
            Err(err) => return Err(stripe_error(err)),
        };
        if let Some(found) = found {
            let fits = found.amount == amount
                && found.currency.eq_ignore_ascii_case(&currency)
                && found.form.as_deref() == Some(tag.as_str());
            if fits {
                let paid = found.status == "succeeded";
                let open = matches!(
                    found.status.as_str(),
                    "requires_payment_method" | "requires_confirmation" | "requires_action"
                );
                if paid || open {
                    record_form_payment(state, &link.drive_id, &link.path, &found, &tag)?;
                    return Ok(Json(json!({
                        "id": found.id,
                        "paid": paid,
                        "client_secret": found.client_secret,
                        "amount": amount,
                        "currency": response_currency,
                        "publishable_key": publishable,
                    })));
                }
            }
        }
    }
    // The earlier intent did not fit (or was not usable). A new one needs the
    // form to still be collecting and have room.
    check_new_payment_allowed(&current_doc, &doc, &form)?;
    let idempotency = new_uuid();
    let create_tag = tag.clone();
    let intent = tokio::task::spawn_blocking(move || {
        stripe::create_intent(
            key.as_str(),
            amount,
            &currency,
            &create_tag,
            &idempotency,
            return_url.as_deref(),
        )
    })
    .await
    .map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna could not start the payment. Try again.",
        )
    })?
    .map_err(stripe_error)?;
    record_form_payment(state, &link.drive_id, &link.path, &intent, &tag)?;
    Ok(Json(json!({
        "id": intent.id,
        "paid": false,
        "client_secret": intent.client_secret,
        "amount": amount,
        "currency": response_currency,
        "publishable_key": publishable,
    })))
}

#[derive(Deserialize)]
struct MemberPictureCopy {
    drive_id: String,
    /// The form the picture goes on.
    path: String,
    /// A picture already on the drive.
    source: String,
}

#[derive(Deserialize)]
struct MemberPictureQuery {
    drive_id: String,
    path: String,
}

#[derive(Deserialize)]
struct GuestPictureCopy {
    #[serde(default)]
    path: String,
    source: String,
}

#[derive(Deserialize)]
struct GuestPictureQuery {
    #[serde(default)]
    path: String,
}

/// Read a picture that is already on the drive, for copying onto a form.
fn read_source_picture(source: &FsPath) -> Result<PickedFile, (StatusCode, Json<Value>)> {
    let not_picture = || json_error(StatusCode::BAD_REQUEST, PICTURE_KIND_MESSAGE);
    let name = crate::files::leaf_of(source).unwrap_or_default();
    let name = name.as_str();
    let ext = picture_ext(name).ok_or_else(not_picture)?;
    let meta = std::fs::symlink_metadata(source).map_err(|_| not_picture())?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(not_picture());
    }
    if meta.len() > MAX_IMAGE_BYTES {
        return Err(json_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "That picture is over 20 MB. Choose a smaller one.",
        ));
    }
    let bytes = std::fs::read(source).map_err(|_| not_picture())?;
    if !content_matches(ext, &bytes) {
        return Err(not_picture());
    }
    Ok((ext, bytes))
}

fn store_picture(
    state: &AppState,
    form: &FormLoc,
    ext: &str,
    bytes: &[u8],
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let lock = form_write_lock(&form.path);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if !form.path.is_file() {
        return Err(form_gone());
    }
    check_form_room(form, bytes.len() as u64)?;
    let name = write_new_file(state, &form.drive_id, &form.files, ext, bytes)?;
    Ok(Json(json!({ "ok": true, "name": name })))
}

/// `POST /api/v1/forms/picture` — copy a picture from the drive onto a
/// form. The editor must be able to see the picture: copying is what keeps
/// a respond link from showing files its form's editors can't open.
async fn member_copy_picture(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Json(body): Json<MemberPictureCopy>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let form = member_managed_form(&state, &user, &body.drive_id, &body.path)?;
    let source = {
        let conn = state.db.lock().map_err(|_| index_busy())?;
        if !auth::has_cap(
            &user,
            &conn,
            &body.drive_id,
            &body.source,
            crate::access::CAP_VIEW,
        ) {
            return Err(json_error(
                StatusCode::FORBIDDEN,
                "You can't open that picture, so it can't go on the form.",
            ));
        }
        crate::files::resolve_any(&conn, &body.drive_id, &body.source)
            .map_err(|_| json_error(StatusCode::NOT_FOUND, "Luna can't find that picture."))?
            .0
    };
    let (ext, bytes) = read_source_picture(&source)?;
    store_picture(&state, &form, ext, &bytes)
}

/// `POST /api/v1/forms/picture-upload?drive_id=&path=` — a picture from
/// this device, straight onto the form.
async fn member_upload_picture(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<MemberPictureQuery>,
    mut multipart: Multipart,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let form = member_managed_form(&state, &user, &q.drive_id, &q.path)?;
    let (ext, bytes) = read_multipart_file(
        &mut multipart,
        MAX_IMAGE_BYTES as usize,
        picture_ext,
        PICTURE_KIND_MESSAGE,
    )
    .await?;
    store_picture(&state, &form, ext, &bytes)
}

/// `POST /s/{token}/form-picture` — the guest side of copying a picture.
async fn guest_copy_picture(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    headers: HeaderMap,
    Json(body): Json<GuestPictureCopy>,
) -> Response {
    crate::api::access::run_public(&state, &addr, &token, &headers, move |state, link| {
        async move {
            let (_, form) = guest_managed_form(&state, &link, &body.path)?;
            // link_file only resolves paths the link can view.
            let source_rel = crate::api::access::link_file(&state, &link, &body.source)?;
            let source = {
                let conn = state.db.lock().map_err(|_| index_busy())?;
                crate::files::resolve_any(&conn, &link.drive_id, &source_rel)
                    .map_err(|_| {
                        json_error(StatusCode::NOT_FOUND, "Luna can't find that picture.")
                    })?
                    .0
            };
            let (ext, bytes) = read_source_picture(&source)?;
            store_picture(&state, &form, ext, &bytes).map(IntoResponse::into_response)
        }
    })
    .await
}

/// `POST /s/{token}/form-picture-upload?path=` — the guest side of uploading.
async fn guest_upload_picture(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Path(token): Path<String>,
    headers: HeaderMap,
    Query(q): Query<GuestPictureQuery>,
    mut multipart: Multipart,
) -> Response {
    crate::api::access::run_public(
        &state,
        &addr,
        &token,
        &headers,
        move |state, link| async move {
            let (_, form) = guest_managed_form(&state, &link, &q.path)?;
            let (ext, bytes) = read_multipart_file(
                &mut multipart,
                MAX_IMAGE_BYTES as usize,
                picture_ext,
                PICTURE_KIND_MESSAGE,
            )
            .await?;
            store_picture(&state, &form, ext, &bytes).map(IntoResponse::into_response)
        },
    )
    .await
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod http_tests;

#[cfg(test)]
mod payment_return_tests {
    use super::{payment_return_url, payment_session_ok};
    use axum::http::{HeaderMap, HeaderValue, header};

    fn headers(host: &'static str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static(host));
        headers
    }

    #[test]
    fn a_return_url_names_the_form_and_the_tab() {
        let url = payment_return_url(&headers("luna.example:8443"), "abc", true, Some("tab-1"));
        assert_eq!(
            url.as_deref(),
            Some("https://luna.example:8443/s/abc?payment_return=1&payment_session=tab-1")
        );
    }

    #[test]
    fn a_bad_host_or_session_is_left_out() {
        assert_eq!(
            payment_return_url(&headers("evil.example/x"), "abc", true, None),
            None
        );
        let url = payment_return_url(&headers("luna.example"), "abc", false, Some("bad session"));
        assert_eq!(
            url.as_deref(),
            Some("http://luna.example/s/abc?payment_return=1")
        );
    }

    #[test]
    fn session_names_are_short_and_plain() {
        assert!(payment_session_ok("0f8c-4a2e_9b1d.7"));
        assert!(!payment_session_ok(""));
        assert!(!payment_session_ok("has space"));
        assert!(!payment_session_ok(&"a".repeat(129)));
    }
}

#[cfg(test)]
mod payment_amount_tests {
    use super::payment_amount;
    use serde_json::{Map, Value, json};

    const TODAY: &str = "2026-11-30";

    fn form(variables: Value) -> Map<String, Value> {
        json!({ "variables": variables })
            .as_object()
            .unwrap()
            .clone()
    }

    fn answers(value: Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }

    fn fixed(currency: &str, minor: i64) -> Value {
        json!({
            "id": "p",
            "type": "payment",
            "config": {
                "amountMode": "fixed",
                "amountMinor": minor,
                "currency": currency,
                "publishableKey": "pk_test_example",
            },
        })
    }

    fn formula(currency: &str, source: &str) -> Value {
        json!({
            "id": "p",
            "type": "payment",
            "config": {
                "amountMode": "formula",
                "amountFormula": source,
                "currency": currency,
                "publishableKey": "pk_test_example",
            },
        })
    }

    #[test]
    fn a_fixed_price_is_taken_as_stored() {
        let none = form(json!([]));
        assert_eq!(
            payment_amount(&fixed("usd", 1250), &none, &answers(json!({})), TODAY),
            Ok((1250, "usd".to_string()))
        );
        assert_eq!(
            payment_amount(&fixed("JPY", 500), &none, &answers(json!({})), TODAY),
            Ok((500, "jpy".to_string()))
        );
    }

    #[test]
    fn a_client_sent_amount_cannot_change_a_fixed_price() {
        let none = form(json!([]));
        let sent = answers(json!({ "amount": 1, "amountMinor": 1, "q_1": 999 }));
        assert_eq!(
            payment_amount(&fixed("usd", 1250), &none, &sent, TODAY),
            Ok((1250, "usd".to_string()))
        );
    }

    #[test]
    fn a_fixed_price_out_of_range_is_refused() {
        let none = form(json!([]));
        let empty = answers(json!({}));
        for minor in [0, -5, 100_000_000] {
            assert_eq!(
                payment_amount(&fixed("usd", minor), &none, &empty, TODAY),
                Err("Luna could not work out the amount to pay.")
            );
        }
    }

    #[test]
    fn a_missing_currency_is_refused() {
        let question = json!({
            "id": "p",
            "type": "payment",
            "config": { "amountMode": "fixed", "amountMinor": 1250 },
        });
        assert_eq!(
            payment_amount(&question, &form(json!([])), &answers(json!({})), TODAY),
            Err("Luna could not work out the amount to pay.")
        );
    }

    #[test]
    fn a_formula_is_worked_out_from_the_answers_in_cents() {
        let none = form(json!([]));
        let sent = answers(json!({ "q_1": 3 }));
        assert_eq!(
            payment_amount(&formula("usd", "{q_1} * 5"), &none, &sent, TODAY),
            Ok((1500, "usd".to_string()))
        );
    }

    #[test]
    fn a_zero_decimal_currency_uses_the_formula_result_as_is() {
        let none = form(json!([]));
        let sent = answers(json!({ "q_1": 3 }));
        assert_eq!(
            payment_amount(&formula("jpy", "{q_1} * 5"), &none, &sent, TODAY),
            Ok((15, "jpy".to_string()))
        );
        assert_eq!(
            payment_amount(&formula("JPY", "{q_1} * 5"), &none, &sent, TODAY),
            Ok((15, "jpy".to_string()))
        );
    }

    #[test]
    fn a_formula_can_read_a_variable() {
        let with_fee = form(json!([{ "id": "v_fee", "expression": "2" }]));
        let sent = answers(json!({ "q_1": 3 }));
        assert_eq!(
            payment_amount(
                &formula("usd", "{q_1} * 5 + {v_fee}"),
                &with_fee,
                &sent,
                TODAY
            ),
            Ok((1700, "usd".to_string()))
        );
    }

    #[test]
    fn a_formula_result_is_rounded_to_the_nearest_minor_unit() {
        let none = form(json!([]));
        let sent = answers(json!({ "q_1": 1 }));
        assert_eq!(
            payment_amount(&formula("usd", "{q_1} / 3"), &none, &sent, TODAY),
            Ok((33, "usd".to_string()))
        );
    }

    #[test]
    fn a_formula_that_cannot_be_paid_is_refused() {
        let none = form(json!([]));
        let sent = answers(json!({ "q_1": 3 }));
        let refused = Err("Luna could not work out the amount to pay.");
        // A parse error, a zero or negative result, a missing answer (read as nothing),
        // and a result above the largest payment.
        for source in [
            "{q_1} *",
            "{q_1} * 0",
            "{q_1} * -5",
            "{q_2} * 5",
            "{q_1} * 100000000",
        ] {
            assert_eq!(
                payment_amount(&formula("usd", source), &none, &sent, TODAY),
                refused,
                "formula {source}"
            );
        }
    }
}

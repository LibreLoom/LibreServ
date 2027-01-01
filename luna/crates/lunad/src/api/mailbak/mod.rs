//! HTTP routes for `.lunamailbak` files.
//!
//! Every route names the drive and the file's path, like `/api/v1/forms/*`.
//! Reads need `CAP_VIEW`; every write needs `CAP_EDIT`, which is also what
//! opens the file for writing. [`open_file`] resolves the path and checks
//! access once, so each handler is a thin translation between the JSON
//! contract and the store.

pub mod deletes;
pub mod mail;
pub mod settings;
pub mod setup;
pub mod views;

use std::path::{Path, PathBuf};

use axum::http::StatusCode;
use axum::{Json, Router};
use serde_json::Value;

use crate::AppState;
use crate::access::{CAP_EDIT, Caps};
use crate::api::response::json_error;
use crate::auth::CurrentUser;
use crate::mailbak::errors::MailbakError;
use crate::mailbak::store::Store;

/// The route answer shape the contract's `{ error, code }` uses.
pub type ApiError = (StatusCode, Json<Value>);

/// Run a handler's work on the blocking pool.
///
/// Luna runs two async workers. A backup query, a decompression or a file read
/// that waits on the drive (or on a sync's write lock) would stall every other
/// request when it ran on a worker; the blocking pool is where every other
/// disk-heavy route in Luna runs.
pub async fn off_thread<T, F>(work: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, ApiError> + Send + 'static,
{
    tokio::task::spawn_blocking(work).await.map_err(|err| {
        tracing::error!(error = %err, "an email backup task did not finish");
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna is busy. Try again in a moment.",
        )
    })?
}

pub fn router() -> Router<AppState> {
    Router::new()
        .merge(setup::router())
        .merge(mail::router())
        .merge(views::router())
        .merge(settings::router())
        .merge(deletes::router())
}

/// One opened backup, with its store on the drive and what the caller may do.
pub struct OpenedFile {
    /// The file on the drive, already resolved through the path jail.
    pub abs_path: PathBuf,
    pub drive_id: String,
    /// The file's path as the API spells it, for credentials and the registry.
    pub path: String,
    /// The real path on the drive, for the scheduler and its run keys.
    pub rel: String,
    pub store: Store,
    /// The person may change settings, stage deletes and sync.
    pub can_edit: bool,
    /// SQLite's change count when the store opened, so a successful write
    /// can wake the drive flusher when this file closes.
    initial_changes: u64,
}

impl Drop for OpenedFile {
    fn drop(&mut self) {
        if self.store.wrote_since(self.initial_changes) {
            crate::drives::ram_cache::note_drive_write(&self.drive_id);
        }
    }
}

impl OpenedFile {
    /// The id the credential and the drive registry are keyed by — stored in
    /// the file's `meta` table, so a copied file keeps it and a credential
    /// does not follow the copy.
    pub fn file_id(&self) -> Result<String, MailbakError> {
        self.store.meta("file_id")?.ok_or_else(|| {
            MailbakError::Internal("this email backup has no file id in its meta table".into())
        })
    }
}

/// Turn a backup failure into the contract's `{ error, code }` answer.
pub fn mailbak_error(err: MailbakError) -> (StatusCode, Json<Value>) {
    crate::api::response::json_error_code(err.status(), err.code(), err.message())
}

/// Resolve the backup at `path`, check `cap` on it, and open its store.
///
/// `cap` is [`CAP_VIEW`](crate::access::CAP_VIEW) for a read or
/// [`CAP_EDIT`](crate::access::CAP_EDIT) for a write. A write opens the file
/// for writing; a read opens a separate read-only connection, so a long list
/// never blocks a sync's short transaction.
pub fn open_file(
    state: &AppState,
    user: &CurrentUser,
    drive_id: &str,
    path: &str,
    cap: Caps,
) -> Result<OpenedFile, (StatusCode, Json<Value>)> {
    if !has_mailbak_extension(path) {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "This file is not an email backup.",
        ));
    }
    let (abs_path, rel, can_edit) = {
        let conn = state.db.lock().map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna is busy. Try again in a moment.",
            )
        })?;
        if !crate::auth::has_cap(user, &conn, drive_id, path, cap) {
            return Err(json_error(
                StatusCode::FORBIDDEN,
                if cap & CAP_EDIT == CAP_EDIT {
                    "You need Write access to change this backup."
                } else {
                    "You need Read access to open this backup."
                },
            ));
        }
        let (abs_path, _) = crate::files::file_path(&conn, drive_id, path)
            .map_err(crate::api::files::map_files_err)?;
        let rel = crate::files::real_rel_path(&conn, drive_id, path)
            .map_err(crate::api::files::map_files_err)?;
        let can_edit = crate::auth::has_cap(user, &conn, drive_id, path, CAP_EDIT);
        (abs_path, rel, can_edit)
    };
    // The drive's database lock is released before the backup is opened: the
    // store has its own connection and may wait on a sync's transaction.
    // A zero-byte file is a brand-new backup: opening it for writing builds
    // its tables, so a person with Write access may open it even on a Read
    // route. `/status` is such a route, and it must answer "setup" for the
    // wizard to have a first screen; refusing here left a new backup with
    // nothing but "Finish setting up this backup first." A person with only
    // Read access cannot build the tables, so they still get that answer
    // instead of a shared file change under a Read cap.
    let empty = std::fs::metadata(&abs_path).is_ok_and(|meta| meta.len() == 0);
    let writable = opens_writable(cap, can_edit, empty);
    if empty && !writable {
        return Err(mailbak_error(MailbakError::NotSetUp));
    }
    let store = if writable {
        Store::open(&abs_path)
    } else {
        Store::open_readonly(&abs_path)
    }
    .map_err(mailbak_error)?;
    let initial_changes = store.total_changes();
    Ok(OpenedFile {
        abs_path,
        drive_id: drive_id.to_string(),
        path: path.to_string(),
        rel,
        store,
        can_edit,
        initial_changes,
    })
}

/// Whether opening the backup may build its tables: a write route always
/// may, and a Read route may only for a person with Write access opening a
/// brand-new (zero-byte) file. Every other read stays on a read-only
/// connection, so a long list never writes under a Read cap.
fn opens_writable(cap: Caps, can_edit: bool, empty: bool) -> bool {
    cap & CAP_EDIT == CAP_EDIT || (empty && can_edit)
}

/// The email backup's one extension. The kind is whatever the last segment
/// ends with, so `Family Mail.LunaMailBak` is accepted too.
fn has_mailbak_extension(path: &str) -> bool {
    Path::new(path)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("lunamailbak"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::CAP_VIEW;

    #[test]
    fn only_a_write_route_or_a_new_file_for_its_editor_opens_writable() {
        // A write route builds the tables whoever asks (the cap check above
        // has already refused anyone without Write access).
        assert!(opens_writable(CAP_EDIT, true, true));
        assert!(opens_writable(CAP_EDIT, true, false));
        // The editor opening a brand-new file through a Read route (status)
        // builds them too, or the wizard never gets a first screen.
        assert!(opens_writable(CAP_VIEW, true, true));
        // A Read-only person never writes, new file or not, and an editor
        // reading a finished backup keeps the read-only connection.
        assert!(!opens_writable(CAP_VIEW, false, true));
        assert!(!opens_writable(CAP_VIEW, false, false));
        assert!(!opens_writable(CAP_VIEW, true, false));
    }
}

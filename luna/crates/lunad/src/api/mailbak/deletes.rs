// Owned by task C6.
//! Staged deletes and "Free up space" for a `.lunamailbak` file.
//!
//! Deleting from a backup is two steps on purpose. Staging writes only ids
//! into `pending_deletes`, so the message row, its blob and its attachments
//! stay in the file while the frame shows the message struck through, and
//! Undo is one table delete. The frame's Save calls `/deletes/commit`, which
//! writes the tombstones that stop sync from fetching the message again and
//! then removes the rows (see [`crate::mailbak::commit`]). "Free up space"
//! runs the same vacuum without deleting anything.
//!
//! A commit or a vacuum while a sync is writing would wait on the sync's
//! write lock, so both answer the contract's `busy` while this file is
//! syncing. Staging and unstaging are small writes and stay allowed.
//!
//! The routes in [`router`] are merged into the feature's router by
//! `api::mailbak::router`; see `NEEDS.md`.

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::access::{CAP_EDIT, CAP_VIEW};
use crate::api::mailbak::{ApiError, mailbak_error, off_thread, open_file};
use crate::api::response::json_error;
use crate::auth::CurrentUser;
use crate::mailbak::commit;
use crate::mailbak::errors::MailbakError;
use crate::mailbak::scheduler;
use crate::mailbak::store::{DeleteSelector, Store};

/// The routes this module owns. The lead merges it into `mailbak::router()`.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/mailbak/deletes", get(list).post(stage))
        .route("/api/v1/mailbak/deletes/remove", post(unstage))
        .route("/api/v1/mailbak/deletes/commit", post(commit_deletes))
        .route("/api/v1/mailbak/compact", post(compact))
}

/// `drive_id` and `path` name the file, like every route in this feature.
#[derive(Debug, Deserialize)]
struct FileQuery {
    drive_id: String,
    path: String,
}

/// The three ways a call names the messages it stages or unstages, exactly as
/// the contract lists them.
#[derive(Debug, Default, Deserialize)]
struct DeleteBody {
    #[serde(default)]
    message_ids: Option<Vec<i64>>,
    #[serde(default)]
    sender: Option<String>,
    #[serde(default)]
    left: Option<bool>,
    /// Narrow a `left` delete to the folder and year the person is viewing.
    #[serde(default)]
    folder: Option<String>,
    #[serde(default)]
    year: Option<i64>,
}

impl DeleteBody {
    /// The selector this body names. `message_ids` wins over `sender`, and
    /// `sender` over `left`, matching the order the contract writes them in.
    fn selector(&self) -> Option<DeleteSelector> {
        if let Some(ids) = &self.message_ids {
            return Some(DeleteSelector::MessageIds(ids.clone()));
        }
        if let Some(sender) = self
            .sender
            .as_deref()
            .map(str::trim)
            .filter(|sender| !sender.is_empty())
        {
            return Some(DeleteSelector::Sender(sender.to_string()));
        }
        if self.left == Some(true) {
            return Some(DeleteSelector::Left {
                folder: self.folder.clone().unwrap_or_default(),
                year: self.year.unwrap_or(0),
            });
        }
        None
    }
}

/// A body that names nothing is a client bug, not a request to stage the whole
/// mailbox.
fn selector_of(body: &DeleteBody) -> Result<DeleteSelector, ApiError> {
    body.selector().ok_or_else(|| {
        json_error(
            StatusCode::BAD_REQUEST,
            "Choose the messages this change is about.",
        )
    })
}

// ── staged set ─────────────────────────────────────────────────────────────

/// `GET /deletes` — what Save would remove right now.
async fn list(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || {
        let opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_VIEW)?;
        let pending = opened.store.pending_deletes().map_err(mailbak_error)?;
        Ok(Json(json!(pending)))
    })
    .await
}

/// `POST /deletes` — stage a group of messages for the next Save.
async fn stage(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
    Json(body): Json<DeleteBody>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || {
        let mut opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_EDIT)?;
        require_started(&opened.store)?;
        let selector = selector_of(&body)?;
        let result = opened
            .store
            .stage_deletes(&selector)
            .map_err(mailbak_error)?;
        Ok(Json(json!(result)))
    })
    .await
}

/// `POST /deletes/remove` — take a group back out of the staged set.
async fn unstage(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
    Json(body): Json<DeleteBody>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || {
        let mut opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_EDIT)?;
        require_started(&opened.store)?;
        let selector = selector_of(&body)?;
        let result = opened
            .store
            .unstage_deletes(&selector)
            .map_err(mailbak_error)?;
        Ok(Json(json!(result)))
    })
    .await
}

// ── saving and freeing space ───────────────────────────────────────────────

/// `POST /deletes/commit` — the frame's Save: stub out and remove every staged
/// message, then compact when the free pages are worth it.
async fn commit_deletes(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || {
        let mut opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_EDIT)?;
        require_started(&opened.store)?;
        require_idle(&opened)?;
        let result = commit::commit_pending(&mut opened.store).map_err(mailbak_error)?;
        Ok(Json(json!(result)))
    })
    .await
}

/// `POST /compact` — "Free up space": return freed pages without deleting
/// anything.
async fn compact(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || {
        let mut opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_EDIT)?;
        require_started(&opened.store)?;
        require_idle(&opened)?;
        let freed = commit::compact(&mut opened.store).map_err(mailbak_error)?;
        Ok(Json(json!({ "freed_bytes": freed })))
    })
    .await
}

// ── gates ──────────────────────────────────────────────────────────────────

/// Staging, saving and freeing space all need a finished setup.
fn require_started(store: &Store) -> Result<(), ApiError> {
    if store.state().map_err(mailbak_error)? == "setup" {
        return Err(mailbak_error(MailbakError::NotSetUp));
    }
    Ok(())
}

/// A sync already holds this backup: the contract's `busy` is truer than
/// making Save wait behind a long write, and a vacuum must never run beside a
/// sync that is still writing.
fn require_idle(opened: &crate::api::mailbak::OpenedFile) -> Result<(), ApiError> {
    if scheduler::running(&opened.drive_id, &opened.rel) {
        return Err(mailbak_error(MailbakError::Busy));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    use crate::mailbak::schema;

    fn test_store() -> Store {
        let conn = Connection::open_in_memory().unwrap();
        schema::create(&conn).unwrap();
        Store::from_connection(conn)
    }

    fn parse(text: &str) -> DeleteBody {
        serde_json::from_str(text).unwrap()
    }

    #[test]
    fn the_three_selectors_are_read_in_contract_order() {
        assert!(matches!(
            parse(r#"{"message_ids":[3,1,2]}"#).selector(),
            Some(DeleteSelector::MessageIds(ids)) if ids == vec![3, 1, 2]
        ));
        assert!(matches!(
            parse(r#"{"sender":"news@dailybrief.example"}"#).selector(),
            Some(DeleteSelector::Sender(sender)) if sender == "news@dailybrief.example"
        ));
        assert!(matches!(
            parse(r#"{"left":true}"#).selector(),
            Some(DeleteSelector::Left { folder, year }) if folder.is_empty() && year == 0
        ));
        assert!(matches!(
            parse(r#"{"left":true,"folder":"Inbox","year":2025}"#).selector(),
            Some(DeleteSelector::Left { folder, year }) if folder == "Inbox" && year == 2025
        ));
        // A caller that sends two shapes at once gets the first one.
        assert!(matches!(
            parse(r#"{"message_ids":[7],"sender":"a@x","left":true}"#).selector(),
            Some(DeleteSelector::MessageIds(ids)) if ids == vec![7]
        ));
    }

    #[test]
    fn an_empty_or_false_selector_is_refused() {
        assert!(selector_of(&parse("{}")).is_err());
        assert!(selector_of(&parse(r#"{"left":false}"#)).is_err());
        assert!(selector_of(&parse(r#"{"sender":"  "}"#)).is_err());
    }

    #[test]
    fn staging_needs_a_finished_setup() {
        let mut store = test_store();
        let error = require_started(&store).unwrap_err();
        assert_eq!(error.0, StatusCode::CONFLICT);
        store
            .set_setting("address", "maria@chenfamily.example")
            .unwrap();
        assert!(require_started(&store).is_ok());
    }

    #[test]
    fn an_unregistered_file_is_never_busy() {
        // No scheduler plan in this process knows the file, so Save and Free
        // up space must not wait.
        let opened = crate::api::mailbak::OpenedFile {
            abs_path: std::path::PathBuf::from("/tmp/test.lunamailbak"),
            drive_id: "d1".to_string(),
            path: "test.lunamailbak".to_string(),
            rel: "test.lunamailbak".to_string(),
            store: test_store(),
            can_edit: true,
            initial_changes: 0,
        };
        assert!(require_idle(&opened).is_ok());
    }
}

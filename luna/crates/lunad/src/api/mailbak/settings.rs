// Owned by task C6.
//! File-level routes for a `.lunamailbak`: status, settings, folders, a check
//! now, and stopping.
//!
//! These routes answer for the backup as a whole rather than for one message.
//! [`status`] is what the editor frame opens with, [`folders`] fills the folder
//! picker, and [`put_settings`] is the settings card's one write. [`sync`] and
//! [`stop`] are the two ways checking starts and ends: a check asked for by
//! hand takes its turn in the same one-at-a-time lane as the schedule, and
//! stopping forgets the saved password while keeping every message already in
//! the file.
//!
//! The scheduler, not the file, knows what is running and when the next check
//! is due, so [`status`] asks it per file. Everything else is read from the
//! file's own `meta` table, which stays the source of truth after a copy or a
//! restart.
//!
//! The routes in [`router`] are merged into the feature's router by
//! `api::mailbak::router`; see `NEEDS.md`.

use std::path::PathBuf;

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::access::{CAP_EDIT, CAP_VIEW};
use crate::api::mailbak::{mailbak_error, off_thread, open_file};
use crate::api::response::json_error;
use crate::auth::CurrentUser;
use crate::mailbak::errors::MailbakError;
use crate::mailbak::provider;
use crate::mailbak::registry;
use crate::mailbak::scheduler;
use crate::mailbak::store::{Folder, Settings, Store};
use crate::secrets;

/// The route answer shape the contract's `{ error, code }` uses.
type ApiError = (StatusCode, Json<Value>);

/// The routes this module owns. The lead merges it into `mailbak::router()`.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/mailbak/status", get(status))
        .route(
            "/api/v1/mailbak/settings",
            get(get_settings).put(put_settings),
        )
        .route("/api/v1/mailbak/folders", get(folders))
        .route("/api/v1/mailbak/sync", post(sync))
        .route("/api/v1/mailbak/stop", post(stop))
}

/// `drive_id` and `path` name the file, like every route in this feature.
#[derive(Debug, Deserialize)]
struct FileQuery {
    drive_id: String,
    path: String,
}

// ── status ─────────────────────────────────────────────────────────────────

/// `GET /status` — the state, the numbers and what is happening right now.
async fn status(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || {
        let opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_VIEW)?;
        // A file just made by the create kind has no `file_id` yet: the
        // wizard's first status call still has to answer, and `setup` is the
        // right state.
        let state_name = opened.store.state().map_err(mailbak_error)?;
        let settings = opened.store.settings().map_err(mailbak_error)?;
        let last_sync_at = opened.store.last_sync_at().map_err(mailbak_error)?;
        let running = scheduler::running(&opened.drive_id, &opened.rel);
        let next_run_at = next_run_for(
            state_name,
            &opened.drive_id,
            &opened.rel,
            &settings.schedule,
            last_sync_at,
            crate::db::now_unix(),
        );
        let body = status_json(&opened.store, opened.can_edit, running, next_run_at)
            .map_err(mailbak_error)?;
        Ok(Json(body))
    })
    .await
}

/// The `GET /status` body, read from one open store.
///
/// `running` and `next_run_at` come from the scheduler, which knows what this
/// process is doing; everything else is in the file.
fn status_json(
    store: &Store,
    can_edit: bool,
    running: bool,
    next_run_at: Option<i64>,
) -> Result<Value, MailbakError> {
    let provider_id = store.meta("provider")?.unwrap_or_default();
    let provider_name = provider::by_id(&provider_id)
        .map_or_else(|| provider_id.clone(), |found| found.name.to_string());
    let mut body = json!({
        "state": store.state()?,
        "address": store.address()?,
        "provider": &provider_id,
        "provider_name": provider_name,
        "signin": store.meta("signin")?.unwrap_or_default(),
        "last_sync_at": store.last_sync_at()?,
        "running": running,
        "next_run_at": next_run_at,
        "counts": store.counts()?,
        "problem": store.problem()?,
        "pending_deletes": store.pending_deletes()?.count,
        "can_edit": can_edit,
    });
    // Settings shows the generic provider's Server row from these, and a
    // person with Read access may see their own saved details. Absent until
    // the wizard has saved them, so a fresh file simply omits the keys.
    if let Some(host) = non_empty(store.meta("host")?) {
        body["host"] = json!(host);
    }
    if let Some(port) = store
        .meta("port")?
        .and_then(|port| port.trim().parse::<u16>().ok())
    {
        body["port"] = json!(port);
    }
    if let Some(username) = non_empty(store.meta("username")?) {
        body["username"] = json!(username);
    }
    if let Some(security) = non_empty(store.meta("security")?) {
        body["security"] = json!(security);
    }
    if let Some(fingerprint) = non_empty(store.meta("cert_fingerprint")?) {
        body["cert_fingerprint"] = json!(fingerprint);
    }
    Ok(body)
}

/// When `/status` should say the next check is due, or `None` when the file
/// will not run on its own: not set up, paused, waiting to sign in, or on
/// `manual`. The scheduler's plan wins once it has seen the file; before the
/// first tick the file's own schedule answers.
fn next_run_for(
    state: &str,
    drive_id: &str,
    rel_path: &str,
    schedule: &str,
    last_sync_at: Option<i64>,
    now: i64,
) -> Option<i64> {
    if state != "ready" {
        return None;
    }
    scheduler::next_run(drive_id, rel_path)
        .or_else(|| scheduler::next_run_after(last_sync_at, schedule, now))
}

/// The value of a `meta` key that holds text, or `None` for a missing or blank
/// one.
fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

// ── settings ───────────────────────────────────────────────────────────────

/// `GET /settings` — the settings card's values.
async fn get_settings(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || {
        let opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_VIEW)?;
        let settings = opened.store.settings().map_err(mailbak_error)?;
        Ok(Json(json!(settings)))
    })
    .await
}

/// The settings card's write. Every field is optional so a caller may send
/// only the control it changed; the file keeps the rest.
#[derive(Debug, Default, Deserialize)]
struct SettingsBody {
    #[serde(default)]
    folders: Option<Vec<String>>,
    #[serde(default)]
    schedule: Option<String>,
    #[serde(default)]
    paused: Option<bool>,
    #[serde(default)]
    index_search: Option<bool>,
    #[serde(default)]
    index_ocr: Option<bool>,
    #[serde(default)]
    index_photos: Option<bool>,
}

impl SettingsBody {
    /// Layer the named fields over the file's current settings.
    fn merge(self, current: Settings) -> Result<Settings, ApiError> {
        let mut settings = current;
        if let Some(folders) = self.folders {
            settings.folders = folders;
        }
        if let Some(schedule) = self.schedule {
            let schedule = schedule.trim().to_string();
            if !registry::SCHEDULES.contains(&schedule.as_str()) {
                return Err(bad_request("Pick a backup schedule."));
            }
            settings.schedule = schedule;
        }
        if let Some(paused) = self.paused {
            settings.paused = paused;
        }
        if let Some(index_search) = self.index_search {
            settings.index_search = index_search;
        }
        if let Some(index_ocr) = self.index_ocr {
            settings.index_ocr = index_ocr;
        }
        if let Some(index_photos) = self.index_photos {
            settings.index_photos = index_photos;
        }
        Ok(settings)
    }
}

/// `PUT /settings` — save the card's values and mirror the schedule into the
/// drive's registry, which the scheduler reads so it does not open every file
/// every minute.
async fn put_settings(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
    Json(body): Json<SettingsBody>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || {
        let mut opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_EDIT)?;
        let current = opened.store.settings().map_err(mailbak_error)?;
        let settings = body.merge(current)?;
        opened
            .store
            .save_settings(&settings)
            .map_err(mailbak_error)?;
        if opened
            .store
            .meta("file_id")
            .map_err(mailbak_error)?
            .is_some()
        {
            mirror_registry(
                &state,
                &file.drive_id,
                &file.path,
                &settings.schedule,
                settings.paused,
            );
        }
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

/// Keep the drive's registry row in step with the file's schedule and pause.
///
/// Best effort: the file is already saved, and the scheduler re-reads the
/// file's own settings every tick, so a drive that cannot be written is
/// logged and left for the next open.
fn mirror_registry(state: &AppState, drive_id: &str, rel_path: &str, schedule: &str, paused: bool) {
    let root = {
        let Ok(conn) = state.db.lock() else {
            tracing::warn!(
                "could not mirror an email backup's settings: the drive database is busy"
            );
            return;
        };
        match crate::db::get_drive(&conn, drive_id) {
            Ok(Some(drive))
                if !drive.mount_point.is_empty()
                    && drive.state != "missing"
                    && drive.state != "ejected" =>
            {
                Some(PathBuf::from(drive.mount_point))
            }
            _ => None,
        }
    };
    let Some(root) = root else {
        return;
    };
    let conn = match crate::drives::drive_db::open(&root) {
        Ok(conn) => conn,
        Err(error) => {
            tracing::warn!(error = %error, "could not open a drive to save an email backup's settings");
            return;
        }
    };
    let mut wrote = false;
    match registry::set_schedule(&conn, rel_path, schedule) {
        Ok(()) => wrote = true,
        Err(error) => tracing::warn!(error = %error, "could not store an email backup's schedule"),
    }
    match registry::set_paused(&conn, rel_path, paused) {
        Ok(()) => wrote = true,
        Err(error) => tracing::warn!(error = %error, "could not store an email backup's pause"),
    }
    if wrote {
        crate::drives::ram_cache::note_drive_write(drive_id);
    }
}

// ── folders ────────────────────────────────────────────────────────────────

/// `GET /folders` — every folder on the account as last seen, selected or not.
///
/// The contract gives this route no page, and the folder picker needs all of
/// them, so it answers whole (see `NEEDS.md`).
async fn folders(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || {
        let opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_VIEW)?;
        let folders = opened.store.folders().map_err(mailbak_error)?;
        Ok(Json(folders_json(&folders)))
    })
    .await
}

/// The picker's row shape. `count` is the server's last count; `unread` counts
/// what this file actually holds.
fn folders_json(folders: &[Folder]) -> Value {
    Value::Array(
        folders
            .iter()
            .map(|folder| {
                json!({
                    "name": &folder.name,
                    "role": &folder.role,
                    "selected": folder.selected,
                    "count": folder.count,
                    "unread": folder.unread,
                })
            })
            .collect(),
    )
}

// ── sync and stop ──────────────────────────────────────────────────────────

/// `POST /sync` — check the account now, without waiting for the schedule.
///
/// The scheduler owns the one-sync-at-a-time lane, so this shares it with the
/// periodic tick: `Busy` comes back as the contract's 409 `busy`.
async fn sync(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    off_thread(move || {
        let opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_EDIT)?;
        match opened.store.state().map_err(mailbak_error)? {
            "setup" => return Err(mailbak_error(MailbakError::NotSetUp)),
            "reconnect" => return Err(mailbak_error(MailbakError::NeedsReconnect)),
            _ => {}
        }
        // Only a finished setup has an id, and the credential is keyed by the
        // drive, path and id.
        let file_id = opened.file_id().map_err(mailbak_error)?;
        let key = secrets::MailCredentialKey::new(
            opened.drive_id.as_str(),
            opened.path.as_str(),
            file_id.as_str(),
        );
        // A missing credential is a sign-in problem, not a sync that fails
        // later. Microsoft's token lives here too, so this catches a moved
        // file as well.
        let credential = secrets::load_mail_credential(&state.data_dir, &key).map_err(|error| {
            mailbak_error(MailbakError::Internal(format!(
                "could not read the saved sign-in: {error}"
            )))
        })?;
        if credential.is_none() {
            return Err(mailbak_error(MailbakError::NeedsReconnect));
        }
        // The check runs on its own connection and may wait for this one.
        let rel = opened.rel.clone();
        drop(opened);
        scheduler::sync_now(&state, &file.drive_id, &rel, &file_id, &user.id)
            .map_err(mailbak_error)?;
        Ok((StatusCode::ACCEPTED, Json(json!({}))))
    })
    .await
}

/// `POST /stop` — forget the saved password and stop checking.
///
/// The file keeps every message it has. The pause is what makes the shell show
/// the mail instead of the sign-in screen; turning the pause off without a new
/// credential brings the backup back to `reconnect` on its next attempt.
async fn stop(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(file): Query<FileQuery>,
) -> Result<Json<Value>, ApiError> {
    off_thread(move || {
        let mut opened = open_file(&state, &user, &file.drive_id, &file.path, CAP_EDIT)?;
        if opened.store.state().map_err(mailbak_error)? == "setup" {
            return Err(mailbak_error(MailbakError::NotSetUp));
        }
        let file_id = opened.file_id().map_err(mailbak_error)?;
        // Stop must stop a run that is already fetching, not just the next one.
        state.job_manager.cancel_mailbak_sync(&file_id);
        let settings = opened.store.settings().map_err(mailbak_error)?;
        let key = secrets::MailCredentialKey::new(
            opened.drive_id.as_str(),
            opened.path.as_str(),
            file_id.as_str(),
        );
        // A password that cannot be removed must not look removed: the person
        // would think the account was disconnected while it still was not.
        secrets::remove_mail_credential(&state.data_dir, &key).map_err(|error| {
            mailbak_error(MailbakError::Internal(format!(
                "could not remove the saved sign-in: {error}"
            )))
        })?;
        opened
            .store
            .set_setting("paused", "1")
            .map_err(mailbak_error)?;
        opened.store.clear_problem().map_err(mailbak_error)?;
        mirror_registry(
            &state,
            &file.drive_id,
            &opened.rel,
            &settings.schedule,
            true,
        );
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

// ── small helpers ──────────────────────────────────────────────────────────

fn bad_request(message: &str) -> ApiError {
    json_error(StatusCode::BAD_REQUEST, message)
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

    fn ready_store() -> Store {
        let mut store = test_store();
        store.set_setting("file_id", "c6-status-file").unwrap();
        store
            .set_setting("address", "maria@chenfamily.example")
            .unwrap();
        store.set_setting("provider", "fastmail").unwrap();
        store.set_setting("signin", "app_password").unwrap();
        store.set_setting("host", "imap.fastmail.com").unwrap();
        store.set_setting("port", "993").unwrap();
        store.set_setting("security", "tls").unwrap();
        store
            .set_setting("username", "maria@chenfamily.example")
            .unwrap();
        store.set_setting("last_sync_at", "1764400000").unwrap();
        store
    }

    #[test]
    fn status_has_the_contract_fields() {
        let store = ready_store();
        let status = status_json(&store, true, false, Some(1_764_403_600)).unwrap();
        assert_eq!(status["state"], "ready");
        assert_eq!(status["address"], "maria@chenfamily.example");
        assert_eq!(status["provider"], "fastmail");
        assert_eq!(status["provider_name"], "Fastmail");
        assert_eq!(status["signin"], "app_password");
        assert_eq!(status["last_sync_at"], 1_764_400_000);
        assert_eq!(status["running"], false);
        assert_eq!(status["next_run_at"], 1_764_403_600);
        assert_eq!(status["counts"]["messages"], 0);
        assert!(status["problem"].is_null());
        assert_eq!(status["pending_deletes"], 0);
        assert_eq!(status["can_edit"], true);
        assert_eq!(status["host"], "imap.fastmail.com");
        assert_eq!(status["port"], 993);
        assert_eq!(status["username"], "maria@chenfamily.example");
        assert_eq!(status["security"], "tls");
    }

    #[test]
    fn a_new_file_has_no_server_fields_and_no_next_run() {
        let store = test_store();
        let status = status_json(&store, false, false, None).unwrap();
        assert_eq!(status["state"], "setup");
        assert_eq!(status["provider_name"], "");
        assert!(status["last_sync_at"].is_null());
        assert!(status["next_run_at"].is_null());
        assert_eq!(status["can_edit"], false);
        assert!(status.get("host").is_none());
        assert!(status.get("port").is_none());
        assert!(status.get("username").is_none());
        assert!(status.get("security").is_none());
    }

    #[test]
    fn an_unknown_provider_keeps_its_id_as_the_name() {
        let mut store = test_store();
        store.set_setting("address", "maria@example").unwrap();
        store.set_setting("provider", "somewhere").unwrap();
        let status = status_json(&store, true, false, None).unwrap();
        assert_eq!(status["provider"], "somewhere");
        assert_eq!(status["provider_name"], "somewhere");
    }

    #[test]
    fn next_run_waits_for_a_ready_backup() {
        let now = 2_000;
        assert_eq!(
            next_run_for("ready", "d1", "c6-no-plan", "1h", Some(1_000), now),
            Some(4_600)
        );
        // Never synced: due now.
        assert_eq!(
            next_run_for("ready", "d1", "c6-no-plan", "1h", None, now),
            Some(now)
        );
        assert_eq!(
            next_run_for("paused", "d1", "c6-no-plan", "1h", Some(1_000), now),
            None
        );
        assert_eq!(
            next_run_for("reconnect", "d1", "c6-no-plan", "1h", Some(1_000), now),
            None
        );
        assert_eq!(
            next_run_for("setup", "d1", "c6-no-plan", "1h", None, now),
            None
        );
        assert_eq!(
            next_run_for("ready", "d1", "c6-no-plan", "manual", Some(1_000), now),
            None
        );
    }

    #[test]
    fn settings_body_only_changes_what_it_names() {
        let current = Settings {
            folders: vec!["Inbox".to_string()],
            schedule: "6h".to_string(),
            paused: false,
            index_search: true,
            index_ocr: true,
            index_photos: true,
        };
        let body = SettingsBody {
            paused: Some(true),
            ..SettingsBody::default()
        };
        let merged = body.merge(current).unwrap();
        assert_eq!(merged.folders, vec!["Inbox".to_string()]);
        assert_eq!(merged.schedule, "6h");
        assert!(merged.paused);
        assert!(merged.index_search);
        assert!(merged.index_ocr);
        assert!(merged.index_photos);
    }

    #[test]
    fn an_unknown_schedule_is_refused() {
        let body = SettingsBody {
            schedule: Some("weekly".to_string()),
            ..SettingsBody::default()
        };
        let error = body
            .merge(Settings::default())
            .expect_err("a bad schedule is refused");
        assert_eq!(error.0, StatusCode::BAD_REQUEST);
    }

    #[test]
    fn folder_rows_carry_the_picker_fields() {
        let folder = Folder {
            id: 1,
            name: "Inbox".to_string(),
            role: "inbox".to_string(),
            uidvalidity: 7,
            last_uid: 3,
            selected: true,
            count: 12_408,
            held: 9_000,
            unread: 12,
        };
        let rows = folders_json(&[folder]);
        assert_eq!(rows[0]["name"], "Inbox");
        assert_eq!(rows[0]["role"], "inbox");
        assert_eq!(rows[0]["selected"], true);
        assert_eq!(rows[0]["count"], 12_408);
        assert_eq!(rows[0]["unread"], 12);
    }
}

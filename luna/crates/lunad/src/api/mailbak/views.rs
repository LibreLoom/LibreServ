// Owned by task C5.
//! The view routes of a `.lunamailbak` file: People, Attachments,
//! Subscriptions, Calendar, Storage and Left your folders.
//!
//! These are thin translations of the contract into the store's queries. The
//! store owns the SQL and the grouping; this module reads the query
//! parameters, opens the file with the caller's Read or Write right, and
//! answers with the store's rows unchanged. `/people/merge` is the one write:
//! it joins addresses into one person and never touches a message.
//!
//! Nothing here is paged by this module. The three routes the contract gives
//! `offset` and `limit` (Attachments, Left, and the conversation list in
//! [`super::mail`]) pass them to the store, which applies its default of 50
//! and its ceiling of 200; People, Subscriptions, Calendar and Storage answer
//! whole because their contract shapes carry no page.

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::access::{CAP_EDIT, CAP_VIEW};
use crate::api::response::json_error;
use crate::auth::CurrentUser;
use crate::mailbak::errors::MailbakError;
use crate::mailbak::store::{
    AttachmentPage, AttachmentQuery, EventRow, LeftPage, LeftQuery, PersonDetail, PersonSummary,
    StoragePage, Store, Subscription,
};

use super::{mailbak_error, off_thread, open_file};

/// The routes this module owns. The lead merges it into `mailbak::router()`.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/mailbak/people", get(people))
        .route("/api/v1/mailbak/people/detail", get(person))
        .route("/api/v1/mailbak/people/merge", post(merge_people))
        .route("/api/v1/mailbak/attachments", get(attachments))
        .route("/api/v1/mailbak/subscriptions", get(subscriptions))
        .route("/api/v1/mailbak/events", get(events))
        .route("/api/v1/mailbak/storage", get(storage))
        .route("/api/v1/mailbak/left", get(left))
}

#[derive(Debug, Deserialize)]
struct FileParams {
    drive_id: String,
    path: String,
}

#[derive(Debug, Deserialize)]
struct PeopleParams {
    drive_id: String,
    path: String,
    #[serde(default)]
    q: Option<String>,
    /// `count` (default), `recent` or `name`.
    #[serde(default)]
    sort: Option<String>,
}

#[derive(Debug, Deserialize)]
struct PersonParams {
    drive_id: String,
    path: String,
    #[serde(default)]
    key: Option<String>,
}

#[derive(Debug, Deserialize)]
struct MergeBody {
    #[serde(default)]
    keys: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct AttachmentsParams {
    drive_id: String,
    path: String,
    /// `all` (default), `pdf`, `image`, `document` or `other`.
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    year: Option<i64>,
    /// `newest` (default), `oldest` or `size`.
    #[serde(default)]
    sort: Option<String>,
    #[serde(default)]
    offset: Option<i64>,
    #[serde(default)]
    limit: Option<i64>,
}

impl AttachmentsParams {
    fn to_query(&self) -> AttachmentQuery {
        AttachmentQuery {
            kind: non_empty(self.kind.as_deref()).unwrap_or("all").to_string(),
            from: non_empty(self.from.as_deref()).unwrap_or("").to_string(),
            year: self.year.unwrap_or(0),
            sort: non_empty(self.sort.as_deref())
                .unwrap_or("newest")
                .to_string(),
            offset: self.offset.unwrap_or(0).max(0),
            // Zero asks the store for its own default (60) and its 200 cap.
            limit: self.limit.unwrap_or(0),
        }
    }
}

#[derive(Debug, Deserialize)]
struct SubscriptionsParams {
    drive_id: String,
    path: String,
    /// `space` (default), `count` or `recent`.
    #[serde(default)]
    sort: Option<String>,
}

#[derive(Debug, Deserialize)]
struct EventsParams {
    drive_id: String,
    path: String,
    #[serde(default)]
    from: Option<i64>,
    #[serde(default)]
    to: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct StorageParams {
    drive_id: String,
    path: String,
    /// `sender` (default), `year`, `folder` or `largest`.
    #[serde(default)]
    by: Option<String>,
}

#[derive(Debug, Deserialize)]
struct LeftParams {
    drive_id: String,
    path: String,
    #[serde(default)]
    folder: Option<String>,
    #[serde(default)]
    year: Option<i64>,
    #[serde(default)]
    offset: Option<i64>,
    #[serde(default)]
    limit: Option<i64>,
}

impl LeftParams {
    fn to_query(&self) -> LeftQuery {
        LeftQuery {
            folder: self.folder.clone().unwrap_or_default().trim().to_string(),
            year: self.year.unwrap_or(0),
            offset: self.offset.unwrap_or(0).max(0),
            // Zero asks the store for its own default (50) and its 200 cap.
            limit: self.limit.unwrap_or(0),
        }
    }
}

// ── People ─────────────────────────────────────────────────────────────────

/// `GET /people` — every address's mail, combined where people merged them.
async fn people(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(params): Query<PeopleParams>,
) -> Result<Json<Vec<PersonSummary>>, (StatusCode, Json<Value>)> {
    off_thread(move || {
        let file = open_file(&state, &user, &params.drive_id, &params.path, CAP_VIEW)?;
        ready(&file.store)?;
        let q = params.q.as_deref().unwrap_or("");
        let sort = non_empty(params.sort.as_deref()).unwrap_or("count");
        let rows = file.store.people(q, sort).map_err(mailbak_error)?;
        Ok(Json(rows))
    })
    .await
}

/// `GET /people/detail` — one person with their years and usual contacts.
async fn person(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(params): Query<PersonParams>,
) -> Result<Json<PersonDetail>, (StatusCode, Json<Value>)> {
    off_thread(move || {
        let key = params
            .key
            .as_deref()
            .map(str::trim)
            .filter(|key| !key.is_empty())
            .ok_or_else(|| {
                json_error(
                    StatusCode::BAD_REQUEST,
                    "Luna didn't get which person to open. Reload the page and try again.",
                )
            })?;
        let file = open_file(&state, &user, &params.drive_id, &params.path, CAP_VIEW)?;
        ready(&file.store)?;
        let person = file
            .store
            .person(key)
            .map_err(mailbak_error)?
            .ok_or_else(|| {
                json_error(
                    StatusCode::NOT_FOUND,
                    "That person is not in this backup. Reload the page and try again.",
                )
            })?;
        Ok(Json(person))
    })
    .await
}

/// `POST /people/merge` — join addresses into the first key's person.
async fn merge_people(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(params): Query<FileParams>,
    Json(body): Json<MergeBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    off_thread(move || {
        let keys: Vec<String> = body
            .keys
            .into_iter()
            .map(|key| key.trim().to_string())
            .filter(|key| !key.is_empty())
            .collect();
        if keys.len() < 2 {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "Pick at least two people to merge.",
            ));
        }
        let mut file = open_file(&state, &user, &params.drive_id, &params.path, CAP_EDIT)?;
        ready(&file.store)?;
        file.store.merge_people(&keys).map_err(mailbak_error)?;
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

// ── Attachments ────────────────────────────────────────────────────────────

/// `GET /attachments` — real attachments, newest first unless sorted.
async fn attachments(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(params): Query<AttachmentsParams>,
) -> Result<Json<AttachmentPage>, (StatusCode, Json<Value>)> {
    off_thread(move || {
        let file = open_file(&state, &user, &params.drive_id, &params.path, CAP_VIEW)?;
        ready(&file.store)?;
        let page = file
            .store
            .attachments(&params.to_query())
            .map_err(mailbak_error)?;
        Ok(Json(page))
    })
    .await
}

// ── Subscriptions ──────────────────────────────────────────────────────────

/// `GET /subscriptions` — mailing lists and repeat senders.
async fn subscriptions(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(params): Query<SubscriptionsParams>,
) -> Result<Json<Vec<Subscription>>, (StatusCode, Json<Value>)> {
    off_thread(move || {
        let file = open_file(&state, &user, &params.drive_id, &params.path, CAP_VIEW)?;
        ready(&file.store)?;
        let sort = non_empty(params.sort.as_deref()).unwrap_or("space");
        let rows = file.store.subscriptions(sort).map_err(mailbak_error)?;
        Ok(Json(rows))
    })
    .await
}

// ── Calendar ───────────────────────────────────────────────────────────────

/// `GET /events` — events from invites, inside `[from, to)`.
async fn events(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(params): Query<EventsParams>,
) -> Result<Json<Vec<EventRow>>, (StatusCode, Json<Value>)> {
    off_thread(move || {
        let file = open_file(&state, &user, &params.drive_id, &params.path, CAP_VIEW)?;
        ready(&file.store)?;
        // `to` of zero means no upper bound, matching an absent parameter.
        let rows = file
            .store
            .events(params.from.unwrap_or(0), params.to.unwrap_or(0))
            .map_err(mailbak_error)?;
        Ok(Json(rows))
    })
    .await
}

// ── Storage ────────────────────────────────────────────────────────────────

/// `GET /storage` — where the bytes went, grouped the way the caller asks.
async fn storage(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(params): Query<StorageParams>,
) -> Result<Json<StoragePage>, (StatusCode, Json<Value>)> {
    off_thread(move || {
        let file = open_file(&state, &user, &params.drive_id, &params.path, CAP_VIEW)?;
        ready(&file.store)?;
        let by = non_empty(params.by.as_deref()).unwrap_or("sender");
        let page = file.store.storage(by).map_err(mailbak_error)?;
        Ok(Json(page))
    })
    .await
}

// ── Left your folders ──────────────────────────────────────────────────────

/// `GET /left` — messages that disappeared from a backed-up folder.
async fn left(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Query(params): Query<LeftParams>,
) -> Result<Json<LeftPage>, (StatusCode, Json<Value>)> {
    off_thread(move || {
        let file = open_file(&state, &user, &params.drive_id, &params.path, CAP_VIEW)?;
        ready(&file.store)?;
        let page = file.store.left(&params.to_query()).map_err(mailbak_error)?;
        Ok(Json(page))
    })
    .await
}

// ── Shared helpers ─────────────────────────────────────────────────────────

/// A setup that never finished has no mail to show; every route in the group
/// says so with the contract's `not_set_up` error rather than an empty list.
fn ready(store: &Store) -> Result<(), (StatusCode, Json<Value>)> {
    match store.state() {
        Ok("setup") => Err(mailbak_error(MailbakError::NotSetUp)),
        Ok(_) => Ok(()),
        Err(e) => Err(mailbak_error(e)),
    }
}

/// A parameter's value, unless the caller left it blank.
fn non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn attachments_params(
        kind: Option<&str>,
        sort: Option<&str>,
        offset: Option<i64>,
        limit: Option<i64>,
    ) -> AttachmentsParams {
        AttachmentsParams {
            drive_id: "d1".to_string(),
            path: "Fastmail.lunamailbak".to_string(),
            kind: kind.map(str::to_string),
            from: None,
            year: None,
            sort: sort.map(str::to_string),
            offset,
            limit,
        }
    }

    #[test]
    fn attachment_filters_default_to_everything_newest_first() {
        let query = attachments_params(None, None, None, None).to_query();
        assert_eq!(query.kind, "all");
        assert_eq!(query.from, "");
        assert_eq!(query.year, 0);
        assert_eq!(query.sort, "newest");
        assert_eq!(query.offset, 0);
        // Zero is "the store's own default", not an empty page.
        assert_eq!(query.limit, 0);

        let query = attachments_params(Some("pdf"), Some("size"), Some(60), Some(60)).to_query();
        assert_eq!(query.kind, "pdf");
        assert_eq!(query.sort, "size");
        assert_eq!(query.offset, 60);
        assert_eq!(query.limit, 60);
    }

    #[test]
    fn a_blank_attachment_kind_means_all() {
        let query = attachments_params(Some("  "), Some(""), None, None).to_query();
        assert_eq!(query.kind, "all");
        assert_eq!(query.sort, "newest");
    }

    #[test]
    fn left_filters_carry_their_page() {
        let params = LeftParams {
            drive_id: "d1".to_string(),
            path: "Fastmail.lunamailbak".to_string(),
            folder: Some(" Inbox ".to_string()),
            year: Some(2025),
            offset: Some(50),
            limit: Some(200),
        };
        let query = params.to_query();
        assert_eq!(query.folder, "Inbox");
        assert_eq!(query.year, 2025);
        assert_eq!(query.offset, 50);
        assert_eq!(query.limit, 200);

        let params = LeftParams {
            drive_id: "d1".to_string(),
            path: "Fastmail.lunamailbak".to_string(),
            folder: None,
            year: None,
            offset: None,
            limit: None,
        };
        let query = params.to_query();
        assert_eq!(query.folder, "");
        assert_eq!(query.year, 0);
        assert_eq!(query.offset, 0);
        assert_eq!(query.limit, 0);
    }

    #[test]
    fn blank_people_and_storage_sorts_use_the_contract_defaults() {
        assert_eq!(non_empty(None), None);
        assert_eq!(non_empty(Some("   ")), None);
        assert_eq!(non_empty(Some(" recent ")), Some("recent"));
    }
}

//! Revocable device tokens / codes for apps, desktop, WebDAV, and helper scripts.

use std::collections::{HashMap, HashSet};

use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{delete, get};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::AppState;
use crate::api::response::json_error;
use crate::auth::{self, DeviceTokenContext};
use crate::db;

#[derive(Deserialize)]
struct CreateBody {
    name: String,
    #[serde(default)]
    enroll: bool,
    files: Option<bool>,
    manage_other_apps: Option<bool>,
    /// False for a static advanced token that cannot rotate.
    #[serde(default = "default_true")]
    rotate: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
struct UsageQuery {
    /// Minutes west of UTC, as given by `Date.prototype.getTimezoneOffset`.
    /// Grouping days in the browser's timezone keeps the "Today" labels true.
    #[serde(default)]
    tz_offset_minutes: i32,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/device-tokens", get(list).post(create))
        .route("/api/v1/device-tokens/{id}", delete(remove))
        .route("/api/v1/device-tokens/{id}/usage", get(usage))
}

fn device_row_json(dt: &db::DeviceTokenRow, created_at: i64, last_location: Option<&str>) -> Value {
    json!({
        "id": dt.id,
        "name": dt.name,
        "created_at": created_at,
        "last_used_at": dt.last_used_at,
        "files": dt.scopes & db::SCOPE_FILES != 0,
        "manage_other_apps": dt.scopes & db::SCOPE_TOKENS_MANAGE != 0,
        "connecting": dt.enrolled_at.is_some(),
        "needs_reconnect": dt.needs_reconnect,
        "rotatable": dt.rotatable,
        "last_location": last_location.unwrap_or(""),
    })
}

const LOAD_FAILED: &str = "Luna could not load your devices. Try again.";
const SAVE_FAILED: &str = "Luna could not save the device change. Try again.";
const NOT_FOUND: &str = "Luna can't find that device.";
const MANAGE_DENIED: &str = "This app is not allowed to manage other apps.";
const ESCALATION_DENIED: &str = "An app can't give another device more access than it has.";
const NAME_ERROR: &str = "Give this device a name between 1 and 80 characters.";

/// A database failure, reported with the action that failed.
fn failed<E>(msg: &'static str) -> impl FnOnce(E) -> (StatusCode, Json<Value>) {
    move |_| json_error(StatusCode::INTERNAL_SERVER_ERROR, msg)
}

async fn list(
    State(state): State<AppState>,
    Extension(user): Extension<auth::CurrentUser>,
) -> Result<Json<Vec<Value>>, (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(failed(LOAD_FAILED))?;
    db::delete_expired_user_enrollments(&conn, &user.id, db::now_unix())
        .map_err(failed(LOAD_FAILED))?;
    let rows = db::list_device_tokens_for_user(&conn, &user.id).map_err(failed(LOAD_FAILED))?;
    let mut chains: Vec<(db::DeviceTokenRow, i64)> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for row in rows {
        if let Some(&at) = index.get(&row.chain_id) {
            if row.created_at < chains[at].1 {
                chains[at].1 = row.created_at;
            }
            continue;
        }
        let created_at = row.created_at;
        index.insert(row.chain_id.clone(), chains.len());
        chains.push((row, created_at));
    }
    chains.sort_by_key(|(_, created)| std::cmp::Reverse(*created));
    let mut out = Vec::new();
    for (latest, created_at) in chains {
        if latest.revoked_at.is_some() && !latest.needs_reconnect {
            continue;
        }
        let location = db::latest_device_token_location(&conn, &latest.chain_id)
            .map_err(failed(LOAD_FAILED))?;
        out.push(device_row_json(&latest, created_at, location.as_deref()));
    }
    Ok(Json(out))
}

async fn create(
    State(state): State<AppState>,
    Extension(user): Extension<auth::CurrentUser>,
    device_ctx: Option<Extension<DeviceTokenContext>>,
    Json(body): Json<CreateBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let caller_scopes = device_ctx
        .as_ref()
        .map(|Extension(ctx)| ctx.scopes)
        .unwrap_or(db::SCOPE_ALL);
    if device_ctx.is_some() && caller_scopes & db::SCOPE_TOKENS_MANAGE == 0 {
        return Err(json_error(StatusCode::FORBIDDEN, MANAGE_DENIED));
    }
    let files = body.files.unwrap_or(true);
    let manage_other_apps = body.manage_other_apps.unwrap_or(false);
    if (files && caller_scopes & db::SCOPE_FILES == 0)
        || (manage_other_apps && caller_scopes & db::SCOPE_TOKENS_MANAGE == 0)
    {
        return Err(json_error(StatusCode::FORBIDDEN, ESCALATION_DENIED));
    }
    if body.enroll && !body.rotate {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "An enrollment code must rotate when it is first used.",
        ));
    }
    let name = body.name.trim();
    if name.is_empty() || name.chars().count() > 80 {
        return Err(json_error(StatusCode::BAD_REQUEST, NAME_ERROR));
    }
    let token = auth::generate_device_token()
        .map_err(|_| json_error(StatusCode::INTERNAL_SERVER_ERROR, SAVE_FAILED))?;
    let id = Uuid::new_v4().to_string();
    let chain_id = Uuid::new_v4().to_string();
    let mut scopes = 0;
    if files {
        scopes |= db::SCOPE_FILES;
    }
    if manage_other_apps {
        scopes |= db::SCOPE_TOKENS_MANAGE;
    }
    let now = db::now_unix();
    let enrolled_at = body.enroll.then_some(now);
    let conn = state.db.lock().map_err(failed(SAVE_FAILED))?;
    let tx = conn.unchecked_transaction().map_err(failed(SAVE_FAILED))?;
    if body.enroll {
        db::clear_needs_reconnect_for_user_name(&tx, &user.id, name)
            .map_err(failed(SAVE_FAILED))?;
    }
    db::insert_device_token(
        &tx,
        &id,
        &user.id,
        name,
        &auth::hash_device_token(&token),
        scopes,
        &chain_id,
        enrolled_at,
    )
    .map_err(failed(SAVE_FAILED))?;
    if !body.rotate && !body.enroll {
        db::set_token_rotatable(&tx, &id, false).map_err(failed(SAVE_FAILED))?;
    }
    let row = db::get_device_token_by_id(&tx, &id)
        .map_err(failed(SAVE_FAILED))?
        .ok_or_else(|| json_error(StatusCode::INTERNAL_SERVER_ERROR, SAVE_FAILED))?;
    tx.commit().map_err(failed(SAVE_FAILED))?;
    let mut value = device_row_json(&row, row.created_at, None);
    if let Some(object) = value.as_object_mut() {
        object.insert("token".to_string(), json!(token));
    }
    Ok(Json(value))
}

async fn usage(
    State(state): State<AppState>,
    Extension(user): Extension<auth::CurrentUser>,
    Path(id): Path<String>,
    Query(query): Query<UsageQuery>,
) -> Result<Json<Vec<Value>>, (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(failed(LOAD_FAILED))?;
    let Some(row) = db::get_device_token_by_id(&conn, &id).map_err(failed(LOAD_FAILED))? else {
        return Err(json_error(StatusCode::NOT_FOUND, NOT_FOUND));
    };
    if row.user_id != user.id {
        return Err(json_error(StatusCode::NOT_FOUND, NOT_FOUND));
    }
    let rows = db::list_coarse_device_token_usage(&conn, &row.chain_id).map_err(failed(
        "Luna could not load this device's activity. Try again.",
    ))?;
    let offset_secs = (query.tz_offset_minutes.clamp(-840, 840) as i64) * 60;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for row in rows {
        let day = (row.used_at - offset_secs).div_euclid(86_400);
        if !seen.insert((day, row.category.clone())) {
            continue;
        }
        let location = if row.location.is_empty() {
            crate::geoip::UNKNOWN_LOCATION.to_string()
        } else {
            row.location
        };
        out.push(json!({
            "category": row.category,
            "location": location,
            "used_at": row.used_at,
        }));
        if out.len() >= 5 {
            break;
        }
    }
    Ok(Json(out))
}

async fn remove(
    State(state): State<AppState>,
    Extension(user): Extension<auth::CurrentUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, (StatusCode, Json<Value>)> {
    let conn = state.db.lock().map_err(failed(SAVE_FAILED))?;
    let Some(row) = db::get_device_token_by_id(&conn, &id).map_err(failed(SAVE_FAILED))? else {
        return Err(json_error(StatusCode::NOT_FOUND, NOT_FOUND));
    };
    if row.user_id != user.id {
        return Err(json_error(StatusCode::NOT_FOUND, NOT_FOUND));
    }
    let tx = conn.unchecked_transaction().map_err(failed(SAVE_FAILED))?;
    db::revoke_device_chain(&tx, &row.chain_id, db::now_unix()).map_err(failed(SAVE_FAILED))?;
    db::clear_chain_rotation_markers(&tx, &row.chain_id).map_err(failed(SAVE_FAILED))?;
    tx.commit().map_err(failed(SAVE_FAILED))?;
    Ok(StatusCode::NO_CONTENT)
}

/// Remove expired enrollment codes and tokens idle for 90 days. Runs at
/// startup and on the hourly maintenance timer.
pub fn cleanup_expired_tokens(state: &AppState) {
    if let Ok(conn) = state.db.lock() {
        let _ = db::cleanup_device_tokens(&conn, db::now_unix());
    }
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{HeaderMap, Method, Request, StatusCode};
    use serde_json::{Value, json};
    use tower::ServiceExt;

    use crate::api::{auth as api_auth, users};
    use crate::auth::hash_device_token;
    use crate::drives::DriveManager;
    use crate::drives::mount::shared_mock;
    use crate::{AppState, db};

    struct Harness {
        _dir: tempfile::TempDir,
        state: AppState,
        router: axum::Router,
        jamie_id: String,
        max_session: String,
        jamie_session: String,
    }

    fn harness() -> Harness {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
        let state = AppState::new(conn, drive_manager, dir.path());
        let max = state
            .auth
            .register("Max", "Max", "hunter22hunter1", "admin")
            .unwrap();
        let jamie = state
            .auth
            .register("Jamie", "Jamie", "hunter22hunter1", "user")
            .unwrap();
        let max_session = state.auth.issue(&max).unwrap();
        let jamie_session = state.auth.issue(&jamie).unwrap();
        // device-tokens plus one route that any signed-in caller can use, so a
        // minted token can be tried for real.
        let router = axum::Router::new()
            .merge(super::router())
            .merge(api_auth::router())
            .merge(users::router())
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state.clone());
        Harness {
            _dir: dir,
            state,
            router,
            jamie_id: jamie.id,
            max_session,
            jamie_session,
        }
    }

    enum Cred<'a> {
        Bearer(&'a str),
        Session(&'a str),
    }

    async fn send_with(
        h: &Harness,
        method: Method,
        uri: &str,
        cred: Cred<'_>,
        extra: &[(&str, &str)],
        body: Option<Value>,
    ) -> (StatusCode, HeaderMap, Value) {
        let mut req = Request::builder().method(method).uri(uri);
        match cred {
            Cred::Bearer(token) => {
                req = req.header("Authorization", format!("Bearer {token}"));
            }
            Cred::Session(session) => {
                req = req
                    .header(
                        "Cookie",
                        format!("luna_session={session}; luna_csrf=testcsrf"),
                    )
                    .header("x-csrf-token", "testcsrf");
            }
        }
        for (name, value) in extra {
            req = req.header(*name, *value);
        }
        let body = match body {
            Some(v) => {
                req = req.header("content-type", "application/json");
                Body::from(v.to_string())
            }
            None => Body::empty(),
        };
        let res = h
            .router
            .clone()
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap();
        let status = res.status();
        let headers = res.headers().clone();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        (
            status,
            headers,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn send(
        h: &Harness,
        method: Method,
        uri: &str,
        token: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let (status, _, body) = send_with(h, method, uri, Cred::Bearer(token), &[], body).await;
        (status, body)
    }

    async fn browser(
        h: &Harness,
        session: &str,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, HeaderMap, Value) {
        send_with(h, method, uri, Cred::Session(session), &[], body).await
    }

    async fn mint(h: &Harness, name: &str) -> Value {
        let (status, _, body) = browser(
            h,
            &h.jamie_session,
            Method::POST,
            "/api/v1/device-tokens",
            Some(json!({ "name": name })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    async fn mint_enroll(h: &Harness, name: &str) -> Value {
        let (status, _, body) = browser(
            h,
            &h.jamie_session,
            Method::POST,
            "/api/v1/device-tokens",
            Some(json!({ "name": name, "enroll": true })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    fn age_enrollment(h: &Harness, raw: &str, secs: i64) {
        let id = token_row(h, raw).expect("token row").id;
        let conn = h.state.db.lock().unwrap();
        conn.execute(
            "UPDATE device_tokens SET enrolled_at = ?2 WHERE id = ?1",
            rusqlite::params![id, db::now_unix() - secs],
        )
        .unwrap();
    }

    fn token_row(h: &Harness, raw: &str) -> Option<db::DeviceTokenRow> {
        let conn = h.state.db.lock().unwrap();
        db::get_device_token_by_hash(&conn, &hash_device_token(raw)).unwrap()
    }

    fn age_token(h: &Harness, raw: &str, secs: i64) {
        let id = token_row(h, raw).expect("token row").id;
        let conn = h.state.db.lock().unwrap();
        conn.execute(
            "UPDATE device_tokens SET created_at = ?2 WHERE id = ?1",
            rusqlite::params![id, db::now_unix() - secs],
        )
        .unwrap();
    }

    #[tokio::test]
    async fn a_new_token_is_shown_once_and_then_works_as_credentials() {
        let h = harness();
        let created = mint(&h, "Kitchen Mac").await;
        let token = created["token"].as_str().unwrap().to_string();
        assert!(token.len() >= 40, "token should be long and random");
        assert_eq!(created["name"], "Kitchen Mac");
        assert_eq!(created["files"], true);
        assert_eq!(created["manage_other_apps"], false);
        assert_eq!(created["connecting"], false);
        assert_eq!(created["needs_reconnect"], false);
        assert!(created.get("expires_at").is_none());

        // The list never repeats the secret.
        let (status, _, list) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            "/api/v1/device-tokens",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(list[0]["name"], "Kitchen Mac");
        assert!(list[0].get("token").is_none());
        assert!(list[0].get("expires_at").is_none());
        assert_eq!(list[0]["files"], true);
        assert_eq!(list[0]["manage_other_apps"], false);
        assert_eq!(list[0]["connecting"], false);
        assert_eq!(list[0]["needs_reconnect"], false);
        assert!(list[0].as_object().unwrap().contains_key("last_location"));
        assert!(!db_holds_plain_token(&h, &token), "only a hash is stored");

        // And the token itself signs in, as Jamie.
        let (status, _) = send(&h, Method::GET, "/api/v1/users/directory", &token, None).await;
        assert_eq!(status, StatusCode::OK);
        // A made-up one does not.
        let (status, _) = send(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            "not-a-token",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn a_session_jwt_is_not_a_bearer_token() {
        let h = harness();
        let (status, _) = send(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            &h.jamie_session,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    fn db_holds_plain_token(h: &Harness, token: &str) -> bool {
        let conn = h.state.db.lock().unwrap();
        conn.prepare("SELECT 1 FROM device_tokens WHERE token_hash = ?1")
            .unwrap()
            .exists([token])
            .unwrap()
    }

    #[tokio::test]
    async fn names_are_required_and_bounded() {
        let h = harness();
        for name in ["", "   ", &"x".repeat(81)] {
            let (status, _, body) = browser(
                &h,
                &h.jamie_session,
                Method::POST,
                "/api/v1/device-tokens",
                Some(json!({ "name": name })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{name:?}");
            assert_eq!(
                body["error"],
                "Give this device a name between 1 and 80 characters."
            );
        }
    }

    #[tokio::test]
    async fn revoking_a_device_removes_its_whole_chain() {
        let h = harness();
        let created = mint(&h, "Phone").await;
        let id = created["id"].as_str().unwrap().to_string();
        let token = created["token"].as_str().unwrap().to_string();
        age_token(&h, &token, 25 * 3600);
        let (status, headers, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&token),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let rotated = headers
            .get(crate::auth::TOKEN_ROTATION_HEADER)
            .and_then(|v| v.to_str().ok())
            .unwrap()
            .to_string();

        let (status, _, _) = browser(
            &h,
            &h.jamie_session,
            Method::DELETE,
            &format!("/api/v1/device-tokens/{id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (status, _) = send(&h, Method::GET, "/api/v1/users/directory", &rotated, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (_, _, list) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            "/api/v1/device-tokens",
            None,
        )
        .await;
        assert_eq!(list, json!([]));
    }

    #[tokio::test]
    async fn nobody_can_see_use_or_revoke_someone_elses_device() {
        let h = harness();
        let created = mint(&h, "Jamie's phone").await;
        let id = created["id"].as_str().unwrap();
        let token = created["token"].as_str().unwrap().to_string();

        // Not even an Admin: devices belong to the person who made them.
        let (status, _, max_list) = browser(
            &h,
            &h.max_session,
            Method::GET,
            "/api/v1/device-tokens",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(max_list, json!([]));
        let (status, _, _) = browser(
            &h,
            &h.max_session,
            Method::DELETE,
            &format!("/api/v1/device-tokens/{id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _, _) = browser(
            &h,
            &h.max_session,
            Method::GET,
            &format!("/api/v1/device-tokens/{id}/usage"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        // The token is untouched.
        let (status, _) = send(&h, Method::GET, "/api/v1/users/directory", &token, None).await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn enrollment_code_rotates_on_first_use() {
        let h = harness();
        let (status, _, created) = browser(
            &h,
            &h.jamie_session,
            Method::POST,
            "/api/v1/device-tokens",
            Some(json!({ "name": "Kitchen Mac", "enroll": true })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        assert_eq!(created["connecting"], true);
        let code = created["token"].as_str().unwrap().to_string();

        let (status, headers, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&code),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let rotated = headers
            .get(crate::auth::TOKEN_ROTATION_HEADER)
            .and_then(|v| v.to_str().ok())
            .expect("enrollment returns the replacement token")
            .to_string();
        assert_ne!(rotated, code);
        assert!(token_row(&h, &code).unwrap().rotated_at.is_some());
        assert_eq!(token_row(&h, &rotated).unwrap().enrolled_at, None);

        let (_, _, list) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            "/api/v1/device-tokens",
            None,
        )
        .await;
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(list[0]["connecting"], false);
        assert_eq!(list[0]["needs_reconnect"], false);

        // Presenting the redeemed code again after the grace window revokes the chain.
        crate::auth::forget_rotated_predecessor(&hash_device_token(&code));
        let (status, body) = send(&h, Method::GET, "/api/v1/users/directory", &code, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"], "This app needs to sign in again.");
        let (status, _) = send(&h, Method::GET, "/api/v1/users/directory", &rotated, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (_, _, list) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            "/api/v1/device-tokens",
            None,
        )
        .await;
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(list[0]["needs_reconnect"], true);
    }

    #[tokio::test]
    async fn reuse_of_a_rotated_token_revokes_the_chain_and_asks_for_sign_in() {
        let h = harness();
        let created = mint(&h, "Laptop").await;
        let old = created["token"].as_str().unwrap().to_string();
        age_token(&h, &old, 25 * 3600);
        let (status, headers, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&old),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let new_token = headers
            .get(crate::auth::TOKEN_ROTATION_HEADER)
            .and_then(|v| v.to_str().ok())
            .unwrap()
            .to_string();

        // Reuse the replaced token after the grace window: 401 exact copy,
        // chain dead, latest row visible.
        crate::auth::forget_rotated_predecessor(&hash_device_token(&old));
        let (status, _, body) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&old),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"], "This app needs to sign in again.");
        let (_, _, list) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            "/api/v1/device-tokens",
            None,
        )
        .await;
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(list[0]["needs_reconnect"], true);
        assert_eq!(list[0]["id"], token_row(&h, &new_token).unwrap().id);
        let (status, _, body) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&new_token),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"], "Sign in to Luna first.");
    }

    #[tokio::test]
    async fn rotation_waits_an_hour_and_happens_automatically_after_a_day() {
        let h = harness();
        let created = mint(&h, "Laptop").await;
        let token = created["token"].as_str().unwrap().to_string();

        // Under an hour: X-Luna-Rotate-Token is ignored.
        age_token(&h, &token, 30 * 60);
        let (status, headers, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&token),
            &[("X-Luna-Rotate-Token", "1")],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(headers.get(crate::auth::TOKEN_ROTATION_HEADER).is_none());

        // After an hour, a client-requested rotation succeeds.
        age_token(&h, &token, 2 * 3600);
        let (status, headers, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&token),
            &[("X-Luna-Rotate-Token", "1")],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let rotated = headers
            .get(crate::auth::TOKEN_ROTATION_HEADER)
            .and_then(|v| v.to_str().ok())
            .unwrap()
            .to_string();

        // A second request right after is still inside the one-hour spacing.
        let (status, headers, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&rotated),
            &[("X-Luna-Rotate-Token", "1")],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(headers.get(crate::auth::TOKEN_ROTATION_HEADER).is_none());

        // Without the header, only the 24-hour age triggers rotation.
        age_token(&h, &rotated, 2 * 3600);
        let (status, headers, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&rotated),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(headers.get(crate::auth::TOKEN_ROTATION_HEADER).is_none());
        age_token(&h, &rotated, 24 * 3600);
        let (status, headers, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&rotated),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(headers.get(crate::auth::TOKEN_ROTATION_HEADER).is_some());
    }

    #[tokio::test]
    async fn an_expired_enrollment_code_is_refused_and_removed() {
        let h = harness();
        let (_, _, created) = browser(
            &h,
            &h.jamie_session,
            Method::POST,
            "/api/v1/device-tokens",
            Some(json!({ "name": "Phone", "enroll": true })),
        )
        .await;
        let code = created["token"].as_str().unwrap().to_string();
        let id = created["id"].as_str().unwrap().to_string();
        {
            let conn = h.state.db.lock().unwrap();
            conn.execute(
                "UPDATE device_tokens SET enrolled_at = ?2 WHERE id = ?1",
                rusqlite::params![id, db::now_unix() - db::ENROLLMENT_TTL_SECS - 1],
            )
            .unwrap();
        }
        let (status, body) = send(&h, Method::GET, "/api/v1/users/directory", &code, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"], "Sign in to Luna first.");
        assert!(token_row(&h, &code).is_none());
    }

    #[tokio::test]
    async fn cleanup_removes_old_enrollments_and_idle_tokens() {
        let h = harness();
        let enroll = {
            let (_, _, created) = browser(
                &h,
                &h.jamie_session,
                Method::POST,
                "/api/v1/device-tokens",
                Some(json!({ "name": "Old code", "enroll": true })),
            )
            .await;
            created["id"].as_str().unwrap().to_string()
        };
        let fresh_enroll = {
            let (_, _, created) = browser(
                &h,
                &h.jamie_session,
                Method::POST,
                "/api/v1/device-tokens",
                Some(json!({ "name": "Fresh code", "enroll": true })),
            )
            .await;
            created["id"].as_str().unwrap().to_string()
        };
        let idle = mint(&h, "Idle").await["id"].as_str().unwrap().to_string();
        let used = mint(&h, "Used").await["id"].as_str().unwrap().to_string();
        let now = db::now_unix();
        {
            let conn = h.state.db.lock().unwrap();
            conn.execute(
                "UPDATE device_tokens SET enrolled_at = ?2 WHERE id = ?1",
                rusqlite::params![enroll, now - db::ENROLLMENT_TTL_SECS - 60],
            )
            .unwrap();
            conn.execute(
                "UPDATE device_tokens SET enrolled_at = ?2 WHERE id = ?1",
                rusqlite::params![fresh_enroll, now - 60],
            )
            .unwrap();
            conn.execute(
                "UPDATE device_tokens SET created_at = ?2, last_used_at = 0 WHERE id = ?1",
                rusqlite::params![idle, now - db::TOKEN_IDLE_TTL_SECS - 60],
            )
            .unwrap();
            conn.execute(
                "UPDATE device_tokens SET created_at = ?2, last_used_at = ?3 WHERE id = ?1",
                rusqlite::params![used, now - db::TOKEN_IDLE_TTL_SECS - 60, now - 3600],
            )
            .unwrap();
        }
        super::cleanup_expired_tokens(&h.state);
        {
            let conn = h.state.db.lock().unwrap();
            assert!(
                db::get_device_token_by_id(&conn, &enroll)
                    .unwrap()
                    .is_none()
            );
            assert!(
                db::get_device_token_by_id(&conn, &fresh_enroll)
                    .unwrap()
                    .is_some()
            );
            assert!(db::get_device_token_by_id(&conn, &idle).unwrap().is_none());
            assert!(db::get_device_token_by_id(&conn, &used).unwrap().is_some());
        }
    }

    #[tokio::test]
    async fn scopes_are_enforced_and_cannot_escalate() {
        let h = harness();
        // No scopes: only identity check and GET device list work.
        let (_, _, none) = browser(
            &h,
            &h.jamie_session,
            Method::POST,
            "/api/v1/device-tokens",
            Some(json!({ "name": "No access", "files": false, "manage_other_apps": false })),
        )
        .await;
        let none_token = none["token"].as_str().unwrap().to_string();
        let (status, _) = send(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            &none_token,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = send(&h, Method::GET, "/api/v1/auth/me", &none_token, None).await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = send(&h, Method::GET, "/api/v1/device-tokens", &none_token, None).await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = send(
            &h,
            Method::POST,
            "/api/v1/device-tokens",
            &none_token,
            Some(json!({ "name": "Child" })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        // Files only: data works, device mutations do not.
        let (_, _, files_only) = browser(
            &h,
            &h.jamie_session,
            Method::POST,
            "/api/v1/device-tokens",
            Some(json!({ "name": "Files only", "files": true, "manage_other_apps": false })),
        )
        .await;
        let files_token = files_only["token"].as_str().unwrap().to_string();
        let (status, _) = send(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            &files_token,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = send(
            &h,
            Method::POST,
            "/api/v1/device-tokens",
            &files_token,
            Some(json!({ "name": "Child" })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        // Manage other apps without files: can add a limited device but
        // cannot give it file access it does not have.
        let (_, _, manager) = browser(
            &h,
            &h.jamie_session,
            Method::POST,
            "/api/v1/device-tokens",
            Some(json!({
                "name": "Manager",
                "files": false,
                "manage_other_apps": true
            })),
        )
        .await;
        let manager_token = manager["token"].as_str().unwrap().to_string();
        let (status, _) = send(
            &h,
            Method::POST,
            "/api/v1/device-tokens",
            &manager_token,
            Some(json!({ "name": "Escalate", "files": true })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = send(
            &h,
            Method::POST,
            "/api/v1/device-tokens",
            &manager_token,
            Some(json!({
                "name": "Peer manager",
                "files": false,
                "manage_other_apps": true
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        // The browser session has full scopes.
        let (status, _, _) = browser(
            &h,
            &h.jamie_session,
            Method::POST,
            "/api/v1/device-tokens",
            Some(json!({
                "name": "Full",
                "files": true,
                "manage_other_apps": true
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn enrolling_the_same_name_clears_a_stale_needs_reconnect() {
        let h = harness();
        let created = mint(&h, "Kitchen Mac").await;
        let token = created["token"].as_str().unwrap().to_string();
        age_token(&h, &token, 25 * 3600);
        let (_, headers, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&token),
            &[],
            None,
        )
        .await;
        let _rotated = headers
            .get(crate::auth::TOKEN_ROTATION_HEADER)
            .and_then(|v| v.to_str().ok())
            .unwrap();
        let (status, _) = send(&h, Method::GET, "/api/v1/users/directory", &token, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (_, _, before) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            "/api/v1/device-tokens",
            None,
        )
        .await;
        assert_eq!(before[0]["needs_reconnect"], true);

        let (status, _, new_code) = browser(
            &h,
            &h.jamie_session,
            Method::POST,
            "/api/v1/device-tokens",
            Some(json!({ "name": "Kitchen Mac", "enroll": true })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{new_code}");
        assert_eq!(new_code["connecting"], true);
        let (_, _, after) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            "/api/v1/device-tokens",
            None,
        )
        .await;
        assert_eq!(after.as_array().unwrap().len(), 1);
        assert_eq!(after[0]["needs_reconnect"], false);
        assert_eq!(after[0]["connecting"], true);

        // The replaced chain is tombstoned: a late stale token cannot revive
        // it as a second "needs sign in" device beside the new enrollment.
        crate::auth::forget_rotated_predecessor(&hash_device_token(&token));
        let (status, body) = send(&h, Method::GET, "/api/v1/users/directory", &token, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_ne!(body["error"], "This app needs to sign in again.");
        let (_, _, still) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            "/api/v1/device-tokens",
            None,
        )
        .await;
        assert_eq!(still.as_array().unwrap().len(), 1);
        assert_eq!(still[0]["connecting"], true);
    }

    #[tokio::test]
    async fn usage_is_coarse_grouped_by_day_and_newest_first() {
        let h = harness();
        let created = mint(&h, "Desktop").await;
        let id = created["id"].as_str().unwrap().to_string();
        let token = created["token"].as_str().unwrap().to_string();
        let token_id = token_row(&h, &token).unwrap().id;
        {
            let conn = h.state.db.lock().unwrap();
            let insert = |category: &str, location: &str, used_at: i64| {
                conn.execute(
                    "INSERT INTO device_token_usage (token_id, action, detail, client, origin, category, location, used_at)
                     VALUES (?1, 'App', '', 'Luna Desktop', 'Remote', ?2, ?3, ?4)",
                    rusqlite::params![token_id, category, location, used_at],
                )
                .unwrap();
            };
            let day = 86_400;
            let today = db::now_unix().div_euclid(day);
            let at = |days_ago: i64, offset: i64| (today - days_ago) * day + offset;
            insert("Backed up photos", "Mumbai, India", at(0, 100));
            insert("Backed up photos", "Mumbai, India", at(0, 80));
            insert("Backed up files", "Mumbai, India", at(0, 60));
            insert("Opened files", "your home network", at(1, 3600));
            insert("Opened files", "your home network", at(2, 3600));
            insert("Set up another app", "Mumbai, India", at(3, 3600));
            insert("Opened files", "Mumbai, India", at(4, 3600));
            insert("Opened files", "Mumbai, India", at(5, 3600));
            insert("", "Mumbai, India", at(0, 120));
        }
        let (status, _, usage) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            &format!("/api/v1/device-tokens/{id}/usage"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let rows = usage.as_array().unwrap();
        assert_eq!(rows.len(), 5);
        assert!(rows[0]["used_at"].as_i64().unwrap() >= rows[1]["used_at"].as_i64().unwrap());
        for row in rows {
            assert!(row.get("category").is_some());
            assert!(row.get("location").is_some());
            assert!(row.get("used_at").is_some());
            assert!(row.get("action").is_none());
            assert!(!row["category"].as_str().unwrap().is_empty());
        }
        // Same day + category collapsed to the newest entry.
        assert_eq!(
            rows.iter()
                .filter(|r| r["category"] == "Backed up photos")
                .count(),
            1
        );

        let (status, _, list) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            "/api/v1/device-tokens",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(list[0]["last_location"], "Mumbai, India");

        let (status, _, _) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            "/api/v1/device-tokens/nope/usage",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn changing_a_password_revokes_every_token() {
        let h = harness();
        let created = mint(&h, "Laptop").await;
        let token = created["token"].as_str().unwrap().to_string();
        h.state.auth.revoke_all_device_tokens(&h.jamie_id).unwrap();
        let (status, _) = send(&h, Method::GET, "/api/v1/users/directory", &token, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn a_concurrent_predecessor_receives_the_replacement_without_revoking_the_chain() {
        let h = harness();
        let created = mint(&h, "Phone").await;
        let old = created["token"].as_str().unwrap().to_string();
        age_token(&h, &old, 25 * 3600);

        let (status, headers, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&old),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let new_token = headers
            .get(crate::auth::TOKEN_ROTATION_HEADER)
            .and_then(|v| v.to_str().ok())
            .unwrap()
            .to_string();

        // A parallel in-flight request with the predecessor, or a retry after
        // a dropped response, must not be treated as theft.
        let (status, headers, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&old),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            headers
                .get(crate::auth::TOKEN_ROTATION_HEADER)
                .and_then(|v| v.to_str().ok()),
            Some(new_token.as_str())
        );
        let (_, _, list) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            "/api/v1/device-tokens",
            None,
        )
        .await;
        assert_eq!(list[0]["needs_reconnect"], false);
    }

    #[tokio::test]
    async fn explicit_disconnect_is_not_revived_by_a_stale_rotated_token() {
        let h = harness();
        let created = mint(&h, "Kitchen Mac").await;
        let (id, old) = (
            created["id"].as_str().unwrap().to_string(),
            created["token"].as_str().unwrap().to_string(),
        );
        age_token(&h, &old, 25 * 3600);
        let (status, _, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&old),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, _, _) = browser(
            &h,
            &h.jamie_session,
            Method::DELETE,
            &format!("/api/v1/device-tokens/{id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        crate::auth::forget_rotated_predecessor(&hash_device_token(&old));
        let (status, body) = send(&h, Method::GET, "/api/v1/users/directory", &old, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_ne!(body["error"], "This app needs to sign in again.");
        let (_, _, list) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            "/api/v1/device-tokens",
            None,
        )
        .await;
        assert_eq!(list, json!([]));
    }

    #[tokio::test]
    async fn files_only_tokens_cannot_manage_devices_or_change_account_settings() {
        let h = harness();
        let (status, _, files_only) = browser(
            &h,
            &h.jamie_session,
            Method::POST,
            "/api/v1/device-tokens",
            Some(json!({ "name": "Files only", "files": true, "manage_other_apps": false })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let files_token = files_only["token"].as_str().unwrap().to_string();

        let jamie_uri = format!("/api/v1/users/{}", h.jamie_id);
        for (method, uri, body) in [
            (Method::POST, "/api/v1/auth/revoke-devices", Some(json!({}))),
            (
                Method::PATCH,
                "/api/v1/auth/me",
                Some(json!({ "display_name": "Hacked" })),
            ),
            (
                Method::POST,
                "/api/v1/auth/register",
                Some(json!({ "username": "evil", "password": "hunter22hunter1" })),
            ),
            (Method::POST, "/api/v1/setup", Some(json!({}))),
            (Method::POST, "/api/v1/users", Some(json!({}))),
            (Method::PATCH, jamie_uri.as_str(), Some(json!({}))),
            (Method::DELETE, jamie_uri.as_str(), None),
            (
                Method::POST,
                "/api/v1/connect/device-token/reveal",
                Some(json!({})),
            ),
            (Method::PUT, "/api/v1/offsite/phrase", Some(json!({}))),
            (
                Method::POST,
                "/api/v1/system/factory-reset",
                Some(json!({})),
            ),
            (Method::POST, "/api/v1/drives/photos/eject", Some(json!({}))),
            (Method::POST, "/api/v1/drive-format/start", Some(json!({}))),
            (
                Method::PUT,
                "/api/v1/mailbak/setup/credentials",
                Some(json!({})),
            ),
            (Method::POST, "/api/v1/office/session", Some(json!({}))),
            (Method::DELETE, "/api/v1/private/orphans/jamie", None),
            (Method::POST, "/api/v1/backups/photos", Some(json!({}))),
            (Method::POST, "/api/v1/access/grants", Some(json!({}))),
        ] {
            let (status, _, result) = send_with(
                &h,
                method.clone(),
                uri,
                Cred::Bearer(&files_token),
                &[],
                body,
            )
            .await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {uri}: {result}");
        }
        // File data and backup restore under drives stay reachable.
        for uri in [
            "/api/v1/drives/photos/files",
            "/api/v1/drives/photos/backups/b1/restore",
        ] {
            let (status, _, _) = send_with(
                &h,
                Method::POST,
                uri,
                Cred::Bearer(&files_token),
                &[],
                Some(json!({})),
            )
            .await;
            assert_ne!(status, StatusCode::FORBIDDEN, "{uri}");
        }
        let (status, _, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&files_token),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, _, manager) = browser(
            &h,
            &h.jamie_session,
            Method::POST,
            "/api/v1/device-tokens",
            Some(json!({ "name": "Manager", "files": false, "manage_other_apps": true })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let manager_token = manager["token"].as_str().unwrap().to_string();
        let (status, _, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&manager_token),
            &[],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _, result) = send_with(
            &h,
            Method::POST,
            "/api/v1/auth/revoke-devices",
            Cred::Bearer(&manager_token),
            &[],
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{result}");
    }

    #[tokio::test]
    async fn static_advanced_tokens_do_not_rotate_but_still_cleanup_on_idle() {
        let h = harness();
        let (status, _, created) = browser(
            &h,
            &h.jamie_session,
            Method::POST,
            "/api/v1/device-tokens",
            Some(json!({ "name": "Script", "rotate": false })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(created["rotatable"], false);
        let token = created["token"].as_str().unwrap().to_string();
        age_token(&h, &token, 25 * 3600);
        let (status, headers, _) = send_with(
            &h,
            Method::GET,
            "/api/v1/users/directory",
            Cred::Bearer(&token),
            &[("X-Luna-Rotate-Token", "1")],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(headers.get(crate::auth::TOKEN_ROTATION_HEADER).is_none());

        // Static tokens still expire after 90 days idle.
        age_token(&h, &token, db::TOKEN_IDLE_TTL_SECS + 3600);
        super::cleanup_expired_tokens(&h.state);
        let (_, _, list) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            "/api/v1/device-tokens",
            None,
        )
        .await;
        assert_eq!(list, json!([]));
    }

    #[tokio::test]
    async fn enrollment_cannot_be_created_with_rotation_disabled() {
        let h = harness();
        let (status, _, body) = browser(
            &h,
            &h.jamie_session,
            Method::POST,
            "/api/v1/device-tokens",
            Some(json!({ "name": "Phone", "enroll": true, "rotate": false })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            body["error"],
            "An enrollment code must rotate when it is first used."
        );
    }

    #[tokio::test]
    async fn expired_enrollments_leave_the_list_without_waiting_for_hourly_cleanup() {
        let h = harness();
        let created = mint_enroll(&h, "Phone").await;
        let code = created["token"].as_str().unwrap().to_string();
        age_enrollment(&h, &code, 16 * 60);
        let (_, _, list) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            "/api/v1/device-tokens",
            None,
        )
        .await;
        assert_eq!(list, json!([]));
    }

    #[tokio::test]
    async fn usage_groups_days_in_the_browsers_timezone() {
        let h = harness();
        let created = mint(&h, "Phone").await;
        let id = created["id"].as_str().unwrap().to_string();
        let midnight = db::now_unix().div_euclid(86_400) * 86_400;
        {
            let conn = h.state.db.lock().unwrap();
            for used_at in [midnight - 30 * 60, midnight + 30 * 60] {
                conn.execute(
                    "INSERT INTO device_token_usage (token_id, action, detail, category, location, client, origin, used_at)
                     VALUES (?1, 'Photos', 'Uploaded photos', 'Backed up photos', 'Mumbai, India', '', '', ?2)",
                    rusqlite::params![id, used_at],
                )
                .unwrap();
            }
        }
        // UTC+5:30 (JS getTimezoneOffset() = -330): both timestamps are the
        // same local day, so they collapse into one entry.
        let (status, _, rows) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            &format!("/api/v1/device-tokens/{id}/usage?tz_offset_minutes=-330"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(rows.as_array().unwrap().len(), 1);
        // In UTC they are adjacent days and stay separate.
        let (_, _, utc_rows) = browser(
            &h,
            &h.jamie_session,
            Method::GET,
            &format!("/api/v1/device-tokens/{id}/usage"),
            None,
        )
        .await;
        assert_eq!(utc_rows.as_array().unwrap().len(), 2);
    }
}

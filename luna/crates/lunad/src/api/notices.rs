//! One-time notices, delivered per person.
//!
//! A notice is about a drive and reaches everyone who can see that drive. Each
//! person dismisses it for themselves; see [`crate::notices`] for the event
//! that creates one and when it expires.

use axum::extract::{Extension, Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Serialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::api::response::json_error;
use crate::auth::CurrentUser;

type ApiError = (StatusCode, Json<Value>);

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/me/notices", get(list))
        .route("/api/v1/me/notices/{id}/dismiss", post(dismiss))
}

#[derive(Serialize)]
struct NoticeJson {
    id: String,
    kind: String,
    drive_id: String,
    /// The drive's name now, so a renamed drive reads right.
    drive_label: String,
    /// The event itself; the web UI writes the sentence.
    data: Value,
    created_at: i64,
}

fn read_failed() -> ApiError {
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Luna couldn't read your notices. Try again.",
    )
}

/// Every notice this person has not dismissed, for drives they can see.
async fn list(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
) -> Result<Json<Vec<NoticeJson>>, ApiError> {
    let conn = state.db.lock().map_err(|_| read_failed())?;
    let now = crate::db::now_unix();
    let rows = crate::notices::list_live(&conn, now).map_err(|_| read_failed())?;

    let mut out = Vec::new();
    for row in rows {
        if row.drive_id.is_empty() {
            // System notices are for Admins, who manage Luna's software.
            if row.kind == crate::notices::LUNA_UPDATED
                && user.role == "admin"
                && !crate::notices::is_dismissed(&conn, &row.id, &user.id)
                    .map_err(|_| read_failed())?
            {
                out.push(NoticeJson {
                    id: row.id,
                    kind: row.kind,
                    drive_id: row.drive_id,
                    drive_label: String::new(),
                    data: serde_json::from_str(&row.data).unwrap_or_else(|_| json!({})),
                    created_at: row.created_at,
                });
            }
            continue;
        }
        let Some(drive) = crate::db::get_drive(&conn, &row.drive_id).map_err(|_| read_failed())?
        else {
            continue;
        };
        if !crate::auth::has_any_access_to_drive(&user, &conn, &row.drive_id) {
            continue;
        }
        if crate::notices::is_dismissed(&conn, &row.id, &user.id).map_err(|_| read_failed())? {
            continue;
        }
        out.push(NoticeJson {
            id: row.id,
            kind: row.kind,
            drive_id: row.drive_id,
            drive_label: drive.label,
            data: serde_json::from_str(&row.data).unwrap_or_else(|_| json!({})),
            created_at: row.created_at,
        });
    }
    Ok(Json(out))
}

/// Hide one notice for this person. Everyone else keeps seeing it.
async fn dismiss(
    State(state): State<AppState>,
    Extension(user): Extension<CurrentUser>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let conn = state.db.lock().map_err(|_| read_failed())?;
    let Some(row) = crate::notices::get(&conn, &id).map_err(|_| read_failed())? else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna doesn't know this notice.",
        ));
    };
    if row.drive_id.is_empty() {
        if row.kind != crate::notices::LUNA_UPDATED || user.role != "admin" {
            return Err(json_error(
                StatusCode::FORBIDDEN,
                "You don't have access to this notice.",
            ));
        }
    } else if !crate::auth::has_any_access_to_drive(&user, &conn, &row.drive_id) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have access to this notice.",
        ));
    }
    crate::notices::dismiss(&conn, &id, &user.id, crate::db::now_unix()).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't dismiss this notice. Try again.",
        )
    })?;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{Request, StatusCode};

    use super::{Value, json};
    use crate::db;

    /// A Luna with one drive, a notice about it, an Admin, a Member with a
    /// folder on the drive, and a Member with nothing.
    fn app(dir: &std::path::Path) -> (crate::AppState, [String; 3]) {
        let conn = db::open(&dir.join("luna.db")).unwrap();
        let mock = crate::drives::mount::shared_mock();
        let manager = std::sync::Arc::new(crate::drives::DriveManager::new(mock, dir));
        let state = crate::AppState::new(conn, manager, dir);
        let mount = dir.join("mounts/drives/d1");
        let mount = mount.to_str().unwrap().to_string();
        {
            let conn = state.db.lock().unwrap();
            db::upsert_drive(&conn, "d1", "Photos", "as_is", "exfat", "sdz", &mount).unwrap();
        }
        let admin = state
            .auth
            .register("Max", "Max", "hunter22hunter1", "admin")
            .unwrap();
        let member = state
            .auth
            .register("Sam", "sam", "hunter22hunter1", "user")
            .unwrap();
        let outsider = state
            .auth
            .register("Alex", "alex", "hunter22hunter1", "user")
            .unwrap();
        {
            let conn = state.db.lock().unwrap();
            db::insert_access_member(
                &conn,
                &db::AccessMemberRow {
                    id: "a1".into(),
                    subject_kind: crate::access::KIND_PATH.into(),
                    drive_id: "d1".into(),
                    path: "Photos".into(),
                    album_id: String::new(),
                    user_id: member.id.clone(),
                    caps: crate::access::CAP_VIEW,
                    created_by: admin.id.clone(),
                },
            )
            .unwrap();
            crate::drives::fsck::record(
                std::path::Path::new(&mount),
                crate::drives::fsck::Outcome::Repaired,
            );
            crate::notices::publish_drive_repair(&conn, "d1", &mount).unwrap();
        }
        let tokens = [
            state.auth.issue_device_token(&admin).unwrap(),
            state.auth.issue_device_token(&member).unwrap(),
            state.auth.issue_device_token(&outsider).unwrap(),
        ];
        (state, tokens)
    }

    async fn call(
        state: &crate::AppState,
        token: &str,
        method: &str,
        uri: &str,
    ) -> (StatusCode, Value) {
        let router = axum::Router::new()
            .merge(super::router())
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state.clone());
        let response = tower::ServiceExt::oneshot(
            router,
            Request::builder()
                .method(method)
                .uri(uri)
                .header("Authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, body)
    }

    #[tokio::test]
    async fn a_notice_reaches_everyone_with_access_and_dismisses_per_person() {
        let dir = tempfile::tempdir().unwrap();
        let (state, [admin, member, outsider]) = app(dir.path());

        let (status, body) = call(&state, &member, "GET", "/api/v1/me/notices").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body[0]["drive_label"], "Photos");
        assert_eq!(body[0]["data"]["outcome"], "repaired");
        let id = body[0]["id"].as_str().unwrap().to_string();

        // No grant on the drive: nothing to read, and nothing to dismiss.
        let (status, body) = call(&state, &outsider, "GET", "/api/v1/me/notices").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, json!([]));
        let (status, _) = call(
            &state,
            &outsider,
            "POST",
            &format!("/api/v1/me/notices/{id}/dismiss"),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        // The Member's dismissal hides it for them alone.
        let (status, _) = call(
            &state,
            &member,
            "POST",
            &format!("/api/v1/me/notices/{id}/dismiss"),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (_, body) = call(&state, &member, "GET", "/api/v1/me/notices").await;
        assert_eq!(body, json!([]));
        let (_, body) = call(&state, &admin, "GET", "/api/v1/me/notices").await;
        assert_eq!(body.as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn dismissing_a_notice_luna_does_not_know_is_a_404() {
        let dir = tempfile::tempdir().unwrap();
        let (state, [admin, _, _]) = app(dir.path());
        let (status, _) = call(&state, &admin, "POST", "/api/v1/me/notices/nope/dismiss").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
}

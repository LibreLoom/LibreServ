use axum::extract::{Extension, Path, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::api::auth::user_json;
use crate::api::response::json_error;
use crate::auth::AuthError;

#[derive(Deserialize)]
struct CreateUser {
    username: String,
    display_name: Option<String>,
    password: String,
    role: Option<String>,
}

#[derive(Deserialize)]
struct UpdateUser {
    display_name: Option<String>,
    username: Option<String>,
    role: Option<String>,
    /// Admin-set new password. The target's current password is not needed
    /// — the admin's own authority is the check.
    password: Option<String>,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/users", get(list).post(create))
        .route("/api/v1/users/directory", get(directory))
        .route("/api/v1/users/{id}", delete(remove).patch(update))
        .route("/api/v1/users/{id}/private-count", get(private_count))
        .route("/api/v1/private/ownerless", get(ownerless_count))
        .route("/api/v1/users/{id}/adopt-private", post(adopt_private))
        .route("/api/v1/private/orphans", get(orphans))
        .route("/api/v1/private/orphans/{owner}", delete(purge_orphan))
        .route("/api/v1/private/orphans/{owner}/give", post(give_orphan))
}

pub(crate) fn require_admin(
    user: &crate::auth::CurrentUser,
) -> Result<(), (StatusCode, Json<Value>)> {
    if user.role != "admin" {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Only an Admin can manage users.",
        ));
    }
    Ok(())
}

fn lock_db(
    state: &AppState,
) -> Result<std::sync::MutexGuard<'_, rusqlite::Connection>, (StatusCode, Json<Value>)> {
    state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna could not open its user records. Try again.",
        )
    })
}

fn list_failed(_: AuthError) -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Luna could not load the user list. Try again.",
    )
}

/// Offsite backups can only be opened with a recovery phrase, so while any
/// exist, one Admin who holds a phrase must stay. `admin_id` is the Admin
/// about to be demoted or removed; the check only applies when they hold a
/// phrase and no other Admin does.
fn check_recovery_admin_kept(
    conn: &rusqlite::Connection,
    admin_id: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    let internal = |_: anyhow::Error| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna could not check the recovery phrases. Try again.",
        )
    };
    let protections = crate::db::list_protections(conn).map_err(internal)?;
    if !protections
        .iter()
        .any(|p| p.kind == crate::db::PROTECTION_OFFSITE)
    {
        return Ok(());
    }
    if crate::db::get_user_keys(conn, admin_id)
        .map_err(internal)?
        .is_none()
    {
        return Ok(());
    }
    for other in crate::db::list_admins(conn).map_err(internal)? {
        if other.id != admin_id
            && crate::db::get_user_keys(conn, &other.id)
                .map_err(internal)?
                .is_some()
        {
            return Ok(());
        }
    }
    Err(json_error(
        StatusCode::CONFLICT,
        "Luna needs at least one Admin with a recovery phrase while offsite backups exist.",
    ))
}

/// Household people picker (album invites, shares, etc.).
/// Returns only non-sensitive identity fields — not an Admin user-management API.
async fn directory(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
) -> Result<Json<Vec<Value>>, (StatusCode, Json<Value>)> {
    let users = state.auth.list_users().map_err(list_failed)?;
    Ok(Json(
        users
            .iter()
            .map(|u| {
                json!({
                    "id": u.id,
                    "username": u.username,
                    "display_name": u.display_name,
                    // Anyone but yourself can receive a share. Admins already
                    // hold everything, so the sheet uses `admin` to leave
                    // them out.
                    "shareable": u.id != user.id,
                    "admin": u.role == "admin",
                })
            })
            .collect(),
    ))
}

async fn list(
    State(state): State<AppState>,
    Extension(user): Extension<crate::auth::CurrentUser>,
) -> Result<Json<Vec<Value>>, (StatusCode, Json<Value>)> {
    require_admin(&user)?;
    let users = state.auth.list_users().map_err(list_failed)?;
    Ok(Json(users.iter().map(user_json).collect()))
}

async fn create(
    State(state): State<AppState>,
    Extension(admin): Extension<crate::auth::CurrentUser>,
    Json(body): Json<CreateUser>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_admin(&admin)?;
    let role = body.role.as_deref().unwrap_or("user");
    let auth = state.auth.clone();
    let username = body.username.clone();
    let display_name = body
        .display_name
        .clone()
        .unwrap_or_else(|| body.username.clone());
    // Checked here so a bad name gets the name message: the auth service
    // reports it as a bad username.
    let name_chars = display_name.trim().chars().count();
    if name_chars == 0 || name_chars > 80 {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Names are 1-80 characters.",
        ));
    }
    let password = body.password.clone();
    let role = role.to_owned();
    let (user, breach) = tokio::task::spawn_blocking(move || {
        auth.register_with_breach_check(&username, &display_name, &password, &role)
    })
    .await
    .map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't add that person. Try again.",
        )
    })?
    .map_err(map_err)?;
    let mut response = user_json(&user);
    if breach == crate::hibp::BreachCheck::Unavailable
        && let Some(object) = response.as_object_mut()
    {
        object.insert(
            "warning".to_string(),
            json!(crate::hibp::BREACH_CHECK_UNAVAILABLE_MESSAGE),
        );
    }
    Ok(Json(response))
}

async fn update(
    State(state): State<AppState>,
    Extension(admin): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    Json(body): Json<UpdateUser>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_admin(&admin)?;
    // Password work happens BEFORE the db lock: argon2 and the breach check's
    // network call must run neither inside it nor on the async worker. Failing
    // validation here also rejects before any other field is half-applied.
    let mut new_hash = None;
    // True when the breach service could not answer, so the password was
    // allowed unchecked. The Admin is told about it in the response.
    let mut breach_check_unavailable = false;
    if let Some(password) = body.password.clone() {
        let (hash, unavailable) = tokio::task::spawn_blocking(move || {
            if let Err(e) = crate::password::validate_password(&password) {
                return Err(json_error(StatusCode::BAD_REQUEST, e.message()));
            }
            let breach = crate::hibp::check_password_breach(&password);
            if breach == crate::hibp::BreachCheck::Breached {
                return Err(json_error(
                    StatusCode::BAD_REQUEST,
                    crate::hibp::BREACHED_PASSWORD_MESSAGE,
                ));
            }
            let hash = crate::auth::hash_password(&password).map_err(|_| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Luna could not save the new password. Try again.",
                )
            })?;
            Ok((hash, breach == crate::hibp::BreachCheck::Unavailable))
        })
        .await
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna could not save the user change. Try again.",
            )
        })??;
        new_hash = Some(hash);
        breach_check_unavailable = unavailable;
    }

    let conn = lock_db(&state)?;
    let target = crate::db::get_user(&conn, &id)
        .map_err(|_| map_err(AuthError::Db(anyhow::anyhow!("db"))))?
        .ok_or_else(|| json_error(StatusCode::NOT_FOUND, "Luna doesn't know that person."))?;

    if let Some(raw_username) = body.username.as_deref() {
        let new_username = crate::auth::normalize_username(raw_username).map_err(map_err)?;
        if new_username != target.username {
            if crate::db::get_user_by_username(&conn, &new_username)
                .ok()
                .flatten()
                .is_some()
            {
                return Err(json_error(
                    StatusCode::CONFLICT,
                    "That username is already taken.",
                ));
            }
            crate::db::set_user_username(&conn, &id, &new_username)
                .map_err(|e| map_err(AuthError::Db(e)))?;
        }
    }

    // After the username block: a rename conflict must not leave a
    // display-name-only partial update behind.
    if let Some(name) = body.display_name.as_deref() {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 80 {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "Names are 1-80 characters.",
            ));
        }
        crate::db::set_user_display_name(&conn, &id, name)
            .map_err(|_| map_err(AuthError::Db(anyhow::anyhow!("db"))))?;
    }

    if let Some(role) = body.role.as_deref() {
        let role = role.trim().to_ascii_lowercase();
        if role != "admin" && role != "user" {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "Choose Admin or Member.",
            ));
        }
        if role != target.role {
            if admin.id == id && role != "admin" {
                return Err(json_error(
                    StatusCode::BAD_REQUEST,
                    "You can't remove your own Admin role.",
                ));
            }
            if target.role == "admin" && role != "admin" {
                let admins = crate::db::list_admins(&conn)
                    .map_err(|_| map_err(AuthError::Db(anyhow::anyhow!("db"))))?;
                if admins.len() <= 1 {
                    return Err(json_error(
                        StatusCode::BAD_REQUEST,
                        "Luna needs at least one Admin. Make someone else an Admin first.",
                    ));
                }
                check_recovery_admin_kept(&conn, &id)?;
            }
            // One transaction so a demotion never survives without removing
            // the invitations that carried this person's Admin authority.
            let tx = conn
                .unchecked_transaction()
                .map_err(|_| map_err(AuthError::Db(anyhow::anyhow!("db"))))?;
            crate::db::set_user_role(&tx, &id, &role)
                .map_err(|_| map_err(AuthError::Db(anyhow::anyhow!("db"))))?;
            if role != "admin" {
                crate::db::delete_invites_by_inviter(&tx, &id)
                    .map_err(|e| map_err(AuthError::Db(e)))?;
            }
            tx.commit()
                .map_err(|_| map_err(AuthError::Db(anyhow::anyhow!("db"))))?;
        }
    }

    if let Some(hash) = new_hash {
        crate::db::set_user_password_hash(&conn, &id, &hash)
            .map_err(|_| map_err(AuthError::Db(anyhow::anyhow!("db"))))?;
        // A reset password means every stolen session and device token for
        // this person must die — same treatment as a forgotten-password reset.
        let _ = crate::db::bump_user_token_version(&conn, &id);
        let _ = crate::db::revoke_device_tokens_for_user(&conn, &id);
    }

    let updated = crate::db::get_user(&conn, &id)
        .map_err(|_| map_err(AuthError::Db(anyhow::anyhow!("db"))))?
        .ok_or_else(|| json_error(StatusCode::NOT_FOUND, "Luna doesn't know that person."))?;
    let mut response = user_json(&updated);
    if breach_check_unavailable && let Some(object) = response.as_object_mut() {
        object.insert(
            "warning".to_string(),
            json!(crate::hibp::BREACH_CHECK_UNAVAILABLE_MESSAGE),
        );
    }
    Ok(Json(response))
}

async fn remove(
    State(state): State<AppState>,
    Extension(admin): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_admin(&admin)?;
    if admin.id == id {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "You can't remove your own account.",
        ));
    }
    let conn = lock_db(&state)?;
    let is_admin = crate::db::get_user(&conn, &id)
        .map_err(|_| map_err(AuthError::Db(anyhow::anyhow!("db"))))?
        .is_some_and(|u| u.role == "admin");
    // The check and the delete share this one lock hold, so no other request
    // can change the Admins between them.
    if is_admin {
        check_recovery_admin_kept(&conn, &id)?;
    }
    crate::db::delete_user(&conn, &id).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna could not remove this user. Try again.",
        )
    })?;
    // A Luna with no offsite identity has no share links, so there is nothing to turn off yet.
    let has_identity = matches!(crate::backup::offsite::identity::load(&conn), Ok(Some(_)));
    drop(conn);
    if has_identity {
        // Turn off the person's share links on Luna Connect now. If Connect is unreachable, the
        // revocation stays recorded and the next offsite sweep tries again.
        let connect = state.connect.clone();
        let db = state.db.clone();
        tokio::task::spawn_blocking(move || {
            if let Some(store) = crate::api::offsite_backups::connect_store(&connect, &db) {
                crate::backup::offsite::ops::revoke_pending_share_links(&db, &store);
            }
        });
    }
    Ok(Json(json!({ "ok": true })))
}

/// How many private items deleting this person would delete.
async fn private_count(
    State(state): State<AppState>,
    Extension(admin): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_admin(&admin)?;
    let conn = lock_db(&state)?;
    Ok(Json(
        json!({ "count": crate::private::owned_total(&conn, &id) }),
    ))
}

#[derive(Deserialize, Default)]
struct AdoptPrivate {
    #[serde(default)]
    drive_id: Option<String>,
    #[serde(default)]
    path: Option<String>,
}

/// Private folders that came with a drive from another Luna and have no owner.
async fn ownerless_count(
    State(state): State<AppState>,
    Extension(admin): Extension<crate::auth::CurrentUser>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_admin(&admin)?;
    let conn = lock_db(&state)?;
    let folders = crate::private::ownerless_folders(&conn);
    Ok(Json(json!({
        "count": folders.len(),
        "items": folders.iter().map(|f| json!({
            "drive_id": f.drive_id,
            "drive_label": f.drive_label,
            "path": f.path,
            "name": f.name(),
        })).collect::<Vec<_>>(),
    })))
}

/// Give one ownerless private folder, or every one, to this person.
async fn adopt_private(
    State(state): State<AppState>,
    Extension(admin): Extension<crate::auth::CurrentUser>,
    Path(id): Path<String>,
    body: axum::body::Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_admin(&admin)?;
    let conn = lock_db(&state)?;
    if crate::db::get_user(&conn, &id)
        .map_err(|_| map_err(AuthError::Db(anyhow::anyhow!("db"))))?
        .is_none()
    {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna doesn't know that person.",
        ));
    }
    let body: AdoptPrivate = if body.is_empty() {
        AdoptPrivate::default()
    } else {
        serde_json::from_slice(&body).map_err(|_| {
            json_error(
                StatusCode::BAD_REQUEST,
                "Luna could not read that request. Refresh the page and try again.",
            )
        })?
    };
    let count = match (body.drive_id.as_deref(), body.path.as_deref()) {
        (Some(drive_id), Some(path)) => usize::from(crate::private::adopt_ownerless_folder(
            &conn, drive_id, path, &id,
        )),
        _ => crate::private::adopt_ownerless(&conn, &id),
    };
    Ok(Json(json!({ "count": count })))
}

/// Private folders a removed person still owns — their files stay on the
/// drives, walled off, until an Admin clears them here. Counts only cover
/// drives that are connected right now.
async fn orphans(
    State(state): State<AppState>,
    Extension(admin): Extension<crate::auth::CurrentUser>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_admin(&admin)?;
    let conn = lock_db(&state)?;
    let report = crate::private::orphaned(&conn);
    Ok(Json(json!({
        "owners": report.owners.iter().map(|o| json!({
            "user_id": o.user_id,
            "username": o.username,
            "display_name": o.display_name,
            "deleted_at": o.deleted_at,
            "total": o.drives.iter().map(|d| d.count).sum::<usize>(),
            "drives": o.drives.iter().map(|d| json!({
                "drive_id": d.drive_id,
                "drive_label": d.drive_label,
                "count": d.count,
                "trash_count": d.trash_count,
                "readonly": d.readonly,
            })).collect::<Vec<_>>(),
        })).collect::<Vec<_>>(),
        "offline_drives": report.offline_drives,
    })))
}

/// Permanently delete every private folder this removed person still owns,
/// on every writable drive. Private folders inside them that belong to other
/// people are kept. Read-only drives are reported, not cleaned.
async fn purge_orphan(
    State(state): State<AppState>,
    Extension(admin): Extension<crate::auth::CurrentUser>,
    Path(owner): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_admin(&admin)?;
    let conn = lock_db(&state)?;
    let is_orphan = conn
        .prepare("SELECT 1 FROM deleted_users WHERE id = ?1")
        .and_then(|mut s| s.exists(rusqlite::params![owner]))
        .unwrap_or(false);
    if !is_orphan {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Luna can only clear private folders after their owner is removed.",
        ));
    }
    let report = crate::private::purge_orphan(&conn, &owner).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna could not finish clearing the private folders. Refresh this page and try again.",
        )
    })?;
    let drives = crate::db::list_drives(&conn).unwrap_or_default();
    drop(conn);
    for drive in drives {
        state.ram_cache.invalidate_listing_tree(&drive.id, "");
        state.photos.rescan(&drive.id);
    }
    Ok(Json(json!({
        "ok": report.failed_drives.is_empty() && report.skipped_readonly.is_empty() && report.offline_drives.is_empty(),
        "skipped_readonly": report.skipped_readonly,
        "failed_drives": report.failed_drives,
        "offline_drives": report.offline_drives,
    })))
}

#[derive(Deserialize)]
struct GiveOrphan {
    user_id: String,
}

/// Give every private folder a removed person still owns to someone on this
/// Luna. Their files stay where they are; only the owner changes.
async fn give_orphan(
    State(state): State<AppState>,
    Extension(admin): Extension<crate::auth::CurrentUser>,
    Path(owner): Path<String>,
    Json(body): Json<GiveOrphan>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_admin(&admin)?;
    let conn = lock_db(&state)?;
    if crate::db::get_user(&conn, &body.user_id)
        .map_err(|_| map_err(AuthError::Db(anyhow::anyhow!("db"))))?
        .is_none()
    {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna doesn't know that person.",
        ));
    }
    let is_orphan = conn
        .prepare("SELECT 1 FROM deleted_users WHERE id = ?1")
        .and_then(|mut s| s.exists(rusqlite::params![owner]))
        .unwrap_or(false);
    if !is_orphan {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Luna can only give away private folders after their owner is removed.",
        ));
    }
    let report = crate::private::give_orphan(&conn, &owner, &body.user_id).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna could not finish giving those private folders. Refresh this page and try again.",
        )
    })?;
    let drives = crate::db::list_drives(&conn).unwrap_or_default();
    drop(conn);
    for drive in drives {
        state.ram_cache.invalidate_listing_tree(&drive.id, "");
        state.photos.rescan(&drive.id);
    }
    Ok(Json(json!({
        "ok": report.failed_drives.is_empty() && report.skipped_readonly.is_empty() && report.offline_drives.is_empty(),
        "moved": report.moved,
        "skipped_readonly": report.skipped_readonly,
        "failed_drives": report.failed_drives,
        "offline_drives": report.offline_drives,
    })))
}

fn map_err(err: AuthError) -> (StatusCode, Json<Value>) {
    match err {
        AuthError::Forbidden => {
            json_error(StatusCode::FORBIDDEN, "Only an Admin can manage users.")
        }
        AuthError::Unauthenticated => {
            json_error(StatusCode::UNAUTHORIZED, "Sign in to Luna first.")
        }
        AuthError::PasswordPolicy(msg) => json_error(StatusCode::BAD_REQUEST, &msg),
        AuthError::Taken => json_error(StatusCode::CONFLICT, "That username is already taken."),
        AuthError::BadUsername => json_error(
            StatusCode::BAD_REQUEST,
            "Usernames are 3-32 letters, numbers, dots, dashes, or underscores.",
        ),
        _ => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna could not update users. Try again.",
        ),
    }
}

#[cfg(test)]
mod tests {
    use crate::drives::DriveManager;
    use crate::drives::mount::shared_mock;
    use crate::{AppState, db};
    use serde_json::json;
    use tower::ServiceExt;

    fn app_with_admin_and_member() -> (tempfile::TempDir, AppState, String, String) {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
        let state = AppState::new(conn, drive_manager, dir.path());
        let auth = state.auth.clone();
        let admin = auth
            .register("Max", "Max", "hunter22hunter1", "admin")
            .unwrap();
        let member = auth
            .register("Jamie", "Jamie", "hunter22hunter1", "user")
            .unwrap();
        let admin_token = auth.issue_device_token(&admin).unwrap();
        let member_token = auth.issue_device_token(&member).unwrap();
        (dir, state, admin_token, member_token)
    }

    #[tokio::test]
    async fn directory_is_available_to_members() {
        let (_dir, state, _admin_token, member_token) = app_with_admin_and_member();
        let router = axum::Router::new()
            .merge(super::router())
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state);
        let response = router
            .oneshot(
                axum::http::Request::builder()
                    .uri("/api/v1/users/directory")
                    .header("Authorization", format!("Bearer {member_token}"))
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert!(v.as_array().unwrap().len() >= 2);
        assert!(v[0].get("password_hash").is_none());
        assert!(v[0].get("role").is_none());
        assert!(v[0].get("id").is_some());
        assert!(v[0].get("username").is_some());
    }

    #[tokio::test]
    async fn list_users_rejects_members() {
        let (_dir, state, _admin_token, member_token) = app_with_admin_and_member();
        let router = axum::Router::new()
            .merge(super::router())
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state);
        let response = router
            .oneshot(
                axum::http::Request::builder()
                    .uri("/api/v1/users")
                    .header("Authorization", format!("Bearer {member_token}"))
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn list_users_records_the_list_shape() {
        // A plain admin list so the contract recorder captures GET /api/v1/users.
        let (_dir, state, admin_token, _member_token) = app_with_admin_and_member();
        let router = axum::Router::new()
            .merge(super::router())
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state);
        let response = router
            .oneshot(
                axum::http::Request::builder()
                    .uri("/api/v1/users")
                    .header("Authorization", format!("Bearer {admin_token}"))
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
    }

    // ---- the irreversible paths: edit, remove, adopt, orphans ------------

    struct Harness {
        _dir: tempfile::TempDir,
        state: AppState,
        router: axum::Router,
        admin_id: String,
        admin_token: String,
        member_id: String,
        member_token: String,
    }

    fn harness() -> Harness {
        let (dir, state, admin_token, member_token) = app_with_admin_and_member();
        let users = state.auth.list_users().unwrap();
        let id_of = |name: &str| {
            users
                .iter()
                .find(|u| u.username.eq_ignore_ascii_case(name))
                .unwrap()
                .id
                .clone()
        };
        let router = axum::Router::new()
            .merge(super::router())
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state.clone());
        Harness {
            admin_id: id_of("max"),
            member_id: id_of("jamie"),
            _dir: dir,
            state,
            router,
            admin_token,
            member_token,
        }
    }

    async fn send(
        h: &Harness,
        method: &str,
        uri: &str,
        token: &str,
        body: Option<serde_json::Value>,
    ) -> (axum::http::StatusCode, serde_json::Value) {
        let mut req = axum::http::Request::builder()
            .method(method)
            .uri(uri)
            .header("Authorization", format!("Bearer {token}"));
        let body = match body {
            Some(v) => {
                req = req.header("content-type", "application/json");
                axum::body::Body::from(v.to_string())
            }
            None => axum::body::Body::empty(),
        };
        let res = h
            .router
            .clone()
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap();
        let status = res.status();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (status, json)
    }

    fn user_row(h: &Harness, id: &str) -> Option<crate::db::UserRow> {
        let conn = h.state.db.lock().unwrap();
        db::get_user(&conn, id).unwrap()
    }

    #[tokio::test]
    async fn update_renames_and_refuses_a_taken_username() {
        let h = harness();
        let uri = format!("/api/v1/users/{}", h.member_id);
        let (status, body) = send(
            &h,
            "PATCH",
            &uri,
            &h.admin_token,
            Some(json!({ "username": "Jamie2" })),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(user_row(&h, &h.member_id).unwrap().username, "jamie2");

        let (status, body) = send(
            &h,
            "PATCH",
            &uri,
            &h.admin_token,
            Some(json!({ "username": "max" })),
        )
        .await;
        assert_eq!(status, 409);
        assert_eq!(body["error"], "That username is already taken.");
        assert_eq!(user_row(&h, &h.member_id).unwrap().username, "jamie2");
    }

    #[tokio::test]
    async fn a_taken_username_leaves_no_partial_display_name_change() {
        let h = harness();
        let uri = format!("/api/v1/users/{}", h.member_id);
        let before = user_row(&h, &h.member_id).unwrap().display_name;
        let (status, _) = send(
            &h,
            "PATCH",
            &uri,
            &h.admin_token,
            Some(json!({ "username": "max", "display_name": "Someone else" })),
        )
        .await;
        assert_eq!(status, 409);
        assert_eq!(user_row(&h, &h.member_id).unwrap().display_name, before);
    }

    #[tokio::test]
    async fn update_checks_names_and_roles() {
        let h = harness();
        let uri = format!("/api/v1/users/{}", h.member_id);
        for body in [
            json!({ "display_name": "   " }),
            json!({ "display_name": "x".repeat(81) }),
        ] {
            let (status, _) = send(&h, "PATCH", &uri, &h.admin_token, Some(body)).await;
            assert_eq!(status, 400);
        }
        let (status, _) = send(
            &h,
            "PATCH",
            &uri,
            &h.admin_token,
            Some(json!({ "role": "owner" })),
        )
        .await;
        assert_eq!(status, 400);
        let (status, _) = send(
            &h,
            "PATCH",
            &uri,
            &h.admin_token,
            Some(json!({ "role": "admin" })),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(user_row(&h, &h.member_id).unwrap().role, "admin");
        let (status, _) = send(
            &h,
            "PATCH",
            "/api/v1/users/nobody",
            &h.admin_token,
            Some(json!({})),
        )
        .await;
        assert_eq!(status, 404);
    }

    #[tokio::test]
    async fn admins_cannot_demote_themselves_but_can_demote_another_admin() {
        let h = harness();
        // Promote the member so there are two Admins.
        let member_uri = format!("/api/v1/users/{}", h.member_id);
        send(
            &h,
            "PATCH",
            &member_uri,
            &h.admin_token,
            Some(json!({ "role": "admin" })),
        )
        .await;

        let own_uri = format!("/api/v1/users/{}", h.admin_id);
        let (status, body) = send(
            &h,
            "PATCH",
            &own_uri,
            &h.admin_token,
            Some(json!({ "role": "user" })),
        )
        .await;
        assert_eq!(status, 400);
        assert_eq!(body["error"], "You can't remove your own Admin role.");
        assert_eq!(user_row(&h, &h.admin_id).unwrap().role, "admin");

        let (status, _) = send(
            &h,
            "PATCH",
            &member_uri,
            &h.admin_token,
            Some(json!({ "role": "user" })),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(user_row(&h, &h.member_id).unwrap().role, "user");
    }

    #[tokio::test]
    async fn a_weak_password_is_refused_and_a_reset_signs_the_person_out() {
        let h = harness();
        let uri = format!("/api/v1/users/{}", h.member_id);
        let (status, _) = send(
            &h,
            "PATCH",
            &uri,
            &h.admin_token,
            Some(json!({ "password": "short" })),
        )
        .await;
        assert_eq!(status, 400);

        // The member's current token works until the password is reset...
        let (status, _) = send(&h, "GET", "/api/v1/users/directory", &h.member_token, None).await;
        assert_eq!(status, 200);
        let (status, _) = send(
            &h,
            "PATCH",
            &uri,
            &h.admin_token,
            Some(json!({ "password": "a-Brand-new-p4ssphrase!" })),
        )
        .await;
        assert_eq!(status, 200);
        // ...and is dead afterwards.
        let (status, _) = send(&h, "GET", "/api/v1/users/directory", &h.member_token, None).await;
        assert_eq!(status, 401);
    }

    #[tokio::test]
    async fn members_cannot_edit_or_remove_anyone() {
        let h = harness();
        let uri = format!("/api/v1/users/{}", h.admin_id);
        let (status, _) = send(
            &h,
            "PATCH",
            &uri,
            &h.member_token,
            Some(json!({ "display_name": "Mine now" })),
        )
        .await;
        assert_eq!(status, 403);
        let (status, _) = send(&h, "DELETE", &uri, &h.member_token, None).await;
        assert_eq!(status, 403);
        assert!(user_row(&h, &h.admin_id).is_some());
    }

    #[tokio::test]
    async fn remove_refuses_self_and_removes_others() {
        let h = harness();
        let (status, body) = send(
            &h,
            "DELETE",
            &format!("/api/v1/users/{}", h.admin_id),
            &h.admin_token,
            None,
        )
        .await;
        assert_eq!(status, 400);
        assert_eq!(body["error"], "You can't remove your own account.");
        assert!(user_row(&h, &h.admin_id).is_some());

        let (status, body) = send(
            &h,
            "DELETE",
            &format!("/api/v1/users/{}", h.member_id),
            &h.admin_token,
            None,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body["ok"], true);
        assert!(user_row(&h, &h.member_id).is_none());
        // The removed person's token no longer opens anything.
        let (status, _) = send(&h, "GET", "/api/v1/users/directory", &h.member_token, None).await;
        assert_eq!(status, 401);
    }

    #[tokio::test]
    async fn adopt_private_needs_a_real_person_and_an_admin() {
        let h = harness();
        let (status, _) = send(
            &h,
            "POST",
            "/api/v1/users/nobody/adopt-private",
            &h.admin_token,
            None,
        )
        .await;
        assert_eq!(status, 404);
        let uri = format!("/api/v1/users/{}/adopt-private", h.member_id);
        let (status, body) = send(&h, "POST", &uri, &h.admin_token, None).await;
        assert_eq!(status, 200);
        assert_eq!(body["count"], 0);
        let (status, _) = send(&h, "POST", &uri, &h.member_token, None).await;
        assert_eq!(status, 403);
    }

    #[tokio::test]
    async fn orphans_list_removed_owners_and_purge_only_after_removal() {
        let h = harness();
        let (status, body) = send(&h, "GET", "/api/v1/private/orphans", &h.admin_token, None).await;
        assert_eq!(status, 200);
        assert_eq!(body["owners"], json!([]));
        let (status, _) = send(&h, "GET", "/api/v1/private/orphans", &h.member_token, None).await;
        assert_eq!(status, 403);

        // A live person's private folders can't be cleared as "orphans".
        let purge = format!("/api/v1/private/orphans/{}", h.member_id);
        let (status, body) = send(&h, "DELETE", &purge, &h.admin_token, None).await;
        assert_eq!(status, 400);
        assert_eq!(
            body["error"],
            "Luna can only clear private folders after their owner is removed."
        );

        send(
            &h,
            "DELETE",
            &format!("/api/v1/users/{}", h.member_id),
            &h.admin_token,
            None,
        )
        .await;
        let (status, body) = send(&h, "DELETE", &purge, &h.admin_token, None).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["ok"], true);
        let (status, _) = send(&h, "DELETE", &purge, &h.member_token, None).await;
        assert_eq!(status, 401);
    }

    #[tokio::test]
    async fn giving_orphans_needs_an_admin_a_removed_owner_and_a_real_person() {
        let h = harness();
        let give = format!("/api/v1/private/orphans/{}/give", h.member_id);
        let give_body = Some(json!({ "user_id": h.admin_id }));

        // Members cannot hand private folders around.
        let (status, _) = send(&h, "POST", &give, &h.member_token, give_body.clone()).await;
        assert_eq!(status, 403);

        // The recipient has to be someone on this Luna.
        let (status, _) = send(
            &h,
            "POST",
            &give,
            &h.admin_token,
            Some(json!({ "user_id": "nobody" })),
        )
        .await;
        assert_eq!(status, 404);

        // A live person's private folders are not orphans.
        let (status, body) = send(&h, "POST", &give, &h.admin_token, give_body.clone()).await;
        assert_eq!(status, 400);
        assert_eq!(
            body["error"],
            "Luna can only give away private folders after their owner is removed."
        );

        // After removal the same call succeeds (there is nothing on a drive to
        // move in this harness, so it reports zero).
        send(
            &h,
            "DELETE",
            &format!("/api/v1/users/{}", h.member_id),
            &h.admin_token,
            None,
        )
        .await;
        let (status, body) = send(&h, "POST", &give, &h.admin_token, give_body).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["ok"], true);
        assert_eq!(body["moved"], 0);
    }

    // ---- the last Admin who can open offsite backups ----------------------

    fn give_phrase(h: &Harness, user_id: &str) {
        let conn = h.state.db.lock().unwrap();
        db::set_user_keys(
            &conn,
            &db::UserKeys {
                user_id: user_id.to_string(),
                seal_public: vec![1; 32],
                auth_public: vec![2; 32],
                self_sealed: vec![3; 48],
                phrase_set_at: 1,
                last_checked_at: 1,
                phrase_words: 0,
            },
        )
        .unwrap();
    }

    fn seed_offsite_backup(h: &Harness) {
        let conn = h.state.db.lock().unwrap();
        db::insert_protection(
            &conn,
            &db::NewProtection {
                id: "offsite-1",
                kind: db::PROTECTION_OFFSITE,
                source_drive: "d1",
                source_path: "docs",
                target_drive: "",
                private_owner: "",
                created_by: "max",
                created_at: 0,
            },
        )
        .unwrap();
    }

    /// A second Admin with no recovery phrase, to act on the first one.
    fn second_admin_without_phrase(h: &Harness) -> String {
        let sam = h
            .state
            .auth
            .register("Sam", "Sam", "hunter22hunter1", "admin")
            .unwrap();
        h.state.auth.issue_device_token(&sam).unwrap()
    }

    #[tokio::test]
    async fn demoting_the_last_admin_with_a_phrase_is_refused_while_offsite_backups_exist() {
        let h = harness();
        give_phrase(&h, &h.admin_id);
        seed_offsite_backup(&h);
        let actor = second_admin_without_phrase(&h);
        let uri = format!("/api/v1/users/{}", h.admin_id);
        let (status, body) = send(&h, "PATCH", &uri, &actor, Some(json!({ "role": "user" }))).await;
        assert_eq!(status, 409, "{body}");
        assert_eq!(
            body["error"],
            "Luna needs at least one Admin with a recovery phrase while offsite backups exist."
        );
        assert_eq!(user_row(&h, &h.admin_id).unwrap().role, "admin");
    }

    #[tokio::test]
    async fn removing_the_last_admin_with_a_phrase_is_refused_while_offsite_backups_exist() {
        let h = harness();
        give_phrase(&h, &h.admin_id);
        seed_offsite_backup(&h);
        let actor = second_admin_without_phrase(&h);
        let uri = format!("/api/v1/users/{}", h.admin_id);
        let (status, body) = send(&h, "DELETE", &uri, &actor, None).await;
        assert_eq!(status, 409, "{body}");
        assert!(user_row(&h, &h.admin_id).is_some());
    }

    #[tokio::test]
    async fn an_admin_can_be_removed_when_another_admin_holds_a_phrase() {
        let h = harness();
        give_phrase(&h, &h.admin_id);
        seed_offsite_backup(&h);
        let actor = second_admin_without_phrase(&h);
        let sam_id = h
            .state
            .auth
            .list_users()
            .unwrap()
            .into_iter()
            .find(|u| u.username == "sam")
            .unwrap()
            .id;
        give_phrase(&h, &sam_id);
        let uri = format!("/api/v1/users/{}", h.admin_id);
        let (status, body) = send(&h, "DELETE", &uri, &actor, None).await;
        assert_eq!(status, 200, "{body}");
        assert!(user_row(&h, &h.admin_id).is_none());
    }

    #[tokio::test]
    async fn an_admin_can_go_when_another_admin_holds_a_phrase() {
        let h = harness();
        give_phrase(&h, &h.admin_id);
        seed_offsite_backup(&h);
        let actor = second_admin_without_phrase(&h);
        let sam_id = h
            .state
            .auth
            .list_users()
            .unwrap()
            .into_iter()
            .find(|u| u.username == "sam")
            .unwrap()
            .id;
        give_phrase(&h, &sam_id);
        let uri = format!("/api/v1/users/{}", h.admin_id);
        let (status, body) = send(&h, "PATCH", &uri, &actor, Some(json!({ "role": "user" }))).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(user_row(&h, &h.admin_id).unwrap().role, "user");
    }

    #[tokio::test]
    async fn the_last_phrase_admin_can_go_when_no_offsite_backup_exists() {
        let h = harness();
        give_phrase(&h, &h.admin_id);
        let actor = second_admin_without_phrase(&h);
        let uri = format!("/api/v1/users/{}", h.admin_id);
        let (status, body) = send(&h, "PATCH", &uri, &actor, Some(json!({ "role": "user" }))).await;
        assert_eq!(status, 200, "{body}");
    }

    #[tokio::test]
    async fn removing_a_member_is_not_blocked_by_the_recovery_rule() {
        let h = harness();
        give_phrase(&h, &h.admin_id);
        seed_offsite_backup(&h);
        let uri = format!("/api/v1/users/{}", h.member_id);
        let (status, body) = send(&h, "DELETE", &uri, &h.admin_token, None).await;
        assert_eq!(status, 200, "{body}");
    }
}

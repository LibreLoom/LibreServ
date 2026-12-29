//! Single-use invitations created by an Admin and redeemed from anywhere.
//!
//! An invitation is a bearer token in the URL (43 URL-safe characters from
//! 256 random bits). Only its SHA-256 hex hash is stored in `invite_tokens`;
//! the plaintext token is returned once, on creation. Redemption checks the
//! token, deletes the row, and inserts the invited user inside one database
//! transaction while holding the database mutex, so two simultaneous
//! redemptions of the same link cannot both create accounts.

use axum::extract::{ConnectInfo, Extension, Path, Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use base64::Engine;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Digest;
use uuid::Uuid;

use crate::AppState;
use crate::api::auth::client_ip;
use crate::api::response::json_error;
use crate::auth::{self, CurrentUser};
use crate::db::{self, RedeemInviteError};

const INVALID_INVITE_MESSAGE: &str =
    "This invitation isn't valid. Ask the person who invited you to send a new link.";

/// Browser-cookie-only Admin routes, merged alongside `users::router()`.
/// Device tokens are refused on every path and method, including listing.
pub fn admin_router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/users/invites",
            get(list_invites).post(create_invite),
        )
        .route("/api/v1/users/invites/{id}", delete(cancel_invite))
        .layer(axum::middleware::from_fn(no_store))
}

/// Public routes for a person opening and redeeming an invitation link.
pub fn public_router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/invites/{token}", get(get_invite))
        .route("/api/v1/invites/{token}/redeem", post(redeem_invite))
        .layer(axum::middleware::from_fn(no_store))
}

/// Invitation links carry a bearer secret and creation answers carry it once:
/// no invite response, including errors and rate limits, may be cached.
async fn no_store(req: Request, next: Next) -> Response {
    let mut response = next.run(req).await;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

fn internal_error() -> (StatusCode, Json<Value>) {
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Luna couldn't finish that. Try again.",
    )
}

fn invalid_invite() -> (StatusCode, Json<Value>) {
    json_error(StatusCode::NOT_FOUND, INVALID_INVITE_MESSAGE)
}

/// 256 bits of OS randomness, URL-safe without padding.
fn generate_invite_token() -> Result<String, ()> {
    let mut raw = [0u8; 32];
    getrandom::getrandom(&mut raw).map_err(|_| ())?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw))
}

fn hash_invite_token(token: &str) -> String {
    format!("{:x}", sha2::Sha256::digest(token.as_bytes()))
}

/// Public invite traffic is limited per resolved client IP. `client_ip`
/// trusts forwarding headers only from a loopback peer (the Connect tunnel),
/// so a remote caller cannot invent a fresh bucket.
fn allow_public(
    state: &AppState,
    addr: &std::net::SocketAddr,
    headers: &HeaderMap,
) -> Result<(), (StatusCode, Json<Value>)> {
    let ip = client_ip(addr, headers).to_string();
    if state
        .invite_limiter
        .allow(&crate::rate_limit::ip_key("invite", &ip))
    {
        Ok(())
    } else {
        Err(json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many tries. Wait a minute and try again.",
        ))
    }
}

#[derive(Deserialize, Default)]
struct CreateInvite {
    #[serde(default)]
    role: Option<String>,
}

async fn create_invite(
    State(state): State<AppState>,
    Extension(admin): Extension<CurrentUser>,
    body: axum::body::Bytes,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    crate::api::users::require_admin(&admin)?;
    let body: CreateInvite = if body.is_empty() {
        CreateInvite::default()
    } else {
        serde_json::from_slice(&body).map_err(|_| {
            json_error(
                StatusCode::BAD_REQUEST,
                "Luna couldn't read that request. Refresh the page and try again.",
            )
        })?
    };
    let role = body.role.as_deref().unwrap_or("user");
    if role != "user" && role != "admin" {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Choose Admin or Member.",
        ));
    }
    let token = generate_invite_token().map_err(|_| internal_error())?;
    let token_hash = hash_invite_token(&token);
    let id = Uuid::new_v4().to_string();
    let now = db::now_unix();
    let expires_at = now + db::INVITE_TTL_SECONDS;
    let conn = state.db.lock().map_err(|_| internal_error())?;
    let _ = db::prune_expired_invites(&conn);
    db::insert_invite(&conn, &id, &token_hash, role, &admin.id, now, expires_at)
        .map_err(|_| internal_error())?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "id": id,
            "role": role,
            "token": token,
            "path": format!("/invite/{token}"),
            "created_at": now,
            "expires_at": expires_at,
        })),
    ))
}

async fn list_invites(
    State(state): State<AppState>,
    Extension(admin): Extension<CurrentUser>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    crate::api::users::require_admin(&admin)?;
    let conn = state.db.lock().map_err(|_| internal_error())?;
    let _ = db::prune_expired_invites(&conn);
    let invites = db::list_invites(&conn).map_err(|_| internal_error())?;
    Ok(Json(json!({
        "invites": invites.iter().map(|i| json!({
            "id": i.id,
            "role": i.role,
            "created_at": i.created_at,
            "expires_at": i.expires_at,
            "inviter_name": i.inviter_name,
        })).collect::<Vec<_>>(),
    })))
}

async fn cancel_invite(
    State(state): State<AppState>,
    Extension(admin): Extension<CurrentUser>,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    crate::api::users::require_admin(&admin)?;
    let conn = state.db.lock().map_err(|_| internal_error())?;
    let _ = db::prune_expired_invites(&conn);
    if !db::delete_invite(&conn, &id).map_err(|_| internal_error())? {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "That invitation isn't there anymore.",
        ));
    }
    Ok(Json(json!({ "ok": true })))
}

/// Public validity check for an invitation link. Unknown, expired, and
/// redeemed tokens all answer the same so nobody can probe for live links.
async fn get_invite(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Path(token): Path<String>,
) -> Response {
    if let Err(err) = allow_public(&state, &addr, &headers) {
        return err.into_response();
    }
    let token_hash = hash_invite_token(token.trim());
    let lookup = {
        let conn = match state.db.lock() {
            Ok(conn) => conn,
            Err(_) => return internal_error().into_response(),
        };
        // No live invite can exist before the first Admin; check the user count
        // too so a stale or hand-seeded row can never look valid pre-setup.
        if !matches!(db::count_users(&conn), Ok(n) if n > 0) {
            return Json(json!({ "valid": false })).into_response();
        }
        match db::get_invite_by_token_hash(&conn, &token_hash) {
            Ok(Some(invite)) => {
                let luna_name = db::get_meta(&conn, "setup")
                    .ok()
                    .flatten()
                    .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                    .and_then(|v| {
                        v.get("name")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .map(str::to_string)
                    })
                    .filter(|name| !name.is_empty())
                    .unwrap_or_else(|| "Luna".to_string());
                Some((invite.role, luna_name))
            }
            Ok(None) => {
                let _ = db::prune_expired_invites(&conn);
                None
            }
            Err(_) => return internal_error().into_response(),
        }
    };
    let body = match lookup {
        Some((role, luna_name)) => json!({
            "valid": true,
            "role": role,
            "luna_name": luna_name,
        }),
        None => json!({ "valid": false }),
    };
    Json(body).into_response()
}

#[derive(Deserialize)]
struct RedeemBody {
    display_name: String,
    username: String,
    password: String,
}

/// Redeem an invitation: create the user with the invite's fixed role and
/// sign them in with the same cookies as `/api/v1/auth/login`.
async fn redeem_invite(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Path(token): Path<String>,
    body: axum::body::Bytes,
) -> Result<Response, (StatusCode, Json<Value>)> {
    // Rate limit before parsing the body: a flood of broken JSON must spend
    // the same budget as a real redemption.
    allow_public(&state, &addr, &headers)?;
    let body: RedeemBody = serde_json::from_slice(&body).map_err(|_| {
        json_error(
            StatusCode::BAD_REQUEST,
            "Luna couldn't read that request. Refresh the page and try again.",
        )
    })?;
    let token_hash = hash_invite_token(token.trim());
    // Refuse dead tokens before the expensive password work. The final
    // check-and-consume in the transaction is authoritative under concurrency.
    {
        let conn = state.db.lock().map_err(|_| internal_error())?;
        if db::get_invite_by_token_hash(&conn, &token_hash)
            .map_err(|_| internal_error())?
            .is_none()
        {
            return Err(invalid_invite());
        }
    }
    let display_name = body.display_name.trim().to_string();
    let name_chars = display_name.chars().count();
    if name_chars == 0 || name_chars > 80 {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Names are 1-80 characters.",
        ));
    }
    let username = auth::normalize_username(&body.username).map_err(|e| match e {
        auth::AuthError::BadUsername => json_error(StatusCode::BAD_REQUEST, e.to_string()),
        _ => internal_error(),
    })?;
    if let Err(err) = crate::password::validate_password(&body.password) {
        return Err(json_error(StatusCode::BAD_REQUEST, err.message()));
    }

    // Argon2, the HIBP network call, and the database lock all run on a
    // blocking thread; the mutex is held only for the atomic transaction.
    let db = state.db.clone();
    let auth_service = state.auth.clone();
    let password = body.password;
    let (user, session, breach) = tokio::task::spawn_blocking(move || {
        let breach = crate::hibp::check_password_breach(&password);
        if breach == crate::hibp::BreachCheck::Breached {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                crate::hibp::BREACHED_PASSWORD_MESSAGE,
            ));
        }
        let hash = auth::hash_password(&password).map_err(|e| match e {
            auth::AuthError::PasswordPolicy(msg) => json_error(StatusCode::BAD_REQUEST, msg),
            _ => internal_error(),
        })?;
        let id = Uuid::new_v4().to_string();
        let (user, session) = {
            let conn = db.lock().map_err(|_| internal_error())?;
            // The session is signed inside the transaction: if issuing fails,
            // the invite and the account are both rolled back.
            db::redeem_invite(
                &conn,
                &token_hash,
                &id,
                &username,
                &display_name,
                &hash,
                |u| auth_service.issue(u).map_err(Into::into),
            )
            .map_err(|e| match e {
                RedeemInviteError::InvalidInvite => invalid_invite(),
                RedeemInviteError::TakenUsername => json_error(
                    StatusCode::CONFLICT,
                    "That username is already taken. Please choose another.",
                ),
                RedeemInviteError::Db(_) => internal_error(),
            })?
        };
        Ok((user, session, breach))
    })
    .await
    .map_err(|_| internal_error())??;

    let secure = auth::request_is_https(&headers);
    let mut value = crate::api::auth::user_json(&user);
    if let Some(object) = value.as_object_mut() {
        object.insert("ok".to_string(), json!(true));
        if breach == crate::hibp::BreachCheck::Unavailable {
            object.insert(
                "warning".to_string(),
                json!(crate::hibp::BREACH_CHECK_UNAVAILABLE_MESSAGE),
            );
        }
    }
    let mut response = Json(value).into_response();
    response.headers_mut().append(
        header::SET_COOKIE,
        auth::session_cookie(&session, secure).parse().unwrap(),
    );
    response.headers_mut().append(
        header::SET_COOKIE,
        auth::fresh_csrf_cookie(secure).parse().unwrap(),
    );
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::public_invite_route;
    use crate::drives::DriveManager;
    use crate::drives::mount::shared_mock;
    use axum::body::Body;
    use axum::http::{Method, Request as HttpRequest};
    use std::net::SocketAddr;
    use std::sync::Arc;
    use tower::ServiceExt;

    const PASSWORD: &str = "hunter22hunter1";
    const LAN: &str = "192.168.1.30";
    const WAN: &str = "203.0.113.9";

    struct Harness {
        _dir: tempfile::TempDir,
        state: AppState,
        router: axum::Router,
        admin_id: String,
        admin_session: String,
        member_session: String,
        admin_device_token: String,
        csrf: String,
    }

    fn addr(ip: &str) -> SocketAddr {
        format!("{ip}:40000").parse().unwrap()
    }

    fn harness() -> Harness {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        let drive_manager = Arc::new(DriveManager::new(shared_mock(), dir.path()));
        let state = AppState::new(conn, drive_manager, dir.path());
        let admin = state
            .auth
            .register("Max", "Max", PASSWORD, "admin")
            .unwrap();
        let member = state
            .auth
            .register("Jamie", "Jamie", PASSWORD, "user")
            .unwrap();
        let admin_id = admin.id.clone();
        let admin_session = state.auth.issue(&admin).unwrap();
        let member_session = state.auth.issue(&member).unwrap();
        let admin_device_token = state.auth.issue_device_token(&admin).unwrap();
        let router = crate::api::router()
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state.clone());
        Harness {
            _dir: dir,
            state,
            router,
            admin_id,
            admin_session,
            member_session,
            admin_device_token,
            csrf: "test-csrf-token".into(),
        }
    }

    struct Reply {
        status: StatusCode,
        body: Value,
        headers: axum::http::HeaderMap,
    }

    #[allow(clippy::too_many_arguments)]
    fn request(
        h: &Harness,
        method: Method,
        uri: &str,
        ip: &str,
        session: Option<&str>,
        csrf: bool,
        body: Option<Value>,
        extra: &[(&str, &str)],
    ) -> HttpRequest<Body> {
        let mut builder = HttpRequest::builder().method(method).uri(uri);
        if let Some(session) = session {
            let cookie = if csrf {
                format!(
                    "{}={session}; {}={}",
                    auth::SESSION_COOKIE,
                    auth::CSRF_COOKIE,
                    h.csrf
                )
            } else {
                format!("{}={session}", auth::SESSION_COOKIE)
            };
            builder = builder.header("cookie", cookie);
            if csrf {
                builder = builder.header("x-csrf-token", &h.csrf);
            }
        }
        if body.is_some() {
            builder = builder.header("content-type", "application/json");
        }
        for (k, v) in extra {
            builder = builder.header(*k, *v);
        }
        let payload = body.map_or_else(Body::empty, |v| Body::from(v.to_string()));
        let mut req = builder.body(payload).unwrap();
        req.extensions_mut().insert(ConnectInfo(addr(ip)));
        req
    }

    async fn call(h: &Harness, req: HttpRequest<Body>) -> Reply {
        let res = h.router.clone().oneshot(req).await.unwrap();
        let status = res.status();
        let headers = res.headers().clone();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        Reply {
            status,
            body,
            headers,
        }
    }

    async fn create(h: &Harness, body: Option<Value>) -> Reply {
        call(
            h,
            request(
                h,
                Method::POST,
                "/api/v1/users/invites",
                LAN,
                Some(&h.admin_session),
                true,
                body,
                &[],
            ),
        )
        .await
    }

    fn cookies(reply: &Reply) -> Vec<String> {
        reply
            .headers
            .get_all(axum::http::header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok().map(str::to_string))
            .collect()
    }

    fn assert_no_store(reply: &Reply) {
        assert_eq!(
            reply
                .headers
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store"),
            "status {} body {}",
            reply.status,
            reply.body
        );
    }

    #[tokio::test]
    async fn create_returns_a_24_hour_single_use_link_and_stores_only_its_hash() {
        let h = harness();
        let reply = create(&h, None).await;
        assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.body);
        assert!(reply.body["id"].as_str().is_some_and(|s| !s.is_empty()));
        assert_eq!(reply.body["role"], "user");
        let token = reply.body["token"].as_str().unwrap();
        assert!(token.len() >= 43, "high-entropy token");
        assert!(
            token
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        );
        assert_eq!(reply.body["path"], format!("/invite/{token}"));
        let now = db::now_unix();
        assert!((reply.body["created_at"].as_i64().unwrap() - now).abs() <= 2);
        assert_eq!(
            reply.body["expires_at"].as_i64().unwrap() - reply.body["created_at"].as_i64().unwrap(),
            db::INVITE_TTL_SECONDS
        );

        let conn = h.state.db.lock().unwrap();
        let row = conn
            .query_row(
                "SELECT token_hash, role, inviter_id FROM invite_tokens WHERE id = ?1",
                [reply.body["id"].as_str().unwrap()],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(row.0, hash_invite_token(token));
        assert_eq!(row.1, "user");
        assert_eq!(row.2, h.admin_id);
    }

    #[tokio::test]
    async fn inviting_is_admin_only_and_cookie_only() {
        let h = harness();
        // Members and anonymous callers are refused.
        let member = call(
            &h,
            request(
                &h,
                Method::POST,
                "/api/v1/users/invites",
                LAN,
                Some(&h.member_session),
                true,
                Some(json!({ "role": "user" })),
                &[],
            ),
        )
        .await;
        assert_eq!(member.status, StatusCode::FORBIDDEN);
        let anon = call(
            &h,
            request(
                &h,
                Method::POST,
                "/api/v1/users/invites",
                LAN,
                None,
                false,
                Some(json!({ "role": "user" })),
                &[],
            ),
        )
        .await;
        assert_eq!(anon.status, StatusCode::UNAUTHORIZED);
        // Device tokens cannot use /api/v1/users* mutations, whatever their scopes.
        let device = call(
            &h,
            request(
                &h,
                Method::POST,
                "/api/v1/users/invites",
                LAN,
                None,
                false,
                Some(json!({ "role": "user" })),
                &[("authorization", &format!("Bearer {}", h.admin_device_token))],
            ),
        )
        .await;
        assert_eq!(device.status, StatusCode::FORBIDDEN);
        // Cookie-authenticated mutations still have the CSRF checks: missing
        // double-submit token, or a cross-site Origin, is refused.
        let no_csrf = call(
            &h,
            request(
                &h,
                Method::POST,
                "/api/v1/users/invites",
                LAN,
                Some(&h.admin_session),
                false,
                Some(json!({})),
                &[],
            ),
        )
        .await;
        assert_eq!(no_csrf.status, StatusCode::FORBIDDEN);
        let bad_origin = call(
            &h,
            request(
                &h,
                Method::POST,
                "/api/v1/users/invites",
                LAN,
                Some(&h.admin_session),
                true,
                Some(json!({})),
                &[("origin", "https://evil.example")],
            ),
        )
        .await;
        assert_eq!(bad_origin.status, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn role_defaults_to_member_and_other_roles_are_refused() {
        let h = harness();
        let admin_invite = create(&h, Some(json!({ "role": "admin" }))).await;
        assert_eq!(admin_invite.status, StatusCode::CREATED);
        assert_eq!(admin_invite.body["role"], "admin");
        for bad in [json!({ "role": "owner" }), json!({ "role": "ADMIN" })] {
            let reply = create(&h, Some(bad)).await;
            assert_eq!(reply.status, StatusCode::BAD_REQUEST);
            assert_eq!(reply.body["error"], "Choose Admin or Member.");
        }
    }

    #[tokio::test]
    async fn listing_shows_newest_first_with_creator_name_and_no_token() {
        let h = harness();
        assert_eq!(
            call(
                &h,
                request(
                    &h,
                    Method::GET,
                    "/api/v1/users/invites",
                    LAN,
                    Some(&h.admin_session),
                    true,
                    None,
                    &[]
                ),
            )
            .await
            .body["invites"],
            json!([])
        );
        let first = create(&h, Some(json!({ "role": "user" }))).await.body;
        let second = create(&h, Some(json!({ "role": "admin" }))).await.body;
        let reply = call(
            &h,
            request(
                &h,
                Method::GET,
                "/api/v1/users/invites",
                LAN,
                Some(&h.admin_session),
                true,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(reply.status, StatusCode::OK);
        let invites = reply.body["invites"].as_array().unwrap();
        assert_eq!(invites.len(), 2);
        assert_eq!(invites[0]["id"], second["id"]);
        assert_eq!(invites[0]["role"], "admin");
        assert_eq!(invites[0]["inviter_name"], "Max");
        assert_eq!(invites[1]["id"], first["id"]);
        assert_eq!(invites[1]["role"], "user");
        for invite in invites {
            assert!(invite.get("token").is_none());
            assert!(invite.get("token_hash").is_none());
            assert!(invite.get("path").is_none());
            assert!(invite["created_at"].is_number());
            assert!(invite["expires_at"].is_number());
        }
        // Members cannot list pending invitations.
        let member = call(
            &h,
            request(
                &h,
                Method::GET,
                "/api/v1/users/invites",
                LAN,
                Some(&h.member_session),
                true,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(member.status, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn cancelling_an_invite_kills_the_link_and_reports_missing_once() {
        let h = harness();
        let invite = create(&h, None).await.body;
        let token = invite["token"].as_str().unwrap();
        let cancel_uri = format!("/api/v1/users/invites/{}", invite["id"]);
        let member = call(
            &h,
            request(
                &h,
                Method::DELETE,
                &cancel_uri,
                LAN,
                Some(&h.member_session),
                true,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(member.status, StatusCode::FORBIDDEN);

        let ok = call(
            &h,
            request(
                &h,
                Method::DELETE,
                &cancel_uri,
                LAN,
                Some(&h.admin_session),
                true,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(ok.status, StatusCode::OK);
        assert_eq!(ok.body["ok"], true);

        let again = call(
            &h,
            request(
                &h,
                Method::DELETE,
                &cancel_uri,
                LAN,
                Some(&h.admin_session),
                true,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(again.status, StatusCode::NOT_FOUND);
        assert!(again.body["error"].as_str().is_some());
        let read = call(
            &h,
            request(
                &h,
                Method::GET,
                &format!("/api/v1/invites/{token}"),
                WAN,
                None,
                false,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(read.body, json!({ "valid": false }));
    }

    #[tokio::test]
    async fn public_read_shows_the_saved_luna_name_and_role_from_anywhere() {
        let h = harness();
        let invite = create(&h, Some(json!({ "role": "admin" }))).await.body;
        let token = invite["token"].as_str().unwrap();
        // Off-LAN peer with a foreign Origin and no device token: no gate.
        let reply = call(
            &h,
            request(
                &h,
                Method::GET,
                &format!("/api/v1/invites/{token}"),
                WAN,
                None,
                false,
                None,
                &[
                    ("origin", "https://example.org"),
                    ("host", "luna.example.org"),
                ],
            ),
        )
        .await;
        assert_eq!(reply.status, StatusCode::OK);
        assert_eq!(
            reply.body,
            json!({
                "valid": true,
                "role": "admin",
                "luna_name": "Luna",
            })
        );

        // Save the Luna's name the way /api/v1/setup does, then read again.
        crate::db::set_meta(
            &h.state.db.lock().unwrap(),
            "setup",
            &json!({ "name": "Kitchen", "setup_completed": true }).to_string(),
        )
        .unwrap();
        let named = call(
            &h,
            request(
                &h,
                Method::GET,
                &format!("/api/v1/invites/{token}"),
                WAN,
                None,
                false,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(named.body["luna_name"], "Kitchen");

        // Unknown and expired tokens reveal nothing beyond valid: false.
        let unknown = call(
            &h,
            request(
                &h,
                Method::GET,
                "/api/v1/invites/not-a-real-token",
                WAN,
                None,
                false,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(unknown.status, StatusCode::OK);
        assert_eq!(unknown.body, json!({ "valid": false }));
    }

    #[tokio::test]
    async fn redemption_creates_the_invited_role_and_signs_them_in() {
        let h = harness();
        let invite = create(&h, Some(json!({ "role": "admin" }))).await.body;
        let token = invite["token"].as_str().unwrap();
        let redeem = call(
            &h,
            request(
                &h,
                Method::POST,
                &format!("/api/v1/invites/{token}/redeem"),
                WAN,
                None,
                false,
                // A role in the body must never change the invite's role.
                Some(json!({
                    "display_name": "Sam Rivera",
                    "username": "sam",
                    "password": "a-Brand-new-p4ssphrase!",
                    "role": "user",
                })),
                &[
                    ("origin", "https://example.org"),
                    ("host", "luna.example.org"),
                ],
            ),
        )
        .await;
        assert_eq!(redeem.status, StatusCode::OK, "{}", redeem.body);
        assert_eq!(redeem.body["ok"], true);
        assert_eq!(redeem.body["username"], "sam");
        assert_eq!(redeem.body["display_name"], "Sam Rivera");
        assert_eq!(redeem.body["role"], "admin");
        assert!(redeem.body["id"].as_str().is_some());
        assert_eq!(
            redeem
                .headers
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        let cookies = cookies(&redeem);
        assert!(cookies.iter().any(|c| c.starts_with("luna_session=")));
        assert!(cookies.iter().any(|c| c.starts_with("luna_csrf=")));
        let session = cookies
            .iter()
            .find_map(|c| {
                c.strip_prefix("luna_session=")
                    .and_then(|s| s.split(';').next())
            })
            .unwrap();

        // The issued session authenticates immediately, and the invite is gone.
        let me = call(
            &h,
            request(
                &h,
                Method::GET,
                "/api/v1/auth/me",
                WAN,
                Some(session),
                false,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(me.status, StatusCode::OK);
        assert_eq!(me.body["username"], "sam");
        assert_eq!(me.body["role"], "admin");
        let read = call(
            &h,
            request(
                &h,
                Method::GET,
                &format!("/api/v1/invites/{token}"),
                WAN,
                None,
                false,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(read.body, json!({ "valid": false }));
        let invites = call(
            &h,
            request(
                &h,
                Method::GET,
                "/api/v1/users/invites",
                LAN,
                Some(&h.admin_session),
                true,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(invites.body["invites"], json!([]));
    }

    #[tokio::test]
    async fn redemption_rejects_bad_names_usernames_passwords_and_taken_handles() {
        let h = harness();
        let invite = create(&h, None).await.body;
        let token = invite["token"].as_str().unwrap();
        let uri = format!("/api/v1/invites/{token}/redeem");
        let redeem = |body: Value| async {
            call(
                &h,
                request(&h, Method::POST, &uri, WAN, None, false, Some(body), &[]),
            )
            .await
        };
        for body in [
            json!({ "display_name": "   ", "username": "newbie", "password": "a-Brand-new-p4ssphrase!" }),
            json!({ "display_name": "x".repeat(81), "username": "newbie", "password": "a-Brand-new-p4ssphrase!" }),
        ] {
            let bad = redeem(body).await;
            assert_eq!(bad.status, StatusCode::BAD_REQUEST);
            assert_eq!(bad.body["error"], "Names are 1-80 characters.");
        }
        let bad_user = redeem(json!({
            "display_name": "Newbie", "username": "a", "password": "a-Brand-new-p4ssphrase!"
        }))
        .await;
        assert_eq!(bad_user.status, StatusCode::BAD_REQUEST);
        assert_eq!(
            bad_user.body["error"],
            "Usernames are 3-32 letters, numbers, dots, dashes, or underscores."
        );
        let weak = redeem(json!({
            "display_name": "Newbie", "username": "newbie", "password": "short"
        }))
        .await;
        assert_eq!(weak.status, StatusCode::BAD_REQUEST);
        assert!(
            weak.body["error"]
                .as_str()
                .unwrap()
                .contains("12 characters")
        );
        let taken = redeem(json!({
            "display_name": "Newbie", "username": "max", "password": "a-Brand-new-p4ssphrase!"
        }))
        .await;
        assert_eq!(taken.status, StatusCode::CONFLICT);
        assert_eq!(
            taken.body["error"],
            "That username is already taken. Please choose another."
        );
        // The invite survives failed attempts so the person can fix their input.
        let ok = redeem(json!({
            "display_name": "Newbie", "username": "newbie", "password": "a-Brand-new-p4ssphrase!"
        }))
        .await;
        assert_eq!(ok.status, StatusCode::OK, "{}", ok.body);
        assert_eq!(ok.body["role"], "user");
    }

    #[tokio::test]
    async fn expired_invites_are_pruned_and_unusable() {
        let h = harness();
        let invite = create(&h, None).await.body;
        let token = invite["token"].as_str().unwrap();
        {
            let conn = h.state.db.lock().unwrap();
            conn.execute(
                "UPDATE invite_tokens SET expires_at = ?1 WHERE id = ?2",
                rusqlite::params![db::now_unix() - 1, invite["id"].as_str().unwrap()],
            )
            .unwrap();
        }
        let read = call(
            &h,
            request(
                &h,
                Method::GET,
                &format!("/api/v1/invites/{token}"),
                WAN,
                None,
                false,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(read.body, json!({ "valid": false }));
        let redeem = call(
            &h,
            request(
                &h,
                Method::POST,
                &format!("/api/v1/invites/{token}/redeem"),
                WAN,
                None,
                false,
                Some(json!({
                    "display_name": "Newbie", "username": "newbie", "password": "a-Brand-new-p4ssphrase!"
                })),
                &[],
            ),
        )
        .await;
        assert_eq!(redeem.status, StatusCode::NOT_FOUND);
        assert_eq!(redeem.body["error"], INVALID_INVITE_MESSAGE);
        let list = call(
            &h,
            request(
                &h,
                Method::GET,
                "/api/v1/users/invites",
                LAN,
                Some(&h.admin_session),
                true,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(list.body["invites"], json!([]));
        // Listing pruned the expired row.
        let count: i64 = h
            .state
            .db
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM invite_tokens", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[tokio::test]
    async fn two_redemptions_of_one_link_create_only_one_account() {
        let h = harness();
        let invite = create(&h, None).await.body;
        let token = invite["token"].as_str().unwrap();
        let uri = format!("/api/v1/invites/{token}/redeem");
        let a = call(
            &h,
            request(
                &h,
                Method::POST,
                &uri,
                WAN,
                None,
                false,
                Some(json!({
                    "display_name": "First", "username": "first", "password": "a-Brand-new-p4ssphrase!"
                })),
                &[],
            ),
        )
        .await;
        let b = call(
            &h,
            request(
                &h,
                Method::POST,
                &uri,
                WAN,
                None,
                false,
                Some(json!({
                    "display_name": "Second", "username": "second", "password": "a-Brand-new-p4ssphrase!"
                })),
                &[],
            ),
        )
        .await;
        assert_eq!(
            [a.status, b.status]
                .iter()
                .filter(|s| **s == StatusCode::OK)
                .count(),
            1
        );
        assert_eq!(
            [a.status, b.status]
                .iter()
                .filter(|s| **s == StatusCode::NOT_FOUND)
                .count(),
            1
        );
        assert_eq!(h.state.auth.count_users().unwrap(), 3);
        assert_eq!(
            h.state
                .db
                .lock()
                .unwrap()
                .query_row("SELECT COUNT(*) FROM invite_tokens", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn concurrent_redemptions_create_exactly_one_account() {
        let h = harness();
        let invite = create(&h, None).await.body;
        let token = invite["token"].as_str().unwrap();
        let uri = format!("/api/v1/invites/{token}/redeem");
        let mut handles = Vec::new();
        for i in 0..8 {
            let router = h.router.clone();
            let uri = uri.clone();
            let body = json!({
                "display_name": format!("Person {i}"),
                "username": format!("person{i}"),
                "password": "a-Brand-new-p4ssphrase!",
            });
            handles.push(tokio::spawn(async move {
                let mut req = HttpRequest::builder()
                    .method(Method::POST)
                    .uri(uri)
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap();
                req.extensions_mut().insert(ConnectInfo(addr(WAN)));
                let res = router.oneshot(req).await.unwrap();
                res.status()
            }));
        }
        let mut successes = 0;
        let mut not_found = 0;
        for handle in handles {
            match handle.await.unwrap() {
                StatusCode::OK => successes += 1,
                StatusCode::NOT_FOUND => not_found += 1,
                other => panic!("unexpected status {other}"),
            }
        }
        assert_eq!(successes, 1);
        assert_eq!(not_found, 7);
        assert_eq!(h.state.auth.count_users().unwrap(), 3);
    }

    #[tokio::test]
    async fn removing_an_admin_deletes_their_pending_invites() {
        let h = harness();
        let invite = create(&h, None).await.body;
        let token = invite["token"].as_str().unwrap();
        // A second Admin removes the first; their outstanding link dies too.
        let other = h
            .state
            .auth
            .register("Sam", "Sam", PASSWORD, "admin")
            .unwrap();
        let other_session = h.state.auth.issue(&other).unwrap();
        let reply = call(
            &h,
            request(
                &h,
                Method::DELETE,
                &format!("/api/v1/users/{}", h.admin_id),
                LAN,
                Some(&other_session),
                true,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(reply.status, StatusCode::OK, "{}", reply.body);
        let read = call(
            &h,
            request(
                &h,
                Method::GET,
                &format!("/api/v1/invites/{token}"),
                WAN,
                None,
                false,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(read.body, json!({ "valid": false }));
        let redeem = call(
            &h,
            request(
                &h,
                Method::POST,
                &format!("/api/v1/invites/{token}/redeem"),
                WAN,
                None,
                false,
                Some(json!({
                    "display_name": "Newbie", "username": "newbie", "password": "a-Brand-new-p4ssphrase!"
                })),
                &[],
            ),
        )
        .await;
        assert_eq!(redeem.status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn first_admin_registration_gate_is_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        let drive_manager = Arc::new(DriveManager::new(shared_mock(), dir.path()));
        let state = AppState::new(conn, drive_manager, dir.path());
        let router = crate::api::router()
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state.clone());
        async fn post_register(router: axum::Router, ip: &str, body: Value) -> StatusCode {
            let mut req = HttpRequest::builder()
                .method(Method::POST)
                .uri("/api/v1/auth/register")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(addr(ip)));
            router.oneshot(req).await.unwrap().status()
        }
        // An off-LAN first account still needs the device token.
        assert_eq!(
            post_register(
                router.clone(),
                WAN,
                json!({ "username": "max", "password": PASSWORD })
            )
            .await,
            StatusCode::FORBIDDEN
        );
        // A wrong device token from a remote peer never wins.
        assert_eq!(
            post_register(
                router.clone(),
                WAN,
                json!({
                    "username": "max", "password": PASSWORD,
                    "device_token": "AAAAAAAAAAAAAAAAAAAA"
                })
            )
            .await,
            StatusCode::FORBIDDEN
        );
        // On the LAN, first registration still works.
        assert_eq!(
            post_register(
                router,
                LAN,
                json!({ "username": "max", "password": PASSWORD })
            )
            .await,
            StatusCode::OK
        );
        assert_eq!(state.auth.count_users().unwrap(), 1);
    }

    #[tokio::test]
    async fn public_invite_routes_are_rate_limited_without_touching_login_buckets() {
        let h = harness();
        let mut last = None;
        for _ in 0..30 {
            let reply = call(
                &h,
                request(
                    &h,
                    Method::GET,
                    "/api/v1/invites/nonexistent",
                    WAN,
                    None,
                    false,
                    None,
                    &[],
                ),
            )
            .await;
            assert_eq!(reply.status, StatusCode::OK);
            last = Some(reply);
        }
        assert_eq!(last.unwrap().body, json!({ "valid": false }));
        let limited = call(
            &h,
            request(
                &h,
                Method::GET,
                "/api/v1/invites/nonexistent",
                WAN,
                None,
                false,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(limited.status, StatusCode::TOO_MANY_REQUESTS);
        // Another address still has its own budget.
        let other_ip = call(
            &h,
            request(
                &h,
                Method::GET,
                "/api/v1/invites/nonexistent",
                "203.0.113.10",
                None,
                false,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(other_ip.status, StatusCode::OK);
        // The separate login limiter was never spent by invite traffic.
        let login = call(
            &h,
            request(
                &h,
                Method::POST,
                "/api/v1/auth/login",
                WAN,
                None,
                false,
                Some(json!({ "username": "max", "password": PASSWORD })),
                &[],
            ),
        )
        .await;
        assert_eq!(login.status, StatusCode::OK);
    }

    #[tokio::test]
    async fn factory_reset_clears_pending_invites() {
        let h = harness();
        let invite = create(&h, None).await;
        assert_eq!(invite.status, StatusCode::CREATED, "{}", invite.body);
        db::factory_reset(&h.state.db.lock().unwrap()).unwrap();
        let count = h
            .state
            .db
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM invite_tokens", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap();
        assert_eq!(count, 0);
        let read = call(
            &h,
            request(
                &h,
                Method::GET,
                &format!("/api/v1/invites/{}", invite.body["token"].as_str().unwrap()),
                WAN,
                None,
                false,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(read.body, json!({ "valid": false }));
        // After a factory reset, no stale invite can mint the first account.
        let redeem = call(
            &h,
            request(
                &h,
                Method::POST,
                &format!("/api/v1/invites/{}/redeem", invite.body["token"].as_str().unwrap()),
                WAN,
                None,
                false,
                Some(json!({
                    "display_name": "Newbie", "username": "newbie", "password": "a-Brand-new-p4ssphrase!"
                })),
                &[],
            ),
        )
        .await;
        assert_eq!(redeem.status, StatusCode::NOT_FOUND);
        assert_eq!(h.state.auth.count_users().unwrap(), 0);
    }

    #[test]
    fn public_invite_route_matches_only_the_two_public_paths() {
        use axum::http::Method;
        assert!(public_invite_route(&Method::GET, "/api/v1/invites/abc"));
        assert!(public_invite_route(&Method::HEAD, "/api/v1/invites/abc"));
        assert!(public_invite_route(
            &Method::POST,
            "/api/v1/invites/abc/redeem"
        ));
        for (method, path) in [
            (Method::GET, "/api/v1/invites/"),
            (Method::GET, "/api/v1/invites/abc/def"),
            (Method::GET, "/api/v1/invites/abc/redeem"),
            (Method::POST, "/api/v1/invites/abc"),
            (Method::POST, "/api/v1/invites//redeem"),
            (Method::POST, "/api/v1/invites/abc/other/redeem"),
            (Method::DELETE, "/api/v1/users/invites/id"),
            (Method::POST, "/api/v1/users/invites"),
        ] {
            assert!(
                !public_invite_route(&method, path),
                "{method} {path} must stay under the normal auth and CSRF rules"
            );
        }
    }

    #[tokio::test]
    async fn device_tokens_cannot_open_or_redeem_invites_even_without_file_scope() {
        let h = harness();
        let invite = create(&h, Some(json!({ "role": "admin" }))).await.body;
        let token = invite["token"].as_str().unwrap();
        // A companion app with zero scopes (no file access at all).
        let admin = db::get_user(&h.state.db.lock().unwrap(), &h.admin_id)
            .unwrap()
            .unwrap();
        let scoped = h
            .state
            .auth
            .issue_device_token_with_scopes(&admin, 0)
            .unwrap();
        let auth = format!("Bearer {scoped}");
        let read = call(
            &h,
            request(
                &h,
                Method::GET,
                &format!("/api/v1/invites/{token}"),
                WAN,
                None,
                false,
                None,
                &[("authorization", &auth)],
            ),
        )
        .await;
        assert_eq!(read.status, StatusCode::FORBIDDEN);
        assert_eq!(
            read.body["error"],
            "Open invitation links in a browser instead."
        );
        assert_no_store(&read);
        let redeem = call(
            &h,
            request(
                &h,
                Method::POST,
                &format!("/api/v1/invites/{token}/redeem"),
                WAN,
                None,
                false,
                Some(json!({
                    "display_name": "Sam", "username": "sam",
                    "password": "a-Brand-new-p4ssphrase!"
                })),
                &[("authorization", &auth)],
            ),
        )
        .await;
        assert_eq!(redeem.status, StatusCode::FORBIDDEN);
        assert_eq!(
            redeem.body["error"],
            "Open invitation links in a browser instead."
        );
        assert_no_store(&redeem);
        assert_eq!(h.state.auth.count_users().unwrap(), 2);
        // The link still works for the person who actually received it.
        let ok = call(
            &h,
            request(
                &h,
                Method::GET,
                &format!("/api/v1/invites/{token}"),
                WAN,
                None,
                false,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(ok.body["valid"], true);
    }

    #[tokio::test]
    async fn device_tokens_cannot_list_invites_on_any_method() {
        let h = harness();
        let invite = create(&h, None).await.body;
        // Even a full-scope device token cannot read pending invitation links.
        let auth = format!("Bearer {}", h.admin_device_token);
        let listed = call(
            &h,
            request(
                &h,
                Method::GET,
                "/api/v1/users/invites",
                LAN,
                None,
                false,
                None,
                &[("authorization", &auth)],
            ),
        )
        .await;
        assert_eq!(listed.status, StatusCode::FORBIDDEN);
        assert_eq!(
            listed.body["error"],
            "Open Luna in a browser to manage invitations."
        );
        assert_no_store(&listed);
        let cancelled = call(
            &h,
            request(
                &h,
                Method::DELETE,
                &format!("/api/v1/users/invites/{}", invite["id"]),
                LAN,
                None,
                false,
                None,
                &[("authorization", &auth)],
            ),
        )
        .await;
        assert_eq!(cancelled.status, StatusCode::FORBIDDEN);
        assert_eq!(
            cancelled.body["error"],
            "Open Luna in a browser to manage invitations."
        );
        // An Admin's browser cookie still lists the pending invitation.
        let cookie_list = call(
            &h,
            request(
                &h,
                Method::GET,
                "/api/v1/users/invites",
                LAN,
                Some(&h.admin_session),
                true,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(cookie_list.status, StatusCode::OK);
        assert_eq!(cookie_list.body["invites"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn every_invite_response_is_never_cacheable_including_create_and_errors() {
        let h = harness();
        let created = create(&h, None).await;
        assert_eq!(created.status, StatusCode::CREATED);
        assert_no_store(&created);
        let token = created.body["token"].as_str().unwrap();
        let cancel_uri = format!("/api/v1/users/invites/{}", created.body["id"]);

        let listed = call(
            &h,
            request(
                &h,
                Method::GET,
                "/api/v1/users/invites",
                LAN,
                Some(&h.admin_session),
                true,
                None,
                &[],
            ),
        )
        .await;
        assert_no_store(&listed);
        let bad_role = create(&h, Some(json!({ "role": "owner" }))).await;
        assert_eq!(bad_role.status, StatusCode::BAD_REQUEST);
        assert_no_store(&bad_role);
        let read = call(
            &h,
            request(
                &h,
                Method::GET,
                &format!("/api/v1/invites/{token}"),
                WAN,
                None,
                false,
                None,
                &[],
            ),
        )
        .await;
        assert_no_store(&read);
        let bad_redeem = call(
            &h,
            request(
                &h,
                Method::POST,
                &format!("/api/v1/invites/{token}/redeem"),
                WAN,
                None,
                false,
                Some(json!({
                    "display_name": "Newbie", "username": "newbie", "password": "short"
                })),
                &[],
            ),
        )
        .await;
        assert_eq!(bad_redeem.status, StatusCode::BAD_REQUEST);
        assert_no_store(&bad_redeem);

        let cancelled = call(
            &h,
            request(
                &h,
                Method::DELETE,
                &cancel_uri,
                LAN,
                Some(&h.admin_session),
                true,
                None,
                &[],
            ),
        )
        .await;
        assert_no_store(&cancelled);
        let missing = call(
            &h,
            request(
                &h,
                Method::DELETE,
                &cancel_uri,
                LAN,
                Some(&h.admin_session),
                true,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(missing.status, StatusCode::NOT_FOUND);
        assert_no_store(&missing);

        // Rate-limit answers carry it too.
        for _ in 0..30 {
            let allowed = call(
                &h,
                request(
                    &h,
                    Method::GET,
                    "/api/v1/invites/nonexistent",
                    "203.0.113.20",
                    None,
                    false,
                    None,
                    &[],
                ),
            )
            .await;
            assert_eq!(allowed.status, StatusCode::OK);
        }
        let refused = call(
            &h,
            request(
                &h,
                Method::GET,
                "/api/v1/invites/nonexistent",
                "203.0.113.20",
                None,
                false,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);
        assert_no_store(&refused);
    }

    #[tokio::test]
    async fn public_rate_limit_runs_before_body_extraction_and_ignores_spoofed_forwarding() {
        let h = harness();
        // Even broken JSON bodies spend the budget: the limiter is middleware,
        // not code inside the handler after `Json<RedeemBody>` extraction.
        for i in 0..30 {
            let forwarded_ip = format!("198.51.100.{}", i + 1);
            let mut req = HttpRequest::builder()
                .method(Method::POST)
                .uri("/api/v1/invites/nonexistent/redeem")
                .header("content-type", "application/json")
                .header("x-forwarded-for", &forwarded_ip)
                .body(Body::from("not json"))
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(addr(WAN)));
            let reply = call(&h, req).await;
            assert_eq!(reply.status, StatusCode::BAD_REQUEST, "request {i}");
        }
        // A remote peer cannot mint a fresh bucket with forwarding headers.
        let refused = call(
            &h,
            request(
                &h,
                Method::POST,
                "/api/v1/invites/nonexistent/redeem",
                WAN,
                None,
                false,
                None,
                &[("x-forwarded-for", "198.51.100.250")],
            ),
        )
        .await;
        assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);
        assert_no_store(&refused);
        // The same header from a loopback peer (the Connect tunnel) does get
        // its own bucket, so tunneled visitors are not lumped together.
        let tunneled = call(
            &h,
            request(
                &h,
                Method::GET,
                "/api/v1/invites/nonexistent",
                "127.0.0.1",
                None,
                false,
                None,
                &[("cf-connecting-ip", "198.51.100.77")],
            ),
        )
        .await;
        assert_eq!(tunneled.status, StatusCode::OK);
    }

    #[tokio::test]
    async fn demoting_an_admin_kills_their_pending_invites() {
        let h = harness();
        let invite = create(&h, Some(json!({ "role": "admin" }))).await.body;
        let token = invite["token"].as_str().unwrap();
        let other = h
            .state
            .auth
            .register("Sam", "Sam", PASSWORD, "admin")
            .unwrap();
        let other_session = h.state.auth.issue(&other).unwrap();
        let demote = call(
            &h,
            request(
                &h,
                Method::PATCH,
                &format!("/api/v1/users/{}", h.admin_id),
                LAN,
                Some(&other_session),
                true,
                Some(json!({ "role": "user" })),
                &[],
            ),
        )
        .await;
        assert_eq!(demote.status, StatusCode::OK, "{}", demote.body);
        let read = call(
            &h,
            request(
                &h,
                Method::GET,
                &format!("/api/v1/invites/{token}"),
                WAN,
                None,
                false,
                None,
                &[],
            ),
        )
        .await;
        assert_eq!(read.body, json!({ "valid": false }));
        let redeem = call(
            &h,
            request(
                &h,
                Method::POST,
                &format!("/api/v1/invites/{token}/redeem"),
                WAN,
                None,
                false,
                Some(json!({
                    "display_name": "Newbie", "username": "newbie",
                    "password": "a-Brand-new-p4ssphrase!"
                })),
                &[],
            ),
        )
        .await;
        assert_eq!(redeem.status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn an_unprovisioned_luna_cannot_be_claimed_through_a_stale_invite() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("luna.db")).unwrap();
        let drive_manager = Arc::new(DriveManager::new(shared_mock(), dir.path()));
        let state = AppState::new(conn, drive_manager, dir.path());
        let router = crate::api::router()
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state.clone());
        let token = "handseeded-stale-invite-token";
        let now = db::now_unix();
        db::insert_invite(
            &state.db.lock().unwrap(),
            "stale-id",
            &hash_invite_token(token),
            "admin",
            "gone-admin",
            now,
            now + db::INVITE_TTL_SECONDS,
        )
        .unwrap();

        let mut read_req = HttpRequest::builder()
            .method(Method::GET)
            .uri(format!("/api/v1/invites/{token}"))
            .body(Body::empty())
            .unwrap();
        read_req.extensions_mut().insert(ConnectInfo(addr(WAN)));
        let read = router.clone().oneshot(read_req).await.unwrap();
        assert_eq!(read.status(), StatusCode::OK);
        assert_eq!(
            serde_json::from_slice::<Value>(
                &axum::body::to_bytes(read.into_body(), 1 << 20)
                    .await
                    .unwrap()
            )
            .unwrap(),
            json!({ "valid": false })
        );

        let mut redeem_req = HttpRequest::builder()
            .method(Method::POST)
            .uri(format!("/api/v1/invites/{token}/redeem"))
            .header("content-type", "application/json")
            .body(Body::from(
                json!({
                    "display_name": "First", "username": "first",
                    "password": "a-Brand-new-p4ssphrase!"
                })
                .to_string(),
            ))
            .unwrap();
        redeem_req.extensions_mut().insert(ConnectInfo(addr(WAN)));
        let redeem = router.oneshot(redeem_req).await.unwrap();
        assert_eq!(redeem.status(), StatusCode::NOT_FOUND);
        assert_eq!(state.auth.count_users().unwrap(), 0);
    }

    #[test]
    fn failed_session_issuance_rolls_back_the_redemption() {
        let h = harness();
        let token = "session-signing-must-fail";
        let id = Uuid::new_v4().to_string();
        let now = db::now_unix();
        {
            let conn = h.state.db.lock().unwrap();
            db::insert_invite(
                &conn,
                &id,
                &hash_invite_token(token),
                "admin",
                &h.admin_id,
                now,
                now + db::INVITE_TTL_SECONDS,
            )
            .unwrap();
        }
        let err = {
            let conn = h.state.db.lock().unwrap();
            db::redeem_invite(
                &conn,
                &hash_invite_token(token),
                &Uuid::new_v4().to_string(),
                "newadmin",
                "New Admin",
                "hash",
                |_| Err(anyhow::anyhow!("signing key unavailable")),
            )
        };
        assert!(matches!(err, Err(RedeemInviteError::Db(_))));
        assert_eq!(h.state.auth.count_users().unwrap(), 2);
        assert!(
            db::get_invite_by_token_hash(&h.state.db.lock().unwrap(), &hash_invite_token(token))
                .unwrap()
                .is_some()
        );
    }

    #[tokio::test]
    async fn redemption_reports_when_the_breach_check_could_not_answer() {
        // Hold the global HIBP test lock and point the endpoint at a closed
        // port, so no other test's stub can answer during this redemption.
        // Restore the URL and release the lock before asserting, so a failing
        // assertion cannot poison the shared mutex for other HIBP tests.
        let guard = crate::hibp::TEST_LOCK.lock().unwrap();
        struct UrlReset;
        impl Drop for UrlReset {
            fn drop(&mut self) {
                crate::hibp::set_hibp_range_url("");
            }
        }
        let reset = UrlReset;
        crate::hibp::set_hibp_range_url("http://127.0.0.1:1/range/");
        let h = harness();
        let invite = create(&h, None).await.body;
        let redeem = call(
            &h,
            request(
                &h,
                Method::POST,
                &format!(
                    "/api/v1/invites/{}/redeem",
                    invite["token"].as_str().unwrap()
                ),
                WAN,
                None,
                false,
                Some(json!({
                    "display_name": "Newbie", "username": "newbie",
                    "password": "a-Brand-new-p4ssphrase!"
                })),
                &[],
            ),
        )
        .await;
        drop(reset);
        drop(guard);
        assert_eq!(redeem.status, StatusCode::OK, "{}", redeem.body);
        assert_eq!(
            redeem.body["warning"],
            crate::hibp::BREACH_CHECK_UNAVAILABLE_MESSAGE
        );
    }
}

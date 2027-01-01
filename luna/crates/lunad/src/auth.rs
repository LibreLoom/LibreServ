//! Authentication: argon2 password hashing + signed session JWTs.
//!
//! Luna is LAN-first, but every data API still requires a session. Public
//! paths are limited to health, login/register-when-empty, setup state, and
//! the SPA shell.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use argon2::password_hash::rand_core::{OsRng, RngCore};
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use uuid::Uuid;

use crate::AppState;
use crate::api::response::json_error;
use crate::db::{self, UserRow};

pub const SESSION_COOKIE: &str = "luna_session";
pub const SESSION_TTL_SECONDS: i64 = 60 * 60 * 24 * 7;
pub const CSRF_COOKIE: &str = "luna_csrf";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Claims {
    pub sub: String,
    pub username: String,
    pub role: String,
    pub exp: i64,
    /// Bumped in SQLite to invalidate every browser session for that person.
    #[serde(default)]
    pub tv: i64,
}

/// Short-lived bridge token for Document Server file fetch/save.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OfficeClaims {
    pub typ: String,
    pub sub: String,
    pub drive_id: String,
    pub path: String,
    pub write: bool,
    pub exp: i64,
    /// Bundle key this token may serve — set on scoped session tokens so a
    /// token minted for one document can't read or write another's bundle.
    #[serde(default)]
    pub key: Option<String>,
    /// Per-open bundle credential path — two opens sharing one document key
    /// get different bundle URLs and cookie paths.
    #[serde(default)]
    pub bundle_id: Option<String>,
    /// Share link this token was minted through (guest sessions).
    #[serde(default)]
    pub link_id: Option<String>,
    /// blake3 of the link's password hash at mint time — rotating or removing
    /// the password invalidates every outstanding guest office token.
    #[serde(default)]
    pub link_revision: Option<String>,
    /// The user's `token_version` at mint time. "Sign out everywhere", a
    /// password change and the Admin reset all bump it; a token minted
    /// before that must not renew itself. Guest tokens keep using
    /// `link_revision`.
    #[serde(default)]
    pub tv: i64,
    /// History preview tokens: the live document key whose temporary preview
    /// bundle this token serves, plus the snapshot version in that bundle.
    #[serde(default)]
    pub preview_of: Option<String>,
    #[serde(default)]
    pub preview_version: Option<i64>,
}

/// Proof that a guest supplied a password-protected link's password.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LinkClaims {
    pub typ: String,
    pub lid: String,
    pub exp: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CurrentUser {
    pub id: String,
    pub username: String,
    pub role: String,
}

impl CurrentUser {
    pub fn id(&self) -> &str {
        &self.id
    }
}

pub const TOKEN_ROTATION_HEADER: &str = "x-luna-token-rotation";
pub const TOKEN_ROTATE_REQUEST_HEADER: &str = "x-luna-rotate-token";
pub const TOKEN_REUSED_MESSAGE: &str = "This app needs to sign in again.";

/// Concurrent in-flight requests and retries after a dropped response may still
/// carry the just-rotated predecessor. Hand back its replacement for this short
/// window instead of treating normal concurrency as token theft.
const ROTATION_GRACE: std::time::Duration = std::time::Duration::from_secs(60);

type RotationGrace = HashMap<String, (String, std::time::Instant)>;

fn rotation_grace() -> &'static Mutex<RotationGrace> {
    static GRACE: OnceLock<Mutex<RotationGrace>> = OnceLock::new();
    GRACE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn remember_rotated_predecessor(old_hash: &str, new_token: &str) {
    if let Ok(mut grace) = rotation_grace().lock() {
        if grace.len() >= 4096 {
            grace.retain(|_, (_, at)| at.elapsed() < ROTATION_GRACE);
            if grace.len() >= 4096 {
                let mut oldest: Vec<(std::time::Instant, String)> = grace
                    .iter()
                    .map(|(hash, (_, at))| (*at, hash.clone()))
                    .collect();
                oldest.sort_by_key(|(at, _)| *at);
                for (_, hash) in oldest.into_iter().take(128) {
                    grace.remove(&hash);
                }
            }
        }
        grace.insert(
            old_hash.to_string(),
            (new_token.to_string(), std::time::Instant::now()),
        );
    }
}

fn rotated_predecessor(old_hash: &str) -> Option<String> {
    let grace = rotation_grace().lock().ok()?;
    let (token, at) = grace.get(old_hash)?;
    (at.elapsed() < ROTATION_GRACE).then(|| token.clone())
}

/// Simulate a reuse after the grace window without sleeping 60 seconds.
#[cfg(test)]
pub fn forget_rotated_predecessor(old_hash: &str) {
    if let Ok(mut grace) = rotation_grace().lock() {
        grace.remove(old_hash);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceTokenContext {
    pub token_id: String,
    pub chain_id: String,
    pub scopes: i64,
    pub last_used_at: i64,
    /// Fresh token to hand back in `X-Luna-Token-Rotation` when this request
    /// redeemed an enrollment code or rotated the token.
    pub rotated_token: Option<String>,
    /// This request was the first use of an enrollment code, so its coarse
    /// activity is "Set up another app".
    pub enrolled_redeemed: bool,
    /// This request replayed a just-rotated predecessor during the grace
    /// window; no extra activity row should be logged for it.
    pub grace_replay: bool,
}

impl DeviceTokenContext {
    pub fn can_access_files(&self) -> bool {
        self.scopes & db::SCOPE_FILES != 0
    }
    pub fn can_manage_other_apps(&self) -> bool {
        self.scopes & db::SCOPE_TOKENS_MANAGE != 0
    }
}

#[derive(Debug, thiserror::Error)]
pub enum AuthError {
    #[error("That username or password is wrong.")]
    BadLogin,
    #[error("Usernames are 3-32 letters, numbers, dots, dashes, or underscores.")]
    BadUsername,
    #[error("{0}")]
    PasswordPolicy(String),
    #[error("That username is already taken.")]
    Taken,
    #[error("Only an Admin can do that.")]
    Forbidden,
    #[error("Sign in to Luna first.")]
    Unauthenticated,
    #[error("This app needs to sign in again.")]
    TokenReused,
    #[error("{0}")]
    Db(#[source] anyhow::Error),
    #[error("{0}")]
    Token(String),
}

/// jsonwebtoken's default leeway, kept so existing sessions keep the same
/// grace period after a clock-step or a slow request.
const JWT_LEEWAY_SECONDS: i64 = 60;

/// HS256 is the only JWT algorithm Luna issues or accepts. The algorithm is
/// pinned on both sides, so a token cannot change it to `none` or an asymmetric
/// algorithm and make the verifier use the wrong key type.
fn jwt_encode<T: Serialize>(key: &[u8], claims: &T) -> Result<String, AuthError> {
    let header = serde_json::json!({"alg": "HS256", "typ": "JWT"});
    let header = URL_SAFE_NO_PAD
        .encode(serde_json::to_vec(&header).map_err(|e| AuthError::Token(e.to_string()))?);
    let payload = URL_SAFE_NO_PAD
        .encode(serde_json::to_vec(claims).map_err(|e| AuthError::Token(e.to_string()))?);
    let signing_input = format!("{header}.{payload}");
    let mut mac =
        Hmac::<Sha256>::new_from_slice(key).map_err(|e| AuthError::Token(e.to_string()))?;
    mac.update(signing_input.as_bytes());
    let signature = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    Ok(format!("{signing_input}.{signature}"))
}

fn jwt_decode<T: serde::de::DeserializeOwned>(
    key: &[u8],
    token: &str,
    now: i64,
) -> Result<T, AuthError> {
    let mut parts = token.split('.');
    let (Some(header_b64), Some(payload_b64), Some(signature_b64), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(AuthError::Token("malformed token".into()));
    };
    let header: serde_json::Value = serde_json::from_slice(
        &URL_SAFE_NO_PAD
            .decode(header_b64)
            .map_err(|e| AuthError::Token(e.to_string()))?,
    )
    .map_err(|e| AuthError::Token(e.to_string()))?;
    if header.get("alg").and_then(serde_json::Value::as_str) != Some("HS256") {
        return Err(AuthError::Token("unsupported token algorithm".into()));
    }

    let mut mac =
        Hmac::<Sha256>::new_from_slice(key).map_err(|e| AuthError::Token(e.to_string()))?;
    mac.update(format!("{header_b64}.{payload_b64}").as_bytes());
    let signature = URL_SAFE_NO_PAD
        .decode(signature_b64)
        .map_err(|e| AuthError::Token(e.to_string()))?;
    mac.verify_slice(&signature)
        .map_err(|_| AuthError::Token("bad token signature".into()))?;

    let claims: serde_json::Value = serde_json::from_slice(
        &URL_SAFE_NO_PAD
            .decode(payload_b64)
            .map_err(|e| AuthError::Token(e.to_string()))?,
    )
    .map_err(|e| AuthError::Token(e.to_string()))?;
    let exp = claims
        .get("exp")
        .and_then(serde_json::Value::as_i64)
        .ok_or_else(|| AuthError::Token("token has no expiry".into()))?;
    if exp.saturating_add(JWT_LEEWAY_SECONDS) < now {
        return Err(AuthError::Token("token expired".into()));
    }
    serde_json::from_value(claims).map_err(|e| AuthError::Token(e.to_string()))
}

#[derive(Clone)]
pub struct AuthService {
    db: Arc<crate::Db>,
    secret: Arc<Mutex<Vec<u8>>>,
    data_dir: std::path::PathBuf,
}

impl AuthService {
    pub fn new(db: Arc<crate::Db>, secret: Vec<u8>, data_dir: std::path::PathBuf) -> Self {
        Self {
            db,
            secret: Arc::new(Mutex::new(secret)),
            data_dir,
        }
    }

    fn signing_key(&self) -> Vec<u8> {
        self.secret.lock().unwrap().clone()
    }
    pub fn reload_secret(&self, secret: Vec<u8>) {
        *self.secret.lock().unwrap() = secret;
    }
    pub fn data_dir(&self) -> &std::path::Path {
        &self.data_dir
    }

    /// Create a user. The first user is always an admin, regardless of caller.
    pub fn register(
        &self,
        username: &str,
        display_name: &str,
        password: &str,
        requested_role: &str,
    ) -> Result<UserRow, AuthError> {
        self.register_with_breach_check(username, display_name, password, requested_role)
            .map(|(user, _)| user)
    }

    /// Create a user and say whether the breach service could answer.
    ///
    /// A service that cannot answer leaves the password unchecked — the
    /// caller reports that instead of letting it pass silently. This trusted
    /// entry point is for the Admin-approved users route and internal setup;
    /// anonymous network registration uses `register_first_admin_with_breach_check`.
    pub fn register_with_breach_check(
        &self,
        username: &str,
        display_name: &str,
        password: &str,
        requested_role: &str,
    ) -> Result<(UserRow, crate::hibp::BreachCheck), AuthError> {
        self.register_authorized(username, display_name, password, requested_role, false)
    }

    /// Create the first Admin, but only if the user table is still empty when
    /// the database lock is acquired. The API's earlier anonymous check is only
    /// an optimization; this is the authorization/insertion fence.
    pub fn register_first_admin_with_breach_check(
        &self,
        username: &str,
        display_name: &str,
        password: &str,
    ) -> Result<(UserRow, crate::hibp::BreachCheck), AuthError> {
        self.register_authorized(username, display_name, password, "admin", true)
    }

    fn register_authorized(
        &self,
        username: &str,
        display_name: &str,
        password: &str,
        requested_role: &str,
        first_admin_only: bool,
    ) -> Result<(UserRow, crate::hibp::BreachCheck), AuthError> {
        let username = normalize_username(username)?;
        let display_name = display_name.trim();
        // Characters, not bytes: the API promises "1-80 characters", and a
        // name in a non-Latin script must not fall through to the username
        // message.
        if display_name.is_empty() || display_name.chars().count() > 80 {
            return Err(AuthError::BadUsername);
        }
        if let Err(err) = crate::password::validate_password(password) {
            return Err(AuthError::PasswordPolicy(err.message().into()));
        }
        let breach = crate::hibp::check_password_breach(password);
        if breach == crate::hibp::BreachCheck::Breached {
            return Err(AuthError::PasswordPolicy(
                crate::hibp::BREACHED_PASSWORD_MESSAGE.into(),
            ));
        }

        let conn = self
            .db
            .lock()
            .map_err(|_| AuthError::Db(anyhow::anyhow!("db busy")))?;
        if db::get_user_by_username(&conn, &username)
            .map_err(AuthError::Db)?
            .is_some()
        {
            return Err(AuthError::Taken);
        }
        let user_count = db::count_users(&conn).map_err(AuthError::Db)?;
        if first_admin_only && user_count != 0 {
            return Err(AuthError::Forbidden);
        }
        let role = if user_count == 0 {
            "admin".to_string()
        } else {
            match requested_role {
                "admin" | "user" => requested_role.to_string(),
                _ => "user".to_string(),
            }
        };
        let hash = hash_password(password)?;
        let id = Uuid::new_v4().to_string();
        db::insert_user(&conn, &id, &username, display_name, &hash, &role)
            .map_err(AuthError::Db)?;
        let user = db::get_user(&conn, &id)
            .map_err(AuthError::Db)?
            .ok_or(AuthError::Db(anyhow::anyhow!(
                "user not found after insert"
            )))?;
        Ok((user, breach))
    }

    pub fn login(&self, username: &str, password: &str) -> Result<(UserRow, String), AuthError> {
        let username = username_lookup_key(username);
        let conn = self
            .db
            .lock()
            .map_err(|_| AuthError::Db(anyhow::anyhow!("db busy")))?;
        let Some(user) = db::get_user_by_username(&conn, &username).map_err(AuthError::Db)? else {
            // Unknown names still pay the Argon2 cost so a probe can't tell
            // "no such user" from "wrong password" by timing alone.
            if let Ok(parsed) = PasswordHash::new(UNKNOWN_USER_PASSWORD_HASH) {
                let _ = verify_password_hash(password, &parsed);
            }
            return Err(AuthError::BadLogin);
        };
        let parsed = PasswordHash::new(&user.password_hash).map_err(|_| AuthError::BadLogin)?;
        verify_password_hash(password, &parsed)?;
        let token = self.issue(&user)?;
        Ok((user, token))
    }

    pub fn verify(&self, token: &str) -> Result<CurrentUser, AuthError> {
        let claims: Claims = jwt_decode(&self.signing_key(), token, crate::db::now_unix())?;
        let conn = self
            .db
            .lock()
            .map_err(|_| AuthError::Db(anyhow::anyhow!("db busy")))?;
        let Some(row) = db::get_user(&conn, &claims.sub).map_err(AuthError::Db)? else {
            return Err(AuthError::Unauthenticated);
        };
        if row.token_version != claims.tv {
            return Err(AuthError::Unauthenticated);
        }
        Ok(CurrentUser {
            id: row.id,
            username: row.username,
            role: row.role,
        })
    }

    /// Resolve a request's credentials to a current user.
    ///
    /// `Authorization` (Bearer or WebDAV Basic) accepts device tokens only,
    /// never session JWTs. Cookies carry browser sessions and are checked only
    /// when no `Authorization` header is present.
    pub fn resolve_auth_from_headers(
        &self,
        headers: &HeaderMap,
    ) -> Result<Option<(CurrentUser, Option<DeviceTokenContext>)>, AuthError> {
        if let Some(raw) = authorization_token(headers) {
            let rotate_requested = headers
                .get(TOKEN_ROTATE_REQUEST_HEADER)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.trim() == "1");
            return self
                .resolve_device_token(&raw, rotate_requested)
                .map(|opt| opt.map(|(user, ctx)| (user, Some(ctx))));
        }
        if headers.get(axum::http::header::AUTHORIZATION).is_some() {
            return Ok(None);
        }
        // A browser can hold two same-name cookies from different domains and
        // sends the older one first, so a planted parent-domain cookie must not
        // mask the real host-only one: try each in turn.
        for raw in session_cookie_tokens(headers) {
            if let Ok(user) = self.verify(&raw) {
                return Ok(Some((user, None)));
            }
        }
        Ok(None)
    }

    pub fn resolve_from_headers(
        &self,
        headers: &HeaderMap,
    ) -> Result<Option<CurrentUser>, AuthError> {
        self.resolve_auth_from_headers(headers)
            .map(|opt| opt.map(|(u, _)| u))
    }

    /// Resolve a device token context without header-driven rotation.
    pub fn verify_device_token_ctx(
        &self,
        token: &str,
    ) -> Result<Option<(CurrentUser, DeviceTokenContext)>, AuthError> {
        self.resolve_device_token(token, false)
    }

    fn resolve_device_token(
        &self,
        token: &str,
        rotate_requested: bool,
    ) -> Result<Option<(CurrentUser, DeviceTokenContext)>, AuthError> {
        let token_hash = hash_device_token(token);
        let conn = self
            .db
            .lock()
            .map_err(|_| AuthError::Db(anyhow::anyhow!("db busy")))?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| AuthError::Db(e.into()))?;
        let now = db::now_unix();
        let Some(mut active) =
            db::get_device_token_by_hash(&tx, &token_hash).map_err(AuthError::Db)?
        else {
            return Ok(None);
        };
        if active.revoked_at.is_some() {
            if active.rotated_at.is_some() {
                // A request already in flight, or a retry after its rotation
                // response was lost, can present the predecessor briefly.
                // Give it the replacement instead of revoking the chain.
                if let Some(new_token) = rotated_predecessor(&token_hash)
                    && db::device_chain_has_active_link(&tx, &active.chain_id)
                        .map_err(AuthError::Db)?
                {
                    let Some(user) = db::get_user(&tx, &active.user_id).map_err(AuthError::Db)?
                    else {
                        return Ok(None);
                    };
                    tx.commit().map_err(|e| AuthError::Db(e.into()))?;
                    return Ok(Some((
                        CurrentUser {
                            id: user.id,
                            username: user.username,
                            role: user.role,
                        },
                        DeviceTokenContext {
                            token_id: active.id,
                            chain_id: active.chain_id,
                            scopes: active.scopes,
                            last_used_at: active.last_used_at,
                            rotated_token: Some(new_token),
                            enrolled_redeemed: false,
                            grace_replay: true,
                        },
                    )));
                }
                db::mark_device_chain_needs_reconnect(&tx, &active.chain_id, now)
                    .map_err(AuthError::Db)?;
                tx.commit().map_err(|e| AuthError::Db(e.into()))?;
                return Err(AuthError::TokenReused);
            }
            return Ok(None);
        }
        let mut rotated_token = None;
        let mut enrolled_redeemed = false;
        let mut predecessor = None;
        if let Some(enrolled_at) = active.enrolled_at {
            if now.saturating_sub(enrolled_at) >= db::ENROLLMENT_TTL_SECS {
                db::delete_device_token(&tx, &active.id).map_err(AuthError::Db)?;
                tx.commit().map_err(|e| AuthError::Db(e.into()))?;
                return Ok(None);
            }
            let (new_token, old_hash) = self.rotate_link(&tx, &mut active, now)?;
            rotated_token = Some(new_token.clone());
            predecessor = Some((old_hash, new_token));
            enrolled_redeemed = true;
        } else {
            let age = now.saturating_sub(active.created_at);
            let due = active.rotatable
                && (age >= db::TOKEN_ROTATION_AGE_SECS
                    || (rotate_requested && age >= db::TOKEN_ROTATION_MIN_SPACING_SECS));
            if due {
                let (new_token, old_hash) = self.rotate_link(&tx, &mut active, now)?;
                rotated_token = Some(new_token.clone());
                predecessor = Some((old_hash, new_token));
            }
        }
        let Some(user) = db::get_user(&tx, &active.user_id).map_err(AuthError::Db)? else {
            return Ok(None);
        };
        tx.commit().map_err(|e| AuthError::Db(e.into()))?;
        if let Some((old_hash, new_token)) = predecessor {
            remember_rotated_predecessor(&old_hash, &new_token);
        }
        Ok(Some((
            CurrentUser {
                id: user.id,
                username: user.username,
                role: user.role,
            },
            DeviceTokenContext {
                token_id: active.id,
                chain_id: active.chain_id,
                scopes: active.scopes,
                last_used_at: active.last_used_at,
                rotated_token,
                enrolled_redeemed,
                grace_replay: false,
            },
        )))
    }

    fn rotate_link(
        &self,
        conn: &Connection,
        active: &mut db::DeviceTokenRow,
        now: i64,
    ) -> Result<(String, String), AuthError> {
        let old_hash = active.token_hash.clone();
        let new_token =
            generate_device_token().map_err(|e| AuthError::Db(anyhow::anyhow!(e.to_string())))?;
        let new_id = Uuid::new_v4().to_string();
        db::rotate_device_token(conn, active, &new_id, &hash_device_token(&new_token), now)
            .map_err(AuthError::Db)?;
        let next = db::get_device_token_by_id(conn, &new_id)
            .map_err(AuthError::Db)?
            .ok_or_else(|| AuthError::Db(anyhow::anyhow!("new device token missing")))?;
        *active = next;
        Ok((new_token, old_hash))
    }

    /// Resolve a device token (from `Authorization: Bearer <token>`). Device
    /// tokens are stored by their blake3 hash in SQLite and can be revoked
    /// without touching the user's password. Returns None when the token is
    /// unknown.
    pub fn verify_device_token(
        &self,
        token: &str,
    ) -> Result<Option<(CurrentUser, String)>, AuthError> {
        let res = self.verify_device_token_ctx(token)?;
        if let Some((_, dt_ctx)) = &res
            && let Ok(conn) = self.db.lock()
        {
            let _ = db::note_device_token_activity(&conn, &dt_ctx.token_id, dt_ctx.last_used_at);
        }
        Ok(res.map(|(user, dt_ctx)| (user, dt_ctx.token_id)))
    }

    #[cfg(test)]
    pub fn issue_device_token(&self, user: &UserRow) -> Result<String, AuthError> {
        self.issue_device_token_with_scopes(user, db::SCOPE_ALL)
    }

    #[cfg(test)]
    pub fn issue_device_token_with_scopes(
        &self,
        user: &UserRow,
        scopes: i64,
    ) -> Result<String, AuthError> {
        let raw = generate_device_token()?;
        let id = Uuid::new_v4().to_string();
        let chain_id = Uuid::new_v4().to_string();
        let conn = self
            .db
            .lock()
            .map_err(|_| AuthError::Db(anyhow::anyhow!("db busy")))?;
        db::insert_device_token(
            &conn,
            &id,
            &user.id,
            "Test app",
            &hash_device_token(&raw),
            scopes,
            &chain_id,
            None,
        )
        .map_err(AuthError::Db)?;
        Ok(raw)
    }

    pub fn issue(&self, user: &UserRow) -> Result<String, AuthError> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let claims = Claims {
            sub: user.id.clone(),
            username: user.username.clone(),
            role: user.role.clone(),
            exp: now + SESSION_TTL_SECONDS,
            tv: user.token_version,
        };
        jwt_encode(&self.signing_key(), &claims)
    }

    /// Mint an office token carrying its full scope (bundle key, link id,
    /// password revision). Used by the session endpoints so every bundle and
    /// socket check can re-validate against the *current* grant.
    pub fn issue_scoped_office_token(
        &self,
        mut claims: OfficeClaims,
        ttl_secs: i64,
    ) -> Result<String, AuthError> {
        claims.typ = "luna_office".into();
        claims.exp = crate::db::now_unix() + ttl_secs.max(1);
        jwt_encode(&self.signing_key(), &claims)
    }

    /// Validate an office bridge token from Document Server.
    pub fn verify_office_token(&self, token: &str) -> Result<OfficeClaims, AuthError> {
        let claims: OfficeClaims = jwt_decode(&self.signing_key(), token, crate::db::now_unix())?;
        if claims.typ != "luna_office" {
            return Err(AuthError::Token("wrong token type".into()));
        }
        if claims.drive_id.trim().is_empty() || claims.path.trim().is_empty() {
            return Err(AuthError::Token("incomplete office token".into()));
        }
        // Every office token is scoped to a document key; an unscoped token
        // could open any socket or bundle it names.
        if claims.key.is_none() {
            return Err(AuthError::Token("unscoped office token".into()));
        }
        Ok(claims)
    }

    /// Mint a proof that a guest supplied a share link's password. The SPA
    /// stores it in a `luna_link_<id>` cookie so <img>/<a> media requests —
    /// which cannot set headers — stay authenticated for its TTL.
    pub fn issue_link_proof(&self, link_id: &str, ttl_secs: i64) -> Result<String, AuthError> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let claims = LinkClaims {
            typ: "luna_link".into(),
            lid: link_id.to_string(),
            exp: now + ttl_secs.max(60),
        };
        jwt_encode(&self.signing_key(), &claims)
    }

    /// True when `proof` is a live link-proof token minted for `link_id`.
    pub fn verify_link_proof(&self, link_id: &str, proof: &str) -> bool {
        let Ok(claims) =
            jwt_decode::<LinkClaims>(&self.signing_key(), proof, crate::db::now_unix())
        else {
            return false;
        };
        claims.typ == "luna_link" && claims.lid == link_id
    }

    pub fn user(&self, id: &str) -> Result<Option<UserRow>, AuthError> {
        let conn = self
            .db
            .lock()
            .map_err(|_| AuthError::Db(anyhow::anyhow!("db busy")))?;
        db::get_user(&conn, id).map_err(AuthError::Db)
    }

    pub fn list_users(&self) -> Result<Vec<UserRow>, AuthError> {
        let conn = self
            .db
            .lock()
            .map_err(|_| AuthError::Db(anyhow::anyhow!("db busy")))?;
        db::list_users(&conn).map_err(AuthError::Db)
    }

    pub fn delete_user(&self, id: &str) -> Result<(), AuthError> {
        let conn = self
            .db
            .lock()
            .map_err(|_| AuthError::Db(anyhow::anyhow!("db busy")))?;
        // The person's private folders stay on their drives, walled off from
        // everyone. An Admin clears them later from Users -> Private folders.
        db::delete_user(&conn, id).map_err(AuthError::Db)?;
        Ok(())
    }

    pub fn count_users(&self) -> Result<i64, AuthError> {
        let conn = self
            .db
            .lock()
            .map_err(|_| AuthError::Db(anyhow::anyhow!("db busy")))?;
        db::count_users(&conn).map_err(AuthError::Db)
    }

    /// Sign out every browser for this person. This device's cookie is still
    /// cleared separately. Device tokens (phones/computers) are not touched.
    pub fn revoke_sessions(&self, user_id: &str) -> Result<(), AuthError> {
        let conn = self
            .db
            .lock()
            .map_err(|_| AuthError::Db(anyhow::anyhow!("db busy")))?;
        db::bump_user_token_version(&conn, user_id).map_err(AuthError::Db)
    }

    /// Stop every phone and computer backup token for this person.
    pub fn revoke_all_device_tokens(&self, user_id: &str) -> Result<(), AuthError> {
        let conn = self
            .db
            .lock()
            .map_err(|_| AuthError::Db(anyhow::anyhow!("db busy")))?;
        db::revoke_device_tokens_for_user(&conn, user_id).map_err(AuthError::Db)
    }

    pub fn verify_password_for_user(&self, user_id: &str, password: &str) -> Result<(), AuthError> {
        let conn = self
            .db
            .lock()
            .map_err(|_| AuthError::Db(anyhow::anyhow!("db busy")))?;
        let user = db::get_user(&conn, user_id)
            .map_err(AuthError::Db)?
            .ok_or(AuthError::BadLogin)?;
        verify_password_hash(
            password,
            &PasswordHash::new(&user.password_hash).map_err(|_| AuthError::BadLogin)?,
        )
    }
    /// Local-console recovery only: set a new password for an admin by
    /// username. Never exposed on the network. Does **not** enforce the
    /// normal password policy — recovery is headless and should accept
    /// whatever the user types so they can get back in.
    pub fn reset_user_password(
        &self,
        username: &str,
        password: &str,
    ) -> Result<UserRow, AuthError> {
        if password.is_empty() {
            return Err(AuthError::PasswordPolicy(
                "Password cannot be empty.".into(),
            ));
        }
        let hash = hash_password_unchecked(password)?;
        let username = username_lookup_key(username);
        let conn = self
            .db
            .lock()
            .map_err(|_| AuthError::Db(anyhow::anyhow!("db busy")))?;

        let user = if username.is_empty() {
            let admins = db::list_admins(&conn).map_err(AuthError::Db)?;
            match admins.len() {
                0 => {
                    return Err(AuthError::PasswordPolicy(
                        "No admin accounts have been created yet. Complete setup in your browser first.".into(),
                    ));
                }
                1 => admins.into_iter().next().unwrap(),
                _ => {
                    let names = admins
                        .iter()
                        .map(|a| a.username.as_str())
                        .collect::<Vec<_>>()
                        .join(", ");
                    return Err(AuthError::PasswordPolicy(format!(
                        "Multiple admin accounts exist. Specify one: {names}"
                    )));
                }
            }
        } else {
            match db::get_user_by_username(&conn, &username).map_err(AuthError::Db)? {
                Some(u) if u.role == "admin" => u,
                Some(_) => {
                    return Err(AuthError::PasswordPolicy(format!(
                        "'{username}' is a standard user, not an admin. Only an admin password can be reset this way."
                    )));
                }
                None => {
                    let admins = db::list_admins(&conn).map_err(AuthError::Db)?;
                    if admins.is_empty() {
                        return Err(AuthError::PasswordPolicy(
                            "No admin accounts have been created yet. Complete setup in your browser first.".into(),
                        ));
                    }
                    let names = admins
                        .iter()
                        .map(|a| a.username.as_str())
                        .collect::<Vec<_>>()
                        .join(", ");
                    return Err(AuthError::PasswordPolicy(format!(
                        "No admin account named '{username}'. Admin accounts on this Luna: {names}"
                    )));
                }
            }
        };

        db::set_user_password_hash(&conn, &user.id, &hash).map_err(AuthError::Db)?;
        db::bump_user_token_version(&conn, &user.id).map_err(AuthError::Db)?;
        db::revoke_device_tokens_for_user(&conn, &user.id).map_err(AuthError::Db)?;
        db::get_user(&conn, &user.id)
            .map_err(AuthError::Db)?
            .ok_or(AuthError::Db(anyhow::anyhow!("user missing")))
    }

    /// Local-console recovery only: set a new password for the first admin.
    /// Never exposed on the network.
    ///
    /// Returns the breach check alongside the user: a service that could not
    /// answer leaves the password unchecked, and the caller says so on the
    /// console rather than letting it pass in silence.
    pub fn reset_admin_password(
        &self,
        password: &str,
    ) -> Result<(UserRow, crate::hibp::BreachCheck), AuthError> {
        if let Err(err) = crate::password::validate_password(password) {
            return Err(AuthError::PasswordPolicy(err.message().into()));
        }
        let breach = crate::hibp::check_password_breach(password);
        if breach == crate::hibp::BreachCheck::Breached {
            return Err(AuthError::PasswordPolicy(
                crate::hibp::BREACHED_PASSWORD_MESSAGE.into(),
            ));
        }
        let hash = hash_password(password)?;
        let conn = self
            .db
            .lock()
            .map_err(|_| AuthError::Db(anyhow::anyhow!("db busy")))?;
        let admin = db::first_admin(&conn)
            .map_err(AuthError::Db)?
            .ok_or(AuthError::Unauthenticated)?;
        db::set_user_password_hash(&conn, &admin.id, &hash).map_err(AuthError::Db)?;
        // Forgotten password: any stolen browser session or phone backup
        // token for this admin must stop working.
        db::bump_user_token_version(&conn, &admin.id).map_err(AuthError::Db)?;
        db::revoke_device_tokens_for_user(&conn, &admin.id).map_err(AuthError::Db)?;
        let user = db::get_user(&conn, &admin.id)
            .map_err(AuthError::Db)?
            .ok_or(AuthError::Db(anyhow::anyhow!("admin missing after reset")))?;
        Ok((user, breach))
    }
}

/// `Secure` only when this request is HTTPS (or a proxy says so). LAN HTTP
/// must keep working — never set Secure on every cookie. The guard already
/// removes `x-forwarded-proto`/`forwarded` from non-loopback peers, so a
/// remote caller can't claim HTTPS it isn't using.
pub fn request_is_https(headers: &HeaderMap) -> bool {
    if let Some(proto) = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
    {
        let first = proto.split(',').next().unwrap_or("").trim();
        if first.eq_ignore_ascii_case("https") {
            return true;
        }
    }
    headers
        .get("forwarded")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(';')
                .any(|part| part.trim().eq_ignore_ascii_case("proto=https"))
        })
}

pub fn session_cookie(token: &str, secure: bool) -> String {
    let secure_flag = if secure { "; Secure" } else { "" };
    format!(
        "{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL_SECONDS}{secure_flag}"
    )
}

pub fn csrf_cookie(token: &str, secure: bool) -> String {
    let secure_flag = if secure { "; Secure" } else { "" };
    format!(
        "{CSRF_COOKIE}={token}; Path=/; SameSite=Strict; Max-Age={SESSION_TTL_SECONDS}{secure_flag}"
    )
}
/// All `luna_csrf` cookie values, in send order. The cookie jar is not
/// trusted to be unambiguous: a parent-domain cookie can sit ahead of the
/// host's own, so every candidate must be considered.
fn csrf_cookies(headers: &HeaderMap) -> Vec<String> {
    let Some(cookie) = headers
        .get(axum::http::header::COOKIE)
        .and_then(|v| v.to_str().ok())
    else {
        return Vec::new();
    };
    cookie
        .split(';')
        .filter_map(|part| {
            let (name, value) = part.trim().split_once('=')?;
            (name == CSRF_COOKIE).then(|| value.to_string())
        })
        .collect()
}

fn csrf_from_cookie(headers: &HeaderMap) -> Option<String> {
    csrf_cookies(headers).into_iter().next()
}
fn csrf_from_request(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-csrf-token")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .filter(|s| !s.is_empty())
}
/// Double-submit: any cookie value the browser sent may be the real one, so
/// one matching header value is enough. Constant-time compare.
fn csrf_valid(headers: &HeaderMap) -> bool {
    let Some(got) = csrf_from_request(headers) else {
        return false;
    };
    csrf_cookies(headers)
        .iter()
        .any(|cookie| constant_time_eq(cookie.as_bytes(), got.as_bytes()))
}
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}
fn uses_session_cookie(headers: &HeaderMap) -> bool {
    // Only an absent Authorization header means cookie auth — Bearer AND
    // Basic (WebDAV clients) are non-browser credentials that send no CSRF
    // cookie and must not fail the double-submit check.
    headers.get(axum::http::header::AUTHORIZATION).is_none()
        && token_from_headers(headers).is_some()
}
fn new_csrf_token() -> String {
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}
pub fn fresh_csrf_cookie(secure: bool) -> String {
    csrf_cookie(&new_csrf_token(), secure)
}
fn maybe_attach_csrf(response: Response, issue: bool, secure: bool) -> Response {
    if !issue {
        return response;
    }
    let token = new_csrf_token();
    let (mut parts, body) = response.into_parts();
    parts.headers.append(
        axum::http::header::SET_COOKIE,
        csrf_cookie(&token, secure).parse().unwrap(),
    );
    Response::from_parts(parts, body)
}

pub fn clear_session_cookie(secure: bool) -> String {
    let secure_flag = if secure { "; Secure" } else { "" };
    format!("{SESSION_COOKIE}=; Path=/; HttpOnly; Max-Age=0{secure_flag}")
}

/// CSRF origin comparison mirroring Luna Connect's `originGuard`: parse the
/// Origin as a URL and compare its authority (host plus explicit port) with
/// the request's Host header. Textual prefix-stripping mishandles explicit
/// ports and bracketed IPv6 hosts, and garbage Origins must fail closed.
fn origin_matches_host(origin: &str, host_header: Option<&str>) -> bool {
    let Some(host_header) = host_header else {
        return false;
    };
    let Ok(uri) = origin.parse::<axum::http::Uri>() else {
        // Garbage origins fail closed; real browsers always send a URL.
        return false;
    };
    // A bare hostname parses as authority-form with no scheme — Go's
    // url.Parse treats it as a path instead, so Luna Connect rejects it.
    // Require http/https to keep the two guards identical.
    if !matches!(uri.scheme_str(), Some("http") | Some("https")) {
        return false;
    }
    uri.authority()
        .is_some_and(|authority| authority.as_str().eq_ignore_ascii_case(host_header))
}

pub fn token_from_headers(headers: &HeaderMap) -> Option<String> {
    tokens_from_headers(headers).into_iter().next()
}

/// The device token carried by `Authorization`: `Bearer <token>` or WebDAV
/// `Basic` where the password is a device token (or the username when the
/// password is empty). Session JWTs are never accepted here.
fn authorization_token(headers: &HeaderMap) -> Option<String> {
    let auth = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())?;
    if let Some(token) = auth.strip_prefix("Bearer ") {
        return Some(token.to_string());
    }
    // WebDAV clients (Finder, Explorer, davfs2, gio) use HTTP Basic. Password
    // is a device token, never the household password or a session JWT. If
    // the password is empty, the username may be the device token.
    let encoded = auth.strip_prefix("Basic ")?;
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .ok()?;
    let text = std::str::from_utf8(&decoded).ok()?;
    let (user, password) = text.split_once(':')?;
    if !password.is_empty() {
        return Some(password.to_string());
    }
    if !user.is_empty() {
        return Some(user.to_string());
    }
    None
}

/// Every session cookie the request carries, in send order.
fn session_cookie_tokens(headers: &HeaderMap) -> Vec<String> {
    let Some(cookie) = headers
        .get(axum::http::header::COOKIE)
        .and_then(|v| v.to_str().ok())
    else {
        return Vec::new();
    };
    cookie
        .split(';')
        .filter_map(|part| {
            let (name, value) = part.trim().split_once('=')?;
            (name == SESSION_COOKIE).then(|| value.to_string())
        })
        .collect()
}

/// Every credential the request carries, in the order the browser sent them.
/// An `Authorization` header is one credential (a browser cannot set it); the
/// cookie header may repeat `luna_session`, and each repeat is a candidate.
fn tokens_from_headers(headers: &HeaderMap) -> Vec<String> {
    if headers.get(axum::http::header::AUTHORIZATION).is_some() {
        return authorization_token(headers).into_iter().collect();
    }
    session_cookie_tokens(headers)
}

/// True while the first-run setup wizard is still open (`setup_completed` is
/// false or unset).
pub fn setup_wizard_open_conn(conn: &rusqlite::Connection) -> bool {
    let completed = crate::db::get_meta(conn, "setup")
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v.get("setup_completed").and_then(|b| b.as_bool()))
        .unwrap_or(false);
    !completed
}

/// Used to keep network/connect endpoints reachable during setup even when a dev
/// database already has an account.
pub(crate) fn setup_wizard_open(state: &AppState) -> bool {
    let Ok(conn) = state.db.lock() else {
        return false;
    };
    setup_wizard_open_conn(&conn)
}

/// Global auth guard: health, auth, setup, and the SPA shell stay public;
/// every `/api/` data endpoint requires a valid session. The first-run setup
/// wizard must reach the network endpoints before setup is finished, so they
/// stay public while the user table is empty or setup is still incomplete.
///
/// A valid session (cookie, Bearer, or device token) is resolved and attached
/// to the request even on public paths. Without that, `/api/v1/auth/me` can
/// never report an existing session — it always reads an empty extension —
/// and the web UI loses the sign-in state on every refresh of the auth
/// context (after finishing setup, and after every login).
/// Forwarding headers a client can invent. Trusted only from a loopback
/// peer — the Connect tunnel or an on-box proxy — same rule `client_ip`
/// applies. Every surface that reads one must strip them for any other peer,
/// so downstream code (`client_ip`, `request_is_https`, origin labels) can't
/// be fooled. The API guard does it for `/api`; WebDAV is mounted outside
/// that guard and calls this directly.
const FORWARDING_HEADERS: &[&str] = &[
    "cf-connecting-ip",
    "x-real-ip",
    "x-forwarded-for",
    "x-forwarded-proto",
    "forwarded",
];

/// True while Luna has no account at all: a new box, or one just reset.
/// Nobody can be signed in then, so every request is anonymous. A database
/// error counts as "no account" so the lockdown below fails closed.
pub fn luna_unprovisioned(state: &AppState) -> bool {
    state.auth.count_users().map_or(true, |n| n == 0)
}

/// The two anonymous invitation routes. Matching exact method and path shapes
/// keeps every other `/api/v1/invites/*` route under the normal auth and CSRF
/// rules if admin invite routes are added here later.
pub fn public_invite_route(method: &axum::http::Method, path: &str) -> bool {
    use axum::http::Method;
    let Some(rest) = path.strip_prefix("/api/v1/invites/") else {
        return false;
    };
    if let Some(token) = rest.strip_suffix("/redeem") {
        *method == Method::POST && !token.is_empty() && !token.contains('/')
    } else {
        matches!(*method, Method::GET | Method::HEAD) && !rest.is_empty() && !rest.contains('/')
    }
}

/// Before the first account exists, only what the setup wizard and the Luna
/// Connect landing (`/setup#token=…`) call answers anonymously:
///
/// - the web app and its assets (any path outside `/api/`, `/s/`, `/dav/`
///   and the office and diagram editors), plus `GET /health` and
///   `GET /api/v1/health`;
/// - `GET`/`POST /api/v1/setup`, `GET /api/v1/setup/preflight`,
///   `POST /api/v1/setup/fetch-mag`;
/// - `POST /api/v1/auth/register`, `POST /api/v1/auth/login`,
///   `POST /api/v1/auth/logout`, `POST /api/v1/auth/password-check`,
///   `GET /api/v1/auth/status`,
///   `GET /api/v1/auth/me`;
/// - `GET /api/v1/network/status`, `GET /api/v1/network/addresses`,
///   `GET /api/v1/connect/status` and `PUT /api/v1/connect/device-token`
///   (which itself also needs Luna's own address and a client on Luna's
///   network);
/// - `GET /api/v1/invites/{token}` and `POST /api/v1/invites/{token}/redeem`
///   (no live invite can exist before the first Admin).
///
/// Everything else that would answer without a session (share links and
/// forms under `/s/`, WebDAV, the office and diagram editors and their
/// sockets, the sign-out-everywhere routes) is refused until then. Routes
/// that need a session keep answering 401 as before.
pub fn pre_setup_route_allowed(method: &axum::http::Method, path: &str) -> bool {
    use axum::http::Method;
    let get = method == Method::GET || method == Method::HEAD;
    let post = method == Method::POST;
    let put = method == Method::PUT;
    match path {
        "/health" | "/api/v1/health" => get,
        "/api/v1/setup" => get || post,
        "/api/v1/setup/preflight" => get,
        "/api/v1/setup/fetch-mag" => post,
        "/api/v1/auth/register"
        | "/api/v1/auth/login"
        | "/api/v1/auth/logout"
        | "/api/v1/auth/password-check" => post,
        "/api/v1/auth/status" | "/api/v1/auth/me" | "/api/v1/auth/bootstrap" => get,
        "/api/v1/network/status" | "/api/v1/network/addresses" | "/api/v1/connect/status" => get,
        "/api/v1/connect/device-token" => put,
        path if public_invite_route(method, path) => true,
        _ => ![
            "/api/",
            "/s/",
            "/dav/",
            "/eurooffice/",
            "/sdkjs/",
            "/drawio/",
        ]
        .iter()
        .any(|prefix| path.starts_with(prefix)),
    }
}

/// The refusal for a route that stays closed until setup is done.
fn pre_setup_refusal() -> Response {
    json_error(
        StatusCode::FORBIDDEN,
        "Luna isn't set up yet. Finish setup first.",
    )
    .into_response()
}

/// Middleware for the routes mounted outside [`guard`] (WebDAV, the office
/// and diagram editors): closed while Luna has no account. See
/// [`pre_setup_route_allowed`].
pub async fn pre_setup_gate(State(state): State<AppState>, req: Request, next: Next) -> Response {
    if !pre_setup_route_allowed(req.method(), req.uri().path()) && luna_unprovisioned(&state) {
        return pre_setup_refusal();
    }
    next.run(req).await
}

/// Drop forwarding headers when the TCP peer is not loopback. Callers keep
/// treating a loopback peer (the Connect tunnel, an on-box proxy) as trusted.
pub fn strip_untrusted_forwarding_headers(headers: &mut HeaderMap, peer_is_loopback: bool) {
    if peer_is_loopback {
        return;
    }
    for name in FORWARDING_HEADERS {
        headers.remove(*name);
    }
}

/// Global auth guard: health, auth, setup, and the SPA shell stay public;
/// every `/api/` data endpoint requires a valid session. The first-run setup
/// wizard must reach the network endpoints before setup is finished, so they
/// stay public while the user table is empty or setup is still incomplete.
///
/// A valid session (cookie, Bearer, or device token) is resolved and attached
/// to the request even on public paths. Without that, `/api/v1/auth/me` can
/// never report an existing session — it always reads an empty extension —
/// and the web UI loses the sign-in state on every refresh of the auth
/// context (after finishing setup, and after every login).
pub async fn guard(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    let mut response = guard_inner(State(state), req, next).await;
    // Public invite links carry their secret in the URL. Even a refusal from
    // this guard (CSRF, scope, rate limit) must never be cached.
    if public_invite_route(&method, &path) {
        response.headers_mut().insert(
            axum::http::header::CACHE_CONTROL,
            axum::http::header::HeaderValue::from_static("no-store"),
        );
    }
    response
}

async fn guard_inner(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    let mut req = req;
    let trusted_peer = req
        .extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .is_some_and(|c| c.0.ip().is_loopback());
    strip_untrusted_forwarding_headers(req.headers_mut(), trusted_peer);
    let headers = req.headers().clone();
    let secure = request_is_https(&headers);
    let issue_csrf = matches!(method, axum::http::Method::GET | axum::http::Method::HEAD)
        && csrf_from_cookie(&headers).is_none();
    // Invitation lookup and redemption are public, bearer-in-URL actions:
    // they never use the caller's session cookie, so an Admin testing a link
    // in the same browser must not hit the session's CSRF checks. Every
    // cookie-authenticated mutation elsewhere keeps both checks intact.
    let public_invite = public_invite_route(&method, &path);
    if matches!(
        method,
        axum::http::Method::POST
            | axum::http::Method::PUT
            | axum::http::Method::PATCH
            | axum::http::Method::DELETE
    ) && !public_invite
        && uses_session_cookie(&headers)
        && !path.starts_with("/api/v1/auth/login")
        && !path.starts_with("/api/v1/auth/register")
        && !path.starts_with("/api/v1/auth/password-check")
        && !csrf_valid(&headers)
    {
        return json_error(
            StatusCode::FORBIDDEN,
            "This page expired. Refresh Luna and try again.",
        )
        .into_response();
    }
    // CSRF: cookie-authenticated mutations must come from our own origin.
    // Browsers attach Origin to every unsafe request, so a mismatched Origin
    // marks a cross-site request even with SameSite=Lax. Non-browser clients
    // (device tokens, curl, WebDAV) send no Origin and pass through untouched.
    if matches!(
        method,
        axum::http::Method::POST
            | axum::http::Method::PUT
            | axum::http::Method::PATCH
            | axum::http::Method::DELETE
    ) && !public_invite
        && let Some(origin) = headers
            .get(axum::http::header::ORIGIN)
            .and_then(|v| v.to_str().ok())
    {
        let host_matches = origin_matches_host(
            origin,
            headers
                .get(axum::http::header::HOST)
                .and_then(|v| v.to_str().ok()),
        );
        if !host_matches {
            return json_error(
                StatusCode::FORBIDDEN,
                "Luna blocked this request because it came from another website.",
            )
            .into_response();
        }
    }
    let mut is_public = path == "/health"
        || path == "/api/v1/health"
        || path.starts_with("/api/v1/auth/")
        || path.starts_with("/api/v1/setup")
        || public_invite
        || path.starts_with("/s/")
        || !path.starts_with("/api/");
    if !is_public && path.starts_with("/api/v1/network/") {
        let wizard_open = state.auth.count_users().unwrap_or(1) == 0 || setup_wizard_open(&state);
        is_public = wizard_open;
    }
    if !is_public && (path == "/api/v1/connect/status" || path == "/api/v1/connect/device-token") {
        let wizard_open = state.auth.count_users().unwrap_or(1) == 0 || setup_wizard_open(&state);
        is_public = wizard_open;
    }
    // Before the first account exists, the public surface shrinks to what
    // setup needs (see `pre_setup_route_allowed`).
    if is_public && !pre_setup_route_allowed(&method, &path) && luna_unprovisioned(&state) {
        return pre_setup_refusal();
    }

    let mut token_rotation: Option<String> = None;
    match state.auth.resolve_auth_from_headers(req.headers()) {
        Ok(Some((user, Some(token_ctx)))) => {
            req.extensions_mut().insert(user);
            token_rotation = token_ctx.rotated_token.clone();
            if let Err(message) = device_token_scope_error(&token_ctx, &method, &path, is_public) {
                return with_token_rotation(
                    json_error(StatusCode::FORBIDDEN, message).into_response(),
                    token_rotation.as_deref(),
                );
            }
            req.extensions_mut().insert(token_ctx.clone());
            let client = client_app_name(req.headers());
            let addr = req
                .extensions()
                .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
                .map(|c| c.0);
            let wan = state.connect.wan_ip();
            let origin = client_origin_label(addr.as_ref(), req.headers(), wan);
            let trusted_ip = addr
                .as_ref()
                .map(|a| crate::api::auth::client_ip(a, req.headers()));
            let (mut action, mut detail, mut category) = categorize_api_request(&method, &path);
            if token_ctx.enrolled_redeemed {
                action = "Devices";
                detail = "Added an app";
                category = "Set up another app";
            }

            // The global database lock is a std mutex: take it on a blocking thread so a slow
            // write never holds one of the daemon's two async workers. The request does not
            // wait for it, and a repeat of the same activity within a few seconds (every
            // chunk of a photo backup) is not written again: the merged row would only
            // move its time by those seconds.
            let key = format!(
                "{}\u{1f}{action}\u{1f}{detail}\u{1f}{category}\u{1f}{client}\u{1f}{origin}",
                token_ctx.token_id
            );
            if !token_ctx.grace_replay && token_activity_due(&key, std::time::Instant::now()) {
                let st = state.clone();
                let token_id = token_ctx.token_id.clone();
                let last_used_at = token_ctx.last_used_at;
                let action = action.to_string();
                let detail = detail.to_string();
                let category = category.to_string();
                drop(tokio::task::spawn_blocking(move || {
                    let location = trusted_ip.map_or_else(
                        || crate::geoip::UNKNOWN_LOCATION.to_string(),
                        |ip| crate::geoip::location_for(ip, wan, Some(&st.data_dir)),
                    );
                    if let Ok(conn) = st.db.lock() {
                        let activity = crate::db::DeviceTokenActivity {
                            action: &action,
                            detail: &detail,
                            category: &category,
                            location: &location,
                            client: &client,
                            origin: &origin,
                        };
                        let _ = crate::db::note_device_token_activity_rich(
                            &conn,
                            &token_id,
                            last_used_at,
                            &activity,
                        );
                    }
                }));
            }
        }
        Ok(Some((user, None))) => {
            req.extensions_mut().insert(user);
        }
        Ok(None) => {}
        Err(AuthError::TokenReused) => {
            return json_error(StatusCode::UNAUTHORIZED, TOKEN_REUSED_MESSAGE).into_response();
        }
        Err(_) => {}
    }

    if is_public || req.extensions().get::<CurrentUser>().is_some() {
        #[cfg(test)]
        let contract_key = crate::api::contract::key_of(&req);
        let response = next.run(req).await;
        #[cfg(test)]
        let response = crate::api::contract::observe(contract_key, response).await;
        let response = with_token_rotation(response, token_rotation.as_deref());
        return maybe_attach_csrf(response, issue_csrf, secure);
    }
    json_error(StatusCode::UNAUTHORIZED, "Sign in to Luna first.").into_response()
}

/// Scope rules for a device token. `/api/v1/auth/me` is always allowed as an
/// identity check; device-token mutations and file/data endpoints are scoped.
fn device_token_scope_error(
    ctx: &DeviceTokenContext,
    method: &axum::http::Method,
    path: &str,
    is_public: bool,
) -> Result<(), &'static str> {
    // Invitation links are browser-only: a companion app must never use its
    // device token to look up or redeem one (which would mint a browser
    // session even for a token with no file scope), whatever its scopes say.
    if public_invite_route(method, path) {
        return Err("Open invitation links in a browser instead.");
    }
    // Admin invitation management is browser-cookie-only: a companion app must
    // not list pending links or create or cancel them on any method.
    if path == "/api/v1/users/invites" || path.starts_with("/api/v1/users/invites/") {
        return Err("Open Luna in a browser to manage invitations.");
    }
    if path == "/api/v1/auth/me"
        && matches!(*method, axum::http::Method::GET | axum::http::Method::HEAD)
    {
        return Ok(());
    }
    if path == "/api/v1/device-tokens" || path.starts_with("/api/v1/device-tokens/") {
        let mutation = matches!(
            *method,
            axum::http::Method::POST
                | axum::http::Method::PUT
                | axum::http::Method::PATCH
                | axum::http::Method::DELETE
        );
        if mutation && !ctx.can_manage_other_apps() {
            return Err("This app is not allowed to manage other apps.");
        }
        return Ok(());
    }
    // Signing out every device is a device-management action.
    if path == "/api/v1/auth/revoke-devices" {
        if !ctx.can_manage_other_apps() {
            return Err("This app is not allowed to manage other apps.");
        }
        return Ok(());
    }
    // Account, setup, Connect, offsite, system, mail, office, access and
    // drive-configuration mutations belong to the browser. A device token is
    // for files and its own devices, never for formatting a drive, resetting
    // passwords, or changing account/system configuration, whatever its scopes.
    let browser_only_mutation =
        !matches!(*method, axum::http::Method::GET | axum::http::Method::HEAD)
            && (path.starts_with("/api/v1/auth/")
                || path.starts_with("/api/v1/setup")
                || path.starts_with("/api/v1/connect/")
                || path.starts_with("/api/v1/users")
                || path.starts_with("/api/v1/offsite/")
                || path.starts_with("/api/v1/system/")
                || path.starts_with("/api/v1/drive-format/")
                || path.starts_with("/api/v1/mailbak/")
                || path.starts_with("/api/v1/office/")
                || path.starts_with("/api/v1/private/")
                || path.starts_with("/api/v1/backups")
                || path.starts_with("/api/v1/private-backups/")
                || path.starts_with("/api/v1/access/")
                || (path.starts_with("/api/v1/drives/") && !drive_path_is_file_data(path)));
    if browser_only_mutation {
        return Err("This app is not allowed to change account settings.");
    }
    if (!is_public || path == "/api/v1/auth/revoke-sessions") && !ctx.can_access_files() {
        return Err("This app is not allowed to access your files.");
    }
    Ok(())
}

/// Drive routes a companion app uses to read or write file data, as opposed
/// to browser-only drive configuration (format, adopt, eject, inspect...).
fn drive_path_is_file_data(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    if parts.get(5).is_some_and(|part| *part == "files") {
        return true;
    }
    parts.get(5).is_some_and(|part| *part == "backups")
        && parts.last().is_some_and(|part| *part == "restore")
}

fn with_token_rotation(mut response: Response, token: Option<&str>) -> Response {
    if let Some(token) = token
        && let Ok(value) = axum::http::HeaderValue::from_str(token)
    {
        response.headers_mut().insert(
            axum::http::header::HeaderName::from_static(TOKEN_ROTATION_HEADER),
            value,
        );
    }
    response
}

/// How long the same device-token activity is not re-recorded. Far below the
/// usage log's 15-minute merge window, so the log reads the same.
const TOKEN_ACTIVITY_THROTTLE: std::time::Duration = std::time::Duration::from_secs(10);

/// True when this activity (token, action, detail, client, origin) was not
/// recorded in the last [`TOKEN_ACTIVITY_THROTTLE`]; marks it recorded.
fn token_activity_due(key: &str, now: std::time::Instant) -> bool {
    static SEEN: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>,
    > = std::sync::OnceLock::new();
    let Ok(mut seen) = SEEN.get_or_init(Default::default).lock() else {
        return true;
    };
    if seen
        .get(key)
        .is_some_and(|at| now.saturating_duration_since(*at) < TOKEN_ACTIVITY_THROTTLE)
    {
        return false;
    }
    // Bounded by tokens × activity kinds; drop stale keys when it grows.
    if seen.len() >= 1024 {
        seen.retain(|_, at| now.saturating_duration_since(*at) < TOKEN_ACTIVITY_THROTTLE);
    }
    seen.insert(key.to_string(), now);
    true
}

/// Extract the authenticated user (handlers are behind the guard).
pub fn current_user(req: &axum::extract::Request) -> Option<&CurrentUser> {
    req.extensions().get::<CurrentUser>()
}

pub fn client_app_name(headers: &HeaderMap) -> String {
    let ua = headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim();

    if ua.is_empty() {
        return "App or script".to_string();
    }

    let ua_lower = ua.to_ascii_lowercase();

    if ua_lower.contains("webdavfs") || ua_lower.contains("darwin") {
        return "macOS Finder".to_string();
    }
    if ua_lower.contains("microsoft-webdav")
        || ua_lower.contains("microsoft-server-activesync")
        || ua_lower.contains("miniredir")
    {
        return "Windows Explorer".to_string();
    }
    if ua_lower.contains("gvfs") || ua_lower.contains("gio") {
        return "Linux Files (GNOME)".to_string();
    }
    if ua_lower.contains("lunadesktop")
        || ua_lower.contains("luna-desktop")
        || ua_lower.contains("luna desktop")
        || ua_lower.contains("ureq")
    {
        return "Luna Desktop".to_string();
    }
    if ua_lower.contains("luna-android")
        || (ua_lower.contains("luna") && ua_lower.contains("android"))
    {
        return "Luna for Android".to_string();
    }
    if ua_lower.contains("luna-ios")
        || (ua_lower.contains("luna") && (ua_lower.contains("iphone") || ua_lower.contains("ipad")))
    {
        return "Luna for iOS".to_string();
    }
    if ua_lower.contains("cyberduck") {
        return "Cyberduck".to_string();
    }
    if ua_lower.contains("rclone") {
        return "rclone".to_string();
    }
    if ua_lower.contains("curl") {
        return "curl".to_string();
    }
    if ua_lower.contains("python") {
        return "Python script".to_string();
    }

    if ua.len() <= 32 && ua.chars().all(|c| c.is_ascii_graphic() || c == ' ') {
        return ua.to_string();
    }

    "App or script".to_string()
}

pub fn client_origin_label(
    addr: Option<&std::net::SocketAddr>,
    headers: &HeaderMap,
    local_wan: Option<std::net::IpAddr>,
) -> String {
    let mut ip_opt = None;
    if let Some(ip) = headers
        .get("cf-connecting-ip")
        .or_else(|| headers.get("x-real-ip"))
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<std::net::IpAddr>().ok())
    {
        ip_opt = Some(ip);
    } else if let Some(ip) = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.split(',').next())
        .and_then(|s| s.trim().parse::<std::net::IpAddr>().ok())
    {
        ip_opt = Some(ip);
    } else if let Some(a) = addr {
        ip_opt = Some(a.ip());
    }

    let is_tunnel = headers.get("cf-connecting-ip").is_some()
        || headers
            .get(axum::http::header::HOST)
            .and_then(|v| v.to_str().ok())
            .map(|h| h.contains(".luna.servers.libreloom.org"))
            .unwrap_or(false);

    match ip_opt {
        Some(ip) => {
            let private = match ip {
                std::net::IpAddr::V4(v4) => {
                    v4.is_loopback() || v4.is_private() || v4.is_link_local()
                }
                std::net::IpAddr::V6(v6) => {
                    v6.is_loopback() || (v6.segments()[0] & 0xfe00) == 0xfc00
                }
            };
            let matches_local_wan = local_wan.map(|w| w == ip).unwrap_or(false);

            if is_tunnel {
                if matches_local_wan {
                    format!("Home network (via Connect tunnel · {ip})")
                } else if private {
                    format!("Home network ({ip})")
                } else {
                    format!("Remote via Connect ({ip})")
                }
            } else if private || matches_local_wan {
                format!("Home network ({ip})")
            } else {
                format!("Remote ({ip})")
            }
        }
        None => {
            if is_tunnel {
                "Remote via Connect".to_string()
            } else {
                "Home network".to_string()
            }
        }
    }
}

/// Detailed diagnostics plus the coarse category shown on Devices. The
/// category is one of the four user-facing activity labels or empty.
pub fn categorize_api_request(
    method: &axum::http::Method,
    path: &str,
) -> (&'static str, &'static str, &'static str) {
    let write = matches!(
        *method,
        axum::http::Method::POST
            | axum::http::Method::PUT
            | axum::http::Method::PATCH
            | axum::http::Method::DELETE
    );
    if path == "/api/v1/device-tokens" || path.starts_with("/api/v1/device-tokens/") {
        if *method == axum::http::Method::POST {
            return ("Devices", "Added an app", "Set up another app");
        }
        if *method == axum::http::Method::DELETE {
            return ("Devices", "Disconnected an app", "");
        }
        return ("Devices", "Viewed devices", "");
    }
    if path.starts_with("/api/v1/uploads") {
        return ("Uploads", "Uploaded files", "Backed up files");
    }
    if path.starts_with("/api/v1/photos") {
        if write {
            if *method == axum::http::Method::DELETE {
                return ("Photos", "Changed photos", "");
            }
            return ("Photos", "Uploaded photos", "Backed up photos");
        }
        return ("Photos", "Viewed photos", "Opened files");
    }
    let drive_files = path.starts_with("/api/v1/files")
        || (path.starts_with("/api/v1/drives/") && path.contains("/files"));
    if drive_files {
        if write {
            return ("Files", "Changed files", "Backed up files");
        }
        return ("Files", "Opened files", "Opened files");
    }
    if path.starts_with("/api/v1/backups")
        || path.starts_with("/api/v1/offsite/backups")
        || path.starts_with("/api/v1/private-backups")
    {
        if write {
            return ("Backups", "Updated a backup", "Backed up files");
        }
        return ("Backups", "Viewed backups", "");
    }
    if path.starts_with("/api/v1/search") {
        return ("Files", "Searched files", "");
    }
    if path.starts_with("/api/v1/drives") {
        return ("Drives", "Viewed drives", "");
    }
    if write {
        return ("App", "Changed settings", "");
    }
    ("App", "Used the app", "")
}

/// The user's effective capability bits on `drive_id`/`path`.
///
/// Admins hold everything. Path members match the exact path or anything
/// beneath it (`member = "family"` allows `family/photos`). After the lexical
/// check, the canonical path must still sit under the (canonical) member
/// prefix so a symlink inside the granted folder cannot walk the rest of
/// the drive.
pub fn caps_on_path(
    user: &CurrentUser,
    conn: &Connection,
    drive_id: &str,
    path: &str,
) -> crate::access::Caps {
    // A file inside an email backup answers to the backup file itself: its
    // virtual children have no grants of their own.
    let path = crate::files::container::container_of(path).unwrap_or(path);
    let mount = db::get_drive(conn, drive_id)
        .ok()
        .flatten()
        .filter(|d| !d.mount_point.is_empty())
        .map(|d| d.mount_point);
    // Trash paths inherit the grants of where the item came from — the same
    // origin-ACL model the trash listing uses to decide what a member may
    // see or change. An entry with no metadata maps to nothing and grants
    // on `.luna-trash` itself never exist, so it simply gets no caps.
    let origin;
    let path = if crate::files::is_trash_api(path) {
        // A private item in the trash answers to its own owner and never to
        // the Admin role — whether a live row says so (the item itself was
        // private) or its trash_meta provenance does (it was an ordinary
        // child deleted from inside a private folder, whose boundary may
        // since have moved or vanished).
        match private_wall(mount.as_deref(), path) {
            PrivateWall::At(b) => {
                let rows = db::list_access_members_for_user(conn, &user.id).unwrap_or_default();
                return private_caps(user, &rows, drive_id, path, &b, &|o| {
                    crate::private::owner_state(conn, o)
                });
            }
            // The drive's private registry cannot be read: fail closed.
            PrivateWall::Unknown => return 0,
            PrivateWall::Clear => {}
        }
        if let Ok(Some(meta)) = crate::files::trash_private_meta(conn, drive_id, path) {
            let rows = db::list_access_members_for_user(conn, &user.id).unwrap_or_default();
            let b = crate::private::Boundary {
                path: meta.private_path,
                owner: meta.private_owner,
            };
            return private_caps(user, &rows, drive_id, path, &b, &|o| {
                crate::private::owner_state(conn, o)
            });
        }
        match crate::files::trash_original_path(conn, drive_id, path) {
            Ok(Some(o)) => {
                origin = o;
                origin.as_str()
            }
            _ => path,
        }
    } else {
        path
    };
    match private_wall(mount.as_deref(), path) {
        PrivateWall::At(b) => {
            let rows = db::list_access_members_for_user(conn, &user.id).unwrap_or_default();
            return private_caps(user, &rows, drive_id, path, &b, &|o| {
                crate::private::owner_state(conn, o)
            });
        }
        // The drive's private registry cannot be read: nothing on it can be
        // shown to sit outside a private item, so fail closed instead of
        // falling back to the Admin role or ancestor grants.
        PrivateWall::Unknown => return 0,
        PrivateWall::Clear => {}
    }
    if user.role == "admin" {
        return crate::access::CAP_MANAGE;
    }
    member_row_caps(user, conn, drive_id, path, mount.as_deref())
}

/// What the drive's private registry says about a path, including the two
/// ways it can be unavailable: no mount point at all (a disconnected encrypted
/// drive has `mount_point = ''`) or a mount whose marker/registry cannot be
/// read (unplugged, unreadable). Both are `Unknown`, never "not private".
enum PrivateWall {
    Clear,
    At(crate::private::Boundary),
    Unknown,
}

fn private_wall(mount: Option<&str>, path: &str) -> PrivateWall {
    let Some(mount) = mount.filter(|m| !m.is_empty()) else {
        return PrivateWall::Unknown;
    };
    let root = std::path::Path::new(mount);
    let norm = crate::access::normalize_subject_path(path);
    let real = crate::files::real_rel(root, &norm);
    match crate::private::wall_for(root, &real) {
        crate::private::Wall::Clear => PrivateWall::Clear,
        crate::private::Wall::At(b) => PrivateWall::At(b),
        crate::private::Wall::Unknown => PrivateWall::Unknown,
    }
}

/// Access inside a private item: the owner holds everything; anyone else
/// only what grant rows between the boundary and the target give them. Grants
/// above the boundary and the Admin role do not reach in.
fn private_caps(
    user: &CurrentUser,
    rows: &[db::AccessMemberRow],
    drive_id: &str,
    path: &str,
    b: &crate::private::Boundary,
    owner_known: &dyn Fn(&str) -> crate::private::OwnerState,
) -> crate::access::Caps {
    if b.owner == crate::private::SEALED
        || owner_known(&b.owner) == crate::private::OwnerState::Deleted
    {
        return 0;
    }
    if b.owner == user.id {
        return crate::access::CAP_MANAGE;
    }
    // Nobody here owns it (it came from another Luna): an Admin can reach
    // it, to give it to someone.
    if user.role == "admin" && owner_known(&b.owner) == crate::private::OwnerState::Foreign {
        return crate::access::CAP_MANAGE;
    }
    let path = crate::access::normalize_subject_path(path);
    rows.iter()
        .filter(|r| r.subject_kind == crate::access::KIND_PATH && r.drive_id == drive_id)
        .filter(|r| {
            let row = crate::access::normalize_subject_path(&r.path);
            crate::access::path_contains(&row, &path) && crate::access::path_contains(&b.path, &row)
        })
        .fold(0, |caps, r| caps | r.caps)
}

/// Does `path` hold private items this user may not change? Deleting or
/// moving such a folder would destroy or carry someone else's items.
pub fn holds_unreachable_private(
    user: &CurrentUser,
    conn: &Connection,
    drive_id: &str,
    path: &str,
) -> bool {
    let mount = db::get_drive(conn, drive_id)
        .ok()
        .flatten()
        .map(|d| d.mount_point);
    // A registry we cannot read cannot clear the folder: refuse the
    // destructive action rather than guess.
    if matches!(private_wall(mount.as_deref(), path), PrivateWall::Unknown) {
        return true;
    }
    let Some(mount) = mount.filter(|m| !m.is_empty()) else {
        return true;
    };
    let root = std::path::Path::new(&mount);
    let norm = crate::access::normalize_subject_path(path);
    let real = crate::files::real_rel(root, &norm);
    crate::private::under(root, &real)
        .iter()
        .any(|item| !has_cap(user, conn, drive_id, &item.path, crate::access::CAP_EDIT))
}

/// Does a private item with an owner sit at or above `norm`? That is the
/// wall the Admin role does not cross.
fn walls_off_admin(conn: &Connection, drive_id: &str, norm: &str) -> bool {
    let mount = db::get_drive(conn, drive_id)
        .ok()
        .flatten()
        .filter(|d| !d.mount_point.is_empty())
        .map(|d| d.mount_point);
    match private_wall(mount.as_deref(), norm) {
        PrivateWall::Clear => false,
        // An unreadable registry could hide one. Treat it as a wall.
        PrivateWall::Unknown => true,
        PrivateWall::At(b) => crate::private::owner_known(conn, &b.owner),
    }
}

/// Is `norm` a private item, or inside one? For trash paths, recorded
/// provenance counts too: a child deleted out of a private folder stays
/// private even after the folder's row is gone.
pub fn inside_private(conn: &Connection, drive_id: &str, norm: &str) -> bool {
    let mount = db::get_drive(conn, drive_id)
        .ok()
        .flatten()
        .filter(|d| !d.mount_point.is_empty())
        .map(|d| d.mount_point);
    match private_wall(mount.as_deref(), norm) {
        PrivateWall::Clear => {}
        PrivateWall::At(_) | PrivateWall::Unknown => return true,
    }
    crate::files::is_trash_api(norm)
        && crate::files::trash_private_meta(conn, drive_id, norm)
            .ok()
            .flatten()
            .is_some()
}

/// [`caps_on_path`] with the caller's member rows already fetched — for
/// stamping capabilities onto a whole listing without one user-row query
/// per entry. `path` is a plain rel (no `.luna-trash` alias mapping).
pub fn caps_on_path_rows(
    user: &CurrentUser,
    conn: &Connection,
    drive_id: &str,
    path: &str,
    rows: &[db::AccessMemberRow],
) -> crate::access::Caps {
    let mount = drive_mount(conn, drive_id);
    caps_on_path_rows_at(user, conn, drive_id, path, rows, mount.as_deref())
}

/// [`caps_on_path_rows`] with the drive's mount point already looked up too.
pub(crate) fn caps_on_path_rows_at(
    user: &CurrentUser,
    conn: &Connection,
    drive_id: &str,
    path: &str,
    rows: &[db::AccessMemberRow],
    mount: Option<&str>,
) -> crate::access::Caps {
    // A virtual child of an email backup answers to the backup file.
    let path = crate::files::container::container_of(path).unwrap_or(path);
    match private_wall(mount, path) {
        PrivateWall::At(b) => {
            return private_caps(user, rows, drive_id, path, &b, &|o| {
                crate::private::owner_state(conn, o)
            });
        }
        PrivateWall::Unknown => return 0,
        PrivateWall::Clear => {}
    }
    if user.role == "admin" {
        return crate::access::CAP_MANAGE;
    }
    member_row_caps_rows(rows, drive_id, path, mount)
}

fn drive_mount(conn: &Connection, drive_id: &str) -> Option<String> {
    db::get_drive(conn, drive_id)
        .ok()
        .flatten()
        .filter(|d| !d.mount_point.is_empty())
        .map(|d| d.mount_point)
}

fn member_row_caps(
    user: &CurrentUser,
    conn: &Connection,
    drive_id: &str,
    path: &str,
    mount: Option<&str>,
) -> crate::access::Caps {
    let Ok(rows) = db::list_access_members_for_user(conn, &user.id) else {
        return 0;
    };
    member_row_caps_rows(&rows, drive_id, path, mount)
}

/// `rows` must already belong to the user (the caller fetched
/// `list_access_members_for_user` once for a batch).
fn member_row_caps_rows(
    rows: &[db::AccessMemberRow],
    drive_id: &str,
    path: &str,
    mount: Option<&str>,
) -> crate::access::Caps {
    let mut caps: crate::access::Caps = 0;
    for row in rows {
        if row.subject_kind != crate::access::KIND_PATH || row.drive_id != drive_id {
            continue;
        }
        if !crate::access::path_contains(&row.path, path) {
            continue;
        }
        let covers = match mount.filter(|m| !m.is_empty()) {
            Some(root) => grant_covers_canonical(
                root,
                &crate::access::normalize_subject_path(&row.path),
                &crate::access::normalize_subject_path(path),
            ),
            // A drive with no readable mount cannot say that a grant's
            // folder is really above the request. Never let every ancestor
            // row cover a path just because the mount is away.
            None => false,
        };
        if covers {
            caps |= row.caps;
        }
    }
    caps
}

/// True when the user holds every capability bit in `cap` on this path.
pub fn has_cap(
    user: &CurrentUser,
    conn: &Connection,
    drive_id: &str,
    path: &str,
    cap: crate::access::Caps,
) -> bool {
    caps_on_path(user, conn, drive_id, path) & cap == cap
}

/// Back-compat boolean form: `write = false` needs CAP_VIEW, `true` needs
/// CAP_EDIT (rename/delete/move — the destructive half of "full access").
pub fn can_access(
    user: &CurrentUser,
    conn: &Connection,
    drive_id: &str,
    path: &str,
    write: bool,
) -> bool {
    has_cap(
        user,
        conn,
        drive_id,
        path,
        if write {
            crate::access::CAP_EDIT
        } else {
            crate::access::CAP_VIEW
        },
    )
}

fn grant_covers_canonical(root: &str, grant_rel: &str, request_rel: &str) -> bool {
    use crate::files::resolve_child;
    use luna_core::path::is_under_prefix;
    let root = std::path::Path::new(root);
    let grant_canon = match resolve_child(root, grant_rel) {
        Ok(p) => p,
        Err(_) => {
            // Grant folder missing: fall back to a lexical join under the
            // canonical root so a dangling grant does not open the drive.
            let Ok(canon_root) = root.canonicalize() else {
                return false;
            };
            if grant_rel.is_empty() {
                canon_root
            } else {
                canon_root.join(grant_rel)
            }
        }
    };
    let request_canon = match resolve_child(root, request_rel) {
        Ok(p) => p,
        Err(luna_core::path::PathError::NotFound(_)) => {
            // Upload/create: the request may span several missing folders, so
            // resolve the nearest existing ancestor — everything below it is
            // created fresh and cannot be a pre-existing symlink escape.
            let mut rel = request_rel;
            loop {
                rel = std::path::Path::new(rel)
                    .parent()
                    .and_then(|p| p.to_str())
                    .unwrap_or_default();
                match resolve_child(root, rel) {
                    Ok(p) => break p,
                    Err(luna_core::path::PathError::NotFound(_)) if !rel.is_empty() => continue,
                    Err(_) => return false,
                }
            }
        }
        Err(_) => return false,
    };
    is_under_prefix(&grant_canon, &request_canon)
}

/// True if the user may see anything on this drive (whole drive or a folder).
pub fn has_drive_access(user: &CurrentUser, conn: &Connection, drive_id: &str) -> bool {
    if user.role == "admin" {
        return true;
    }
    if !owned_private_paths(conn, &user.id, drive_id).is_empty() {
        return true;
    }
    let Ok(rows) = db::list_access_members_for_user(conn, &user.id) else {
        return false;
    };
    rows.iter()
        .any(|r| r.subject_kind == crate::access::KIND_PATH && r.drive_id == drive_id)
}

/// True if any grant points at this drive, album-only included. Used for
/// notices about the drive itself: everyone with files there hears about them,
/// not only those who can browse the drive's root.
pub fn has_any_access_to_drive(user: &CurrentUser, conn: &Connection, drive_id: &str) -> bool {
    if has_drive_access(user, conn, drive_id) {
        return true;
    }
    let Ok(rows) = db::list_access_members_for_user(conn, &user.id) else {
        return false;
    };
    rows.iter().any(|r| r.drive_id == drive_id)
}

/// Real paths of the private items this person owns on a drive. Owning one
/// is a way into the drive even with no folder shared with them.
pub(crate) fn owned_private_paths(conn: &Connection, user_id: &str, drive_id: &str) -> Vec<String> {
    let Some(mount) = db::get_drive(conn, drive_id)
        .ok()
        .flatten()
        .filter(|d| !d.mount_point.is_empty())
        .map(|d| d.mount_point)
    else {
        return Vec::new();
    };
    crate::private::under(std::path::Path::new(&mount), "")
        .into_iter()
        .filter(|i| i.owner == user_id)
        .map(|i| i.path)
        .collect()
}

/// True if the user may change anything on this drive (upload or edit,
/// whole drive or a folder).
pub fn has_write_on_drive(user: &CurrentUser, conn: &Connection, drive_id: &str) -> bool {
    if user.role == "admin" {
        return true;
    }
    if !owned_private_paths(conn, &user.id, drive_id).is_empty() {
        return true;
    }
    let Ok(rows) = db::list_access_members_for_user(conn, &user.id) else {
        return false;
    };
    rows.iter().any(|r| {
        r.subject_kind == crate::access::KIND_PATH
            && r.drive_id == drive_id
            && r.caps & (crate::access::CAP_UPLOAD | crate::access::CAP_EDIT) != 0
    })
}

/// True if WebDAV (or a file browser) may list/walk `path` on this drive.
///
/// Broader than [`can_access`]: a member row on `family/photos` lets the user
/// walk `""` -> `family` -> `family/photos` so Finder can reach the granted
/// folder. Sibling folders outside the member's scope stay hidden. Writes
/// still use capability checks.
pub fn can_browse_path(user: &CurrentUser, conn: &Connection, drive_id: &str, path: &str) -> bool {
    let norm = crate::access::normalize_subject_path(path);
    let mount = db::get_drive(conn, drive_id)
        .ok()
        .flatten()
        .map(|d| d.mount_point);
    let wall = private_wall(mount.as_deref(), &norm);
    if matches!(wall, PrivateWall::Unknown) {
        return false;
    }
    if can_access(user, conn, drive_id, &norm, false) {
        return true;
    }
    if user.role == "admin"
        && !match &wall {
            PrivateWall::Clear => false,
            PrivateWall::Unknown => true,
            PrivateWall::At(b) => crate::private::owner_known(conn, &b.owner),
        }
    {
        return true;
    }
    if let PrivateWall::At(b) = &wall
        && crate::private::owner_state(conn, &b.owner) == crate::private::OwnerState::Deleted
    {
        return false;
    }
    // The way down to a private item you own stays open.
    if owned_private_paths(conn, &user.id, drive_id)
        .iter()
        .any(|p| crate::access::path_contains(&norm, p))
    {
        return true;
    }
    let Ok(rows) = db::list_access_members_for_user(conn, &user.id) else {
        return false;
    };
    browse_rows_walk(drive_id, &norm, &rows)
}

/// The row-walk half of [`can_browse_path`]: may any `CAP_VIEW` row on this
/// drive see `norm`, directly or as an ancestor of the grant?
fn browse_rows_walk(drive_id: &str, norm: &str, rows: &[db::AccessMemberRow]) -> bool {
    rows.iter().any(|r| {
        if r.subject_kind != crate::access::KIND_PATH || r.drive_id != drive_id {
            return false;
        }
        // Upload-only rows are browse-blind: PUT lands on a known path, but
        // nothing under or above the grant opens for walking.
        if r.caps & crate::access::CAP_VIEW == 0 {
            return false;
        }
        let member_path = crate::access::normalize_subject_path(&r.path);
        // A whole-drive view row was already handled by the caps check;
        // reaching here it covers nothing extra.
        if member_path.is_empty() {
            return norm.is_empty();
        }
        // Empty path is the drive root — always an ancestor of any member row.
        if norm.is_empty() {
            return true;
        }
        // path is a proper prefix of the member's scope (ancestor walk).
        crate::access::path_contains(norm, &member_path)
    })
}

/// [`caps_on_path`] for batch evaluators (DAV PROPFIND) that preload the
/// per-request context once instead of re-reading the member rows and the
/// drive row for every entry.
///
/// `path` is a raw drive-relative path; unlike [`caps_on_path`] no
/// `.luna-trash` origin remap runs — callers on raw rels don't need it.
pub fn caps_on_path_preloaded(
    user: &CurrentUser,
    drive_id: &str,
    path: &str,
    rows: &[db::AccessMemberRow],
    mount: Option<&str>,
    owner_known: &dyn Fn(&str) -> crate::private::OwnerState,
) -> crate::access::Caps {
    match private_wall(mount, path) {
        PrivateWall::At(b) => return private_caps(user, rows, drive_id, path, &b, owner_known),
        PrivateWall::Unknown => return 0,
        PrivateWall::Clear => {}
    }
    if user.role == "admin" {
        return crate::access::CAP_MANAGE;
    }
    member_row_caps_rows(rows, drive_id, path, mount)
}

/// [`can_browse_path`] with the per-request context preloaded — see
/// [`caps_on_path_preloaded`]. `caps` must be the result of evaluating
/// [`caps_on_path_preloaded`] (or [`caps_on_path`]) on the same path.
#[allow(clippy::too_many_arguments)]
pub fn can_browse_path_preloaded(
    user: &CurrentUser,
    drive_id: &str,
    path: &str,
    caps: crate::access::Caps,
    rows: &[db::AccessMemberRow],
    owned: &[String],
    mount: Option<&str>,
    owner_known: &dyn Fn(&str) -> crate::private::OwnerState,
) -> bool {
    let norm = crate::access::normalize_subject_path(path);
    let wall = private_wall(mount, &norm);
    if matches!(wall, PrivateWall::Unknown) {
        return false;
    }
    if caps & crate::access::CAP_VIEW == crate::access::CAP_VIEW {
        return true;
    }
    if user.role == "admin" && !private_wall_is_known(&wall, owner_known) {
        return true;
    }
    if private_wall_is_deleted(&wall, owner_known) {
        return false;
    }
    // The way down to a private item you own stays open.
    if owned.iter().any(|p| crate::access::path_contains(&norm, p)) {
        return true;
    }
    browse_rows_walk(drive_id, &norm, rows)
}

fn private_wall_is_known(
    wall: &PrivateWall,
    owner_known: &dyn Fn(&str) -> crate::private::OwnerState,
) -> bool {
    match wall {
        PrivateWall::Clear => false,
        PrivateWall::Unknown => true,
        PrivateWall::At(b) => owner_known(&b.owner) != crate::private::OwnerState::Foreign,
    }
}

fn private_wall_is_deleted(
    wall: &PrivateWall,
    owner_known: &dyn Fn(&str) -> crate::private::OwnerState,
) -> bool {
    match wall {
        PrivateWall::Clear | PrivateWall::Unknown => false,
        PrivateWall::At(b) => owner_known(&b.owner) == crate::private::OwnerState::Deleted,
    }
}

/// Stricter than [`can_browse_path`], for the member HTTP files API: true
/// when the user holds `CAP_VIEW` on `path`, when `path` is exactly a member
/// row's own path (any caps — an upload-only member still resolves their
/// drop folder as a landing), or when `path` is the drive root and the user
/// holds any member row on the drive.
///
/// Unlike `can_browse_path` it never opens the ancestors of a deep grant:
/// `docs/reports/2024/file.pdf` does not make `docs` listable or statable.
/// Directory structure outside the grant is not the member's to see. WebDAV
/// keeps the wider ancestor walk in [`can_browse_path`] — this gate is only
/// for the HTTP surface.
pub fn can_inspect_path(user: &CurrentUser, conn: &Connection, drive_id: &str, path: &str) -> bool {
    can_inspect_path_in(user, conn, &InspectCtx::new(user, conn, drive_id), path)
}

/// What [`can_inspect_path`] looks up once per drive: the mount point and the
/// user's grant rows. Build it once and test many paths (a folder listing).
pub struct InspectCtx<'a> {
    drive_id: &'a str,
    mount: Option<String>,
    rows: Option<Vec<db::AccessMemberRow>>,
}

impl<'a> InspectCtx<'a> {
    pub fn new(user: &CurrentUser, conn: &Connection, drive_id: &'a str) -> Self {
        Self {
            drive_id,
            // The mount point `can_inspect_path` has always used, empty or not.
            mount: db::get_drive(conn, drive_id)
                .ok()
                .flatten()
                .map(|d| d.mount_point),
            rows: db::list_access_members_for_user(conn, &user.id).ok(),
        }
    }
}

/// [`caps_on_path`] against a prebuilt [`InspectCtx`] — same answer, without
/// the per-call drive and grant-row lookups.
pub fn caps_on_path_in(
    user: &CurrentUser,
    conn: &Connection,
    ctx: &InspectCtx<'_>,
    path: &str,
) -> crate::access::Caps {
    if crate::files::is_trash_api(path) {
        return caps_on_path(user, conn, ctx.drive_id, path);
    }
    let live_mount = ctx.mount.as_deref().filter(|m| !m.is_empty());
    let rows = ctx.rows.as_deref().unwrap_or(&[]);
    caps_on_path_rows_at(user, conn, ctx.drive_id, path, rows, live_mount)
}

/// [`can_inspect_path`] against a prebuilt [`InspectCtx`].
pub fn can_inspect_path_in(
    user: &CurrentUser,
    conn: &Connection,
    ctx: &InspectCtx<'_>,
    path: &str,
) -> bool {
    let drive_id = ctx.drive_id;
    // A file inside an email backup answers to the backup file itself.
    let path = crate::files::container::container_of(path).unwrap_or(path);
    let norm = crate::access::normalize_subject_path(path);
    // Trash paths map to where the item came from; leave that to the
    // single-path code.
    if crate::files::is_trash_api(path) {
        return can_inspect_path_slow(user, conn, drive_id, path, &norm);
    }
    let live_mount = ctx.mount.as_deref().filter(|m| !m.is_empty());
    let caps = match &ctx.rows {
        Some(rows) => caps_on_path_rows_at(user, conn, drive_id, path, rows, live_mount),
        None => 0,
    };
    if caps & crate::access::CAP_VIEW == crate::access::CAP_VIEW {
        return true;
    }
    let wall = private_wall(live_mount, &norm);
    if matches!(wall, PrivateWall::Unknown) {
        return false;
    }
    if user.role == "admin"
        && !matches!(&wall, PrivateWall::At(b) if crate::private::owner_known(conn, &b.owner))
    {
        return true;
    }
    inspect_by_grant(
        user,
        conn,
        drive_id,
        &norm,
        ctx.mount.as_deref(),
        ctx.rows.as_deref(),
    )
}

/// The last gate of [`can_inspect_path`]: a path no caps cover is still
/// listed when it is the exact folder of a grant, or the way down to one.
fn inspect_by_grant(
    user: &CurrentUser,
    conn: &Connection,
    drive_id: &str,
    norm: &str,
    mount: Option<&str>,
    rows: Option<&[db::AccessMemberRow]>,
) -> bool {
    match private_wall(mount, norm) {
        // A registry we cannot read proves nothing: no grant opens it.
        PrivateWall::Unknown => return false,
        PrivateWall::At(b)
            if crate::private::owner_state(conn, &b.owner)
                == crate::private::OwnerState::Deleted =>
        {
            return false;
        }
        PrivateWall::At(_) | PrivateWall::Clear => {}
    }
    let Some(rows) = rows else {
        return false;
    };
    if norm.is_empty() {
        return !owned_private_paths(conn, &user.id, drive_id).is_empty()
            || rows
                .iter()
                .any(|r| r.subject_kind == crate::access::KIND_PATH && r.drive_id == drive_id);
    }
    rows.iter().any(|r| {
        r.subject_kind == crate::access::KIND_PATH
            && r.drive_id == drive_id
            && crate::access::normalize_subject_path(&r.path) == norm
    })
}

fn can_inspect_path_slow(
    user: &CurrentUser,
    conn: &Connection,
    drive_id: &str,
    path: &str,
    norm: &str,
) -> bool {
    if can_access(user, conn, drive_id, path, false) {
        return true;
    }
    if user.role == "admin" && !walls_off_admin(conn, drive_id, norm) {
        return true;
    }
    let mount = db::get_drive(conn, drive_id)
        .ok()
        .flatten()
        .map(|d| d.mount_point);
    let rows = db::list_access_members_for_user(conn, &user.id).ok();
    inspect_by_grant(
        user,
        conn,
        drive_id,
        norm,
        mount.as_deref(),
        rows.as_deref(),
    )
}

pub fn require_admin(req: &axum::extract::Request) -> Result<&CurrentUser, AuthError> {
    let user = current_user(req).ok_or(AuthError::Unauthenticated)?;
    if user.role != "admin" {
        return Err(AuthError::Forbidden);
    }
    Ok(user)
}

/// True when `Sec-Fetch-Site: cross-site` says a browser made this request
/// from another site. Absent (curl, older browsers, tests) is not cross-site.
pub fn cross_site_request(headers: &HeaderMap) -> bool {
    headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("cross-site"))
}

/// True when `Host` (or `:authority`) names Luna itself: `localhost`, an IP
/// literal, a `.local` name, or the Connect hostname this box is bound to.
/// Any other DNS name is one a rebinding page can point at Luna, so the
/// anonymous setup surface refuses it.
///
/// A request with no Host at all is allowed: browsers always send one (or
/// `:authority`), and non-browser clients (curl, tests) are not the target.
pub fn host_is_luna(host_header: Option<&str>, connect_host: Option<&str>) -> bool {
    let Some(raw) = host_header else {
        return true;
    };
    let Some(host) = host_without_port(raw) else {
        return false;
    };
    let bare = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(&host);
    if bare.parse::<std::net::IpAddr>().is_ok() {
        return true;
    }
    let lower = bare.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".local") {
        return true;
    }
    connect_host
        .and_then(host_without_port)
        .map(|c| {
            c.strip_prefix('[')
                .and_then(|h| h.strip_suffix(']'))
                .unwrap_or(&c)
                .to_ascii_lowercase()
        })
        .is_some_and(|c| c == lower)
}

/// The host part of a `Host` header, rejecting anything that is not a host
/// and optional numeric port (no userinfo, no path).
fn host_without_port(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if let Some(rest) = raw.strip_prefix('[') {
        let (host, tail) = rest.split_once(']')?;
        if host.parse::<std::net::Ipv6Addr>().is_err() {
            return None;
        }
        if !tail.is_empty() && !(tail.starts_with(':') && numeric_port(&tail[1..])) {
            return None;
        }
        return Some(format!("[{host}]"));
    }
    if let Ok(ip) = raw.parse::<std::net::Ipv4Addr>() {
        return Some(ip.to_string());
    }
    // A bare IPv6 literal has several colons and parses as an address; a
    // host:port pair has exactly one.
    if raw.parse::<std::net::Ipv6Addr>().is_ok() {
        return Some(raw.to_string());
    }
    let (host, port) = match raw.rsplit_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (raw, None),
    };
    if port.is_some_and(|p| !numeric_port(p)) {
        return None;
    }
    if host.is_empty() || host.contains(':') || host.contains('/') || host.contains('@') {
        return None;
    }
    Some(host.to_string())
}

fn numeric_port(port: &str) -> bool {
    !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit())
}

/// Host allow-list plus `Sec-Fetch-Site` for the anonymous setup surface:
/// first-account registration and the wizard before an Admin signs in.
pub fn setup_origin_allowed(state: &AppState, headers: &HeaderMap) -> bool {
    if cross_site_request(headers) {
        return false;
    }
    let host = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok());
    host_is_luna(host, state.connect.public_hostname().as_deref())
}

/// Canned Argon2 hash (of the throwaway password "luna-timing-dummy")
/// verified on logins for unknown usernames so timing matches the
/// known-user path.
const UNKNOWN_USER_PASSWORD_HASH: &str = "$argon2id$v=19$m=19456,t=2,p=1$nCs7Qrw7Rl0AUFYlk3qKIw$7yDxra3PKYXKkoL3HqX2aEWhmbCX9DqweucGz91oFxQ";

pub(crate) fn verify_password_hash(
    password: &str,
    parsed: &PasswordHash<'_>,
) -> Result<(), AuthError> {
    argon2::Argon2::default()
        .verify_password(password.as_bytes(), parsed)
        .map_err(|_| AuthError::BadLogin)
}

pub(crate) fn username_lookup_key(username: &str) -> String {
    username.trim().to_lowercase()
}

pub(crate) fn normalize_username(username: &str) -> Result<String, AuthError> {
    let username = username_lookup_key(username);
    let valid = !username.is_empty()
        && username.len() <= 32
        && username.len() >= 3
        && username
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_');
    if !valid {
        return Err(AuthError::BadUsername);
    }
    Ok(username)
}

/// A fresh 256-bit device token / enrollment code, base64url without padding.
pub(crate) fn generate_device_token() -> Result<String, AuthError> {
    let mut raw = [0u8; 32];
    getrandom::getrandom(&mut raw).map_err(|e| AuthError::Token(e.to_string()))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw))
}

pub(crate) fn hash_device_token(input: &str) -> String {
    // Hash device tokens before storage so a leaked database never yields a
    // usable bearer token. blake3 is already a workspace dependency (used for
    // file scrub hashes), and base64 is already imported above.
    let digest = blake3::hash(input.as_bytes());
    base64::engine::general_purpose::STANDARD.encode(digest.as_bytes())
}

pub(crate) fn hash_password(password: &str) -> Result<String, AuthError> {
    if let Err(err) = crate::password::validate_password(password) {
        return Err(AuthError::PasswordPolicy(err.message().into()));
    }
    hash_password_unchecked(password)
}

/// Hash without the normal password policy. Recovery only.
pub(crate) fn hash_password_unchecked(password: &str) -> Result<String, AuthError> {
    let salt = SaltString::generate(&mut OsRng);
    argon2::Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|_| {
            AuthError::PasswordPolicy(
                "Luna couldn't use that password. Try a different one.".into(),
            )
        })
}

#[cfg(test)]
mod disconnected_drive_tests {
    use super::*;

    #[test]
    fn a_member_with_a_grant_still_has_drive_access_while_it_is_disconnected() {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::upsert_drive(&conn, "d1", "Vault", "missing", "ext4", "sdb", "").unwrap();
        crate::db::set_drive_encrypted(&conn, "d1", true).unwrap();
        crate::db::set_drive_disconnected(&conn, "d1").unwrap();
        let user = CurrentUser {
            id: "u1".into(),
            username: "Sam".into(),
            role: "member".into(),
        };
        crate::db::insert_access_member(
            &conn,
            &crate::db::AccessMemberRow {
                id: "g1".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "d1".into(),
                path: String::new(),
                album_id: String::new(),
                user_id: user.id.clone(),
                caps: crate::access::CAP_VIEW,
                created_by: "admin".into(),
            },
        )
        .unwrap();

        assert!(
            has_drive_access(&user, &conn, "d1"),
            "a disconnected drive is still theirs once connected, so drive access stays"
        );
        assert_eq!(
            caps_on_path(&user, &conn, "d1", ""),
            0,
            "no path caps are granted without a readable mount"
        );
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod guard_tests;

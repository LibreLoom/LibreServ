//! WebDAV for native desktop mounts (Finder, Explorer, davfs2).
//!
//! One endpoint per adopted drive: `/dav/{drive_id}/...`. The handler uses a
//! grant-filtered jailed filesystem (no symlink following, `O_NOFOLLOW` opens)
//! rooted at the drive's mount point, so a client can never address anything
//! outside that drive — and members only see folders granted to them.
//!
//! Clients authenticate with a session cookie, `Authorization: Bearer <token>`,
//! or HTTP Basic where the password is a session JWT or a device token (the
//! same long-lived access token apps mint after login). The household
//! password is not accepted here. Access matches the signed-in user: admins
//! see the whole drive; members see their grants (read or write).

use axum::Router;
use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::any;
use dav_server::fakels::FakeLs;

use crate::files::dav_fs::{GrantFs, WriteGate};

use crate::AppState;
use crate::api::response::{json_error, json_error_code};
use crate::auth::{CurrentUser, has_drive_access};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/dav/{id}", any(handle_dav))
        .route("/dav/{id}/", any(handle_dav))
        .route("/dav/{id}/{*rest}", any(handle_dav_wild))
}

async fn handle_dav(
    State(state): State<AppState>,
    Path(id): Path<String>,
    req: Request,
) -> axum::response::Response {
    handle_dav_inner(state, id, req).await
}

async fn handle_dav_wild(
    State(state): State<AppState>,
    Path((id, _rest)): Path<(String, String)>,
    req: Request,
) -> axum::response::Response {
    handle_dav_inner(state, id, req).await
}

async fn handle_dav_inner(state: AppState, id: String, req: Request) -> axum::response::Response {
    let mut user = match require_dav_user(&state, &req) {
        Ok(user) => user,
        Err(err) => return err.into_response(),
    };
    // A COPY of a folder arrives as plain creates; naming its source and
    // destination lets private folders inside it copy as private.
    let method = req.method().clone();
    let copy = copy_endpoints(&id, &req);
    // A COPY whose staging endpoints cannot be resolved exactly the way
    // dav-server resolves its destination must not fall through to a live
    // build: dav-server deletes the original destination first, then builds
    // the replacement at the live path. Refuse such a COPY here instead.
    if method.as_str() == "COPY" && copy.is_none() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "Luna couldn't tell where that copy should go. Try again.",
        )
        .into_response();
    }
    let mutating = !matches!(method.as_str(), "GET" | "HEAD" | "PROPFIND" | "OPTIONS");
    // A mutating request holds the drive's mutation lock from before
    // the handler is built through the streamed-write commit and any
    // teardown flush in the task below, the same lock every other
    // writer to this drive takes (see `Db::drive_lock`). Taking it
    // first matters: `dav_handler_for` captures the drive's mount
    // point and checks that the drive is not locked or being erased,
    // so building the handler before the wait let a lock or format
    // that took the drive lock during the wait leave the handler
    // writing to the old mount point. Without the lock at all a
    // WebDAV write could also land inside a folder a copy/move job
    // just published while the job waits to commit its source, and a
    // cancel rollback would then recursively delete the folder
    // including that write. Reads keep running concurrently.
    let drive_guard = if mutating {
        Some(state.db.drive_lock(&id).lock_owned().await)
    } else {
        None
    };
    // The identity above was captured before the wait for the drive lock.
    // A token revoked (or a role demoted) while this request queued must
    // not ride into the handler on that stale identity, so revalidate the
    // credentials now, after the lock is held and before the handler is
    // built from them. Reads never waited, so their capture is still fresh.
    if mutating {
        user = match require_dav_user(&state, &req) {
            Ok(user) => user,
            Err(err) => return err.into_response(),
        };
    }
    let (handler, writes, copy_fs) = match dav_handler_for(&state, &id, user, copy, &method) {
        Ok(pair) => pair,
        Err(err) => return err.into_response(),
    };
    // dav-server drives its sync filesystem trait inline; on two worker
    // threads a slow drive walk would stall the whole API. block_in_place
    // parks this worker so the runtime can replace it while it blocks.
    //
    // That has to happen in its own task. The connection task is the one that
    // reads the request body off the socket (and answers `Expect:
    // 100-continue`); if it blocks itself here, any upload bigger than the
    // first read waits forever for bytes nobody is reading.
    let leaf = uri_leaf(req.uri().path());
    let rt = tokio::runtime::Handle::current();
    // The drive guard moves into the spawned task, and that task owns
    // the whole request: handler execution, response draining, the
    // streamed-write commit, and the filesystem-handle teardown below
    // all run before the guard drops at the end of the task. Dropping
    // this request future while the task runs therefore cannot
    // release the lock under a detached task that is still writing
    // or flushing deletes.
    let joined = tokio::spawn(async move {
        let _drive_guard = drive_guard;
        let mut resp = tokio::task::block_in_place(move || rt.block_on(handler.handle(req)));
        // A COPY answers either with a single status (the whole operation is
        // finished) or with a 207 whose body stream drives the remaining work.
        // Drain that small status body here so the recursive operation is known
        // to be complete before its staging tree settles below; other methods
        // keep streaming their bodies (a download must not buffer here).
        // The same applies to every other mutating 207 (a DELETE or MOVE over
        // a tree): its body stream is what walks the tree, and the stream
        // retains a `GrantFs` clone, so returning it undrained let the walk
        // -- and the buffered removes it flushes -- run after this handler
        // dropped its own handles and released the drive lock. Draining it
        // here finishes the walk, and drops the stream's filesystem clone,
        // while the drive guard above is still held. Read methods keep
        // streaming: a PROPFIND 207 mutates nothing and can be large.
        if method.as_str() == "COPY" || (mutating && resp.status() == StatusCode::MULTI_STATUS) {
            let (parts, body) = resp.into_parts();
            let bytes = axum::body::to_bytes(axum::body::Body::new(body), usize::MAX)
                .await
                .unwrap_or_default();
            resp = axum::http::Response::from_parts(parts, dav_server::body::Body::from(bytes));
        }
        // dav-server calls `flush` before it rejects a body whose length does not
        // match Content-Length or Content-Range. Only now, with its answer in
        // hand, may a streamed body replace the document.
        let mut conflict: Option<&'static str> = None;
        if !resp.status().is_success() {
            writes.discard();
            copy_fs.discard_dir_copy();
        } else {
            // Settle a recursive COPY's staging tree before the answer leaves:
            // publishing only in Drop let a refused publish hide behind a
            // 201/204. A 207 already reports per-item failures, so its staging
            // tree is discarded (never published) and the answer stands.
            let settled = if resp.status() == StatusCode::MULTI_STATUS {
                copy_fs.discard_dir_copy();
                Ok(())
            } else {
                copy_fs.settle_dir_copy()
            };
            match settled {
                Err(message) => {
                    writes.discard();
                    conflict = Some(message);
                }
                Ok(()) => {
                    if let Err(message) = writes.commit() {
                        writes.discard();
                        conflict = Some(message);
                    }
                }
            }
        }
        // Drop this request's filesystem handles while the drive lock is
        // still held: the last `GrantFs` handle flushes buffered removes
        // and settles a staging copy in its `Drop`, and that teardown must
        // run under the same lock as the request itself, not after it.
        // The explicit drops here run before `_drive_guard` drops at the
        // end of this task.
        drop(copy_fs);
        drop(writes);
        match conflict {
            Some(message) => json_error(StatusCode::CONFLICT, message).into_response(),
            None => {
                let (mut parts, body) = resp.into_parts();
                harden_dav_download(&method, &leaf, &mut parts.headers);
                axum::response::Response::from_parts(parts, axum::body::Body::new(body))
            }
        }
    })
    .await;
    let Ok(resp) = joined else {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't finish that file transfer. Try again.",
        )
        .into_response();
    };
    resp
}

/// Last path segment of a DAV request, used as the download's suggested name.
fn uri_leaf(path: &str) -> String {
    path.rsplit('/')
        .find(|part| !part.is_empty())
        .unwrap_or("download")
        .to_string()
}

/// A browser must never render a WebDAV GET inline on Luna's own origin: an
/// uploaded `notes.html` or `notes.svg` would run as Luna and could act as the
/// person who opened it. WebDAV clients only care about the bytes, so any
/// response a browser treats as an active document is forced to a download,
/// with type sniffing off and a sandboxed page as a second barrier. Other
/// methods (PROPFIND, PUT, DELETE, …) are untouched, and an attachment a
/// client or dav-server already set is kept.
fn harden_dav_download(method: &Method, leaf: &str, headers: &mut HeaderMap) {
    if method != Method::GET && method != Method::HEAD {
        return;
    }
    let Some(content_type) = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
    else {
        return;
    };
    if !browser_active_type(content_type) {
        return;
    }
    let already_attachment = headers
        .get(header::CONTENT_DISPOSITION)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.trim_start()
                .get(.."attachment".len())
                .is_some_and(|head| head.eq_ignore_ascii_case("attachment"))
        });
    if !already_attachment {
        headers.insert(
            header::CONTENT_DISPOSITION,
            format!(
                "attachment; filename=\"{}\"",
                crate::files::content_disposition_filename(leaf)
            )
            .parse()
            .unwrap_or_else(|_| "attachment".parse().expect("static header value")),
        );
    }
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        "nosniff".parse().expect("static"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        "sandbox".parse().expect("static"),
    );
}

/// Content types a browser renders as an active document: HTML, XHTML, SVG,
/// and every `text/*` dav-server derives from a file extension.
fn browser_active_type(content_type: &str) -> bool {
    let essence = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    essence == "text/html"
        || essence == "application/xhtml+xml"
        || essence == "image/svg+xml"
        || essence.starts_with("text/")
}

fn require_dav_user(
    state: &AppState,
    req: &Request,
) -> Result<CurrentUser, (StatusCode, axum::Json<serde_json::Value>)> {
    if let Ok(Some((user, device_token_ctx))) = state.auth.resolve_auth_from_headers(req.headers())
    {
        if let Some(token_ctx) = device_token_ctx {
            let addr = req
                .extensions()
                .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
                .map(|ci| ci.0);
            // `/dav` is mounted outside the API guard, so the forwarding
            // headers it strips are still here. Strip the same set for the
            // same reason: a LAN caller must not choose the address its
            // token use is recorded under.
            let mut headers = req.headers().clone();
            let peer_is_loopback = addr.is_some_and(|a| a.ip().is_loopback());
            crate::auth::strip_untrusted_forwarding_headers(&mut headers, peer_is_loopback);
            let client = crate::auth::client_app_name(&headers);
            let origin =
                crate::auth::client_origin_label(addr.as_ref(), &headers, state.connect.wan_ip());
            let detail = match *req.method() {
                axum::http::Method::PUT | axum::http::Method::DELETE | axum::http::Method::POST => {
                    "Modified files"
                }
                _ => "Browsed folder",
            };
            if let Ok(conn) = state.db.lock() {
                let _ = crate::db::note_device_token_activity_rich(
                    &conn,
                    &token_ctx.token_id,
                    token_ctx.last_used_at,
                    "WebDAV folder",
                    detail,
                    &client,
                    &origin,
                );
            }
        }
        return Ok(user);
    }
    // Failed Basic (household password, unknown token, empty) is rate-limited
    // so a WebDAV prompt cannot hammer guesses. Missing credentials just 401.
    if basic_credentials_present(req.headers()) {
        let ip = req
            .extensions()
            .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
            .map(|ci| crate::api::auth::client_ip(&ci.0, req.headers()).to_string())
            .unwrap_or_else(|| "unknown".to_string());
        if !state.dav_limiter.allow(&ip) {
            return Err(json_error(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many tries. Wait a few minutes and try again.",
            ));
        }
    }
    Err(json_error(
        StatusCode::UNAUTHORIZED,
        "Your Luna password does not work here. Enter your Luna username, and enter an access token from Settings → Security as the password.",
    ))
}

fn basic_credentials_present(headers: &HeaderMap) -> bool {
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("Basic "))
}

/// Decode `Authorization: Basic base64(username:password)` (tests / diagnostics).
#[cfg(test)]
fn basic_credentials(headers: &HeaderMap) -> Option<(String, String)> {
    use base64::Engine;
    let encoded = headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Basic ")?;
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .ok()?;
    let text = std::str::from_utf8(&decoded).ok()?;
    let (user, password) = text.split_once(':')?;
    Some((user.to_string(), password.to_string()))
}

/// The path dav-server takes from a `Destination` header: the value itself
/// when it starts with `/`, otherwise the path component of the value
/// parsed as a URL. This is dav-server's own resolution, word for word,
/// using the same `url` parser it uses -- not an approximation of it. A
/// different parser resolves some destinations differently (the `url`
/// parser folds `.` and `..` segments, including percent-encoded spellings,
/// and percent-encodes raw spaces, where `http::Uri` leaves the path as
/// written), and a recursive COPY whose staging endpoint differed from
/// the destination dav-server supplies would miss its staging branch,
/// build at the live path, and do so after dav-server cleared the
/// original folder there. A destination this resolution rejects -- a
/// relative value the URL parser cannot parse -- is refused by the
/// caller instead of guessed at.
fn dav_destination_path(raw: &str) -> Option<String> {
    if raw.starts_with('/') {
        return Some(raw.to_string());
    }
    let url: url::Url = raw.parse().ok()?;
    Some(url.path().to_string())
}

/// Drive-relative source and destination of a WebDAV COPY, if this is one.
fn copy_endpoints(id: &str, req: &Request) -> Option<(String, String)> {
    if req.method().as_str() != "COPY" {
        return None;
    }
    let prefix = format!("/dav/{id}");
    let rel = |path: &str| -> Option<String> {
        // Parse exactly as dav-server does: normalize the whole path first
        // (merging repeated slashes and folding "." and ".."), then match
        // the drive prefix. Stripping the raw prefix first would miss
        // spellings like "/dav//photos/target", which dav-server happily
        // serves while this staging lookup saw no COPY at all.
        let mut dav = dav_server::davpath::DavPath::new(path).ok()?;
        dav.set_prefix(&prefix).ok()?;
        // Same spelling the filesystem applies -- a COPY that only lines up
        // un-normalized is not a private-copy we track.
        crate::files::canonical_rel(dav.as_rel_ospath().to_str()?).ok()
    };
    let src = rel(req.uri().path())?;
    let dst_path = dav_destination_path(req.headers().get("destination")?.to_str().ok()?)?;
    let dst = rel(&dst_path)?;
    Some((src, dst))
}

fn dav_handler_for(
    state: &AppState,
    id: &str,
    user: CurrentUser,
    copy: Option<(String, String)>,
    method: &Method,
) -> Result<(crate::DavHandler, WriteGate, GrantFs), (StatusCode, axum::Json<serde_json::Value>)> {
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna's index is busy. Try again.",
        )
    })?;
    let Some(drive) = crate::db::get_drive(&conn, id).map_err(|e| {
        tracing::warn!(drive = %id, error = %e, "WebDAV could not read the drive row");
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna could not read its list of drives. Try again.",
        )
    })?
    else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "Luna can't find this drive. Check the drive address in your app.",
        ));
    };
    // A locked drive must fail loudly here: Finder and Explorer would otherwise
    // show an empty folder and invite a write into nothing. A locked drive has
    // no mount point, so this comes first.
    if drive.locked || crate::drives::crypt::vault::drive_is_locking(&drive.id) {
        return Err(json_error_code(
            StatusCode::LOCKED,
            "drive_locked",
            crate::files::DRIVE_LOCKED_MSG,
        ));
    }
    if drive.mount_point.is_empty() {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "This drive is not connected.",
        ));
    }
    // Being erased: its mount folder is an empty folder on the system disk.
    if crate::drives::format::drive_is_formatting(&drive.id) {
        return Err(json_error(
            StatusCode::CONFLICT,
            "Luna is erasing this drive right now. Try again when it finishes.",
        ));
    }
    if !has_drive_access(&user, &conn, &drive.id) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "You don't have access to this drive.",
        ));
    }
    let mount_point = drive.mount_point.clone();
    let drive_id = drive.id.clone();
    drop(conn);

    // Per-request handler: grants are user-specific, so we must not share one
    // filesystem across sessions.
    let fs = GrantFs::new(&mount_point, user, drive_id.clone(), state.db.clone())
        .with_cache(state.ram_cache.clone())
        .with_copy(copy)
        .with_method(method.as_str());
    // The handler owns the filesystem; keep a second handle on its staged
    // writes so the caller can install them only after dav-server has
    // accepted the whole body.
    let writes = fs.write_gate();
    // A second handle on the same shared state, so the caller can settle a
    // recursive COPY's staging tree (and hear if publishing refused) before
    // the response is returned, instead of learning about it from Drop.
    let copy_fs = fs.clone();
    Ok((
        crate::DavHandler::builder()
            .filesystem(Box::new(fs))
            .locksystem(FakeLs::new())
            .strip_prefix(format!("/dav/{drive_id}"))
            .build_handler(),
        writes,
        copy_fs,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api;
    use crate::auth::hash_device_token;
    use crate::drives::DriveManager;
    use crate::drives::mount::shared_mock;
    use axum::body::Body;
    use axum::extract::ConnectInfo;
    use axum::http::{Method, Request as HttpReq};
    use base64::Engine;
    use tower::ServiceExt;

    const CLIENT: std::net::SocketAddr = std::net::SocketAddr::new(
        std::net::IpAddr::V4(std::net::Ipv4Addr::new(127, 0, 0, 1)),
        54321,
    );

    fn test_app(mount: &std::path::Path) -> (tempfile::TempDir, axum::Router, crate::AppState) {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        // The drive's marker prefix names its trash dir — deletes need it.
        let prefix = luna_core::marker::pick_prefix(mount).unwrap();
        crate::drives::drive_db::create(
            mount,
            &luna_core::marker::Marker::new("photos", "Photos"),
            &prefix,
        )
        .unwrap();
        crate::db::upsert_drive(
            &conn,
            "photos",
            "Photos",
            "as_is",
            "ext4",
            "sda",
            mount.to_str().unwrap(),
        )
        .unwrap();
        let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
        let state = crate::AppState::new(conn, drive_manager, dir.path());
        let app = api::router()
            .merge(router())
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state.clone());
        (dir, app, state)
    }

    fn req(method: Method, uri: &str, auth: Option<&str>) -> HttpReq<Body> {
        let mut builder = HttpReq::builder().method(method).uri(uri);
        if let Some(a) = auth {
            builder = builder.header("authorization", a);
        }
        let mut http = builder.body(Body::empty()).unwrap();
        http.extensions_mut().insert(ConnectInfo(CLIENT));
        http
    }

    fn req_body(
        method: Method,
        uri: &str,
        auth: Option<&str>,
        body: &'static [u8],
    ) -> HttpReq<Body> {
        let mut builder = HttpReq::builder().method(method).uri(uri);
        if let Some(a) = auth {
            builder = builder.header("authorization", a);
        }
        let mut http = builder.body(Body::from(body)).unwrap();
        http.extensions_mut().insert(ConnectInfo(CLIENT));
        http
    }

    fn basic(user: &str, password: &str) -> String {
        let encoded =
            base64::engine::general_purpose::STANDARD.encode(format!("{user}:{password}"));
        format!("Basic {encoded}")
    }

    async fn call(app: &axum::Router, r: HttpReq<Body>) -> axum::response::Response {
        app.clone().oneshot(r).await.unwrap()
    }

    fn json_req(
        method: Method,
        uri: &str,
        body: &str,
        cookie: Option<&str>,
        csrf: Option<&str>,
    ) -> HttpReq<Body> {
        let mut builder = HttpReq::builder()
            .method(method)
            .uri(uri)
            .header("content-type", "application/json");
        if let Some(c) = cookie {
            builder = builder.header("cookie", c);
        }
        if let Some(t) = csrf {
            builder = builder.header("x-csrf-token", t);
        }
        let mut http = builder.body(Body::from(body.to_string())).unwrap();
        http.extensions_mut().insert(ConnectInfo(CLIENT));
        http
    }

    fn auth_cookies(res: &axum::response::Response) -> (String, String) {
        let mut session = String::new();
        let mut csrf = String::new();
        for value in res.headers().get_all(axum::http::header::SET_COOKIE) {
            let s = value.to_str().unwrap();
            let part = s.split(';').next().unwrap_or("");
            if part.starts_with("luna_session=") {
                session = part.to_string();
            } else if let Some(token) = part.strip_prefix("luna_csrf=") {
                csrf = token.to_string();
            }
        }
        (session, csrf)
    }

    async fn login_and_token(
        app: &axum::Router,
        username: &str,
        password: &str,
        token_name: &str,
    ) -> String {
        let res = call(
            app,
            json_req(
                Method::POST,
                "/api/v1/auth/login",
                &format!(r#"{{"username":"{username}","password":"{password}"}}"#),
                None,
                None,
            ),
        )
        .await;
        assert_eq!(res.status(), 200, "login {username}");
        let (session, csrf) = auth_cookies(&res);
        let cookie = format!("{session}; luna_csrf={csrf}");
        let res = call(
            app,
            json_req(
                Method::POST,
                "/api/v1/device-tokens",
                &format!(r#"{{"name":"{token_name}"}}"#),
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        assert_eq!(res.status(), 200);
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        v["token"].as_str().unwrap().to_string()
    }

    async fn setup_admin_and_token(app: &axum::Router) -> String {
        let res = call(
            app,
            json_req(
                Method::POST,
                "/api/v1/auth/register",
                r#"{"username":"max","display_name":"Max","password":"hunter22hunter1"}"#,
                None,
                None,
            ),
        )
        .await;
        assert_eq!(res.status(), 200);
        login_and_token(app, "max", "hunter22hunter1", "Finder on the kitchen Mac").await
    }

    /// Admin + member with a grant. Returns (admin_token, member_token, member_user_id).
    async fn setup_admin_member_grant(
        app: &axum::Router,
        state: &crate::AppState,
        grant_path: &str,
        permission: &str,
    ) -> (String, String, String) {
        let admin_token = setup_admin_and_token(app).await;

        // Admin session to create member.
        let res = call(
            app,
            json_req(
                Method::POST,
                "/api/v1/auth/login",
                r#"{"username":"max","password":"hunter22hunter1"}"#,
                None,
                None,
            ),
        )
        .await;
        assert_eq!(res.status(), 200);
        let (session, csrf) = auth_cookies(&res);
        let cookie = format!("{session}; luna_csrf={csrf}");

        let res = call(
            app,
            json_req(
                Method::POST,
                "/api/v1/users",
                r#"{"username":"sam","display_name":"Sam","password":"hunter22hunter1","role":"user"}"#,
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        assert_eq!(res.status(), 200);
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let sam_id = v["id"].as_str().unwrap().to_string();

        {
            let conn = state.db.lock().unwrap();
            crate::db::insert_access_member(
                &conn,
                &crate::db::AccessMemberRow {
                    id: "g-sam".into(),
                    subject_kind: crate::access::KIND_PATH.into(),
                    drive_id: "photos".into(),
                    path: grant_path.into(),
                    album_id: String::new(),
                    user_id: sam_id.clone(),
                    caps: if permission == "write" {
                        crate::access::CAP_ALL
                    } else {
                        crate::access::CAP_VIEW
                    },
                    created_by: "test".into(),
                },
            )
            .unwrap();
        }

        let member_token = login_and_token(app, "sam", "hunter22hunter1", "Sam's laptop").await;
        (admin_token, member_token, sam_id)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_accepts_device_token_as_basic_password() {
        let mount = tempfile::tempdir().unwrap();
        let (_dir, app, _state) = test_app(mount.path());
        let token = setup_admin_and_token(&app).await;

        let res = call(
            &app,
            req(Method::GET, "/dav/photos/", Some(&basic("max", &token))),
        )
        .await;
        assert_ne!(res.status(), StatusCode::UNAUTHORIZED);
        assert_ne!(res.status(), StatusCode::FORBIDDEN);
        assert!(
            res.status().is_success() || res.status() == StatusCode::METHOD_NOT_ALLOWED,
            "unexpected status {}",
            res.status()
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_rejects_household_password() {
        let mount = tempfile::tempdir().unwrap();
        let (_dir, app, _state) = test_app(mount.path());
        let _token = setup_admin_and_token(&app).await;

        let res = call(
            &app,
            req(
                Method::GET,
                "/dav/photos/",
                Some(&basic("max", "hunter22hunter1")),
            ),
        )
        .await;
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(
            text.contains("access token"),
            "plain-language token hint: {text}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_accepts_token_as_username_with_empty_password() {
        let mount = tempfile::tempdir().unwrap();
        let (_dir, app, _state) = test_app(mount.path());
        let token = setup_admin_and_token(&app).await;

        let res = call(
            &app,
            req(Method::GET, "/dav/photos/", Some(&basic(&token, ""))),
        )
        .await;
        assert_ne!(res.status(), StatusCode::UNAUTHORIZED);
        assert_ne!(res.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_member_with_write_grant_can_read_granted_path() {
        let mount = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(mount.path().join("family")).unwrap();
        std::fs::write(mount.path().join("family/hi.txt"), b"hello").unwrap();
        std::fs::create_dir_all(mount.path().join("secret")).unwrap();
        std::fs::write(mount.path().join("secret/nope.txt"), b"nope").unwrap();
        let (_dir, app, state) = test_app(mount.path());
        let (_admin, member_token, _) =
            setup_admin_member_grant(&app, &state, "family", "write").await;

        let res = call(
            &app,
            req(
                Method::GET,
                "/dav/photos/family/hi.txt",
                Some(&basic("sam", &member_token)),
            ),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        assert_eq!(&body[..], b"hello");

        let res = call(
            &app,
            req(
                Method::GET,
                "/dav/photos/secret/nope.txt",
                Some(&basic("sam", &member_token)),
            ),
        )
        .await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_member_read_grant_rejects_put() {
        let mount = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(mount.path().join("family")).unwrap();
        let (_dir, app, state) = test_app(mount.path());
        let (_admin, member_token, _) =
            setup_admin_member_grant(&app, &state, "family", "read").await;

        let res = call(
            &app,
            req_body(
                Method::PUT,
                "/dav/photos/family/new.txt",
                Some(&basic("sam", &member_token)),
                b"data",
            ),
        )
        .await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }

    /// A mutating WebDAV request queues on the drive's mutation lock:
    /// while a copy/move job (or any other writer) holds it, a PUT must
    /// wait instead of landing inside a just-published folder whose
    /// rollback would then delete the write along with the folder.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_put_waits_for_the_drive_lock() {
        let mount = tempfile::tempdir().unwrap();
        let (_dir, app, state) = test_app(mount.path());
        let token = setup_admin_and_token(&app).await;
        let drive_guard = state.db.drive_lock("photos").lock_owned().await;

        let app2 = app.clone();
        let auth = basic("max", &token);
        let mut put = tokio::spawn(async move {
            let res = call(
                &app2,
                req_body(Method::PUT, "/dav/photos/new.txt", Some(&auth), b"data"),
            )
            .await;
            res.status()
        });
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(300), &mut put)
                .await
                .is_err(),
            "the PUT waits behind the drive lock holding nothing"
        );
        assert!(
            !mount.path().join("new.txt").exists(),
            "no file lands while the drive lock is held"
        );
        drop(drive_guard);
        let status = tokio::time::timeout(std::time::Duration::from_secs(5), &mut put)
            .await
            .expect("the PUT settles once the drive lock frees")
            .unwrap();
        assert!(status.is_success(), "PUT status {status}");
        assert_eq!(
            std::fs::read(mount.path().join("new.txt")).unwrap(),
            b"data",
            "the PUT lands whole once the lock frees"
        );
    }

    /// A mutating request builds its handler only after the drive lock
    /// frees: a mount point change that lands while the request waits
    /// for the lock is the one the handler writes to, never the mount
    /// point captured before the wait.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_put_builds_its_handler_after_the_drive_lock() {
        let mount = tempfile::tempdir().unwrap();
        let (_dir, app, state) = test_app(mount.path());
        let token = setup_admin_and_token(&app).await;
        let mount2 = tempfile::tempdir().unwrap();
        let prefix2 = luna_core::marker::pick_prefix(mount2.path()).unwrap();
        crate::drives::drive_db::create(
            mount2.path(),
            &luna_core::marker::Marker::new("photos", "Photos"),
            &prefix2,
        )
        .unwrap();
        let drive_guard = state.db.drive_lock("photos").lock_owned().await;

        let app2 = app.clone();
        let auth = basic("max", &token);
        let mut put = tokio::spawn(async move {
            let res = call(
                &app2,
                req_body(Method::PUT, "/dav/photos/new.txt", Some(&auth), b"data"),
            )
            .await;
            res.status()
        });
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(300), &mut put)
                .await
                .is_err(),
            "the PUT waits behind the drive lock holding nothing"
        );
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "UPDATE drives SET mount_point = ?1 WHERE id = 'photos'",
                rusqlite::params![mount2.path().to_str().unwrap()],
            )
            .unwrap();
        }
        drop(drive_guard);
        let status = tokio::time::timeout(std::time::Duration::from_secs(5), &mut put)
            .await
            .expect("the PUT settles once the drive lock frees")
            .unwrap();
        assert!(status.is_success(), "PUT status {status}");
        assert_eq!(
            std::fs::read(mount2.path().join("new.txt")).unwrap(),
            b"data",
            "the PUT lands on the mount point current after the wait"
        );
        assert!(
            !mount.path().join("new.txt").exists(),
            "the PUT does not write to the mount point captured before the wait"
        );
    }

    /// The drive guard lives in the spawned task that runs the request:
    /// dropping the request future mid-upload (a client that goes away)
    /// cannot release the lock while the detached task is still
    /// writing, and the upload still lands whole once its body arrives.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_drive_lock_stays_with_the_task_after_the_request_future_is_dropped() {
        let mount = tempfile::tempdir().unwrap();
        let (_dir, app, state) = test_app(mount.path());
        let token = setup_admin_and_token(&app).await;
        let notify = std::sync::Arc::new(tokio::sync::Notify::new());
        let notify2 = notify.clone();
        let frames = futures_util::stream::once(async move {
            notify2.notified().await;
            Ok::<_, std::convert::Infallible>(bytes::Bytes::from_static(b"data"))
        });
        let mut http = HttpReq::builder()
            .method(Method::PUT)
            .uri("/dav/photos/new.txt")
            .header("authorization", basic("max", &token))
            .header("content-length", "4")
            .body(axum::body::Body::from_stream(frames))
            .unwrap();
        http.extensions_mut().insert(ConnectInfo(CLIENT));
        let app2 = app.clone();
        let mut request = tokio::spawn(async move { call(&app2, http).await.status() });

        // Wait until the upload is staged mid-body: the task is inside
        // the handler, holding the drive lock, with its body parked.
        let mut staged_seen = false;
        for _ in 0..250 {
            let staged = std::fs::read_dir(mount.path())
                .unwrap()
                .filter_map(|e| e.ok())
                .any(|e| e.file_name().to_string_lossy().contains("-upload."));
            if staged {
                staged_seen = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        request.abort();
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), &mut request).await;
        // Capture both results and release the body stream before
        // asserting either: a staging poll that timed out, or a guard
        // that had dropped early, would otherwise panic with the
        // detached block_in_place task still parked on a body that
        // never arrives, and runtime shutdown would wait for it
        // indefinitely instead of failing the test.
        let lock_held = state.db.drive_lock("photos").try_lock_owned().is_err();

        notify.notify_one();
        assert!(staged_seen, "the PUT reached its staged body write");
        assert!(
            lock_held,
            "the detached task still holds the drive lock after the request future is dropped"
        );
        let mut landed = false;
        for _ in 0..250 {
            if std::fs::read(mount.path().join("new.txt")).is_ok_and(|b| b == b"data") {
                landed = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(
            landed,
            "the PUT lands whole after the request future was dropped"
        );
        let mut freed = false;
        for _ in 0..250 {
            match state.db.drive_lock("photos").try_lock_owned() {
                Ok(guard) => {
                    drop(guard);
                    freed = true;
                    break;
                }
                Err(_) => tokio::time::sleep(std::time::Duration::from_millis(20)).await,
            }
        }
        assert!(freed, "the drive lock frees once the task's teardown ends");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_member_without_grant_forbidden() {
        let mount = tempfile::tempdir().unwrap();
        let (_dir, app, _state) = test_app(mount.path());
        let _admin = setup_admin_and_token(&app).await;

        let res = call(
            &app,
            json_req(
                Method::POST,
                "/api/v1/auth/login",
                r#"{"username":"max","password":"hunter22hunter1"}"#,
                None,
                None,
            ),
        )
        .await;
        let (session, csrf) = auth_cookies(&res);
        let cookie = format!("{session}; luna_csrf={csrf}");
        let res = call(
            &app,
            json_req(
                Method::POST,
                "/api/v1/users",
                r#"{"username":"sam","display_name":"Sam","password":"hunter22hunter1","role":"user"}"#,
                Some(&cookie),
                Some(&csrf),
            ),
        )
        .await;
        assert_eq!(res.status(), 200);
        let member_token = login_and_token(&app, "sam", "hunter22hunter1", "Sam no grant").await;

        let res = call(
            &app,
            req(
                Method::GET,
                "/dav/photos/",
                Some(&basic("sam", &member_token)),
            ),
        )
        .await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(
            text.contains("don't have access") || text.contains("access"),
            "{text}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_admin_still_sees_whole_drive() {
        let mount = tempfile::tempdir().unwrap();
        std::fs::write(mount.path().join("anywhere.txt"), b"yes").unwrap();
        let (_dir, app, _state) = test_app(mount.path());
        let token = setup_admin_and_token(&app).await;

        let res = call(
            &app,
            req(
                Method::GET,
                "/dav/photos/anywhere.txt",
                Some(&basic("max", &token)),
            ),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
    }

    /// An uploaded page served over WebDAV must not render as Luna: browsers
    /// get a download, no type sniffing and a sandboxed document; plain bytes
    /// keep dav-server's own headers so normal downloads and DAV clients are
    /// untouched.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_get_forces_active_documents_to_download() {
        let mount = tempfile::tempdir().unwrap();
        std::fs::write(
            mount.path().join("notes.html"),
            b"<script>alert(1)</script>",
        )
        .unwrap();
        std::fs::write(
            mount.path().join("drawing.svg"),
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
        )
        .unwrap();
        std::fs::write(mount.path().join("photo.png"), b"png").unwrap();
        let (_dir, app, _state) = test_app(mount.path());
        let token = setup_admin_and_token(&app).await;

        for file in ["notes.html", "drawing.svg"] {
            let res = call(
                &app,
                req(
                    Method::GET,
                    &format!("/dav/photos/{file}"),
                    Some(&basic("max", &token)),
                ),
            )
            .await;
            assert_eq!(res.status(), StatusCode::OK, "{file}");
            let headers = res.headers();
            let disposition = headers
                .get("content-disposition")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            assert!(
                disposition.starts_with("attachment;") && disposition.contains(file),
                "{file}: {disposition}"
            );
            assert_eq!(
                headers
                    .get("x-content-type-options")
                    .and_then(|v| v.to_str().ok()),
                Some("nosniff"),
                "{file}"
            );
            assert_eq!(
                headers
                    .get("content-security-policy")
                    .and_then(|v| v.to_str().ok()),
                Some("sandbox"),
                "{file}"
            );
        }

        // An image is not an active document: no disposition is added.
        let res = call(
            &app,
            req(
                Method::GET,
                "/dav/photos/photo.png",
                Some(&basic("max", &token)),
            ),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert!(res.headers().get("content-disposition").is_none());
    }

    #[test]
    fn dav_download_hardening_only_touches_get_and_head() {
        let mut get = HeaderMap::new();
        get.insert(
            header::CONTENT_TYPE,
            "text/html; charset=utf-8".parse().unwrap(),
        );
        harden_dav_download(&Method::GET, "notes.html", &mut get);
        assert_eq!(
            get.get(header::CONTENT_DISPOSITION)
                .and_then(|v| v.to_str().ok()),
            Some("attachment; filename=\"notes.html\"")
        );

        // A HEAD gets the same headers for its headers-only answer.
        let mut head = HeaderMap::new();
        head.insert(header::CONTENT_TYPE, "image/svg+xml".parse().unwrap());
        harden_dav_download(&Method::HEAD, "drawing.svg", &mut head);
        assert_eq!(
            head.get(header::CONTENT_DISPOSITION)
                .and_then(|v| v.to_str().ok()),
            Some("attachment; filename=\"drawing.svg\"")
        );

        // PROPFIND (application/xml) and plain bytes are left alone.
        let mut propfind = HeaderMap::new();
        propfind.insert(
            header::CONTENT_TYPE,
            "application/xml; charset=utf-8".parse().unwrap(),
        );
        harden_dav_download(&Method::from_bytes(b"PROPFIND").unwrap(), "", &mut propfind);
        assert!(propfind.get(header::CONTENT_DISPOSITION).is_none());
        assert!(propfind.get("content-security-policy").is_none());

        // An attachment a client or dav-server already set is kept.
        let mut kept = HeaderMap::new();
        kept.insert(header::CONTENT_TYPE, "text/plain".parse().unwrap());
        kept.insert(
            header::CONTENT_DISPOSITION,
            "attachment; filename=\"keep.txt\"".parse().unwrap(),
        );
        harden_dav_download(&Method::GET, "keep.txt", &mut kept);
        assert_eq!(
            kept.get(header::CONTENT_DISPOSITION)
                .and_then(|v| v.to_str().ok()),
            Some("attachment; filename=\"keep.txt\"")
        );
        assert_eq!(
            kept.get("content-security-policy")
                .and_then(|v| v.to_str().ok()),
            Some("sandbox")
        );
    }

    /// The WebDAV surface is mounted outside the API guard, which is where
    /// forwarding headers are normally dropped. A LAN caller must not be able
    /// to choose the place its token use is recorded under.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_origin_label_ignores_forwarded_headers_from_lan_peer() {
        let mount = tempfile::tempdir().unwrap();
        let (_dir, app, state) = test_app(mount.path());
        let token = setup_admin_and_token(&app).await;

        let lan = std::net::SocketAddr::new(
            std::net::IpAddr::V4(std::net::Ipv4Addr::new(192, 168, 1, 50)),
            55000,
        );
        let mut http = HttpReq::builder()
            .method(Method::from_bytes(b"PROPFIND").unwrap())
            .uri("/dav/photos/")
            .header("authorization", basic("max", &token))
            .header("cf-connecting-ip", "198.51.100.7")
            .header("x-real-ip", "198.51.100.7")
            .header("x-forwarded-for", "198.51.100.7")
            .header("forwarded", "for=198.51.100.7")
            .body(Body::empty())
            .unwrap();
        http.extensions_mut().insert(ConnectInfo(lan));
        let user = match require_dav_user(&state, &http) {
            Ok(user) => user,
            Err(_) => panic!("a device token must authenticate over WebDAV"),
        };
        assert_eq!(user.role, "admin");

        let conn = state.db.lock().unwrap();
        let origin: String = conn
            .query_row(
                "SELECT origin FROM device_token_usage ORDER BY id DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            origin.contains("Home network"),
            "a LAN peer's label comes from its address, not its header: {origin}"
        );
        assert!(
            !origin.contains("Connect"),
            "a written header must not claim the tunnel: {origin}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_deep_grant_lists_ancestors_hides_siblings() {
        let mount = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(mount.path().join("family/photos")).unwrap();
        std::fs::create_dir_all(mount.path().join("secret")).unwrap();
        std::fs::write(mount.path().join("family/photos/a.txt"), b"a").unwrap();
        let (_dir, app, state) = test_app(mount.path());
        let (_admin, member_token, _) =
            setup_admin_member_grant(&app, &state, "family/photos", "read").await;

        // PROPFIND is the usual list; GET on a directory may 405 — use PROPFIND.
        let res = call(
            &app,
            req(
                Method::from_bytes(b"PROPFIND").unwrap(),
                "/dav/photos/",
                Some(&basic("sam", &member_token)),
            ),
        )
        .await;
        assert!(
            res.status().is_success() || res.status() == StatusCode::MULTI_STATUS,
            "root propfind {}",
            res.status()
        );
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(
            text.contains("family"),
            "ancestor folder should appear: {text}"
        );
        assert!(
            !text.contains("secret"),
            "sibling outside grant must be hidden: {text}"
        );

        let res = call(
            &app,
            req(
                Method::GET,
                "/dav/photos/family/photos/a.txt",
                Some(&basic("sam", &member_token)),
            ),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
    }

    /// Waypoint ancestors must answer PROPFIND with masked metadata: the dir
    /// stays a dir, but real mtimes/sizes on an unviewable ancestor would be
    /// an activity-timing oracle.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_waypoint_ancestor_propfind_masks_metadata() {
        let mount = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(mount.path().join("family/photos")).unwrap();
        std::fs::write(mount.path().join("family/photos/a.txt"), b"a").unwrap();
        let (_dir, app, state) = test_app(mount.path());
        let (_admin, member_token, _) =
            setup_admin_member_grant(&app, &state, "family/photos", "read").await;

        async fn propfind(app: &axum::Router, uri: &str, token: &str) -> String {
            let mut http = HttpReq::builder()
                .method(Method::from_bytes(b"PROPFIND").unwrap())
                .uri(uri)
                .header("authorization", basic("sam", token))
                .header("depth", "1")
                .body(Body::empty())
                .unwrap();
            http.extensions_mut().insert(ConnectInfo(CLIENT));
            let res = call(app, http).await;
            assert_eq!(res.status(), StatusCode::MULTI_STATUS, "PROPFIND {uri}");
            let body = axum::body::to_bytes(res.into_body(), 1 << 20)
                .await
                .unwrap();
            String::from_utf8_lossy(&body).into_owned()
        }

        // The ancestor dir reports the fixed epoch mtime…
        let text = propfind(&app, "/dav/photos/", &member_token).await;
        let family_block = text
            .split("<D:response>")
            .find(|b| b.contains("family/</D:href>"))
            .expect("family ancestor should be listed");
        assert!(
            family_block.contains("Jan 1970"),
            "waypoint ancestor mtime must be epoch-masked: {family_block}"
        );

        // …while the granted dir keeps its real one.
        let text = propfind(&app, "/dav/photos/family/photos/", &member_token).await;
        let granted_block = text
            .split("<D:response>")
            .find(|b| b.contains("family/photos/</D:href>"))
            .expect("granted dir should be listed");
        assert!(
            !granted_block.contains("Jan 1970"),
            "viewable dir keeps real metadata: {granted_block}"
        );
    }

    /// DELETE on a folder tree must land in trash as ONE entry for the
    /// requested path — not a scatter of per-child entries.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_delete_tree_lands_as_single_trash_entry() {
        let mount = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(mount.path().join("family/sub")).unwrap();
        std::fs::write(mount.path().join("family/a.txt"), b"a").unwrap();
        std::fs::write(mount.path().join("family/sub/b.txt"), b"b").unwrap();
        let (_dir, app, _state) = test_app(mount.path());
        let token = setup_admin_and_token(&app).await;

        let res = call(
            &app,
            req(
                Method::DELETE,
                "/dav/photos/family",
                Some(&basic("max", &token)),
            ),
        )
        .await;
        let st = res.status();
        assert!(st.is_success(), "DELETE family got {st}");
        // The tree is already gone before the caller consumes the
        // response body: a mutating 207 body is drained inside the
        // handler, under the drive lock, so the walk it drives (and
        // the buffered removes it flushes) finish there instead of
        // trailing the released lock from the returned stream.
        assert!(
            !mount.path().join("family").exists(),
            "the delete walked and flushed before the body was consumed"
        );
        let _ = axum::body::to_bytes(res.into_body(), 1 << 20).await;

        assert!(!mount.path().join("family").exists());
        let prefix = crate::drives::drive_db::prefix_for(mount.path()).unwrap();
        let trash = mount.path().join(format!("{prefix}-trash"));
        let entries: Vec<String> = std::fs::read_dir(&trash)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries.len(), 1, "one tree delete = one trash entry");
        assert!(entries[0].ends_with("-family"));
        // The whole subtree moved with the top-level entry.
        assert!(trash.join(&entries[0]).join("sub/b.txt").exists());
        assert!(trash.join(&entries[0]).join("a.txt").exists());
    }

    /// A MOVE onto one of its own ancestors is refused before the destination
    /// walk commits. Otherwise the walk trashes the destination tree - which
    /// contains the source - and the rename then fails with a missing source.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_move_onto_an_ancestor_keeps_the_whole_tree() {
        let mount = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(mount.path().join("family/sub")).unwrap();
        std::fs::write(mount.path().join("family/sub/keep.txt"), b"keep").unwrap();
        let (_dir, app, _state) = test_app(mount.path());
        let token = setup_admin_and_token(&app).await;

        let mut http = HttpReq::builder()
            .method(Method::from_bytes(b"MOVE").unwrap())
            .uri("/dav/photos/family/sub/keep.txt")
            .header("authorization", basic("max", &token))
            .header("destination", "/dav/photos/family")
            .body(Body::empty())
            .unwrap();
        http.extensions_mut().insert(ConnectInfo(CLIENT));
        let res = call(&app, http).await;
        assert!(
            !res.status().is_success(),
            "an overlapping MOVE must fail: {}",
            res.status()
        );
        let _ = axum::body::to_bytes(res.into_body(), 1 << 20).await;

        assert_eq!(
            std::fs::read(mount.path().join("family/sub/keep.txt")).unwrap(),
            b"keep"
        );
        let prefix = crate::drives::drive_db::prefix_for(mount.path()).unwrap();
        let trash = mount.path().join(format!("{prefix}-trash"));
        let entries: Vec<String> = match std::fs::read_dir(&trash) {
            Ok(read) => read
                .filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect(),
            Err(_) => Vec::new(),
        };
        assert!(entries.is_empty(), "nothing may be trashed: {entries:?}");
    }

    #[test]
    fn hashed_device_token_is_not_the_household_password() {
        assert_ne!(hash_device_token("hunter22hunter1"), hash_device_token(""));
    }

    /// COPY endpoints are parsed with dav-server's own rules (the whole
    /// path normalizes before the drive prefix matches), so a destination
    /// spelled "/dav//photos/target" still names this COPY's staging
    /// tree instead of falling back to building at the live destination.
    #[test]
    fn copy_endpoints_match_dav_server_normalization() {
        let mk = |uri: &str, dst: &str| {
            HttpReq::builder()
                .method(Method::from_bytes(b"COPY").unwrap())
                .uri(uri)
                .header("destination", dst)
                .body(Body::empty())
                .unwrap()
        };
        let want = Some(("src".to_string(), "target".to_string()));
        assert_eq!(
            copy_endpoints("photos", &mk("/dav/photos/src", "/dav//photos/target")),
            want,
            "a doubled slash in the destination prefix still matches"
        );
        assert_eq!(
            copy_endpoints(
                "photos",
                &mk("/dav/photos/src", "http://luna.local/dav//photos/target")
            ),
            want,
            "an absolute destination URL normalizes the same way"
        );
        assert_eq!(
            copy_endpoints(
                "photos",
                &mk("/dav/photos/src", r"http://luna.local/dav\photos\target")
            ),
            want,
            "backslashes in a special-scheme absolute destination are separators"
        );
        assert_eq!(
            copy_endpoints(
                "photos",
                &mk(
                    "/dav/photos/src",
                    "http://luna.local/dav/photos/target#part"
                )
            ),
            want,
            "a fragment on an absolute destination is dropped"
        );
        assert_eq!(
            copy_endpoints(
                "photos",
                &mk("/dav/photos/src", "http://luna.local/dav/photos/target?x=1")
            ),
            want,
            "a query on an absolute destination is not part of the path"
        );
        assert_eq!(
            copy_endpoints(
                "photos",
                &mk("/dav/photos/src", "http://luna.local/dav/photos/my folder")
            ),
            Some(("src".to_string(), "my folder".to_string())),
            "the url parser percent-encodes a raw space and dav-server decodes it back"
        );
        assert_eq!(
            copy_endpoints(
                "photos",
                &mk(
                    "/dav/photos/src",
                    "http://luna.local/dav/photos/a/../target"
                )
            ),
            want,
            "the url parser folds a plain dot-dot segment before dav-server sees the path"
        );
        assert_eq!(
            copy_endpoints(
                "photos",
                &mk(
                    "/dav/photos/src",
                    "http://luna.local/dav/photos/a/%2e%2e/target"
                )
            ),
            want,
            "the url parser folds a percent-encoded dot-dot segment the same way"
        );
        assert_eq!(
            copy_endpoints(
                "photos",
                &mk("/dav/photos/src", "http://luna.local/dav/photos/a%2Fb")
            ),
            None,
            "a segment that decodes to a slash is refused, as dav-server refuses it"
        );
        assert_eq!(
            copy_endpoints("photos", &mk("/dav/photos/src", "dav/photos/target")),
            None,
            "a relative destination cannot be resolved"
        );
        let no_dst = HttpReq::builder()
            .method(Method::from_bytes(b"COPY").unwrap())
            .uri("/dav/photos/src")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            copy_endpoints("photos", &no_dst),
            None,
            "a COPY without a destination cannot stage"
        );
        assert_eq!(
            copy_endpoints("photos", &mk("/dav/photos/src", "/dav/photos//target")),
            want,
            "a doubled slash after the drive id still matches"
        );
        assert_eq!(
            copy_endpoints("photos", &mk("/dav/photos/./src", "/dav/photos/target")),
            Some(("src".to_string(), "target".to_string())),
            "dot segments fold away as dav-server folds them"
        );
        assert_eq!(
            copy_endpoints("photos", &mk("/dav/photos/src", "/dav/other/target")),
            None,
            "a destination on another drive is not this COPY"
        );
        assert_eq!(
            copy_endpoints("photos", &mk("/dav/photos/src", "/target")),
            None,
            "a destination outside the drive prefix is not this COPY"
        );
    }

    #[test]
    fn basic_split_keeps_token_case() {
        let mut h = HeaderMap::new();
        let encoded = base64::engine::general_purpose::STANDARD.encode("Max:AbC");
        h.insert(
            axum::http::header::AUTHORIZATION,
            format!("Basic {encoded}").parse().unwrap(),
        );
        let (u, p) = basic_credentials(&h).unwrap();
        assert_eq!(u, "Max");
        assert_eq!(p, "AbC");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_does_not_follow_symlink_escape() {
        use std::os::unix::fs::symlink;
        let mount = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), b"secret-bytes").unwrap();
        std::fs::create_dir_all(mount.path().join("family")).unwrap();
        symlink(outside.path(), mount.path().join("family/escape")).unwrap();
        std::fs::write(mount.path().join("family/ok.txt"), b"ok").unwrap();
        let (_dir, app, state) = test_app(mount.path());
        let (_admin, member_token, _) =
            setup_admin_member_grant(&app, &state, "family", "write").await;
        let res = call(
            &app,
            req(
                Method::GET,
                "/dav/photos/family/escape/secret.txt",
                Some(&basic("sam", &member_token)),
            ),
        )
        .await;
        assert_ne!(res.status(), StatusCode::OK);
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(
            !text.contains("secret-bytes"),
            "symlink escape must not leak outside the drive: {text}"
        );
    }
    /// Real sockets, not `oneshot`: the body arrives after the headers (as it
    /// does from Finder, Explorer and davfs2, which also wait for `100 Continue`).
    ///
    /// Runs on its own thread and runtime and is judged from outside: when the
    /// handler deadlocks, a blocked runtime cannot report its own timeout, and
    /// dropping it would hang the whole test run.
    #[test]
    fn dav_put_larger_than_the_first_read_does_not_hang() {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .unwrap();
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                rt.block_on(dav_put_scenario());
            }));
            let _ = tx.send(outcome.is_ok());
            // A hung runtime must not be dropped (it would block here forever).
            std::mem::forget(rt);
        });
        match rx.recv_timeout(std::time::Duration::from_secs(30)) {
            Ok(true) => {}
            Ok(false) => panic!("the upload scenario failed"),
            Err(_) => panic!("the upload hung: the WebDAV handler is blocking the connection task"),
        }
    }

    async fn dav_put_scenario() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mount = tempfile::tempdir().unwrap();
        let (_dir, app, _state) = test_app(mount.path());
        let token = setup_admin_and_token(&app).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            .unwrap();
        });
        let body = vec![7u8; 300_000];
        let mut sock = tokio::net::TcpStream::connect(addr).await.unwrap();
        let head = format!(
            "PUT /dav/photos/big.bin HTTP/1.1\r\nHost: luna\r\nAuthorization: {}\r\nContent-Length: {}\r\nExpect: 100-continue\r\n\r\n",
            basic("max", &token),
            body.len()
        );
        sock.write_all(head.as_bytes()).await.unwrap();
        let mut buf = vec![0u8; 4096];
        let mut seen = String::new();
        while !seen.contains("100 Continue") {
            let n = sock.read(&mut buf).await.unwrap();
            assert!(n > 0, "connection closed before 100 Continue: {seen}");
            seen.push_str(&String::from_utf8_lossy(&buf[..n]));
        }
        sock.write_all(&body).await.unwrap();
        let mut tail = String::new();
        while !tail.contains("201") {
            let n = sock.read(&mut buf).await.unwrap();
            assert!(n > 0, "connection closed before the final answer: {tail}");
            tail.push_str(&String::from_utf8_lossy(&buf[..n]));
        }
        assert_eq!(
            std::fs::metadata(mount.path().join("big.bin"))
                .unwrap()
                .len(),
            300_000
        );
    }

    /// dav-server discards an over-length frame, flushes the body and only
    /// then answers 400. If the earlier frames already supplied the declared
    /// length, installing at flush would replace the document behind a
    /// rejected PUT. The handler commits only after it sees success.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_overlength_put_never_replaces_the_document() {
        let mount = tempfile::tempdir().unwrap();
        std::fs::write(mount.path().join("note.txt"), b"original").unwrap();
        let (_dir, app, _state) = test_app(mount.path());
        let token = setup_admin_and_token(&app).await;

        // First frame supplies exactly Content-Length; the second pushes the
        // body over it and is discarded by dav-server before it flushes.
        let frames = vec![
            Ok::<_, std::convert::Infallible>(bytes::Bytes::from_static(b"abc")),
            Ok(bytes::Bytes::from_static(b"de")),
        ];
        let body = axum::body::Body::from_stream(futures_util::stream::iter(frames));
        let mut req = HttpReq::builder()
            .method(Method::PUT)
            .uri("/dav/photos/note.txt")
            .header("authorization", basic("max", &token))
            .header("content-length", "3")
            .body(body)
            .unwrap();
        req.extensions_mut().insert(ConnectInfo(CLIENT));

        let res = call(&app, req).await;
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            std::fs::read(mount.path().join("note.txt")).unwrap(),
            b"original",
            "a rejected body must not replace the document"
        );
    }

    /// A Content-Range-only PUT leaves dav-server's `OpenOptions::size` unset,
    /// so a length check inside `flush` cannot guard it. The handler's own
    /// validation decides, and a rejected body is discarded.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_rejected_content_range_put_keeps_the_document() {
        let mount = tempfile::tempdir().unwrap();
        std::fs::write(mount.path().join("note.txt"), b"original").unwrap();
        let (_dir, app, _state) = test_app(mount.path());
        let token = setup_admin_and_token(&app).await;

        // Content-Range declares 3 bytes; the body sends 4, so dav-server
        // answers 400 after flushing.
        let body = axum::body::Body::from(&b"abcd"[..]);
        let mut req = HttpReq::builder()
            .method(Method::PUT)
            .uri("/dav/photos/note.txt")
            .header("authorization", basic("max", &token))
            .header("content-range", "bytes 0-2/8")
            .body(body)
            .unwrap();
        req.extensions_mut().insert(ConnectInfo(CLIENT));

        let res = call(&app, req).await;
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            std::fs::read(mount.path().join("note.txt")).unwrap(),
            b"original"
        );
    }

    /// A rejected PUT to a new path must not leave a partial file at the final
    /// address: a retry with `If-None-Match: *` still has to find it free.
    /// Creates go through the same gate as replacements for exactly this
    /// reason.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dav_rejected_new_file_put_leaves_no_file() {
        let mount = tempfile::tempdir().unwrap();
        let (_dir, app, _state) = test_app(mount.path());
        let token = setup_admin_and_token(&app).await;

        // First frame supplies exactly Content-Length; the second pushes the
        // body over it and is discarded before dav-server flushes and
        // answers 400.
        let frames = vec![
            Ok::<_, std::convert::Infallible>(bytes::Bytes::from_static(b"abc")),
            Ok(bytes::Bytes::from_static(b"de")),
        ];
        let body = axum::body::Body::from_stream(futures_util::stream::iter(frames));
        let mut req = HttpReq::builder()
            .method(Method::PUT)
            .uri("/dav/photos/fresh.txt")
            .header("authorization", basic("max", &token))
            .header("content-length", "3")
            .body(body)
            .unwrap();
        req.extensions_mut().insert(ConnectInfo(CLIENT));

        let res = call(&app, req).await;
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        assert!(
            !mount.path().join("fresh.txt").exists(),
            "a rejected create must not leave a file at the final address"
        );
        assert!(
            std::fs::read_dir(mount.path())
                .unwrap()
                .filter_map(|e| e.ok())
                .all(|e| !e.file_name().to_string_lossy().contains("-upload.")),
            "a rejected create must not leave a staged temp file"
        );
    }
}

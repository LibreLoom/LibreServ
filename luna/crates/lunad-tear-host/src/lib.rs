//! A Tear host for `lunad`.
//!
//! Each trial opens a fresh temp data directory with one mock drive (`photos`,
//! rooted at a temp mount) and the real `lunad` API router behind its normal
//! auth and public-limit middleware. Tests send real HTTP requests through the
//! router, and `LunaApp::snapshot` gives Tear a read-only view of the drive
//! files and the central database.
//!
//! This crate is a dev tool. Nothing in `lunad` depends on it and it is never
//! part of a release build.

use std::collections::BTreeMap;
use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::Body as AxumBody;
use axum::extract::ConnectInfo;
use axum::http::{
    HeaderMap, HeaderName, HeaderValue, Method as HttpMethod, Request as HttpRequest,
};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tear_host::{Failure, Host, HostCtx, parallel_round};
use tower::ServiceExt;

/// The client address every host request appears to come from.
const CLIENT_ADDR: SocketAddr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 54321);

/// A request body: JSON or raw bytes.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Body {
    Json(Value),
    Bytes(Vec<u8>),
}

/// HTTP methods a test can send.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Method {
    Get,
    Head,
    Post,
    Put,
    Patch,
    Delete,
}

impl Method {
    fn as_http(self) -> HttpMethod {
        match self {
            Method::Get => HttpMethod::GET,
            Method::Head => HttpMethod::HEAD,
            Method::Post => HttpMethod::POST,
            Method::Put => HttpMethod::PUT,
            Method::Patch => HttpMethod::PATCH,
            Method::Delete => HttpMethod::DELETE,
        }
    }
}

/// One action: an HTTP request made by a named browser-like client.
///
/// The host keeps a cookie jar and CSRF token per client, so signing in once
/// makes later mutations from the same client carry the session and token.
/// Two clients never share cookies.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Request {
    pub method: Method,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<Body>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    /// Defaults to `"default"` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
}

impl Request {
    pub fn new(method: Method, path: impl Into<String>) -> Self {
        Self {
            method,
            path: path.into(),
            body: None,
            headers: BTreeMap::new(),
            client: None,
        }
    }

    pub fn get(path: impl Into<String>) -> Self {
        Self::new(Method::Get, path)
    }

    pub fn post(path: impl Into<String>, body: Value) -> Self {
        Self::new(Method::Post, path).json(body)
    }

    pub fn put(path: impl Into<String>, body: Value) -> Self {
        Self::new(Method::Put, path).json(body)
    }

    pub fn patch(path: impl Into<String>, body: Value) -> Self {
        Self::new(Method::Patch, path).json(body)
    }

    pub fn delete(path: impl Into<String>) -> Self {
        Self::new(Method::Delete, path)
    }

    pub fn json(mut self, value: Value) -> Self {
        self.body = Some(Body::Json(value));
        self
    }

    pub fn bytes(mut self, bytes: impl Into<Vec<u8>>) -> Self {
        self.body = Some(Body::Bytes(bytes.into()));
        self
    }

    pub fn header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.insert(name.into(), value.into());
        self
    }

    /// Send as a named client. Clients are isolated cookie jars.
    pub fn as_client(mut self, client: impl Into<String>) -> Self {
        self.client = Some(client.into());
        self
    }
}

/// One host reply: status, headers (decoded as header name to all values) and
/// a body that is parsed JSON when possible, UTF-8 text otherwise, or
/// `{"base64": "..."}` for binary data.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Reply {
    pub status: u16,
    pub headers: BTreeMap<String, Vec<String>>,
    pub body: Value,
}

/// The stable id of the Admin a seeded trial starts with.
pub const ADMIN_ID: &str = "user-admin";
/// The stable id of the Member a seeded trial starts with.
pub const MEMBER_ID: &str = "user-member";
/// The username and password-client name of the seeded Admin session.
pub const ADMIN_CLIENT: &str = "admin";
/// The username and password-client name of the seeded Member session.
pub const MEMBER_CLIENT: &str = "member";

/// How much state a fresh trial starts with.
///
/// `LunaHost::fresh()` starts like a factory-reset Luna (setup open, no
/// accounts); `LunaHost::seeded()` starts after setup with an Admin and a
/// Member already signed in on their own named clients. Both still use real
/// HTTP requests and a fresh temp data dir and mock drive per trial.
#[derive(Clone, Debug, Default)]
pub struct LunaConfig {
    pub seed_users: bool,
    pub complete_setup: bool,
    /// Files to place in the mock drive before the app boots, as
    /// drive-relative paths and their bytes.
    pub files: Vec<(String, Vec<u8>)>,
}

/// One `lunad` process's state for a trial.
pub struct LunaApp {
    // Taken and shut down first in `Drop`, before the router/state and temp
    // directory are dropped.
    runtime: Option<tokio::runtime::Runtime>,
    router: Router,
    state: lunad::AppState,
    sessions: Mutex<BTreeMap<String, Session>>,
    data_dir: PathBuf,
    drive_root: PathBuf,
    /// Owns the temp directory; dropped after the runtime is shut down.
    _root: tempfile::TempDir,
}

#[derive(Clone, Debug, Default)]
struct Session {
    /// The full `luna_session=...` cookie pair.
    cookie: Option<String>,
    csrf: Option<String>,
}

impl LunaApp {
    /// Boot a fresh app: a temp data dir, an empty `photos` mock drive, and the
    /// real API router with the daemon's auth and public-limit layers.
    pub fn open() -> anyhow::Result<Self> {
        Self::open_with(LunaConfig::default())
    }

    /// Boot a trial from a chosen initial fixture.
    pub fn open_with(config: LunaConfig) -> anyhow::Result<Self> {
        let root = tempfile::tempdir()?;
        let data_dir = root.path().join("data");
        let drive_root = root.path().join("drive");
        std::fs::create_dir_all(&data_dir)?;
        std::fs::create_dir_all(&drive_root)?;

        let conn = lunad::db::open(&data_dir.join("luna.db"))?;
        let prefix = luna_core::marker::pick_prefix(&drive_root)?;
        lunad::drives::drive_db::create(
            &drive_root,
            &luna_core::marker::Marker::new("photos", "Photos"),
            &prefix,
        )?;
        lunad::db::upsert_drive(
            &conn,
            "photos",
            "Photos",
            "as_is",
            "ext4",
            "sda",
            drive_root
                .to_str()
                .ok_or_else(|| anyhow::anyhow!("temp drive path is not UTF-8"))?,
        )?;

        for (rel, bytes) in &config.files {
            let rel = rel.trim_start_matches('/');
            if rel.split('/').any(|part| part == "..") {
                anyhow::bail!("seed file path must not climb out: {rel}");
            }
            let path = drive_root.join(rel);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(&path, bytes)?;
        }

        if config.seed_users {
            for (id, username, display_name, role) in [
                (ADMIN_ID, "admin", "Admin", "admin"),
                (MEMBER_ID, "member", "Member", "user"),
            ] {
                lunad::db::insert_user(&conn, id, username, display_name, "!seeded-session", role)?;
            }
            if config.complete_setup {
                lunad::db::set_meta(
                    &conn,
                    "setup",
                    r#"{"name":"Luna","setup_completed":true,"current_step":"done","step_data":{}}"#,
                )?;
            }
        }

        let drive_manager = std::sync::Arc::new(lunad::drives::DriveManager::new(
            lunad::drives::mount::shared_mock(),
            &data_dir,
        ));
        let state = lunad::AppState::new(conn, drive_manager, &data_dir);

        let api = lunad::api::router()
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                lunad::auth::guard,
            ))
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                lunad::api::public_limits::limit_public_requests,
            ));
        let dav = lunad::files::dav::router().layer(axum::middleware::from_fn_with_state(
            state.clone(),
            lunad::auth::pre_setup_gate,
        ));
        let router = Router::new()
            .merge(api)
            .merge(dav)
            .with_state(state.clone());

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("luna-tear")
            .enable_all()
            .build()?;

        let mut sessions = BTreeMap::new();
        if config.seed_users {
            for (client, id) in [(ADMIN_CLIENT, ADMIN_ID), (MEMBER_CLIENT, MEMBER_ID)] {
                let user = state
                    .auth
                    .user(id)?
                    .ok_or_else(|| anyhow::anyhow!("seeded user {id} is missing"))?;
                let token = state.auth.issue(&user)?;
                sessions.insert(
                    client.to_string(),
                    Session {
                        cookie: Some(format!("luna_session={token}")),
                        csrf: Some(format!("tear-csrf-{client}")),
                    },
                );
            }
        }

        Ok(Self {
            runtime: Some(runtime),
            router,
            state,
            sessions: Mutex::new(sessions),
            data_dir,
            drive_root,
            _root: root,
        })
    }

    /// The live app state, for `choices` and `check` to read.
    pub fn state(&self) -> &lunad::AppState {
        &self.state
    }

    /// The data directory holding `luna.db`.
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// The mount root of the mock `photos` drive.
    pub fn drive_root(&self) -> &Path {
        &self.drive_root
    }

    /// Resolve a path inside the mock drive. Refuses `..` escape.
    pub fn drive_path(&self, rel: &str) -> io::Result<PathBuf> {
        let rel = rel.trim_start_matches('/');
        let path = self.drive_root.join(rel);
        if rel.split('/').any(|part| part == "..") {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "drive path must not climb out",
            ));
        }
        Ok(path)
    }

    /// Read a file from the mock drive by its drive-relative path.
    pub fn read_file(&self, rel: &str) -> io::Result<Vec<u8>> {
        std::fs::read(self.drive_path(rel)?)
    }

    /// Perform one real HTTP request through the router.
    pub fn send(&self, request: Request) -> Result<Reply, Failure> {
        let client = request.client.as_deref().unwrap_or("default");
        let session = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(client)
            .cloned()
            .unwrap_or_default();

        let mut headers = HeaderMap::new();
        let mut set_header = |name: &str, value: &str| -> Result<(), Failure> {
            let name = HeaderName::from_bytes(name.as_bytes()).map_err(|e| {
                Failure::assert("request", format!("bad header name {name:?}: {e}"))
            })?;
            let value = HeaderValue::from_str(value)
                .map_err(|e| Failure::assert("request", format!("bad header value: {e}")))?;
            headers.insert(name, value);
            Ok(())
        };
        set_header("accept", "application/json")?;
        if !request
            .headers
            .keys()
            .any(|k| k.eq_ignore_ascii_case("cookie"))
        {
            let mut cookie = String::new();
            if let Some(s) = &session.cookie {
                cookie.push_str(s);
            }
            if let Some(csrf) = &session.csrf {
                if !cookie.is_empty() {
                    cookie.push_str("; ");
                }
                cookie.push_str("luna_csrf=");
                cookie.push_str(csrf);
            }
            if !cookie.is_empty() {
                set_header("cookie", &cookie)?;
            }
        }
        if !request
            .headers
            .keys()
            .any(|k| k.eq_ignore_ascii_case("x-csrf-token"))
            && let Some(csrf) = &session.csrf
        {
            set_header("x-csrf-token", csrf)?;
        }

        let body = match &request.body {
            Some(Body::Json(value)) => {
                if !request
                    .headers
                    .keys()
                    .any(|k| k.eq_ignore_ascii_case("content-type"))
                {
                    set_header("content-type", "application/json")?;
                }
                serde_json::to_vec(value).map_err(|e| {
                    Failure::assert("request", format!("could not encode JSON body: {e}"))
                })?
            }
            Some(Body::Bytes(bytes)) => {
                if !request
                    .headers
                    .keys()
                    .any(|k| k.eq_ignore_ascii_case("content-type"))
                {
                    set_header("content-type", "application/octet-stream")?;
                }
                bytes.clone()
            }
            None => Vec::new(),
        };
        for (name, value) in &request.headers {
            set_header(name, value)?;
        }

        let mut http = HttpRequest::builder()
            .method(request.method.as_http())
            .uri(&request.path)
            .body(AxumBody::from(body))
            .map_err(|e| Failure::assert("request", format!("could not build request: {e}")))?;
        *http.headers_mut() = headers;
        http.extensions_mut().insert(ConnectInfo(CLIENT_ADDR));

        let runtime = self.runtime.as_ref().expect("host runtime is open");
        let response = runtime
            .block_on(self.router.clone().oneshot(http))
            .map_err(|e| Failure::assert("request", format!("router failed: {e}")))?;
        let status = response.status().as_u16();
        let response_headers = response.headers().clone();
        let mut reply_headers: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut updated = session.clone();
        for (name, value) in &response_headers {
            let value = value.to_str().unwrap_or("").to_string();
            reply_headers
                .entry(name.as_str().to_string())
                .or_default()
                .push(value.clone());
            if name == axum::http::header::SET_COOKIE {
                apply_set_cookie(&mut updated, &value);
            }
        }
        if updated.cookie != session.cookie || updated.csrf != session.csrf {
            self.sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(client.to_string(), updated);
        }

        let bytes = runtime
            .block_on(axum::body::to_bytes(response.into_body(), 64 * 1024 * 1024))
            .map_err(|e| Failure::assert("reply", format!("could not read response: {e}")))?;
        let content_type = response_headers
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let body = if bytes.is_empty() {
            Value::Null
        } else if content_type.starts_with("application/json") {
            serde_json::from_slice(&bytes).unwrap_or_else(|e| {
                json!({
                    "unparsed": String::from_utf8_lossy(&bytes),
                    "error": e.to_string(),
                })
            })
        } else if let Ok(text) = std::str::from_utf8(&bytes) {
            Value::String(text.to_string())
        } else {
            json!({ "base64": base64::engine::general_purpose::STANDARD.encode(&bytes) })
        };

        Ok(Reply {
            status,
            headers: reply_headers,
            body,
        })
    }

    /// Wait for work the request path left running: background copy/move jobs
    /// and a drive catalog scan.
    pub fn settle(&self) -> Result<(), String> {
        const TIMEOUT: Duration = Duration::from_secs(60);
        let deadline = Instant::now() + TIMEOUT;
        loop {
            let jobs = self
                .state
                .job_manager
                .list(256)
                .map_err(|e| format!("could not list jobs: {e}"))?;
            let job_running = jobs.iter().any(|job| job.state == "running");
            let index_busy = self.state.photos.pending();
            if !job_running && !index_busy {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "background work did not settle within {}s",
                    TIMEOUT.as_secs()
                ));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// A read-only snapshot of the app for Tear recordings and `check`.
    pub fn snapshot(&self) -> Value {
        json!({
            "drives": self.drives_snapshot(),
            "files": self.files_snapshot(),
            "uploads": self.uploads_snapshot(),
            "users": self.users_snapshot(),
            "jobs": self.jobs_snapshot(),
        })
    }

    fn drives_snapshot(&self) -> Value {
        let conn = self.state.db.lock().expect("database lock");
        match lunad::db::list_drives(&conn) {
            Ok(drives) => drives
                .into_iter()
                .map(|d| {
                    json!({
                        "id": d.id,
                        "label": d.label,
                        "state": d.state,
                        "mount_point": d.mount_point,
                        "encrypted": d.encrypted,
                    })
                })
                .collect(),
            Err(e) => json!({ "error": e.to_string() }),
        }
    }

    fn users_snapshot(&self) -> Value {
        let conn = self.state.db.lock().expect("database lock");
        match lunad::db::list_users(&conn) {
            Ok(users) => users
                .into_iter()
                .map(|u| {
                    json!({
                        "id": u.id,
                        "username": u.username,
                        "display_name": u.display_name,
                        "role": u.role,
                    })
                })
                .collect(),
            Err(e) => json!({ "error": e.to_string() }),
        }
    }

    fn jobs_snapshot(&self) -> Value {
        let conn = self.state.db.lock().expect("database lock");
        match lunad::db::list_jobs(&conn, 256) {
            Ok(jobs) => jobs
                .into_iter()
                .map(|j| {
                    json!({
                        "id": j.id,
                        "kind": j.kind,
                        "state": j.state,
                        "from_drive": j.from_drive,
                        "from_path": j.from_path,
                        "to_drive": j.to_drive,
                        "to_path": j.to_path,
                        "progress": j.progress,
                        "total": j.total,
                        "error": j.error,
                    })
                })
                .collect(),
            Err(e) => json!({ "error": e.to_string() }),
        }
    }

    fn files_snapshot(&self) -> Value {
        let mut out = BTreeMap::new();
        match collect_entries(&self.drive_root, &self.drive_root, &mut out) {
            Ok(()) => Value::Object(out.into_iter().collect()),
            Err(e) => json!({ "error": e.to_string() }),
        }
    }

    fn uploads_snapshot(&self) -> Value {
        let drives = {
            let conn = self.state.db.lock().expect("database lock");
            match lunad::db::list_drives(&conn) {
                Ok(drives) => drives,
                Err(e) => return json!({ "error": e.to_string() }),
            }
        };
        let mut rows = Vec::new();
        for drive in drives {
            let Some(db_file) =
                lunad::drives::drive_db::find_db_file(Path::new(&drive.mount_point))
            else {
                continue;
            };
            let Ok(conn) = rusqlite::Connection::open_with_flags(
                &db_file,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            ) else {
                continue;
            };
            let _ = conn.busy_timeout(Duration::from_secs(1));
            let Ok(mut stmt) = conn.prepare(
                "SELECT id, drive_id, path, name, size, received, state, principal \
                 FROM uploads ORDER BY id",
            ) else {
                continue;
            };
            let Ok(iter) = stmt.query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "drive_id": r.get::<_, String>(1)?,
                    "path": r.get::<_, String>(2)?,
                    "name": r.get::<_, String>(3)?,
                    "size": r.get::<_, i64>(4)?,
                    "received": r.get::<_, i64>(5)?,
                    "state": r.get::<_, String>(6)?,
                    "principal": r.get::<_, String>(7)?,
                }))
            }) else {
                continue;
            };
            rows.extend(iter.flatten());
        }
        Value::Array(rows)
    }
}

impl Drop for LunaApp {
    fn drop(&mut self) {
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_timeout(Duration::from_secs(5));
        }
    }
}

fn apply_set_cookie(session: &mut Session, header: &str) {
    let first = header.split(';').next().unwrap_or("").trim();
    let Some((name, value)) = first.split_once('=') else {
        return;
    };
    let name = name.trim();
    let cleared = value.is_empty() || header.to_ascii_lowercase().contains("max-age=0");
    match name {
        "luna_session" => {
            session.cookie = if cleared {
                None
            } else {
                Some(format!("luna_session={value}"))
            };
        }
        "luna_csrf" => {
            session.csrf = if cleared {
                None
            } else {
                Some(value.to_string())
            };
        }
        _ => {}
    }
}

fn collect_entries(root: &Path, dir: &Path, out: &mut BTreeMap<String, Value>) -> io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let rel = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        let meta = std::fs::symlink_metadata(&path)?;
        if meta.is_dir() {
            out.insert(rel, json!({ "kind": "dir" }));
            collect_entries(root, &path, out)?;
        } else if meta.is_file() {
            let bytes = std::fs::read(&path)?;
            out.insert(
                rel,
                json!({
                    "kind": "file",
                    "size": bytes.len(),
                    "blake3": blake3::hash(&bytes).to_hex().to_string(),
                }),
            );
        } else {
            out.insert(rel, json!({ "kind": "other" }));
        }
    }
    Ok(())
}

/// The host Tear drives: one fresh `LunaApp` per trial, real HTTP requests
/// through its router, and a read-only snapshot at quiet.
///
/// Construct it with [`LunaHost::fresh`] for a factory-reset Luna (setup open,
/// no accounts) or [`LunaHost::seeded`] for a finished setup with an Admin on
/// client `"admin"` and a Member on client `"member"` already signed in.
#[derive(Clone, Debug, Default)]
pub struct LunaHost {
    config: LunaConfig,
}

impl LunaHost {
    /// No accounts, setup open, empty drive.
    pub fn fresh() -> Self {
        Self::default()
    }

    /// Admin and Member signed in, setup completed, empty drive.
    pub fn seeded() -> Self {
        Self {
            config: LunaConfig {
                seed_users: true,
                complete_setup: true,
                files: Vec::new(),
            },
        }
    }

    /// Like [`Self::seeded`], with files placed in the mock drive before boot.
    pub fn seeded_with_files(files: Vec<(String, Vec<u8>)>) -> Self {
        Self {
            config: LunaConfig {
                seed_users: true,
                complete_setup: true,
                files,
            },
        }
    }
}

impl Host for LunaHost {
    type App = LunaApp;
    type Action = Request;
    type Reply = Reply;
    type Snap = Value;

    fn open(&self, _ctx: &HostCtx) -> Result<Self::App, Failure> {
        LunaApp::open_with(self.config.clone())
            .map_err(|e| Failure::assert("open", format!("could not open lunad: {e:#}")))
    }

    fn act(
        &self,
        app: &mut Self::App,
        action: Self::Action,
        _ctx: &HostCtx,
    ) -> Result<Self::Reply, Failure> {
        app.send(action)
    }

    fn round(
        &self,
        app: &mut Self::App,
        actions: Vec<Self::Action>,
        _ctx: &HostCtx,
    ) -> Result<Vec<Self::Reply>, Failure> {
        parallel_round(app, actions, |app, action| app.send(action))
    }

    fn observe(&self, app: &Self::App, _ctx: &HostCtx) -> Option<Self::Snap> {
        Some(app.snapshot())
    }

    fn settle(&self, app: &mut Self::App, _ctx: &HostCtx) -> Result<(), String> {
        app.settle()
    }

    fn close(&self, app: Self::App, _ctx: &HostCtx) {
        drop(app);
    }
}

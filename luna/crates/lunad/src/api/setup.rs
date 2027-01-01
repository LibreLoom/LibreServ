use axum::extract::{ConnectInfo, Extension, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::AppState;
use crate::api::response::json_error;

const SETUP_KEY: &str = "setup";

/// Cap on wizard draft data accepted from an anonymous off-LAN client.
const MAX_ANON_STEP_DATA: usize = 4096;
const VALID_STEPS: &[&str] = &["welcome", "preflight", "network", "account", "name", "done"];

fn default_step() -> String {
    "welcome".into()
}

#[derive(Serialize, Deserialize, Clone)]
struct SetupState {
    name: String,
    setup_completed: bool,
    /// Wizard step to resume after a refresh or browser close.
    #[serde(default = "default_step")]
    current_step: String,
    /// Non-secret flags/drafts for the wizard (e.g. network_connected).
    #[serde(default)]
    step_data: Map<String, Value>,
    /// Computed on read/write — not persisted in meta.
    #[serde(default, skip_deserializing, skip_serializing)]
    connect_active: bool,
    #[serde(default, skip_deserializing, skip_serializing)]
    setup_origin: String,
}

impl Default for SetupState {
    fn default() -> Self {
        Self {
            name: "Luna".into(),
            setup_completed: false,
            current_step: default_step(),
            step_data: Map::new(),
            connect_active: false,
            setup_origin: "lan".into(),
        }
    }
}

#[derive(Deserialize)]
struct SaveBody {
    name: Option<String>,
    setup_completed: Option<bool>,
    current_step: Option<String>,
    step_data: Option<Map<String, Value>>,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/setup/preflight", get(preflight))
        .route("/api/v1/setup/fetch-mag", post(fetch_mag))
        .route("/api/v1/setup", get(get_setup).post(save_setup))
}

async fn preflight(
    State(state): State<AppState>,
    headers: HeaderMap,
    current: Option<Extension<crate::auth::CurrentUser>>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    if !crate::auth::setup_wizard_open(&state) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Setup is already finished.",
        ));
    }
    if current.is_none() && !crate::auth::setup_origin_allowed(&state, &headers) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Open Luna at its own address to continue setup.",
        ));
    }
    let state = state.clone();
    let resp = tokio::task::spawn_blocking(move || {
        let probes = crate::system::system_health::Probes::from_state(&state);
        let conn = state.db.lock().unwrap();
        crate::system::system_health::run_preflight(&state.data_dir, &conn, &probes)
    })
    .await
    .map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't run the system check. Try again.",
        )
    })?;
    let status = if resp.healthy {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    Ok((
        status,
        Json(serde_json::to_value(resp).unwrap_or(json!({}))),
    ))
}

async fn fetch_mag(
    State(state): State<AppState>,
    headers: HeaderMap,
    current: Option<Extension<crate::auth::CurrentUser>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    if !crate::auth::setup_wizard_open(&state) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Setup is already finished.",
        ));
    }
    if current.is_none() && !crate::auth::setup_origin_allowed(&state, &headers) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Open Luna at its own address to continue setup.",
        ));
    }
    let connect = state.connect.clone();
    let outcome = tokio::task::spawn_blocking(move || connect.ensure_device_token_from_mag())
        .await
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't read the device token from the installer USB.",
            )
        })?;
    Ok(Json(mag_outcome_json(&outcome)))
}

fn mag_outcome_json(outcome: &crate::system::factory_mag::MagFetchOutcome) -> Value {
    match outcome {
        crate::system::factory_mag::MagFetchOutcome::AlreadyValid => {
            json!({ "ok": true, "source": "existing" })
        }
        crate::system::factory_mag::MagFetchOutcome::NoMagazine => {
            json!({ "ok": false, "source": "none", "attempts": 0 })
        }
        crate::system::factory_mag::MagFetchOutcome::Fetched { attempts } => {
            json!({ "ok": true, "source": "mag", "attempts": attempts })
        }
        crate::system::factory_mag::MagFetchOutcome::ExhaustedRetries { attempts } => {
            json!({ "ok": false, "source": "mag", "attempts": attempts })
        }
    }
}

/// Only a Luna that nobody has set up yet reads the factory magazine. The
/// setup page is public, so a configured Luna must never mount a stick that
/// carries the magazine's label just because someone opened the page.
fn maybe_fetch_mag(state: &AppState) {
    if state.connect.has_device_token() {
        return;
    }
    if state.auth.count_users().unwrap_or(1) > 0 || !crate::auth::setup_wizard_open(state) {
        return;
    }
    let _ = state.connect.ensure_device_token_from_mag();
}

fn setup_origin(addr: &std::net::SocketAddr, headers: &HeaderMap) -> &'static str {
    if is_lan_request(addr, headers) {
        "lan"
    } else {
        "remote"
    }
}

fn is_lan_request(addr: &std::net::SocketAddr, headers: &HeaderMap) -> bool {
    let host = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("");
    if host.eq_ignore_ascii_case("localhost")
        || host.eq_ignore_ascii_case("luna.local")
        || host.ends_with(".local")
    {
        return true;
    }
    client_is_lan(addr, headers)
}

/// The strict LAN rule: resolved client IP only. Unlike `is_lan_request`
/// there is no Host hint — the Host header is client-supplied, so a remote
/// caller claiming `luna.local` must not win write access to setup state.
fn client_is_lan(addr: &std::net::SocketAddr, headers: &HeaderMap) -> bool {
    // The shared resolver honors forwarding headers only from a loopback
    // peer — a remote caller's spoofed X-Forwarded-For can't fake LAN.
    let ip = crate::api::auth::client_ip(addr, headers);
    match ip {
        std::net::IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
        std::net::IpAddr::V6(v6) => {
            v6.is_loopback() || v6.is_unique_local() || v6.is_unicast_link_local()
        }
    }
}

fn enrich_setup(
    setup: &mut SetupState,
    state: &AppState,
    addr: &std::net::SocketAddr,
    headers: &HeaderMap,
) {
    setup.connect_active = state.connect.is_connect_active();
    setup.setup_origin = setup_origin(addr, headers).into();
}

fn load_setup_state(
    conn: &rusqlite::Connection,
    state: &AppState,
    addr: &std::net::SocketAddr,
    headers: &HeaderMap,
    has_users: bool,
    current: Option<&crate::auth::CurrentUser>,
) -> anyhow::Result<SetupState> {
    let mut setup = crate::db::get_meta(conn, SETUP_KEY)?
        .and_then(|raw| serde_json::from_str::<SetupState>(&raw).ok())
        .unwrap_or_default();
    enrich_setup(&mut setup, state, addr, headers);
    // Members may learn the Luna name and whether setup finished; wizard
    // draft steps stay Admin-only once accounts exist.
    let is_admin = current.is_some_and(|u| u.role == "admin");
    if has_users && !is_admin {
        setup.current_step = if setup.setup_completed {
            "done".into()
        } else {
            default_step()
        };
        setup.step_data = Map::new();
    }
    Ok(setup)
}

/// Load setup state for `GET /api/v1/auth/bootstrap` using the same access
/// rules as `GET /api/v1/setup`. Returns `None` when the caller may not read
/// setup (signed out on a configured Luna, or disallowed Host before setup).
pub(crate) async fn read_setup_for_bootstrap(
    state: &AppState,
    addr: &std::net::SocketAddr,
    headers: &HeaderMap,
    current: Option<&crate::auth::CurrentUser>,
) -> Option<Value> {
    let has_users = state.auth.count_users().unwrap_or(0) > 0;
    if has_users && current.is_none() {
        return None;
    }
    if current.is_none() && !crate::auth::setup_origin_allowed(state, headers) {
        return None;
    }
    if !has_users && !state.connect.has_device_token() {
        let st = state.clone();
        let _ = tokio::task::spawn_blocking(move || maybe_fetch_mag(&st)).await;
    }
    let conn = state.db.lock().ok()?;
    let setup = load_setup_state(&conn, state, addr, headers, has_users, current).ok()?;
    serde_json::to_value(&setup).ok()
}

async fn get_setup(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    current: Option<Extension<crate::auth::CurrentUser>>,
) -> Result<Json<SetupState>, (StatusCode, Json<Value>)> {
    maybe_fetch_mag(&state);
    let has_users = state.auth.count_users().unwrap_or(0) > 0;
    if has_users && current.is_none() {
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "Sign in to Luna first.",
        ));
    }
    if current.is_none() && !crate::auth::setup_origin_allowed(&state, &headers) {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Open Luna at its own address to continue setup.",
        ));
    }
    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't load setup progress. Try again.",
        )
    })?;
    let user = current.as_ref().map(|Extension(u)| u);
    let setup =
        load_setup_state(&conn, &state, &addr, &headers, has_users, user).map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't load setup progress. Try again.",
            )
        })?;
    Ok(Json(setup))
}

async fn save_setup(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    current: Option<Extension<crate::auth::CurrentUser>>,
    Json(body): Json<SaveBody>,
) -> Result<Json<SetupState>, (StatusCode, Json<Value>)> {
    let has_users = state.auth.count_users().unwrap_or(0) > 0;
    if has_users {
        let Some(Extension(user)) = current else {
            return Err(json_error(
                StatusCode::UNAUTHORIZED,
                "Sign in to Luna first.",
            ));
        };
        if user.role != "admin" {
            return Err(json_error(
                StatusCode::FORBIDDEN,
                "Only an Admin can change setup.",
            ));
        }
    } else {
        // The wizard is open and nobody is signed in yet. A DNS-rebinding
        // page makes its Origin and Host agree on its own name, so only the
        // Host allow-list can tell Luna's address from the attacker's.
        if !crate::auth::setup_origin_allowed(&state, &headers) {
            return Err(json_error(
                StatusCode::FORBIDDEN,
                "Open Luna at its own address to change setup.",
            ));
        }
        if !client_is_lan(&addr, &headers) {
            // Before the first login exists, anyone may save wizard
            // *progress* (step + draft data) so a refresh resumes. Finishing
            // setup or naming Luna is LAN-only: a remote caller can never
            // close the wizard for you. The remote flow does those as the
            // signed-in Admin.
            if body.setup_completed.is_some() || body.name.is_some() {
                return Err(json_error(
                    StatusCode::FORBIDDEN,
                    "Finish setup from the same network as Luna, or create your account and sign in first.",
                ));
            }
            if body.step_data.as_ref().is_some_and(|d| {
                serde_json::to_string(d).map_or(true, |s| s.len() > MAX_ANON_STEP_DATA)
            }) {
                return Err(json_error(
                    StatusCode::BAD_REQUEST,
                    "Setup progress is too large to save.",
                ));
            }
        }
    }

    let conn = state.db.lock().map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't save setup progress. Try again.",
        )
    })?;
    // Setup closes only behind the first Admin's account, so a wizard can never finish
    // before anyone can sign in. A recovery phrase is not part of this: it opens offsite
    // backups, which stay off until someone turns them on.
    if body.setup_completed == Some(true) && !has_users {
        return Err(json_error(
            StatusCode::CONFLICT,
            "Create your Luna account before you finish setup.",
        ));
    }
    let mut setup = crate::db::get_meta(&conn, SETUP_KEY)
        .map_err(|_| {
            json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Luna couldn't load setup progress. Try again.",
            )
        })?
        .and_then(|raw| serde_json::from_str::<SetupState>(&raw).ok())
        .unwrap_or_default();

    if let Some(name) = body.name {
        let name = name.trim().to_string();
        if name.is_empty() || name.chars().count() > 40 {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "Give your Luna a name between 1 and 40 characters.",
            ));
        }
        setup.name = name;
    }
    if let Some(step) = body.current_step {
        if !VALID_STEPS.contains(&step.as_str()) {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "Setup couldn't go to that step. Refresh the page and try again.",
            ));
        }
        setup.current_step = step;
    }
    if let Some(data) = body.step_data {
        setup.step_data = data;
    }
    if let Some(done) = body.setup_completed {
        setup.setup_completed = done;
        if done {
            setup.current_step = "done".into();
            setup.step_data.clear();
        }
    }

    let raw = serde_json::to_string(&setup).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't save setup progress.",
        )
    })?;
    crate::db::set_meta(&conn, SETUP_KEY, &raw).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Luna couldn't save setup progress.",
        )
    })?;
    enrich_setup(&mut setup, &state, &addr, &headers);
    Ok(Json(setup))
}

#[cfg(test)]
mod tests {
    use super::{SetupState, VALID_STEPS, client_is_lan, default_step, setup_origin};
    use serde_json::json;

    #[test]
    fn ipv6_link_local_clients_are_lan_for_setup() {
        let link_local = "[fe80::1234]:40000"
            .parse::<std::net::SocketAddr>()
            .unwrap();
        let headers = axum::http::HeaderMap::new();
        assert!(client_is_lan(&link_local, &headers));
        assert_eq!(setup_origin(&link_local, &headers), "lan");

        let remote = "[2001:4860:4860::8888]:40000"
            .parse::<std::net::SocketAddr>()
            .unwrap();
        assert!(!client_is_lan(&remote, &headers));
        assert_eq!(setup_origin(&remote, &headers), "remote");
    }

    #[test]
    fn default_setup_is_plain() {
        let state = SetupState::default();
        assert_eq!(state.name, "Luna");
        assert!(!state.setup_completed);
        assert_eq!(state.current_step, "welcome");
        assert!(state.step_data.is_empty());
    }

    #[test]
    fn legacy_meta_without_progress_fields_deserializes() {
        let raw = r#"{"name":"Kitchen","setup_completed":false}"#;
        let state: SetupState = serde_json::from_str(raw).expect("legacy setup json");
        assert_eq!(state.name, "Kitchen");
        assert_eq!(state.current_step, default_step());
        assert!(state.step_data.is_empty());
    }

    #[test]
    fn progress_round_trips() {
        let mut state = SetupState {
            current_step: "account".into(),
            ..Default::default()
        };
        state
            .step_data
            .insert("network_connected".into(), json!(true));
        let raw = serde_json::to_string(&state).unwrap();
        let back: SetupState = serde_json::from_str(&raw).unwrap();
        assert_eq!(back.current_step, "account");
        assert_eq!(back.step_data.get("network_connected"), Some(&json!(true)));
    }

    #[test]
    fn valid_steps_cover_wizard() {
        for step in ["welcome", "network", "account", "name", "done"] {
            assert!(VALID_STEPS.contains(&step), "missing {step}");
        }
    }

    #[tokio::test]
    async fn anonymous_setup_writes_are_lan_only() {
        use axum::body::Body;
        use axum::extract::ConnectInfo;
        use axum::http::StatusCode;
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let drive_manager = std::sync::Arc::new(crate::drives::DriveManager::new(
            crate::drives::mount::shared_mock(),
            dir.path(),
        ));
        let connect = std::sync::Arc::new(crate::net::connect::ConnectService::new(
            dir.path(),
            Some("http://127.0.0.1:1".into()),
        ));
        let state = crate::AppState::new(conn, drive_manager, dir.path()).with_connect(connect);
        let router = axum::Router::new()
            .merge(super::router())
            .with_state(state.clone());

        let send_body = |peer: &str, host: Option<&str>, xff: Option<&str>, body: &'static str| {
            let router = router.clone();
            let peer = peer.to_string();
            let host = host.map(str::to_string);
            let xff = xff.map(str::to_string);
            async move {
                let mut req = axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/v1/setup")
                    .header("content-type", "application/json");
                if let Some(h) = host {
                    req = req.header("host", h);
                }
                if let Some(x) = xff {
                    req = req.header("x-forwarded-for", x);
                }
                let mut http = req.body(Body::from(body)).unwrap();
                http.extensions_mut().insert(ConnectInfo(
                    format!("{peer}:40000")
                        .parse::<std::net::SocketAddr>()
                        .unwrap(),
                ));
                router.oneshot(http).await.unwrap().status()
            }
        };

        let send = |peer: &str, host: Option<&str>, xff: Option<&str>| {
            send_body(peer, host, xff, r#"{"setup_completed":true}"#)
        };
        // Wizard progress alone saves from anywhere, before any login.
        assert_eq!(
            send_body(
                "203.0.113.7",
                None,
                None,
                r#"{"current_step":"preflight","step_data":{"network_connected":true}}"#
            )
            .await,
            StatusCode::OK
        );
        // Before the first login exists, only Luna's own network may finish
        // setup — a remote caller can never finish setup for you.
        assert_eq!(send("203.0.113.7", None, None).await, StatusCode::FORBIDDEN);
        // A spoofed LAN-looking Host or forwarded header buys nothing.
        assert_eq!(
            send("203.0.113.7", Some("luna.local"), None).await,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            send("203.0.113.7", None, Some("192.168.1.5")).await,
            StatusCode::FORBIDDEN
        );
        // Through the tunnel (loopback peer) the forwarded remote client is
        // still remote.
        assert_eq!(
            send("127.0.0.1", None, Some("203.0.113.7")).await,
            StatusCode::FORBIDDEN
        );
        // Finishing setup from the LAN before any account exists is refused: the
        // first Admin has to make an account first.
        assert_eq!(send("192.168.1.40", None, None).await, StatusCode::CONFLICT);
        // Progress alone still saves from the LAN.
        assert_eq!(
            send_body(
                "192.168.1.40",
                None,
                None,
                r#"{"current_step":"preflight"}"#
            )
            .await,
            StatusCode::OK
        );
        // Once the first login exists the LAN window closes: anonymous is
        // refused everywhere and an Admin signs in instead.
        state
            .auth
            .register("max", "Max", "hunter22hunter1", "admin")
            .unwrap();
        assert_eq!(
            send("192.168.1.40", None, None).await,
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    async fn a_configured_luna_does_not_read_the_factory_magazine() {
        use axum::body::Body;
        use axum::extract::ConnectInfo;
        use axum::http::StatusCode;
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let drive_manager = std::sync::Arc::new(crate::drives::DriveManager::new(
            crate::drives::mount::shared_mock(),
            dir.path(),
        ));
        let connect = std::sync::Arc::new(crate::net::connect::ConnectService::new(
            dir.path(),
            Some("http://127.0.0.1:1".into()),
        ));
        let state = crate::AppState::new(conn, drive_manager, dir.path()).with_connect(connect);
        let router = axum::Router::new()
            .merge(super::router())
            .with_state(state.clone());

        // A malformed device token: reading the magazine would remove it before
        // looking for a stick, so its survival shows none was read.
        let uid = dir.path().join("device-token");
        std::fs::write(&uid, "not-a-code\n").unwrap();
        state
            .auth
            .register("max", "Max", "hunter22hunter1", "admin")
            .unwrap();
        {
            let conn = state.db.lock().unwrap();
            crate::db::set_meta(&conn, "setup", r#"{"setup_completed":true}"#).unwrap();
        }

        let req = axum::http::Request::builder()
            .method("GET")
            .uri("/api/v1/setup");
        let mut http = req.body(Body::empty()).unwrap();
        http.extensions_mut().insert(ConnectInfo(
            "192.168.1.40:40000"
                .parse::<std::net::SocketAddr>()
                .unwrap(),
        ));
        let status = router.oneshot(http).await.unwrap().status();
        // Signed out, the page refuses; the point is that it did not reach
        // for the magazine first.
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert!(uid.exists(), "the magazine was read on a configured Luna");
    }
}

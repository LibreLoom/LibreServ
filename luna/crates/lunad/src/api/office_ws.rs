//! EuroOffice docstorage socket — Engine.IO v4 + Socket.IO v5 over a plain
//! axum WebSocket.
//!
//! The stock pack's socket client connects to `/eurooffice/{ver}/doc/{key}/c`
//! (or unversioned) with `?EIO=4&transport=websocket`, sends a Socket.IO
//! CONNECT whose payload carries `data.token` + `data.docid`, then speaks
//! single-event `message` frames — the same surface ONLYOFFICE Document
//! Server exposes. We speak just enough of both protocols to keep the editor
//! happy: open, connect-ack, one `message` event, ping/pong. Polling is never
//! requested by the pack client (websocket is tried first).

use std::time::{Duration, Instant};

use axum::extract::ws::{Message, WebSocket};
use axum::extract::{FromRequestParts, Path, State, WebSocketUpgrade};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

use futures_util::{SinkExt, StreamExt};
use tower::ServiceExt;
use tower_http::services::ServeDir;

use serde_json::{Value, json};
use tokio::sync::broadcast;

use crate::AppState;
use crate::api::office::current_office_access;
use crate::auth::OfficeClaims;
use crate::db;
use crate::office::office_docs::{HubError, OfficeDocHub, Participant};

const PING_INTERVAL: Duration = Duration::from_secs(25);
const PONG_TIMEOUT: Duration = Duration::from_secs(20);
/// Fresh token minted into each auth reply so reconnects stay verifiable;
/// matches the session endpoint's all-day window.
const OFFICE_TOKEN_TTL_SECS: i64 = 24 * 60 * 60;
/// A pasted image is the biggest legitimate frame; 16 MiB is far above it.
/// The stock pack asks for 64 MiB, but this socket is reachable without a
/// session, so an unauthenticated client must not be able to make the daemon
/// buffer that much per frame.
const MAX_PAYLOAD: usize = 16 * 1024 * 1024;
/// A socket that never sends a CONNECT with a valid token is closed after
/// this. Real editors connect and authenticate immediately.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Unauthenticated sockets one address may hold at once.
const MAX_PREAUTH_PER_IP: usize = 8;
/// Unauthenticated sockets the daemon holds at once, across all addresses.
const MAX_PREAUTH_TOTAL: usize = 64;
/// Client-derived log lines one authenticated connection may write. Past
/// this, unknown message types are dropped without a log line, so a flood
/// cannot push real events out of the daemon's log.
const CLIENT_LOG_BUDGET: u32 = 20;

#[derive(Default)]
struct PreauthBudget {
    per_ip: std::collections::HashMap<std::net::IpAddr, usize>,
    total: usize,
}

fn preauth_budget() -> &'static std::sync::Mutex<PreauthBudget> {
    static BUDGET: std::sync::OnceLock<std::sync::Mutex<PreauthBudget>> =
        std::sync::OnceLock::new();
    BUDGET.get_or_init(Default::default)
}

/// One unauthenticated socket's budget slot, released on drop.
struct PreauthSlot {
    ip: std::net::IpAddr,
}

impl PreauthSlot {
    fn take(ip: std::net::IpAddr) -> Option<Self> {
        let mut budget = preauth_budget().lock().ok()?;
        let used = budget.per_ip.get(&ip).copied().unwrap_or(0);
        if used >= MAX_PREAUTH_PER_IP || budget.total >= MAX_PREAUTH_TOTAL {
            return None;
        }
        budget.per_ip.insert(ip, used + 1);
        budget.total += 1;
        Some(Self { ip })
    }
}

impl Drop for PreauthSlot {
    fn drop(&mut self) {
        if let Ok(mut budget) = preauth_budget().lock() {
            if let Some(used) = budget.per_ip.get_mut(&self.ip) {
                *used = used.saturating_sub(1);
                if *used == 0 {
                    budget.per_ip.remove(&self.ip);
                }
            }
            budget.total = budget.total.saturating_sub(1);
        }
    }
}

/// Everything under `/eurooffice/` flows through one wildcard route: the
/// pack's versioned URLs (`/eurooffice/{semver}-{hash}/…`) can't be normalized
/// by route-level middleware (the router matches the ServeDir wildcard before
/// the layer runs), so the version strip happens here instead.
pub async fn dispatch(
    State(state): State<AppState>,
    Path(tail): Path<String>,
    mut req: axum::extract::Request,
) -> Response {
    // `9.3.4-26e016e8…/doc/…` -> `doc/…`; a plain first segment passes through.
    let mut version_seg = None;
    let tail = match tail.split_once('/') {
        Some((seg, rest)) if is_version_segment(seg) => {
            version_seg = Some(seg);
            rest
        }
        _ => tail.as_str(),
    };

    // Docstorage socket: `doc/{key}/c` (socket.io appends a trailing slash to
    // the engine path). Key is a single path segment.
    if let Some(rest) = tail.strip_prefix("doc/") {
        let key = rest.strip_suffix("/c").or_else(|| rest.strip_suffix("/c/"));
        if let Some(key) = key.filter(|k| !k.is_empty() && !k.contains('/')) {
            // `Option<WebSocketUpgrade>` isn't an extractor — pull the upgrade
            // out of the request parts ourselves.
            let (mut parts, _body) = req.into_parts();
            return match WebSocketUpgrade::from_request_parts(&mut parts, &state).await {
                Ok(ws) => {
                    let key = key.to_string();
                    let peer = parts
                        .extensions
                        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
                        .map(|c| c.0.ip());
                    ws.max_message_size(MAX_PAYLOAD)
                        .on_upgrade(move |socket| session(state, socket, key, peer))
                        .into_response()
                }
                Err(_) => (
                    StatusCode::BAD_REQUEST,
                    "docstorage endpoint expects a websocket upgrade",
                )
                    .into_response(),
            };
        }
    }

    // Image upload from the editor's file picker / drag-drop:
    // `../../../../upload/{docKey}` relative to the editor iframe. It is not a
    // pack asset, so serve it before the pack snapshot check — a pack update
    // during an edit session must not break inserting an image.
    if let Some(rest) = tail.strip_prefix("upload/") {
        let key = rest.strip_suffix('/').unwrap_or(rest);
        if !key.is_empty() && !key.contains('/') {
            return crate::api::office::upload_image_request(&state, key, req).await;
        }
    }

    let dir = crate::packs::dir(&state.data_dir, "eurooffice");
    // Never serve pack B's files (or an unreadable mid-rebuild pack) under
    // pack A's immutable version URL: a versioned request must match a known
    // installed pack snapshot both before and after opening the file, otherwise
    // 404 (uncached) so the client fetches a fresh session and never poisons
    // its immutable cache.
    let stale_pack_response = || {
        (
            StatusCode::NOT_FOUND,
            [(axum::http::header::CACHE_CONTROL, "no-store")],
            "EuroOffice pack version changed",
        )
            .into_response()
    };
    let expected_snapshot = if let Some(req_ver) = version_seg {
        let snap = pack_snapshot(&dir);
        if snap.as_ref().map(|s| s.version.as_str()) != Some(req_ver) {
            return stale_pack_response();
        }
        snap
    } else {
        None
    };

    // The editor asks for its generated fonts at `<version>/fonts/NNN`. Fonts
    // the image de-duplicated exist only as aliases, which `fonts_dispatch`
    // rebuilds, so they go there too (not to the plain file server, which
    // answers 404 for them and stops the editor with a font error).
    if let Some(font) = tail.strip_prefix("fonts/") {
        let font = font.to_string();
        let res = fonts_dispatch(State(state), Path(font), req).await;
        if expected_snapshot.is_some() && pack_snapshot(&dir) != expected_snapshot {
            return stale_pack_response();
        }
        return res;
    }

    // Static pack files. The service worker is registered at the versioned
    // root but lives under sdkjs/common/serviceworker/ — same nginx-layout
    // shim DS uses.
    let tail = match tail {
        "document_editor_service_worker.js" => {
            "sdkjs/common/serviceworker/document_editor_service_worker.js"
        }
        t => t,
    };
    if let Ok(uri) = format!("/{tail}").parse::<axum::http::Uri>() {
        *req.uri_mut() = uri;
    }
    match pack_dir(dir.clone()).oneshot(req).await {
        Ok(res) => {
            if expected_snapshot.is_some() && pack_snapshot(&dir) != expected_snapshot {
                return stale_pack_response();
            }
            let mut res = res.into_response();
            if res.status().is_success() {
                // The version segment carries the pack's content hash, so a
                // versioned URL never changes meaning: cache it for good.
                // Unversioned entrypoints (api.js, fonts-manifest.json, x2t)
                // and build metadata excluded from the version hash
                // (pack-inputs.sha256) must revalidate so browser heuristic
                // caching never pins stale data.
                let is_metadata = tail == "pack-inputs.sha256";
                let cache_control = if version_seg.is_some() && !is_metadata {
                    "public, max-age=31536000, immutable"
                } else {
                    "no-cache"
                };
                res.headers_mut().insert(
                    axum::http::header::CACHE_CONTROL,
                    axum::http::HeaderValue::from_static(cache_control),
                );
            }
            res
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// Static file server for the pack. Serves the `.br` / `.gz` copies the pack
/// build writes next to each text and wasm file (brotli only reaches browsers
/// on HTTPS; gzip covers plain-HTTP LAN use), so nothing is compressed at
/// request time on Luna's small CPU.
pub fn pack_dir(dir: std::path::PathBuf) -> ServeDir {
    ServeDir::new(dir).precompressed_br().precompressed_gzip()
}

/// The editor iframe resolves `../../sdkjs/…` against the site root, matching
/// Document Server's nginx layout — serve those from the pack's sdkjs tree.
pub async fn sdkjs_dispatch(
    State(state): State<AppState>,
    Path(tail): Path<String>,
    mut req: axum::extract::Request,
) -> Response {
    let dir = crate::packs::dir(&state.data_dir, "eurooffice").join("sdkjs");
    if let Ok(uri) = format!("/{tail}").parse::<axum::http::Uri>() {
        *req.uri_mut() = uri;
    }
    match pack_dir(dir).oneshot(req).await {
        Ok(res) => res.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// Parse the single-range form a browser sends for a font file. Returns the
/// half-open slice. An unparsable range is ignored and the whole file is
/// served; a static server would answer 416, but the editor never sends one.
fn parse_byte_range(value: &str, total: usize) -> Option<(usize, usize)> {
    let spec = value.strip_prefix("bytes=")?;
    let (first, last) = spec.split_once('-')?;
    if first.is_empty() {
        // Suffix range: the last N bytes.
        let n: usize = last.parse().ok()?;
        if n == 0 || n > total {
            return None;
        }
        return Some((total - n, total));
    }
    let start: usize = first.parse().ok()?;
    if start >= total {
        return None;
    }
    let end = if last.is_empty() {
        total
    } else {
        last.parse::<usize>().ok()?.saturating_add(1).min(total)
    };
    (start < end).then_some((start, end))
}

/// True for `If-None-Match: *`, a comma-separated list containing the ETag,
/// or a weak form of it. Mirrors what a static file server accepts.
fn if_none_match_matches(header: Option<&str>, etag: &str) -> bool {
    match header {
        Some("*") => true,
        Some(list) => list.split(',').any(|candidate| {
            let candidate = candidate.trim();
            candidate == "*" || candidate == etag || candidate.strip_prefix("W/") == Some(etag)
        }),
        None => false,
    }
}

/// Build the response for a synthesized font. Kept separate from the handler
/// so the conditional, HEAD and range paths can be tested without a pack.
fn aliased_font_response(
    etag: String,
    is_head: bool,
    if_none_match: Option<&str>,
    range_header: Option<&str>,
    total: usize,
    body: Vec<u8>,
) -> Response {
    if if_none_match_matches(if_none_match, &etag) {
        return axum::response::Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(axum::http::header::ETAG, etag)
            .header(
                axum::http::header::CACHE_CONTROL,
                "public, max-age=0, must-revalidate",
            )
            .body(axum::body::Body::empty())
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    }
    let range = if is_head {
        None
    } else {
        range_header.and_then(|v| parse_byte_range(v, total))
    };
    let (status, length, content_range) = if let Some((start, end)) = range {
        (
            StatusCode::PARTIAL_CONTENT,
            Some(end - start),
            Some(format!(
                "bytes {}-{}/{}",
                start,
                end.saturating_sub(1),
                total
            )),
        )
    } else {
        (StatusCode::OK, Some(total), None)
    };
    let mut res = axum::response::Response::builder()
        .status(status)
        .header(axum::http::header::CONTENT_TYPE, "application/octet-stream")
        .header(axum::http::header::ETAG, etag)
        .header(
            axum::http::header::CACHE_CONTROL,
            "public, max-age=0, must-revalidate",
        )
        .header(axum::http::header::ACCEPT_RANGES, "bytes");
    if let Some(len) = length {
        res = res.header(axum::http::header::CONTENT_LENGTH, len);
    }
    if let Some(value) = content_range {
        res = res.header(axum::http::header::CONTENT_RANGE, value);
    }
    let payload = if is_head {
        Vec::new()
    } else {
        match range {
            Some((start, end)) => body[start..end].to_vec(),
            None => body,
        }
    };
    res.body(axum::body::Body::from(payload))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// The sdkjs font loader resolves `../../../../fonts/` against the site root
/// (Document Server's nginx layout) — serve the pack's generated fonts.
/// The route shadows the web app's own /fonts/* brand fonts, so a miss falls
/// through to the embedded dist handler — but only for real dist assets: its
/// SPA fallback would hand index.html back with a 200, which sdkjs consumes
/// as corrupt font data (or a poisoned service-worker cache entry), so an
/// HTML answer must surface as a real 404.
pub async fn fonts_dispatch(
    State(state): State<AppState>,
    Path(tail): Path<String>,
    mut req: axum::extract::Request,
) -> Response {
    let pack = crate::packs::dir(&state.data_dir, "eurooffice");
    // allfontsgen copies a core font and masks its first <=32 bytes in place.
    // The image ships only those masked bytes, so rebuild the original file
    // here. The manifest carries the hash of those exact bytes: a revalidation
    // can answer 304 without reading the TTF from the eMMC.
    let is_head = req.method() == axum::http::Method::HEAD;
    // The route is registered with `any`; only the read verbs may take the
    // synthesized path. Other methods fall through to ServeDir, which answers
    // 405 as it did before this route existed.
    let is_read = is_head || req.method() == axum::http::Method::GET;
    let if_none_match = crate::system::staticweb::if_none_match_header(req.headers());
    let accept_encoding = req
        .headers()
        .get(axum::http::header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let range_header = req
        .headers()
        .get(axum::http::header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    if is_read && let Some(etag) = crate::api::font_aliases::etag_for(&pack, &tail) {
        // A matching validator returns 304 before the font is read at all.
        if if_none_match_matches(if_none_match.as_deref(), &etag) {
            return aliased_font_response(
                etag,
                is_head,
                if_none_match.as_deref(),
                None,
                0,
                Vec::new(),
            );
        }
        // HEAD needs only the would-be length: the masked prefix replaces
        // 32 bytes in place, so the source file's size is the answer.
        if is_head && let Some(len) = crate::api::font_aliases::source_len_for(&pack, &tail) {
            return aliased_font_response(
                etag,
                true,
                if_none_match.as_deref(),
                None,
                len as usize,
                Vec::new(),
            );
        }
        if let Some(body) = crate::api::font_aliases::synth(&pack, &tail).await {
            let total = body.len();
            return aliased_font_response(
                etag,
                is_head,
                if_none_match.as_deref(),
                range_header.as_deref(),
                total,
                body,
            );
        }
    }
    let dir = pack.join("fonts");
    let orig_path = req.uri().path().to_string();
    if let Ok(uri) = format!("/{tail}").parse::<axum::http::Uri>() {
        *req.uri_mut() = uri;
    }
    match ServeDir::new(dir).oneshot(req).await {
        Ok(res) if res.status() != StatusCode::NOT_FOUND => res.into_response(),
        Ok(_) => {
            let accept_br =
                crate::system::staticweb::accepts_coding(accept_encoding.as_deref(), "br");
            let accept_gz =
                crate::system::staticweb::accepts_coding(accept_encoding.as_deref(), "gzip");
            match crate::system::staticweb::handle_exact_conditional(
                &orig_path,
                accept_br,
                accept_gz,
                if_none_match.as_deref(),
            ) {
                Some(res) => res.into_response(),
                None => StatusCode::NOT_FOUND.into_response(),
            }
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// `9.3.4-<hash>` — the build id the pack bakes into api.js.
fn is_version_segment(seg: &str) -> bool {
    let Some((ver, hash)) = seg.split_once('-') else {
        return false;
    };
    if hash.is_empty()
        || !hash
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    {
        return false;
    }
    let mut parts = ver.split('.');
    matches!(parts.next(), Some(p) if !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        && matches!(parts.next(), Some(p) if !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        && matches!(parts.next(), Some(p) if !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        && parts.next().is_none()
}

/// Extract the stamped version segment (`9.3.4-<hash>`) from `api.js` so the
/// office session can hand the browser a content-addressed bootstrap URL.
/// Accepts flexible whitespace around `const ver = '/...';` to match the
/// installer's stamping regex (`const\s+ver\s*=\s*'/...';`).
fn parse_api_version(raw: &str) -> Option<String> {
    let mut rest = raw;
    while let Some((before, after_const)) = rest.split_once("const") {
        rest = after_const;
        if before.ends_with(|c: char| c.is_ascii_alphanumeric() || c == '_' || c == '$')
            || !after_const.starts_with(char::is_whitespace)
        {
            continue;
        }
        let Some(after_ver) = after_const.trim_start().strip_prefix("ver") else {
            continue;
        };
        if after_ver.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_' || c == '$') {
            continue;
        }
        let Some(after_eq) = after_ver.trim_start().strip_prefix('=') else {
            continue;
        };
        let Some(after_quote) = after_eq.trim_start().strip_prefix("'/") else {
            continue;
        };
        let Some((seg, after_seg)) = after_quote.split_once('\'') else {
            continue;
        };
        if after_seg.trim_start().starts_with(';') && is_version_segment(seg) {
            return Some(seg.to_string());
        }
    }
    None
}

#[derive(Clone, PartialEq, Eq)]
struct FileStamp {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    mtime: Option<std::time::SystemTime>,
    len: u64,
}

impl FileStamp {
    fn from_meta(meta: &std::fs::Metadata) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt as _;
        Self {
            #[cfg(unix)]
            dev: meta.dev(),
            #[cfg(unix)]
            ino: meta.ino(),
            mtime: meta.modified().ok(),
            len: meta.len(),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct PackSnapshot {
    dir: std::path::PathBuf,
    dir_stamp: FileStamp,
    api_stamp: FileStamp,
    version: String,
}

struct PackVersionCache {
    dir: std::path::PathBuf,
    dir_stamp: Option<FileStamp>,
    api_stamp: Option<FileStamp>,
    snapshot: Option<PackSnapshot>,
}

/// Snapshot of the installed pack's directory identity, `api.js` stamp, and
/// parsed version segment (`9.3.4-<hash>`), cached by `(dir, dev/ino, mtime, len)`.
/// Returns `None` when no pack is installed or its version cannot be parsed.
fn pack_snapshot(pack_dir: &std::path::Path) -> Option<PackSnapshot> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<Option<PackVersionCache>>> =
        std::sync::OnceLock::new();
    let mut slot = CACHE
        .get_or_init(|| std::sync::Mutex::new(None))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let dir_stamp = std::fs::metadata(pack_dir)
        .ok()
        .map(|m| FileStamp::from_meta(&m));
    let api_path = pack_dir.join("web-apps/apps/api/documents/api.js");
    let api_stamp = std::fs::metadata(&api_path)
        .ok()
        .map(|m| FileStamp::from_meta(&m));
    if slot
        .as_ref()
        .is_none_or(|c| c.dir != pack_dir || c.dir_stamp != dir_stamp || c.api_stamp != api_stamp)
    {
        let snapshot = match (&dir_stamp, &api_stamp) {
            (Some(ds), Some(as_)) => std::fs::read_to_string(&api_path)
                .ok()
                .and_then(|raw| parse_api_version(&raw))
                .map(|version| PackSnapshot {
                    dir: pack_dir.to_path_buf(),
                    dir_stamp: ds.clone(),
                    api_stamp: as_.clone(),
                    version,
                }),
            _ => None,
        };
        *slot = Some(PackVersionCache {
            dir: pack_dir.to_path_buf(),
            dir_stamp,
            api_stamp,
            snapshot,
        });
    }
    slot.as_ref()?.snapshot.clone()
}

/// Stamped version segment (`9.3.4-<hash>`) for the installed pack.
pub fn pack_version(pack_dir: &std::path::Path) -> Option<String> {
    pack_snapshot(pack_dir).map(|s| s.version)
}

/// Versioned DocsAPI bootstrap URL for the installed pack.
pub fn api_url(pack_dir: &std::path::Path) -> Option<String> {
    pack_version(pack_dir)
        .map(|seg| format!("/eurooffice/{seg}/web-apps/apps/api/documents/api.js"))
}

/// A bounded printable-ASCII form of client-chosen text for a log field.
/// Newlines and control characters are dropped so a forged value cannot
/// start a line of its own, whatever the sink's escaping does.
fn safe_log_text(text: &str) -> String {
    text.chars()
        .filter(|c| c.is_ascii_graphic())
        .take(64)
        .collect()
}

async fn session(state: AppState, socket: WebSocket, key: String, peer: Option<std::net::IpAddr>) {
    // An unauthenticated socket holds one slot until its CONNECT verifies a
    // token. Without this, anyone who can reach Luna can park sockets (and
    // room buffers) for free.
    let ip = peer.unwrap_or(std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED));
    let Some(slot) = PreauthSlot::take(ip) else {
        tracing::info!("docstorage: unauthenticated socket cap reached");
        return;
    };
    let mut preauth = Some(slot);
    let sock_id = OfficeDocHub::next_sock_id();
    // The room key is a URL segment, so before a token verifies it is
    // attacker-chosen text — a percent-encoded newline would forge a log
    // line. Log only a short printable-ASCII form of it.
    let key_for_log = safe_log_text(&key);
    let (mut sink, mut stream) = socket.split();
    let mut rx = state.office_docs.subscribe(&key).await;

    // Engine.IO OPEN — the client waits for this before sending CONNECT.
    let eio_sid = format!("{:x}{:x}", now_nanos(), sock_id);
    if send_raw(
        &mut sink,
        &format!(
            "0{{\"sid\":\"{eio_sid}\",\"upgrades\":[],\"pingInterval\":25000,\"pingTimeout\":20000,\"maxPayload\":{MAX_PAYLOAD}}}"
        ),
    )
    .await
    .is_err()
    {
        return;
    }

    let mut client = ClientState::default();
    // Any inbound traffic proves liveness — a chatty client that answers
    // pings late must not be dropped mid-edit.
    let mut last_rx = Instant::now();
    let mut ping = tokio::time::interval(PING_INTERVAL);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // First ping only after the interval; the handshake itself is activity.
    ping.reset();
    let mut ping_outstanding = false;
    // A socket that never authenticates is not an editor; close it so it
    // cannot sit on a room subscription or a pre-auth slot.
    let handshake = tokio::time::sleep(HANDSHAKE_TIMEOUT);
    tokio::pin!(handshake);
    // Every break path assigns the reason before exiting the loop.
    let close_reason: &str;

    loop {
        tokio::select! {
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        last_rx = Instant::now();
                        let text: &str = text.as_ref();
                        // Binary attachment for a pending 5x- event — can't be
                        // inside a text frame; treat stray data as noise.
                        if client.pending_binary.is_some() && text.starts_with('4') {
                            // protocol violation; drop the partial event.
                            client.pending_binary = None;
                        }
                        match handle_packet(&state, &key, sock_id, text, &mut client).await {
                            PacketOutcome::Frames(frames) => {
                                // Verified by CONNECT: the socket no longer
                                // counts against the pre-auth budget.
                                if client.claims.is_some() {
                                    drop(preauth.take());
                                }
                                let mut failed = false;
                                for f in frames {
                                    if send_raw(&mut sink, &f).await.is_err() { failed = true; break; }
                                }
                                if failed { close_reason = "ws send failed"; break; }
                            }
                            PacketOutcome::Pong => { ping_outstanding = false; }
                            PacketOutcome::Close => { close_reason = "protocol close"; break; }
                            PacketOutcome::Ignore => {}
                        }
                    }
                    Some(Ok(Message::Binary(_))) => {
                        last_rx = Instant::now();
                        // Binary attachment of a 5x- event — the op log and
                        // relay carry JSON/base64 (binaryChanges=false), so
                        // just count the attachments off and drop the event.
                        if let Some((hdr, remaining)) = client.pending_binary.take()
                            && remaining > 1
                        {
                            client.pending_binary = Some((hdr, remaining - 1));
                        }
                    }
                    Some(Ok(Message::Ping(p))) => {
                        last_rx = Instant::now();
                        if sink.send(Message::Pong(p)).await.is_err() { close_reason = "ws pong failed"; break; }
                    }
                    Some(Ok(Message::Close(_))) => { close_reason = "ws close frame"; break; }
                    None => { close_reason = "ws stream ended"; break; }
                    Some(Ok(_)) => { last_rx = Instant::now(); }
                    Some(Err(e)) => { close_reason = "ws transport error"; tracing::info!(key = %key_for_log, sock = sock_id, error = %e, "docstorage socket error"); break; }
                }
            }
            event = rx.recv() => {
                match event {
                    Ok(mut ev) => {
                        // Nothing from the room reaches a socket that hasn't
                        // authenticated — a subscriber must not hear edits it
                        // was never granted access to.
                        if !client.authed { continue; }
                        if !access_still_valid(&state, &mut client) {
                            close_reason = "access revoked"; break;
                        }
                        // Frames fanned out to "everyone else" carry __except.
                        let except = ev.get("__except").and_then(Value::as_u64);
                        if let Some(map) = ev.as_object_mut() { map.remove("__except"); }
                        if except == Some(sock_id) { continue; }
                        let payload = format!("42[\"message\",{}]", ev);
                        if send_raw(&mut sink, &payload).await.is_err() { close_reason = "ws send failed"; break; }
                    }
                    // A lagged client missed relayed ops — it must resync:
                    // drop the socket and let the client's reconnect replay
                    // the op log from its syncChangesIndex.
                    Err(broadcast::error::RecvError::Lagged(n)) => { close_reason = "bus lagged"; tracing::info!(key = %key_for_log, sock = sock_id, skipped = n, "docstorage client lagged, forcing resync"); break; }
                    Err(broadcast::error::RecvError::Closed) => { close_reason = "bus closed"; break; }
                }
            }
            _ = &mut handshake, if client.claims.is_none() => {
                close_reason = "handshake timeout";
                break;
            }
            _ = ping.tick() => {
                // An idle editor still drops the moment its grant dies.
                if client.claims.is_some() && !access_still_valid(&state, &mut client) {
                    close_reason = "access revoked"; break;
                }
                if ping_outstanding && last_rx.elapsed() > PONG_TIMEOUT {
                    close_reason = "pong timeout";
                    break;
                }
                if send_raw(&mut sink, "2").await.is_err() { close_reason = "ws ping failed"; break; }
                ping_outstanding = true;
            }
        }
    }

    tracing::info!(key = %key_for_log, sock = sock_id, reason = close_reason, "docstorage session ended");
    break_session(&state, &key, sock_id).await;
}

async fn break_session(state: &AppState, key: &str, sock_id: u64) {
    // releaseLock for the departed user's blocks, then connectState.
    for frame in state.office_docs.disconnect(key, sock_id).await {
        state.office_docs.publish_state(key, frame).await;
    }
}

/// Re-derive the socket's grant from the live DB: `false` means the link is
/// gone/rotated or the member's access was revoked; a write token whose grant
/// was downgraded also drops (never silently demoted to viewer).
fn access_still_valid(state: &AppState, client: &mut ClientState) -> bool {
    let Some(claims) = client.claims.as_ref() else {
        return false;
    };
    match current_office_access(state, claims) {
        Some(write) => {
            if claims.write && !write {
                return false;
            }
            client.can_write = claims.write && write;
            true
        }
        None => false,
    }
}

enum PacketOutcome {
    Frames(Vec<String>),
    Pong,
    Close,
    Ignore,
}

/// Per-socket mutable state carried through the packet loop.
struct ClientState {
    authed: bool,
    can_write: bool,
    /// Verified claims of the token that CONNECTed this socket. Access is
    /// re-derived from `current_office_access` on every frame/relay/ping so
    /// a revoked grant or rotated link password closes the socket live.
    claims: Option<OfficeClaims>,
    /// The authed participant record — cursor/message relays need id,
    /// id_original, and username for DS-shaped `messages` payloads.
    participant: Option<Participant>,
    /// Socket.IO binary-event reassembly: (header_json, remaining count).
    pending_binary: Option<(Vec<u8>, usize)>,
    /// Client-derived log lines this connection may still write.
    log_budget: u32,
}

impl Default for ClientState {
    fn default() -> Self {
        Self {
            authed: false,
            can_write: false,
            claims: None,
            participant: None,
            pending_binary: None,
            log_budget: CLIENT_LOG_BUDGET,
        }
    }
}

impl ClientState {
    /// Take one log slot. A client cannot flood the daemon log with its own
    /// message types once this is spent.
    fn may_log(&mut self) -> bool {
        if self.log_budget == 0 {
            return false;
        }
        self.log_budget -= 1;
        true
    }
}

/// One Engine.IO text packet from the client. Returns frames to send back.
async fn handle_packet(
    state: &AppState,
    key: &str,
    sock_id: u64,
    text: &str,
    client: &mut ClientState,
) -> PacketOutcome {
    let Some(eio_type) = text.chars().next().and_then(|c| c.to_digit(10)) else {
        return PacketOutcome::Ignore;
    };
    match eio_type {
        // EIO ping from client (v3-style) — answer with pong anyway.
        2 => return PacketOutcome::Frames(vec!["3".into()]),
        3 => return PacketOutcome::Pong,
        1 => return PacketOutcome::Close,
        4 => {}
        _ => return PacketOutcome::Ignore,
    }
    let sio = &text[1..];
    let Some(sio_type) = sio.chars().next().and_then(|c| c.to_digit(10)) else {
        return PacketOutcome::Ignore;
    };
    match sio_type {
        // CONNECT — the handshake auth object carries jwtOpen at the TOP
        // level (`payload.token`); `payload.data` is the client's openCmd
        // whose `token` field is a hardcoded sdkjs placeholder, never the JWT.
        0 => {
            let payload: Value = serde_json::from_str(&sio[1..]).unwrap_or(Value::Null);
            let data = payload.get("data").cloned().unwrap_or(payload.clone());
            // The real credential rides as jwtSession (rotated session token)
            // or jwtOpen (the boot JWT) inside `data` — `data.token` is a
            // hardcoded sdkjs placeholder ("fghhfgsjdgfjs"), never the JWT.
            // A top-level `token` only exists while jwtOpen was still set at
            // _initSocksJs time; after the first auth the client clears it,
            // so reconnects authenticate via data.jwt*/data.jwtSession.
            fn cred<'v>(v: &'v Value, k: &str) -> Option<&'v str> {
                v.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
            }
            let token = cred(&payload, "token")
                .or_else(|| cred(&data, "jwtSession"))
                .or_else(|| cred(&data, "jwtOpen"))
                .or_else(|| cred(&data, "token"))
                .unwrap_or("");
            let docid = data
                .get("docid")
                .and_then(Value::as_str)
                .or_else(|| payload.get("docid").and_then(Value::as_str))
                .unwrap_or(key);
            match verify_token(state, docid, token).await {
                Some((claims, write)) if docid == key => {
                    client.can_write = write;
                    client.claims = Some(claims);
                }
                _ => {
                    // No payload logging — the CONNECT frame carries the
                    // office JWT, which must not land in the daemon log. The
                    // client-supplied docid is left out too: before auth it
                    // is unauthenticated text, so logging it would let
                    // anyone forge log lines. The room key is only echoed
                    // through the printable-ASCII filter.
                    if client.may_log() {
                        tracing::info!(key = %safe_log_text(key), sock = sock_id, "docstorage: CONNECT unauthorized");
                    }
                    return PacketOutcome::Frames(vec!["44{\"message\":\"unauthorized\"}".into()]);
                }
            }
            let mut frames = vec![format!("40{{\"sid\":\"{sock_id}\"}}")];
            frames.push(msg_frame(&json!({
                "type": "license",
                "license": {
                    // mode is AscCommon.c_oLicenseMode — 0=None, 1=Trial,
                    // 2=Developer, 4=Limited. Anything with Trial|Developer
                    // bits paints the editor's side "DEVELOPER MODE" strip,
                    // so this must stay 0.
                    "type": 3, "light": false, "mode": 0, "rights": 1,
                    "buildVersion": "9.3.4", "buildNumber": 1,
                    "protectionSupport": false, "isAnonymousSupport": true,
                    "liveViewerSupport": false, "branding": false,
                    "customization": false, "advancedApi": true,
                },
            })));
            PacketOutcome::Frames(frames)
        }
        // EVENT — ["message", {...}] is the only event the docstorage uses.
        2 => {
            let arr: Value = serde_json::from_str(&sio[1..]).unwrap_or(Value::Null);
            let msg = arr.get(1).cloned().unwrap_or(Value::Null);
            handle_message(state, key, sock_id, msg, client).await
        }
        // BINARY_EVENT — header "5<n>-[...]"; attachments follow as binary
        // frames. We never emit binary, so just buffer for the count.
        5 => {
            let (count, rest) = split_binary_header(sio);
            client.pending_binary = Some((rest.as_bytes().to_vec(), count));
            PacketOutcome::Ignore
        }
        // DISCONNECT / CONNECT_ERROR / ACK / BINARY_ACK — nothing to do.
        _ => PacketOutcome::Ignore,
    }
}

fn split_binary_header(sio: &str) -> (usize, &str) {
    // "5<attachments>-<json>"
    let after5 = &sio[1..];
    let Some(dash) = after5.find('-') else {
        return (0, "null");
    };
    let count = after5[..dash].parse::<usize>().unwrap_or(0);
    (count, &after5[dash + 1..])
}

async fn handle_message(
    state: &AppState,
    key: &str,
    sock_id: u64,
    msg: Value,
    client: &mut ClientState,
) -> PacketOutcome {
    let Some(mtype) = msg.get("type").and_then(Value::as_str) else {
        return PacketOutcome::Ignore;
    };
    // Nothing reaches the room before a CONNECT verified a token; after
    // that, every frame re-derives access so a revoked grant, a rotated
    // link password, or a downgrade kills the socket on the next event.
    let Some(claims) = client.claims.clone() else {
        return PacketOutcome::Close;
    };
    if !access_still_valid(state, client) {
        return PacketOutcome::Close;
    }
    let hub = &state.office_docs;
    match mtype {
        "auth" => {
            // The auth message must name the same doc key the socket was
            // opened for — a mismatched docid would join the wrong room.
            if msg
                .get("docid")
                .and_then(Value::as_str)
                .map(|d| d != key)
                .unwrap_or(false)
            {
                return PacketOutcome::Close;
            }
            // The message's own `token` field is the sdkjs placeholder, never
            // the JWT — the real credential rides as jwtOpen/jwtSession (and
            // was already verified on CONNECT).
            if !client.authed {
                let jwt = msg
                    .get("jwtSession")
                    .and_then(Value::as_str)
                    .or_else(|| msg.get("jwtOpen").and_then(Value::as_str))
                    .unwrap_or("");
                if jwt.is_empty() || verify_token(state, key, jwt).await.is_none() {
                    return PacketOutcome::Close;
                }
            }
            // The participant's identity is the token's, never the client's —
            // a guest or member can't borrow another user's cursor/name by
            // editing the auth payload. `user` may be absent or a scalar in
            // a crafted message, so create/replace it before overwriting.
            let username = if claims.link_id.is_some() {
                "Guest".to_string()
            } else {
                state
                    .db
                    .lock()
                    .ok()
                    .and_then(|conn| db::get_user(&conn, &claims.sub).ok().flatten())
                    .map(|u| {
                        if u.display_name.is_empty() {
                            u.username
                        } else {
                            u.display_name
                        }
                    })
                    .unwrap_or_else(|| claims.sub.clone())
            };
            let mut auth_msg = msg.clone();
            if let Some(map) = auth_msg.as_object_mut() {
                let user = map.entry("user".to_string()).or_insert_with(|| json!({}));
                if !user.is_object() {
                    *user = json!({});
                }
                if let Some(uo) = user.as_object_mut() {
                    uo.insert("id".to_string(), json!(claims.sub));
                    uo.insert("username".to_string(), json!(username));
                }
            }
            match hub.auth(key, sock_id, &auth_msg, client.can_write).await {
                Ok((participant, mut frames, peer_frame)) => {
                    client.authed = true;
                    client.participant = Some(participant.clone());
                    // The client wipes its open-token on every auth reply and
                    // keeps only the `jwt` we hand back (_onRefreshToken) —
                    // without one the next reconnect's CONNECT carries no
                    // credential and our socket layer refuses it. Mint a
                    // fresh token re-signed from the verified claims so the
                    // link/key scope survives the refresh untouched. The
                    // socket keeps the refreshed claims too — otherwise its
                    // own expiry check would kill an idle socket at the old
                    // token's deadline.
                    let mut refreshed = claims.clone();
                    refreshed.exp = db::now_unix() + OFFICE_TOKEN_TTL_SECS.max(1);
                    if let Ok(jwt) = state
                        .auth
                        .issue_scoped_office_token(refreshed, OFFICE_TOKEN_TTL_SECS)
                    {
                        if let Ok(new_claims) = state.auth.verify_office_token(&jwt) {
                            client.claims = Some(new_claims);
                        }
                        for f in &mut frames {
                            if f.get("type").and_then(Value::as_str) == Some("auth")
                                && f.get("result").and_then(Value::as_i64) == Some(1)
                            {
                                f["jwt"] = json!(jwt);
                            }
                        }
                    }
                    // openCmd -> documentOpen with this key's bundle urls.
                    if msg.get("openCmd").is_some() {
                        // Every session token carries its key and bundle id;
                        // bundles are read through that open's /s endpoint.
                        let (Some(k), Some(bid)) =
                            (claims.key.as_deref(), claims.bundle_id.as_deref())
                        else {
                            return PacketOutcome::Close;
                        };
                        let (dir_rel, base) = if let (Some(preview_of), Some(version)) =
                            (claims.preview_of.as_deref(), claims.preview_version)
                        {
                            (
                                format!("{preview_of}/__preview/{version}"),
                                format!("/s/office-bundle/{preview_of}/{bid}/__preview/{version}"),
                            )
                        } else {
                            (k.to_string(), format!("/s/office-bundle/{k}/{bid}"))
                        };
                        let urls = bundle_urls(state, &dir_rel, &base).await;
                        if let Some(open) = hub.open_urls(key, &urls).await {
                            frames.push(open);
                        } else {
                            frames.push(json!({
                                "type": "documentOpen",
                                "data": { "type": "open", "status": "err", "data": "-80" },
                            }));
                        }
                    }
                    // Tell peers a participant appeared.
                    if let Some(state_frame) = connect_state(state, key).await {
                        hub.relay(key, sock_id, state_frame).await;
                    }
                    if let Some(b) = peer_frame {
                        hub.relay(key, sock_id, b).await;
                    }
                    PacketOutcome::Frames(frames.into_iter().map(|v| msg_frame(&v)).collect())
                }
                // DS sendFileErrorAuth: a stale restore gets an explicit error
                // so the client reloads instead of silently diverging.
                Err(HubError::Stale) => PacketOutcome::Frames(vec![msg_frame(&json!({
                    "type": "error",
                    "description": "Restore error. Document modified.",
                    "code": 4010,
                }))]),
                Err(_) => PacketOutcome::Frames(vec![msg_frame(&json!({
                    "type": "auth", "result": 0,
                }))]),
            }
        }
        "changes" | "saveChanges" => match hub.save_changes(key, sock_id, &msg).await {
            Ok((replies, broadcast)) => {
                if let Some(b) = broadcast {
                    hub.relay(key, sock_id, b).await;
                }
                PacketOutcome::Frames(replies.iter().map(msg_frame).collect())
            }
            Err(_) => PacketOutcome::Ignore,
        },
        "getLock" => match hub.get_lock(key, sock_id, &msg).await {
            Ok((reply, broadcast)) => {
                hub.relay(key, sock_id, broadcast).await;
                PacketOutcome::Frames(vec![msg_frame(&reply)])
            }
            Err(_) => PacketOutcome::Ignore,
        },
        "unLock" | "releaseLocks" | "unLockDocument" => {
            match hub.unlock(key, sock_id, &msg).await {
                Ok((replies, broadcast)) => {
                    if let Some(b) = broadcast {
                        hub.relay(key, sock_id, b).await;
                    }
                    PacketOutcome::Frames(replies.iter().map(msg_frame).collect())
                }
                Err(_) => PacketOutcome::Ignore,
            }
        }
        "isSaveLock" => match hub.is_save_lock(key, sock_id).await {
            Ok(reply) => PacketOutcome::Frames(vec![msg_frame(&reply)]),
            Err(_) => PacketOutcome::Ignore,
        },
        // DS sends unSaveLock to the asker only — a peer seeing it would end
        // its own in-flight save state machine early.
        "unSaveLock" => match hub.un_save_lock(key, sock_id).await {
            Ok(Some(reply)) => PacketOutcome::Frames(vec![msg_frame(&reply)]),
            _ => PacketOutcome::Ignore,
        },
        "cursor" => {
            // DS shape: {type:cursor, messages:[{cursor,time,user,
            // useridoriginal}]} — the sdk reads data.messages and ignores a
            // bare `cursor` field.
            let mut m = json!({
                "cursor": msg.get("cursor").cloned().unwrap_or(Value::Null),
                "time": crate::office::office_docs::now_ms(),
            });
            if let Some(p) = &client.participant {
                m["user"] = json!(p.id);
                m["useridoriginal"] = json!(p.id_original);
            }
            hub.relay(key, sock_id, json!({ "type": "cursor", "messages": [m] }))
                .await;
            PacketOutcome::Ignore
        }
        "message" => {
            // DS shape: {type:message, messages:[{docid,message,time,user,
            // useridoriginal,username}]} — sent to peers AND echoed back to
            // the sender (the chat UI renders its own message from the echo).
            let mut m = json!({
                "docid": key,
                "message": msg.get("message").cloned().unwrap_or(Value::Null),
                "time": crate::office::office_docs::now_ms(),
            });
            if let Some(p) = &client.participant {
                m["user"] = json!(p.id);
                m["useridoriginal"] = json!(p.id_original);
                m["username"] = json!(p.username);
            }
            let frame = json!({ "type": "message", "messages": [m] });
            hub.relay(key, sock_id, frame.clone()).await;
            PacketOutcome::Frames(vec![msg_frame(&frame)])
        }
        // Luna-only save election — deliberately NOT the sdk's isSaveLock:
        // those frames move the client's connection state (its askLock calls
        // buffer until unSaveLock lands), so holding them across a whole
        // serialize+upload freezes the saver's editor. This election only
        // excludes concurrent serialize+uploads; op flushes flow through.
        "lunaSaveLock" => match hub.luna_save_lock(key, sock_id).await {
            Ok(reply) => PacketOutcome::Frames(vec![msg_frame(&reply)]),
            Err(_) => PacketOutcome::Ignore,
        },
        "lunaSaveEnd" => {
            hub.luna_save_end(key, sock_id).await;
            PacketOutcome::Ignore
        }
        // Luna-only notice: the save-elected client finished serializing and
        // uploading the live document — peers clear their dirty flags and
        // stand down their autosaves. Unknown to the sdk (falls through its
        // dispatch), observed by the host's own socket listener.
        "lunaSaved" => {
            // Pass `changesIndex` through — peers compare it to their own op
            // index to decide whether the snapshot covered their tail edits.
            let mut out = json!({
                "type": "lunaSaved",
                "changesIndex": msg.get("changesIndex").cloned().unwrap_or(Value::Null),
            });
            if let Some(p) = &client.participant {
                out["userIdOriginal"] = json!(p.id_original);
                out["userIndexOriginal"] = json!(p.index_user);
            }
            hub.relay(key, sock_id, out).await;
            PacketOutcome::Ignore
        }
        // The sdk routes its helper commands (imgurls, changedocinfo, …)
        // through `openDocument` with a `message` payload. Image URLs are the
        // one command that has real storage behind it: store the bytes in the
        // bundle's `media/` dir and answer the sender with the `imgurls`
        // result shape its `fCurCallback` expects.
        "openDocument" => {
            let cmd = msg.get("message").cloned().unwrap_or(Value::Null);
            if cmd.get("c").and_then(Value::as_str) == Some("imgurls") {
                handle_imgurls_command(state, key, client, &cmd).await
            } else {
                PacketOutcome::Ignore
            }
        }
        "getMessages" => PacketOutcome::Frames(vec![msg_frame(&json!({
            "type": "message", "messages": Vec::<Value>::new(),
        }))]),
        "getUsers" => {
            let users = participants_json(state, key).await;
            PacketOutcome::Frames(vec![msg_frame(
                &json!({ "type": "getUsers", "users": users }),
            )])
        }
        "getLocks" => {
            let locks = lock_list_json(state, key).await;
            PacketOutcome::Frames(vec![msg_frame(
                &json!({ "type": "getLock", "locks": locks }),
            )])
        }
        "close" => PacketOutcome::Close,
        // One-way client -> server notices and requests we don't serve:
        // authChangesAck paces DS's chunked replay (we send one chunk),
        // clientLog is a debug channel, extendSession answers DS's idle
        // close (we never send it), spellCheck needs the (empty) spell
        // service, forceSaveStart/rpc/version calls have no lunad side.
        // None of these fan out to peers under DS either.
        "authChangesAck" | "extendSession" | "clientLog" | "versionHistory" | "forceSaveStart"
        | "updateVersion" | "rpc" | "setpassword" | "getIndexUser" | "spellCheck" => {
            PacketOutcome::Ignore
        }
        _ => {
            // Unknown types get dropped, not relayed — DS never fans them
            // out and a stray type reaching peers only confuses the room.
            // The type is client text, so only the first printable
            // characters are logged, and only within this connection's
            // budget.
            if client.may_log() {
                let mtype: String = mtype
                    .chars()
                    .filter(|c| c.is_ascii_graphic())
                    .take(32)
                    .collect();
                tracing::debug!(key = %safe_log_text(key), sock = sock_id, mtype = %mtype, "docstorage: unhandled message type");
            }
            PacketOutcome::Ignore
        }
    }
}

/// Handle the sdk's `imgurls` command (arrives as `openDocument` with
/// `message.c == "imgurls"`). The clipboard paste path sends one or more
/// `data:image/...` URLs and blocks the UI in `LoadImage` until the matching
/// `documentOpen` `imgurls` reply lands. Store each image in the bundle and
/// return the `{path, url}` list the sdk adds to `g_oDocumentUrls`.
async fn handle_imgurls_command(
    state: &AppState,
    key: &str,
    client: &ClientState,
    cmd: &Value,
) -> PacketOutcome {
    use crate::office::images::{
        ImageError, MAX_IMAGES_PER_REQUEST, decode_image_data_url, fetch_remote_image, store_image,
    };

    let error_frame = |code: i64| {
        PacketOutcome::Frames(vec![msg_frame(&json!({
            "type": "documentOpen",
            "data": { "type": "imgurls", "status": "err", "data": code },
        }))])
    };
    if !client.can_write {
        return error_frame(-1);
    }
    let Some(bundle_id) = client.claims.as_ref().and_then(|c| c.bundle_id.clone()) else {
        return error_frame(-1);
    };
    let Some(items) = cmd.get("data").and_then(Value::as_array) else {
        return error_frame(-1);
    };
    if items.len() > MAX_IMAGES_PER_REQUEST {
        return error_frame(-103);
    }
    let mut urls = Vec::with_capacity(items.len());
    let mut error_code = 0i64;
    for item in items {
        let result = match item.as_str() {
            Some(raw) if raw.starts_with("data:") => match decode_image_data_url(raw) {
                Ok((bytes, _ext)) => store_image(&state.data_dir, key, &bundle_id, &bytes).await,
                Err(err) => Err(err),
            },
            Some(raw) if raw.starts_with("http://") || raw.starts_with("https://") => {
                match fetch_remote_image(raw.to_string()).await {
                    Ok(bytes) => store_image(&state.data_dir, key, &bundle_id, &bytes).await,
                    Err(err) => Err(err),
                }
            }
            _ => Err(ImageError::Unsupported),
        };
        match result {
            Ok(stored) => urls.push(json!({ "path": stored.path, "url": stored.url })),
            Err(err) => {
                if error_code == 0 {
                    error_code = err.server_code();
                }
                urls.push(json!({ "path": "error", "url": "error" }));
            }
        }
    }
    PacketOutcome::Frames(vec![msg_frame(&json!({
        "type": "documentOpen",
        "data": {
            "type": "imgurls",
            "status": "ok",
            "data": { "urls": urls, "error": error_code },
        },
    }))])
}

async fn connect_state(state: &AppState, key: &str) -> Option<Value> {
    let users = participants_json(state, key).await;
    Some(json!({
        "type": "connectState",
        "participantsTimestamp": crate::office::office_docs::now_ms(),
        "participants": users,
        "waitAuth": false,
    }))
}

async fn participants_json(state: &AppState, key: &str) -> Value {
    state.office_docs.participants_json(key).await
}

async fn lock_list_json(state: &AppState, key: &str) -> Value {
    state.office_docs.lock_list_json(key).await
}

/// Bundle file list the open command resolves to — `Editor.bin`, `media/*`,
/// `origin.<ext>`, all served by the REST bundle endpoints. `base` is the
/// URL prefix for this connection's scope (`/s/office-bundle/{key}` for
/// scoped tokens, the session-cookie route for legacy member tokens).
async fn bundle_urls(state: &AppState, dir_rel: &str, base: &str) -> Value {
    let dir = state.data_dir.join("office_bundles").join(dir_rel);
    let mut urls = serde_json::Map::new();
    let read = tokio::fs::read_dir(&dir).await;
    let mut entries = match read {
        Ok(e) => e,
        Err(_) => return Value::Object(urls),
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().to_string();
        let is_dir = entry.file_type().await.map(|t| t.is_dir()).unwrap_or(false);
        if name == "media" && is_dir {
            if let Ok(mut m) = tokio::fs::read_dir(entry.path()).await {
                while let Ok(Some(f)) = m.next_entry().await {
                    let fname = f.file_name().to_string_lossy().to_string();
                    urls.insert(
                        format!("media/{fname}"),
                        json!(format!("{base}/media/{fname}")),
                    );
                }
            }
        } else if is_dir {
            // Preview bundles live under the main key's directory as a
            // subfolder; never advertise them as document members.
            continue;
        } else {
            urls.insert(name.clone(), json!(format!("{base}/{name}")));
        }
    }
    Value::Object(urls)
}

/// Verify the office JWT, that a scoped token names this socket's doc key,
/// that the grant behind the token is still live, and that the claimed doc
/// key is bound to the same drive+path the token was minted for. Returns the
/// verified claims and the token's *current* write bit.
///
/// Sessions (and their bindings) live in memory — a daemon restart or a
/// capacity eviction drops them while open editors still hold valid tokens.
/// Rather than refusing those reconnects forever (`CONNECT unauthorized`
/// loop -> dead editor), recreate the room from the verified claims and mark
/// it `resurrected` so dead-era sessionId restores are refused at `auth`.
async fn verify_token(state: &AppState, key: &str, token: &str) -> Option<(OfficeClaims, bool)> {
    let claims = state.auth.verify_office_token(token).ok()?;
    // Scoped tokens only ever open their own document — a key minted for one
    // file must never join (or resurrect) another room.
    if let Some(claim_key) = claims.key.as_deref()
        && claim_key != key
    {
        return None;
    }
    let write_now = current_office_access(state, &claims)?;
    if claims.write && !write_now {
        return None;
    }
    match state.office_docs.binding(key).await {
        Some((drive_id, path)) if drive_id == claims.drive_id && path == claims.path => {
            Some((claims.clone(), claims.write && write_now))
        }
        Some(_) => None,
        None => {
            // At the session cap there is no room to recreate — refuse the
            // reconnect like any unverifiable token.
            let created = if claims.preview_of.is_some() {
                state
                    .office_docs
                    .resurrect_preview_key(key, &claims.drive_id, &claims.path)
                    .await
            } else {
                state
                    .office_docs
                    .resurrect_key(key, &claims.drive_id, &claims.path)
                    .await
            };
            created.ok()?;
            Some((claims.clone(), claims.write && write_now))
        }
    }
}

fn msg_frame(v: &Value) -> String {
    format!("42[\"message\",{v}]")
}

async fn send_raw<S>(sink: &mut S, text: &str) -> Result<(), ()>
where
    S: SinkExt<Message> + Unpin,
{
    sink.send(Message::Text(text.to_string().into()))
        .await
        .map_err(|_| ())
}

fn now_nanos() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::{CAP_ALL, CAP_VIEW, KIND_PATH};
    use crate::drives::DriveManager;
    use crate::drives::mount::shared_mock;
    use base64::Engine as _;
    use sha2::Digest as _;

    fn test_state(dir: &tempfile::TempDir) -> AppState {
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        let dm = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
        AppState::new(conn, dm, dir.path())
    }

    #[tokio::test]
    async fn fonts_dispatch_covers_aliases_validators_and_verbs() {
        let dir = tempfile::tempdir().unwrap();
        let pack = dir.path().join("eurooffice");
        std::fs::create_dir_all(pack.join("fonts")).unwrap();
        std::fs::create_dir_all(pack.join("core-fonts")).unwrap();

        let source = vec![7u8; 64];
        let mut generated = source.clone();
        for byte in generated.iter_mut().take(32) {
            *byte ^= 0xA5;
        }
        std::fs::write(pack.join("core-fonts/real.ttf"), &source).unwrap();
        let head = base64::engine::general_purpose::STANDARD.encode(&generated[..32]);
        let hash = format!(
            "\"{}\"",
            sha2::Sha256::digest(&generated)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        );
        std::fs::write(
            pack.join("fonts/aliases.json"),
            serde_json::json!({
                "version": 1,
                "fonts": {
                    "024": {
                        "src": "core-fonts/real.ttf",
                        "head": head,
                        "sha256": hash.trim_matches('"'),
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let state = test_state(&dir);
        let request = |method: axum::http::Method, headers: &[(&str, &str)]| {
            let mut builder = axum::extract::Request::builder()
                .method(method)
                .uri("/fonts/024");
            for (name, value) in headers {
                builder = builder.header(*name, *value);
            }
            builder.body(axum::body::Body::empty()).unwrap()
        };

        let res = fonts_dispatch(
            State(state.clone()),
            Path("024".to_string()),
            request(axum::http::Method::GET, &[]),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()[axum::http::header::ETAG], hash);
        assert_eq!(
            axum::body::to_bytes(res.into_body(), usize::MAX)
                .await
                .unwrap()
                .as_ref(),
            generated.as_slice()
        );

        let res = fonts_dispatch(
            State(state.clone()),
            Path("024".to_string()),
            request(axum::http::Method::GET, &[("if-none-match", hash.as_str())]),
        )
        .await;
        assert_eq!(res.status(), StatusCode::NOT_MODIFIED);
        assert!(
            !res.headers()
                .contains_key(axum::http::header::CONTENT_LENGTH)
        );

        let res = fonts_dispatch(
            State(state.clone()),
            Path("024".to_string()),
            request(axum::http::Method::HEAD, &[]),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()[axum::http::header::CONTENT_LENGTH], "64");
        assert!(
            axum::body::to_bytes(res.into_body(), usize::MAX)
                .await
                .unwrap()
                .is_empty()
        );

        let res = fonts_dispatch(
            State(state.clone()),
            Path("024".to_string()),
            request(axum::http::Method::GET, &[("range", "bytes=0-9")]),
        )
        .await;
        assert_eq!(res.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            axum::body::to_bytes(res.into_body(), usize::MAX)
                .await
                .unwrap()
                .as_ref(),
            &generated[..10]
        );

        let res = fonts_dispatch(
            State(state),
            Path("024".to_string()),
            request(axum::http::Method::POST, &[]),
        )
        .await;
        assert_eq!(res.status(), StatusCode::METHOD_NOT_ALLOWED);
    }

    fn mount_drive(dir: &tempfile::TempDir) {
        let mount = dir.path().join("drive-a");
        std::fs::create_dir_all(mount.join("docs")).unwrap();
        std::fs::write(mount.join("docs/Report.docx"), b"pk").unwrap();
        let conn = crate::db::open(&dir.path().join("luna.db")).unwrap();
        crate::db::upsert_drive(
            &conn,
            "drive-a",
            "A",
            "mounted",
            "ext4",
            "sda",
            mount.to_str().unwrap(),
        )
        .unwrap();
    }

    fn add_link(state: &AppState, id: &str, path: &str, caps: i64) {
        let conn = state.db.lock().unwrap();
        crate::db::insert_access_link(
            &conn,
            &crate::db::AccessLinkRow {
                id: id.into(),
                token_hash: blake3::hash(id.as_bytes()).to_hex().to_string(),
                token: id.into(),
                subject_kind: KIND_PATH.into(),
                drive_id: "drive-a".into(),
                path: path.into(),
                album_id: String::new(),
                caps,
                password_hash: String::new(),
                expires_at: None,
                created_by: "u".into(),
                created_at: 0,
            },
        )
        .unwrap();
    }

    #[tokio::test]
    async fn aliased_font_response_handles_validators_and_ranges() {
        let body = vec![7u8; 64];
        let etag = "\"abc\"".to_string();

        let ok = aliased_font_response(etag.clone(), false, None, None, 64, body.clone());
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(ok.headers()[axum::http::header::CONTENT_LENGTH], "64");
        assert_eq!(ok.headers()[axum::http::header::ETAG], "\"abc\"");
        assert_eq!(
            axum::body::to_bytes(ok.into_body(), usize::MAX)
                .await
                .unwrap()
                .len(),
            64
        );

        let not_modified = aliased_font_response(
            etag.clone(),
            false,
            Some("\"abc\""),
            Some("bytes=1-2"),
            64,
            body.clone(),
        );
        assert_eq!(not_modified.status(), StatusCode::NOT_MODIFIED);
        assert!(
            !not_modified
                .headers()
                .contains_key(axum::http::header::CONTENT_LENGTH)
        );
        assert!(
            !not_modified
                .headers()
                .contains_key(axum::http::header::CONTENT_RANGE)
        );
        assert!(
            axum::body::to_bytes(not_modified.into_body(), usize::MAX)
                .await
                .unwrap()
                .is_empty()
        );

        let head = aliased_font_response(
            etag.clone(),
            true,
            None,
            Some("bytes=1-2"),
            64,
            body.clone(),
        );
        assert_eq!(head.status(), StatusCode::OK);
        assert_eq!(head.headers()[axum::http::header::CONTENT_LENGTH], "64");
        assert!(
            !head
                .headers()
                .contains_key(axum::http::header::CONTENT_RANGE)
        );
        assert!(
            axum::body::to_bytes(head.into_body(), usize::MAX)
                .await
                .unwrap()
                .is_empty()
        );

        let partial =
            aliased_font_response(etag, false, None, Some("bytes=10-19"), 64, body.clone());
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(partial.headers()[axum::http::header::CONTENT_LENGTH], "10");
        assert_eq!(
            partial.headers()[axum::http::header::CONTENT_RANGE],
            "bytes 10-19/64"
        );
        assert_eq!(
            axum::body::to_bytes(partial.into_body(), usize::MAX)
                .await
                .unwrap()
                .as_ref(),
            &body[10..20]
        );
    }

    #[test]
    fn if_none_match_accepts_star_lists_and_weak_etags() {
        let etag = "\"abc\"";
        assert!(if_none_match_matches(Some("*"), etag));
        assert!(if_none_match_matches(Some("*, \"other\""), etag));
        assert!(if_none_match_matches(Some("\"x\", \"abc\""), etag));
        assert!(if_none_match_matches(Some("W/\"abc\""), etag));
        assert!(!if_none_match_matches(Some("\"other\""), etag));
        assert!(!if_none_match_matches(None, etag));
    }

    #[test]
    fn font_byte_ranges_are_clamped_to_the_file() {
        assert_eq!(parse_byte_range("bytes=0-9", 100), Some((0, 10)));
        assert_eq!(parse_byte_range("bytes=40-", 100), Some((40, 100)));
        assert_eq!(parse_byte_range("bytes=90-200", 100), Some((90, 100)));
        assert_eq!(parse_byte_range("bytes=-10", 100), Some((90, 100)));
        assert_eq!(parse_byte_range("bytes=-200", 100), None);
        assert_eq!(parse_byte_range("bytes=100-120", 100), None);
        assert_eq!(parse_byte_range("bytes=abc", 100), None);
        assert_eq!(parse_byte_range("items=0-1", 100), None);
    }

    #[test]
    fn unauthenticated_sockets_are_bounded_and_client_logs_are_budgeted() {
        // The policy constants are the contract: a pasted image still fits,
        // a 64 MiB frame does not, and a socket that never authenticates is
        // closed within ten seconds.
        let payload_cap = MAX_PAYLOAD;
        assert!((4 * 1024 * 1024..=16 * 1024 * 1024).contains(&payload_cap));
        assert!(HANDSHAKE_TIMEOUT <= Duration::from_secs(10));

        let ip: std::net::IpAddr = "203.0.113.250".parse().unwrap();
        let mut slots: Vec<PreauthSlot> = (0..MAX_PREAUTH_PER_IP)
            .map(|_| PreauthSlot::take(ip).expect("within the per-IP cap"))
            .collect();
        assert!(
            PreauthSlot::take(ip).is_none(),
            "one address cannot hold more pre-auth sockets"
        );
        drop(slots.pop());
        assert!(
            PreauthSlot::take(ip).is_some(),
            "closing one frees its slot"
        );
        drop(slots);

        let mut client = ClientState::default();
        for _ in 0..CLIENT_LOG_BUDGET {
            assert!(client.may_log());
        }
        assert!(!client.may_log(), "a flood stops writing log lines");
    }

    fn link_claims(link_id: &str, key: &str, path: &str, write: bool) -> OfficeClaims {
        OfficeClaims {
            typ: "luna_office".into(),
            sub: "guest:x".into(),
            drive_id: "drive-a".into(),
            path: path.into(),
            write,
            exp: 0,
            key: Some(key.into()),
            bundle_id: Some("b1".into()),
            link_id: Some(link_id.into()),
            link_revision: Some(blake3::hash("".as_bytes()).to_hex().to_string()),
            tv: 0,
            preview_of: None,
            preview_version: None,
        }
    }

    #[tokio::test]
    async fn scoped_token_cannot_join_another_keys_room() {
        let dir = tempfile::tempdir().unwrap();
        mount_drive(&dir);
        let state = test_state(&dir);
        add_link(&state, "l1", "docs", CAP_ALL);
        let jwt = state
            .auth
            .issue_scoped_office_token(link_claims("l1", "key-a", "docs/Report.docx", true), 3600)
            .unwrap();
        assert!(verify_token(&state, "key-a", &jwt).await.is_some());
        assert!(
            verify_token(&state, "key-b", &jwt).await.is_none(),
            "a token minted for key-a must never open key-b's room"
        );
    }

    #[tokio::test]
    async fn revoked_link_closes_verify_and_access() {
        let dir = tempfile::tempdir().unwrap();
        mount_drive(&dir);
        let state = test_state(&dir);
        add_link(&state, "l1", "docs", CAP_ALL);
        let jwt = state
            .auth
            .issue_scoped_office_token(link_claims("l1", "key-a", "docs/Report.docx", true), 3600)
            .unwrap();
        let claims = state.auth.verify_office_token(&jwt).unwrap();
        assert_eq!(
            verify_token(&state, "key-a", &jwt).await.map(|(_, w)| w),
            Some(true)
        );

        // Downgrade: the write token dies rather than demoting to viewer.
        {
            let conn = state.db.lock().unwrap();
            let mut link = crate::db::get_access_link(&conn, "l1").unwrap().unwrap();
            link.caps = CAP_VIEW;
            crate::db::update_access_link(&conn, &link).unwrap();
        }
        assert!(verify_token(&state, "key-a", &jwt).await.is_none());
        assert_eq!(current_office_access(&state, &claims), Some(false));

        // Delete: nothing survives.
        {
            let conn = state.db.lock().unwrap();
            crate::db::delete_access_link(&conn, "l1").unwrap();
        }
        assert_eq!(current_office_access(&state, &claims), None);
    }

    #[tokio::test]
    async fn expired_claims_and_deleted_users_rejected() {
        let dir = tempfile::tempdir().unwrap();
        mount_drive(&dir);
        let state = test_state(&dir);
        {
            let conn = state.db.lock().unwrap();
            crate::db::insert_user(&conn, "u1", "max", "Max", "x", "admin").unwrap();
        }
        let mut claims = OfficeClaims {
            typ: "luna_office".into(),
            sub: "u1".into(),
            drive_id: "drive-a".into(),
            path: "docs/Report.docx".into(),
            write: true,
            exp: crate::db::now_unix() + 60,
            key: None,
            bundle_id: None,
            link_id: None,
            link_revision: None,
            tv: 0,
            preview_of: None,
            preview_version: None,
        };
        assert_eq!(current_office_access(&state, &claims), Some(true));
        claims.exp = crate::db::now_unix() - 1;
        assert_eq!(current_office_access(&state, &claims), None, "expired");
        claims.exp = crate::db::now_unix() + 60;
        {
            let conn = state.db.lock().unwrap();
            crate::db::delete_user(&conn, "u1").unwrap();
        }
        assert_eq!(current_office_access(&state, &claims), None, "deleted user");
    }

    #[tokio::test]
    async fn a_global_sign_out_kills_an_open_office_token_and_it_cannot_renew() {
        let dir = tempfile::tempdir().unwrap();
        mount_drive(&dir);
        let state = test_state(&dir);
        {
            let conn = state.db.lock().unwrap();
            crate::db::insert_user(&conn, "u1", "max", "Max", "x", "admin").unwrap();
        }
        let claims = OfficeClaims {
            typ: "luna_office".into(),
            sub: "u1".into(),
            drive_id: "drive-a".into(),
            path: "docs/Report.docx".into(),
            write: true,
            exp: crate::db::now_unix() + 60,
            key: Some("key-a".into()),
            bundle_id: Some("b1".into()),
            link_id: None,
            link_revision: None,
            tv: 0,
            preview_of: None,
            preview_version: None,
        };
        let jwt = state
            .auth
            .issue_scoped_office_token(claims.clone(), 3600)
            .unwrap();
        assert!(
            verify_token(&state, "key-a", &jwt).await.is_some(),
            "fresh token works"
        );

        // "Sign out everywhere": the stamp moves on.
        {
            let conn = state.db.lock().unwrap();
            crate::db::bump_user_token_version(&conn, "u1").unwrap();
        }
        assert!(
            verify_token(&state, "key-a", &jwt).await.is_none(),
            "a token minted before the sign-out is refused"
        );
        assert_eq!(current_office_access(&state, &claims), None);
        // And the socket's renewal path re-signs the same stale claims, so
        // it cannot mint itself a working token either.
        let renewed = state
            .auth
            .issue_scoped_office_token(claims.clone(), 3600)
            .unwrap();
        assert!(
            verify_token(&state, "key-a", &renewed).await.is_none(),
            "renewal must not revive a stale stamp"
        );
    }

    fn connect_packet(jwt: &str) -> String {
        format!("40{}", json!({"token": jwt, "data": {"docid": "key-a"}}))
    }

    fn event_packet(msg: Value) -> String {
        format!("42{}", json!(["message", msg]))
    }

    fn event_payloads(out: &PacketOutcome) -> Vec<Value> {
        match out {
            PacketOutcome::Frames(frames) => frames
                .iter()
                .filter_map(|s| {
                    s.strip_prefix("42[\"message\",")
                        .and_then(|r| r.strip_suffix(']'))
                        .and_then(|r| serde_json::from_str::<Value>(r).ok())
                })
                .collect(),
            _ => Vec::new(),
        }
    }

    async fn authed_client(state: &AppState, key: &str, jwt: &str, sock: u64) -> ClientState {
        let mut client = ClientState::default();
        let _ = handle_packet(state, key, sock, &connect_packet(jwt), &mut client).await;
        let _ = handle_packet(
            state,
            key,
            sock,
            &event_packet(json!({"type":"auth","docid":key,"jwtSession":jwt})),
            &mut client,
        )
        .await;
        client
    }

    #[tokio::test]
    async fn message_before_connect_closes() {
        let dir = tempfile::tempdir().unwrap();
        mount_drive(&dir);
        let state = test_state(&dir);
        let mut client = ClientState::default();
        let out = handle_packet(
            &state,
            "key-a",
            9,
            &event_packet(json!({"type":"cursor"})),
            &mut client,
        )
        .await;
        assert!(matches!(out, PacketOutcome::Close), "event before CONNECT");
        let out = handle_packet(
            &state,
            "key-a",
            9,
            &event_packet(json!({"type":"auth","docid":"key-a"})),
            &mut client,
        )
        .await;
        assert!(
            matches!(out, PacketOutcome::Close),
            "auth event before CONNECT"
        );
    }

    #[tokio::test]
    async fn read_only_auth_gets_trusted_identity_and_no_write() {
        let dir = tempfile::tempdir().unwrap();
        mount_drive(&dir);
        let state = test_state(&dir);
        add_link(&state, "l1", "docs", CAP_VIEW);
        // Pre-register the binding so the auth is a same-era restore, not a
        // resurrected-room one (which is refused as stale by design).
        state
            .office_docs
            .register_key("key-a", "drive-a", "docs/Report.docx")
            .await
            .unwrap();
        let jwt = state
            .auth
            .issue_scoped_office_token(link_claims("l1", "key-a", "docs/Report.docx", false), 3600)
            .unwrap();
        let mut client = ClientState::default();
        let out = handle_packet(&state, "key-a", 5, &connect_packet(&jwt), &mut client).await;
        assert!(matches!(out, PacketOutcome::Frames(_)));
        assert!(!client.can_write);

        // A crafted auth claims write permissions and a forged identity.
        let auth = json!({
            "type": "auth",
            "docid": "key-a",
            "jwtSession": jwt,
            "user": { "id": "u-admin", "username": "root", "indexUser": 7 },
            "sessionId": 5,
            "mode": "edit",
            "permissions": { "edit": true },
            "openCmd": { "c": "open", "id": "key-a" },
        });
        let out = handle_packet(&state, "key-a", 5, &event_packet(auth), &mut client).await;
        let msgs = event_payloads(&out);
        let reply = msgs
            .iter()
            .find(|m| m["type"] == "auth")
            .expect("auth reply");
        assert_eq!(reply["result"], 1);
        assert!(!client.can_write, "read-only token must not gain write");

        // The refreshed jwt keeps the full scope so reconnects re-verify.
        let new_jwt = reply["jwt"].as_str().expect("refreshed jwt");
        let c = state.auth.verify_office_token(new_jwt).unwrap();
        assert_eq!(c.key.as_deref(), Some("key-a"));
        assert_eq!(c.bundle_id.as_deref(), Some("b1"));
        assert_eq!(c.link_id.as_deref(), Some("l1"));
        // ...and the socket's own copy was refreshed, not left at exp 0.
        assert!(client.claims.as_ref().unwrap().exp > crate::db::now_unix());

        let parts = state.office_docs.participants_json("key-a").await;
        let p = &parts.as_array().unwrap()[0];
        assert_eq!(
            p["idOriginal"], "guest:x",
            "forged id replaced by claims.sub"
        );
        assert_eq!(p["username"], "Guest", "forged username replaced");
        assert_eq!(p["indexUser"], 7, "reconnect indexUser preserved");

        // A write-shaped message still can't land ops.
        let out = handle_packet(
            &state,
            "key-a",
            5,
            &event_packet(json!({
                "type": "saveChanges",
                "changes": "[{\"x\":1}]",
                "startSaveChanges": true,
                "endSaveChanges": true,
            })),
            &mut client,
        )
        .await;
        assert!(matches!(
            out,
            PacketOutcome::Ignore | PacketOutcome::Frames(_)
        ));
        assert_eq!(state.office_docs.op_count("key-a").await, 0);

        // A second open whose `user` field is a scalar still ends up with
        // the claims identity — never "anon".
        let jwt2 = state
            .auth
            .issue_scoped_office_token(link_claims("l1", "key-a", "docs/Report.docx", false), 3600)
            .unwrap();
        let mut client2 = ClientState::default();
        let _ = handle_packet(&state, "key-a", 6, &connect_packet(&jwt2), &mut client2).await;
        let _ = handle_packet(
            &state,
            "key-a",
            6,
            &event_packet(json!({
                "type": "auth", "docid": "key-a", "jwtSession": jwt2, "user": "forged",
            })),
            &mut client2,
        )
        .await;
        let parts = state.office_docs.participants_json("key-a").await;
        assert!(
            parts
                .as_array()
                .unwrap()
                .iter()
                .all(|p| p["idOriginal"] == "guest:x")
        );
    }

    #[tokio::test]
    async fn open_reply_bundle_urls_use_this_opens_bundle_id() {
        let dir = tempfile::tempdir().unwrap();
        mount_drive(&dir);
        let state = test_state(&dir);
        add_link(&state, "l1", "docs", CAP_ALL);
        let bundle_dir = dir.path().join("office_bundles/key-a");
        std::fs::create_dir_all(&bundle_dir).unwrap();
        std::fs::write(bundle_dir.join("Editor.bin"), b"x").unwrap();
        let jwt = state
            .auth
            .issue_scoped_office_token(link_claims("l1", "key-a", "docs/Report.docx", true), 3600)
            .unwrap();
        let mut client = ClientState::default();
        let _ = handle_packet(&state, "key-a", 3, &connect_packet(&jwt), &mut client).await;
        let out = handle_packet(
            &state,
            "key-a",
            3,
            &event_packet(json!({
                "type": "auth", "docid": "key-a", "jwtSession": jwt,
                "user": {"id":"x"}, "openCmd": {"c":"open","id":"key-a"},
            })),
            &mut client,
        )
        .await;
        let msgs = event_payloads(&out);
        let open = msgs
            .iter()
            .find(|m| m["type"] == "documentOpen")
            .expect("documentOpen frame");
        assert_eq!(
            open["data"]["data"]["Editor.bin"], "/s/office-bundle/key-a/b1/Editor.bin",
            "bundle urls carry this open's bundle_id"
        );
    }

    #[tokio::test]
    async fn revoked_downgraded_rotated_and_expired_links_close_the_socket() {
        let dir = tempfile::tempdir().unwrap();
        mount_drive(&dir);
        let state = test_state(&dir);
        let cursor = event_packet(json!({"type":"cursor"}));

        // Revocation: the next event after the link disappears must close.
        add_link(&state, "l1", "docs", CAP_ALL);
        let jwt = state
            .auth
            .issue_scoped_office_token(link_claims("l1", "key-a", "docs/Report.docx", true), 3600)
            .unwrap();
        let mut client = authed_client(&state, "key-a", &jwt, 11).await;
        {
            let conn = state.db.lock().unwrap();
            crate::db::delete_access_link(&conn, "l1").unwrap();
        }
        let out = handle_packet(&state, "key-a", 11, &cursor, &mut client).await;
        assert!(matches!(out, PacketOutcome::Close), "revoked link");

        // Downgrade: a write token loses the socket when caps drop to view.
        add_link(&state, "l2", "docs", CAP_ALL);
        let jwt = state
            .auth
            .issue_scoped_office_token(link_claims("l2", "key-a", "docs/Report.docx", true), 3600)
            .unwrap();
        let mut client = authed_client(&state, "key-a", &jwt, 12).await;
        {
            let conn = state.db.lock().unwrap();
            let mut link = crate::db::get_access_link(&conn, "l2").unwrap().unwrap();
            link.caps = CAP_VIEW;
            crate::db::update_access_link(&conn, &link).unwrap();
        }
        let out = handle_packet(&state, "key-a", 12, &cursor, &mut client).await;
        assert!(matches!(out, PacketOutcome::Close), "downgraded link");

        // Password rotation: the minted revision no longer matches.
        let mut row = crate::db::AccessLinkRow {
            id: "l3".into(),
            token_hash: blake3::hash("l3".as_bytes()).to_hex().to_string(),
            token: "l3".into(),
            subject_kind: KIND_PATH.into(),
            drive_id: "drive-a".into(),
            path: "docs".into(),
            album_id: String::new(),
            caps: CAP_ALL,
            password_hash: "oldhash".into(),
            expires_at: None,
            created_by: "u".into(),
            created_at: 0,
        };
        let jwt = {
            let conn = state.db.lock().unwrap();
            crate::db::insert_access_link(&conn, &row).unwrap();
            let mut claims = link_claims("l3", "key-a", "docs/Report.docx", true);
            claims.link_revision = Some(blake3::hash("oldhash".as_bytes()).to_hex().to_string());
            state.auth.issue_scoped_office_token(claims, 3600).unwrap()
        };
        let mut client = authed_client(&state, "key-a", &jwt, 13).await;
        {
            let conn = state.db.lock().unwrap();
            row.password_hash = "newhash".into();
            crate::db::update_access_link(&conn, &row).unwrap();
        }
        let out = handle_packet(&state, "key-a", 13, &cursor, &mut client).await;
        assert!(matches!(out, PacketOutcome::Close), "rotated password");

        // Expiry: a link past its expires_at closes an open socket.
        {
            let conn = state.db.lock().unwrap();
            crate::db::insert_access_link(
                &conn,
                &crate::db::AccessLinkRow {
                    id: "l4".into(),
                    token_hash: blake3::hash("l4".as_bytes()).to_hex().to_string(),
                    token: "l4".into(),
                    subject_kind: KIND_PATH.into(),
                    drive_id: "drive-a".into(),
                    path: "docs".into(),
                    album_id: String::new(),
                    caps: CAP_ALL,
                    password_hash: String::new(),
                    expires_at: Some(crate::db::now_unix() + 60),
                    created_by: "u".into(),
                    created_at: 0,
                },
            )
            .unwrap();
        }
        let claims = link_claims("l4", "key-a", "docs/Report.docx", true);
        let jwt = state.auth.issue_scoped_office_token(claims, 3600).unwrap();
        let mut client = authed_client(&state, "key-a", &jwt, 14).await;
        {
            let conn = state.db.lock().unwrap();
            let mut link = crate::db::get_access_link(&conn, "l4").unwrap().unwrap();
            link.expires_at = Some(crate::db::now_unix() - 1);
            crate::db::update_access_link(&conn, &link).unwrap();
        }
        let out = handle_packet(&state, "key-a", 14, &cursor, &mut client).await;
        assert!(matches!(out, PacketOutcome::Close), "expired link");
    }

    #[tokio::test]
    async fn api_url_and_dispatch_cache_headers_follow_pack_version() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(&dir);
        let pack = state.data_dir.join("eurooffice");
        let api_path = pack.join("web-apps/apps/api/documents/api.js");
        std::fs::create_dir_all(api_path.parent().unwrap()).unwrap();
        std::fs::write(
            &api_path,
            "function extendAppPath(){ const ver = '/9.3.4-2b83ecd58bf52e42f0bf86c14e8b684d'; }\n",
        )
        .unwrap();

        assert_eq!(
            parse_api_version(
                "function f(){ const\tver='/9.3.4-2b83ecd58bf52e42f0bf86c14e8b684d' ; }"
            )
            .as_deref(),
            Some("9.3.4-2b83ecd58bf52e42f0bf86c14e8b684d")
        );
        assert_eq!(
            api_url(&pack).as_deref(),
            Some(
                "/eurooffice/9.3.4-2b83ecd58bf52e42f0bf86c14e8b684d/web-apps/apps/api/documents/api.js"
            )
        );

        let unversioned_req = axum::http::Request::builder()
            .method(axum::http::Method::GET)
            .uri("/eurooffice/web-apps/apps/api/documents/api.js")
            .body(axum::body::Body::empty())
            .unwrap();
        let unversioned_res = dispatch(
            State(state.clone()),
            Path("web-apps/apps/api/documents/api.js".to_string()),
            unversioned_req,
        )
        .await;
        assert_eq!(unversioned_res.status(), StatusCode::OK);
        assert_eq!(
            unversioned_res
                .headers()
                .get(axum::http::header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-cache")
        );

        let versioned_req = axum::http::Request::builder()
            .method(axum::http::Method::GET)
            .uri("/eurooffice/9.3.4-2b83ecd58bf52e42f0bf86c14e8b684d/web-apps/apps/api/documents/api.js")
            .body(axum::body::Body::empty())
            .unwrap();
        let versioned_res = dispatch(
            State(state.clone()),
            Path(
                "9.3.4-2b83ecd58bf52e42f0bf86c14e8b684d/web-apps/apps/api/documents/api.js"
                    .to_string(),
            ),
            versioned_req,
        )
        .await;
        assert_eq!(versioned_res.status(), StatusCode::OK);
        assert_eq!(
            versioned_res
                .headers()
                .get(axum::http::header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("public, max-age=31536000, immutable")
        );

        let stale_req = axum::http::Request::builder()
            .method(axum::http::Method::GET)
            .uri("/eurooffice/9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/web-apps/apps/api/documents/api.js")
            .body(axum::body::Body::empty())
            .unwrap();
        let stale_res = dispatch(
            State(state.clone()),
            Path(
                "9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/web-apps/apps/api/documents/api.js"
                    .to_string(),
            ),
            stale_req,
        )
        .await;
        assert_eq!(stale_res.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            stale_res
                .headers()
                .get(axum::http::header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );

        // When the installed pack's version cannot be read (e.g., mid-rebuild),
        // versioned static requests must fail closed instead of caching other
        // files as immutable under an unverified version.
        let fonts_dir = pack.join("sdkjs/common");
        std::fs::create_dir_all(&fonts_dir).unwrap();
        std::fs::write(fonts_dir.join("AllFonts.js"), "/* fonts */").unwrap();
        std::fs::remove_file(&api_path).unwrap();
        let missing_ver_req = axum::http::Request::builder()
            .method(axum::http::Method::GET)
            .uri("/eurooffice/9.3.4-2b83ecd58bf52e42f0bf86c14e8b684d/sdkjs/common/AllFonts.js")
            .body(axum::body::Body::empty())
            .unwrap();
        let missing_ver_res = dispatch(
            State(state),
            Path("9.3.4-2b83ecd58bf52e42f0bf86c14e8b684d/sdkjs/common/AllFonts.js".to_string()),
            missing_ver_req,
        )
        .await;
        assert_eq!(missing_ver_res.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            missing_ver_res
                .headers()
                .get(axum::http::header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
    }

    #[tokio::test]
    async fn imgurls_command_stores_clipboard_image_in_bundle_media() {
        let dir = tempfile::tempdir().unwrap();
        mount_drive(&dir);
        let state = test_state(&dir);
        add_link(&state, "l1", "docs", CAP_ALL);
        let jwt = state
            .auth
            .issue_scoped_office_token(link_claims("l1", "key-a", "docs/Report.docx", true), 3600)
            .unwrap();
        let mut client = authed_client(&state, "key-a", &jwt, 21).await;
        let png = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4];
        let data_url = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png)
        );
        let out = handle_packet(
            &state,
            "key-a",
            21,
            &event_packet(json!({
                "type": "openDocument",
                "message": {
                    "id": "key-a",
                    "c": "imgurls",
                    "userid": "guest:x",
                    "saveindex": 2,
                    "data": [data_url],
                },
            })),
            &mut client,
        )
        .await;
        let msgs = event_payloads(&out);
        let frame = msgs
            .iter()
            .find(|m| m["type"] == "documentOpen")
            .expect("imgurls reply");
        assert_eq!(frame["data"]["type"], "imgurls");
        assert_eq!(frame["data"]["status"], "ok");
        assert_eq!(frame["data"]["data"]["error"], 0);
        let entry = &frame["data"]["data"]["urls"][0];
        let path = entry["path"].as_str().unwrap();
        assert!(path.starts_with("media/image") && path.ends_with(".png"));
        assert_eq!(
            entry["url"].as_str().unwrap(),
            format!("/s/office-bundle/key-a/b1/{path}")
        );
        let saved = std::fs::read(dir.path().join("office_bundles/key-a").join(path)).unwrap();
        assert_eq!(saved, png);

        // A bad entry yields an error entry + server code instead of leaving
        // the editor waiting on its "Loading image..." action forever.
        let out = handle_packet(
            &state,
            "key-a",
            21,
            &event_packet(json!({
                "type": "openDocument",
                "message": {
                    "id": "key-a",
                    "c": "imgurls",
                    "data": ["ftp://example.com/not-fetched.png"],
                },
            })),
            &mut client,
        )
        .await;
        let msgs = event_payloads(&out);
        let frame = msgs
            .iter()
            .find(|m| m["type"] == "documentOpen")
            .expect("imgurls error reply");
        assert_eq!(frame["data"]["status"], "ok");
        assert_eq!(frame["data"]["data"]["error"], -102);
        assert_eq!(frame["data"]["data"]["urls"][0]["url"], "error");
    }

    #[tokio::test]
    async fn imgurls_command_does_not_store_for_read_only_socket() {
        let dir = tempfile::tempdir().unwrap();
        mount_drive(&dir);
        let state = test_state(&dir);
        add_link(&state, "l1", "docs", CAP_VIEW);
        state
            .office_docs
            .register_key("key-a", "drive-a", "docs/Report.docx")
            .await
            .unwrap();
        let jwt = state
            .auth
            .issue_scoped_office_token(link_claims("l1", "key-a", "docs/Report.docx", false), 3600)
            .unwrap();
        let mut client = authed_client(&state, "key-a", &jwt, 22).await;
        let png = b"\x89PNG\r\n\x1a\nrest";
        let data_url = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png)
        );
        let out = handle_packet(
            &state,
            "key-a",
            22,
            &event_packet(json!({
                "type": "openDocument",
                "message": {"c": "imgurls", "data": [data_url]},
            })),
            &mut client,
        )
        .await;
        let msgs = event_payloads(&out);
        let frame = msgs
            .iter()
            .find(|m| m["type"] == "documentOpen")
            .expect("imgurls denial reply");
        assert_eq!(frame["data"]["status"], "err");
        assert!(!dir.path().join("office_bundles/key-a/media").exists());
    }

    #[tokio::test]
    async fn image_upload_endpoint_stores_and_returns_scoped_url() {
        let dir = tempfile::tempdir().unwrap();
        mount_drive(&dir);
        let state = test_state(&dir);
        add_link(&state, "l1", "docs", CAP_ALL);
        let jwt = state
            .auth
            .issue_scoped_office_token(link_claims("l1", "key-a", "docs/Report.docx", true), 3600)
            .unwrap();
        let png = b"\x89PNG\r\n\x1a\nuploaded";
        let req = axum::http::Request::builder()
            .method(axum::http::Method::POST)
            .uri("/eurooffice/9.3.4-aaaaaaaa/upload/key-a")
            .header("authorization", format!("Bearer {jwt}"))
            .header("content-type", "image/png")
            .body(axum::body::Body::from(png.as_slice()))
            .unwrap();
        let res = dispatch(
            State(state.clone()),
            Path("9.3.4-aaaaaaaa/upload/key-a".to_string()),
            req,
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        let body = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let map: Value = serde_json::from_slice(&body).unwrap();
        let (path, url) = map
            .as_object()
            .unwrap()
            .iter()
            .next()
            .expect("one media entry");
        assert!(path.starts_with("media/image") && path.ends_with(".png"));
        assert_eq!(
            url.as_str().unwrap(),
            format!("/s/office-bundle/key-a/b1/{path}")
        );
        let saved = std::fs::read(dir.path().join("office_bundles/key-a").join(path)).unwrap();
        assert_eq!(saved, png);

        // Unsupported media type and a read-only token both refuse cleanly.
        let bad_type = axum::http::Request::builder()
            .method(axum::http::Method::POST)
            .uri("/eurooffice/upload/key-a")
            .header("authorization", format!("Bearer {jwt}"))
            .header("content-type", "text/html")
            .body(axum::body::Body::from("<html>"))
            .unwrap();
        let res = dispatch(
            State(state.clone()),
            Path("upload/key-a".to_string()),
            bad_type,
        )
        .await;
        assert_eq!(res.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

        add_link(&state, "l2", "docs", CAP_VIEW);
        let ro = state
            .auth
            .issue_scoped_office_token(link_claims("l2", "key-a", "docs/Report.docx", false), 3600)
            .unwrap();
        let req = axum::http::Request::builder()
            .method(axum::http::Method::POST)
            .uri("/eurooffice/upload/key-a")
            .header("authorization", format!("Bearer {ro}"))
            .header("content-type", "image/png")
            .body(axum::body::Body::from(png.as_slice()))
            .unwrap();
        let res = dispatch(State(state), Path("upload/key-a".to_string()), req).await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }
}

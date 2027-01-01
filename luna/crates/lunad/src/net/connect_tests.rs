use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};

use super::auth::{device_token_fingerprint, is_auth_token_format};
use super::*;

const DEVICE_TOKEN: &str = "7K4M2Q9XR8N36T5W1PZH";
const TOKEN_ZERO: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

fn token(fill: u8) -> String {
    URL_SAFE_NO_PAD.encode([fill; 32])
}

#[derive(Debug, Clone)]
struct RecordedRequest {
    path: String,
    authorization: Option<String>,
    body: String,
}

struct MockReply {
    status: u16,
    body: String,
}

impl MockReply {
    fn json(status: u16, body: Value) -> Self {
        Self {
            status,
            body: body.to_string(),
        }
    }
}

struct MockConnect {
    url: String,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
}

impl MockConnect {
    fn new(replies: Vec<MockReply>) -> Self {
        Self::with_before_reply(replies, None)
    }

    /// `before_reply` runs on the mock thread for each request, after the
    /// request is recorded and before the reply is written, so a test can
    /// change files while the client is blocked waiting for the response.
    fn with_before_reply(
        replies: Vec<MockReply>,
        before_reply: Option<Box<dyn Fn() + Send>>,
    ) -> Self {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let seen = requests.clone();
        std::thread::spawn(move || {
            let mut replies: VecDeque<_> = replies.into();
            while let Some(reply) = replies.pop_front() {
                let Ok((mut stream, _)) = listener.accept() else {
                    return;
                };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                if reader.read_line(&mut request_line).is_err() {
                    return;
                }
                let mut parts = request_line.split_whitespace();
                parts.next();
                let path = parts.next().unwrap_or("").to_string();
                let mut authorization = None;
                let mut content_length = 0usize;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                    if line == "\r\n" || line == "\n" {
                        break;
                    }
                    let Some((name, value)) = line.split_once(':') else {
                        continue;
                    };
                    let value = value.trim();
                    if name.eq_ignore_ascii_case("authorization") {
                        authorization = Some(value.to_string());
                    }
                    if name.eq_ignore_ascii_case("content-length") {
                        content_length = value.parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0u8; content_length];
                let _ = reader.read_exact(&mut body);
                seen.lock().unwrap().push(RecordedRequest {
                    path,
                    authorization,
                    body: String::from_utf8_lossy(&body).to_string(),
                });
                if let Some(before_reply) = &before_reply {
                    before_reply();
                }
                let response = format!(
                    "HTTP/1.1 {} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    reply.status,
                    reply.body.len(),
                    reply.body
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });
        Self {
            url: format!("http://{addr}"),
            requests,
        }
    }

    fn calls(&self) -> Vec<RecordedRequest> {
        self.requests.lock().unwrap().clone()
    }
}

fn service(dir: &Path, url: String) -> ConnectService {
    ConnectService::new(dir, Some(url))
}

fn write_pairing(dir: &Path) {
    std::fs::write(dir.join(DEVICE_TOKEN_FILE), format!("{DEVICE_TOKEN}\n")).unwrap();
}

/// A Luna provisioned to use Luna Connect. Only it may claim a pairing window.
fn write_managed(dir: &Path) {
    std::fs::write(dir.join(CONNECT_MANAGED_FILE), b"managed\n").unwrap();
}

fn write_bound(dir: &Path, connect: &ConnectService, credential: &str) {
    write_pairing(dir);
    write_managed(dir);
    std::fs::write(dir.join(CONNECT_CREDENTIAL_FILE), format!("{credential}\n")).unwrap();
    connect
        .save(&json!({
            "state": "bound",
            "bound": true,
            "paired": true,
            "account_id": "acct-old",
            "hostname": "photos.luna.servers.libreloom.org",
            "tunnel_token": "mock-token",
            "tunnel_active": true,
            "device_token_fingerprint": device_token_fingerprint(DEVICE_TOKEN),
        }))
        .unwrap();
}

#[test]
fn device_token_is_one_normalized_20_character_value() {
    assert_eq!(
        normalize_device_token("7k4m-2q9x-r8n3-6t5w-1pzh"),
        DEVICE_TOKEN
    );
    assert_eq!(
        normalize_device_token(" 7K4M 2Q9X R8N3 6T5W lPZH "),
        DEVICE_TOKEN
    );
    assert_eq!(normalize_device_token("OIL"), "011");
    assert!(is_device_token_format(DEVICE_TOKEN));
    assert!(!is_device_token_format(&DEVICE_TOKEN[..19]));
    assert!(!is_device_token_format("7K4M2Q9XR8N36T5W1PZU"));
}

#[test]
fn device_token_matching_ignores_case_and_grouping_and_needs_a_saved_token() {
    let dir = tempfile::tempdir().unwrap();
    let connect = service(dir.path(), "http://127.0.0.1:1".into());
    assert!(!connect.device_token_matches(DEVICE_TOKEN));
    connect.set_device_token(DEVICE_TOKEN).unwrap();
    assert!(connect.device_token_matches("7k4m-2q9x-r8n3-6t5w-1pzh"));
    assert!(connect.device_token_matches(DEVICE_TOKEN));
    assert!(!connect.device_token_matches("7K4M-2Q9X-R8N3-6T5W-1PZJ"));
    assert!(!connect.device_token_matches(""));
    assert!(!connect.device_token_matches("7K4M"));
}

#[test]
fn rolling_credential_is_32_random_bytes_in_unpadded_base64url() {
    let value = token(7);
    assert_eq!(value.len(), 43);
    assert!(is_auth_token_format(&value));
    assert!(is_auth_token_format(TOKEN_ZERO));
    assert!(!is_auth_token_format("ABCD-EFGH-JKMN-PQRS-TVWX"));
    assert!(!is_auth_token_format(&format!("{value}=")));
    assert!(!is_auth_token_format(&value[..42]));
}

#[test]
fn the_device_token_file_is_one_private_file() {
    let dir = tempfile::tempdir().unwrap();
    let connect = service(dir.path(), "http://127.0.0.1:1".into());
    connect
        .set_device_token("7k4m-2q9x-r8n3-6t5w-1pzh")
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(dir.path().join(DEVICE_TOKEN_FILE)).unwrap(),
        format!("{DEVICE_TOKEN}\n")
    );
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert!(connect.status().device_token_set);
    assert!(connect.set_device_token("short").is_err());
    assert_eq!(connect.device_token().unwrap(), DEVICE_TOKEN);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(dir.path().join(DEVICE_TOKEN_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
}

#[test]
fn concurrent_magazine_reads_serialize_to_one_factory_token() {
    let dir = tempfile::tempdir().unwrap();
    let assets = dir.path().join("assets");
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(
        assets.join("TOKENS"),
        format!("not-a-code\n{DEVICE_TOKEN}\n"),
    )
    .unwrap();
    let connect = Arc::new(service(dir.path(), "http://127.0.0.1:1".into()));
    let options = crate::system::factory_mag::MagFetchOptions {
        assets_root: Some(assets),
        max_attempts: 2,
        retry_delay: Duration::from_millis(500),
    };
    let mut workers = Vec::new();
    for _ in 0..2 {
        let connect = connect.clone();
        let options = options.clone();
        workers.push(std::thread::spawn(move || {
            connect.ensure_device_token_from_mag_with_options(options)
        }));
    }
    let outcomes: Vec<_> = workers
        .into_iter()
        .map(|worker| worker.join().unwrap())
        .collect();
    assert_eq!(
        outcomes
            .iter()
            .filter(|outcome| **outcome == crate::system::factory_mag::MagFetchOutcome::AlreadyValid)
            .count(),
        1
    );
    assert_eq!(
        outcomes
            .iter()
            .filter(|outcome| matches!(
                outcome,
                crate::system::factory_mag::MagFetchOutcome::Fetched { .. }
            ))
            .count(),
        1
    );
    assert_eq!(connect.device_token().unwrap(), DEVICE_TOKEN);
}

#[test]
fn legacy_pairing_files_and_state_keys_are_ignored() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("device-uid"), "7K4M-2Q9X-R8N3-6T5W-1PZH\n").unwrap();
    std::fs::write(dir.path().join("pairing-code"), "A3F91C\n").unwrap();
    std::fs::write(dir.path().join("setup-token"), "ABCD-EFGH-JKMN-PQRS-TVWX\n").unwrap();
    std::fs::write(
        dir.path().join("connect.json"),
        json!({
            "bound": true,
            "device_token": "ABCD-EFGH-JKMN-PQRS-TVWX",
            "first_user_secret": "one-time-secret",
        })
        .to_string(),
    )
    .unwrap();
    let connect = service(dir.path(), "http://127.0.0.1:1".into());
    assert!(!connect.has_device_token());
    assert!(!connect.is_connect_active());
    assert!(
        connect.poll_needed(),
        "a broken binding is settled locally once"
    );
    assert!(!connect.poll_status());
    let state = connect.load();
    assert!(state.get("device_token").is_none());
    assert!(state.get("first_user_secret").is_none());
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
}

#[test]
fn a_legacy_permanent_token_in_the_credential_file_is_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let connect = service(dir.path(), "http://127.0.0.1:1".into());
    write_pairing(dir.path());
    std::fs::write(
        dir.path().join(CONNECT_CREDENTIAL_FILE),
        "ABCD-EFGH-JKMN-PQRS-TVWX\n",
    )
    .unwrap();
    connect
        .save(&json!({ "state": "bound", "bound": true, "paired": true }))
        .unwrap();
    assert!(!connect.is_connect_active());
    assert!(connect.token().is_err());
    assert_eq!(
        connect.status().connect_error.as_deref(),
        Some(CREDENTIAL_MALFORMED_MSG)
    );
}

#[test]
fn unbound_device_polls_claim_until_it_receives_a_credential() {
    let dir = tempfile::tempdir().unwrap();
    let first = token(1);
    let mock = MockConnect::new(vec![
        MockReply::json(404, json!({ "error": "no pairing" })),
        MockReply::json(
            200,
            json!({
                "auth_token": first,
                "device_id": "connect-device-1",
                "account_id": "acct-1",
                "refresh_after_seconds": 300,
            }),
        ),
        MockReply::json(
            200,
            json!({ "hostname": "photos.luna.servers.libreloom.org" }),
        ),
    ]);
    let connect = service(dir.path(), mock.url.clone());
    write_pairing(dir.path());
    write_managed(dir.path());

    assert!(!connect.poll_status());
    assert!(!connect.is_connect_active());
    let waiting = connect.status();
    assert_eq!(waiting.state, ConnectState::Unbound);
    assert!(waiting.managed);
    assert!(waiting.connect_error.is_none());
    assert!(waiting.connect_unreachable.is_none());
    assert_eq!(connect.poll_interval_secs(false), AGGRESSIVE_POLL_SECS);

    assert!(connect.poll_status());
    assert!(connect.is_connect_active());
    assert_eq!(connect.status().state, ConnectState::Bound);
    assert_eq!(connect.token().unwrap(), first);
    assert_eq!(connect.device_token().unwrap(), DEVICE_TOKEN);
    assert_eq!(
        connect.load()["device_token_fingerprint"],
        json!(device_token_fingerprint(DEVICE_TOKEN)),
        "the claim records which device token owns the credential"
    );
    assert_eq!(connect.bound_account_id().as_deref(), Some("acct-1"));
    assert!(
        dir.path().join(CONNECT_MANAGED_FILE).exists(),
        "a claimed Luna stays managed"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(dir.path().join(CONNECT_CREDENTIAL_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
    let calls = mock.calls();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[0].path, "/api/v1/devices/pair/claim");
    assert_eq!(calls[1].path, "/api/v1/devices/pair/claim");
    assert!(calls[0].authorization.is_none());
    assert!(calls[1].authorization.is_none());
    // The claim pulls status with the new credential in the same cycle.
    assert_eq!(calls[2].path, "/api/v1/status");
    assert_eq!(
        calls[2].authorization.as_deref(),
        Some(format!("Bearer {first}").as_str())
    );
    let body: Value = serde_json::from_str(&calls[1].body).unwrap();
    assert_eq!(body["device_token"], "7K4M-2Q9X-R8N3-6T5W-1PZH");
    assert_eq!(body.as_object().unwrap().len(), 1);
}

#[test]
fn an_unbound_luna_without_a_device_token_never_polls_connect() {
    let dir = tempfile::tempdir().unwrap();
    let mock = MockConnect::new(vec![MockReply::json(404, json!({}))]);
    let connect = service(dir.path(), mock.url.clone());
    assert!(!connect.poll_needed());
    assert!(!connect.poll_status());
    assert!(mock.calls().is_empty());
    assert!(!connect.status().device_token_set);
    assert!(!connect.status().managed);
    assert!(
        !dir.path().join(CONNECT_MANAGED_FILE).exists(),
        "with no token and no history nothing marks this Luna for Connect"
    );
    assert_eq!(connect.poll_interval_secs(false), STEADY_POLL_SECS);
}

#[test]
fn a_successful_claim_writes_the_managed_marker() {
    let dir = tempfile::tempdir().unwrap();
    let issued = token(12);
    let data_dir = dir.path().to_path_buf();
    let removed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mark = removed.clone();
    let mock = MockConnect::with_before_reply(
        vec![
            MockReply::json(
                200,
                json!({ "auth_token": issued, "device_id": "device-m" }),
            ),
            MockReply::json(
                200,
                json!({ "hostname": "photos.luna.servers.libreloom.org" }),
            ),
        ],
        Some(Box::new(move || {
            // Disappear the marker while the claim is in flight: the success
            // path has to write it back next to the issued credential. The
            // claim's status request must not remove it a second time.
            if !mark.swap(true, std::sync::atomic::Ordering::SeqCst) {
                let _ = std::fs::remove_file(data_dir.join(CONNECT_MANAGED_FILE));
            }
        })),
    );
    let connect = service(dir.path(), mock.url.clone());
    write_pairing(dir.path());
    write_managed(dir.path());

    assert!(connect.poll_status());
    assert!(connect.is_connect_active());
    assert_eq!(
        std::fs::read_to_string(dir.path().join(CONNECT_CREDENTIAL_FILE))
            .unwrap()
            .trim(),
        issued
    );
    assert!(dir.path().join(CONNECT_MANAGED_FILE).exists());
    assert!(connect.status().managed);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(dir.path().join(CONNECT_MANAGED_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
}

#[test]
fn a_fresh_luna_with_a_provisioned_device_token_pairs_on_its_first_claim() {
    let dir = tempfile::tempdir().unwrap();
    let issued = token(13);
    let mock = MockConnect::new(vec![
        MockReply::json(404, json!({ "error": "no pairing" })),
        MockReply::json(
            200,
            json!({ "auth_token": issued, "device_id": "device-first" }),
        ),
        MockReply::json(
            200,
            json!({ "hostname": "first.luna.servers.libreloom.org" }),
        ),
    ]);
    let connect = service(dir.path(), mock.url.clone());
    // Nothing on disk yet: no token, no credential, no marker.
    assert!(!connect.is_connect_managed());
    assert!(!dir.path().join(CONNECT_MANAGED_FILE).exists());

    // The setup path saves the token. That provisions this Luna for Connect,
    // so it may claim the window Connect's onboarding opens.
    connect.set_device_token(DEVICE_TOKEN).unwrap();
    assert!(connect.is_connect_managed(), "a saved token is consent");
    assert!(dir.path().join(CONNECT_MANAGED_FILE).exists());
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert!(connect.poll_needed());
    assert_eq!(connect.poll_interval_secs(false), AGGRESSIVE_POLL_SECS);

    assert!(
        !connect.poll_status(),
        "the onboarding window is not open yet"
    );
    assert_eq!(connect.status().state, ConnectState::Unbound);

    assert!(connect.poll_status());
    assert!(connect.is_connect_active());
    assert_eq!(connect.status().state, ConnectState::Bound);
    assert_eq!(connect.token().unwrap(), issued);
    assert!(dir.path().join(CONNECT_MANAGED_FILE).exists());
    assert_eq!(connect.device_token().unwrap(), DEVICE_TOKEN);

    let calls = mock.calls();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[0].path, "/api/v1/devices/pair/claim");
    assert_eq!(calls[1].path, "/api/v1/devices/pair/claim");
    assert!(calls[0].authorization.is_none());
    assert!(calls[1].authorization.is_none());
    assert_eq!(calls[2].path, "/api/v1/status");
    assert_eq!(
        calls[2].authorization.as_deref(),
        Some(format!("Bearer {issued}").as_str())
    );
}

#[test]
fn a_saved_device_token_backfills_the_managed_marker_at_startup() {
    // A token provisioned straight onto disk (factory image, magazine writer
    // from an older build) still counts as consent at startup.
    let dir = tempfile::tempdir().unwrap();
    write_pairing(dir.path());
    assert!(!dir.path().join(CONNECT_MANAGED_FILE).exists());

    let connect = service(dir.path(), "http://127.0.0.1:1".into());
    assert!(connect.is_connect_managed());
    assert!(connect.status().managed);
    assert!(connect.poll_needed());
    assert_eq!(connect.poll_interval_secs(false), AGGRESSIVE_POLL_SECS);
}

#[test]
fn a_managed_revoked_luna_keeps_polling_a_reopened_pairing() {
    let dir = tempfile::tempdir().unwrap();
    let mock = MockConnect::new(vec![MockReply::json(404, json!({ "error": "no pairing" }))]);
    let connect = service(dir.path(), mock.url.clone());
    write_pairing(dir.path());
    write_managed(dir.path());
    connect
        .save(&json!({ "state": "revoked", "bound": false, "paired": false }))
        .unwrap();

    assert!(connect.poll_needed());
    assert_eq!(
        connect.poll_interval_secs(false),
        AGGRESSIVE_POLL_SECS,
        "a revoked Luna must claim a Recover window inside its 10 minutes"
    );
    assert!(!connect.poll_status());
    assert_eq!(connect.status().state, ConnectState::Revoked);
    assert_eq!(mock.calls().len(), 1);
    assert_eq!(mock.calls()[0].path, "/api/v1/devices/pair/claim");
}

#[test]
fn a_revoked_luna_claims_a_reopened_pairing_window() {
    let dir = tempfile::tempdir().unwrap();
    let issued = token(11);
    let mock = MockConnect::new(vec![
        MockReply::json(404, json!({ "error": "no pairing" })),
        MockReply::json(
            200,
            json!({ "auth_token": issued, "device_id": "device-revoked" }),
        ),
        MockReply::json(
            200,
            json!({ "hostname": "photos.luna.servers.libreloom.org" }),
        ),
    ]);
    let connect = service(dir.path(), mock.url.clone());
    write_pairing(dir.path());
    write_managed(dir.path());
    connect
        .save(&json!({ "state": "revoked", "bound": false, "paired": false }))
        .unwrap();

    assert!(!connect.poll_status(), "no window is open yet");
    assert_eq!(connect.status().state, ConnectState::Revoked);
    assert_eq!(connect.poll_interval_secs(false), AGGRESSIVE_POLL_SECS);

    // Connect's Recover opened a window: the claim makes this Luna bound.
    assert!(connect.poll_status());
    assert!(connect.is_connect_active());
    assert_eq!(connect.status().state, ConnectState::Bound);
    assert_eq!(connect.token().unwrap(), issued);
    assert_eq!(
        std::fs::read_to_string(dir.path().join(CONNECT_CREDENTIAL_FILE))
            .unwrap()
            .trim(),
        issued
    );
    assert!(
        dir.path().join(CONNECT_MANAGED_FILE).exists(),
        "a claimed Luna keeps the managed marker"
    );
}

#[test]
fn a_remote_unbind_status_reply_leaves_a_managed_luna_polling_for_pairing() {
    let dir = tempfile::tempdir().unwrap();
    let next = token(14);
    let mock = MockConnect::new(vec![
        MockReply::json(200, json!({ "auth_token": next })),
        // A real 403 from Connect on the ordinary device status route, not a
        // local unbind.
        MockReply::json(403, json!({ "code": "device_unbound" })),
        MockReply::json(404, json!({ "error": "no pairing" })),
    ]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);
    // Settle the refresh so the next poll goes straight to the status route.
    connect.refresh_credential(true).unwrap();

    assert!(!connect.poll_status());
    let status = connect.status();
    assert_eq!(status.state, ConnectState::Unbound);
    assert!(!status.connect_active);
    assert!(status.managed);
    assert!(status.device_token_set);
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert!(
        dir.path().join(CONNECT_MANAGED_FILE).exists(),
        "a remote unbind keeps the managed marker"
    );
    assert!(connect.poll_needed());
    assert_eq!(
        connect.poll_interval_secs(false),
        AGGRESSIVE_POLL_SECS,
        "an unbound managed Luna keeps claiming at the fast interval"
    );

    assert!(!connect.poll_status(), "no pairing window was reopened");
    assert_eq!(
        mock.calls()
            .iter()
            .map(|call| call.path.as_str())
            .collect::<Vec<_>>(),
        vec![
            "/api/v1/token/refresh",
            "/api/v1/status",
            "/api/v1/devices/pair/claim"
        ]
    );
}

#[test]
fn a_claim_keeps_the_issued_credential_and_marker_when_the_state_save_fails() {
    let dir = tempfile::tempdir().unwrap();
    let issued = token(9);
    let rotated = token(19);
    let data_dir = dir.path().to_path_buf();
    let mock = MockConnect::with_before_reply(
        vec![
            MockReply::json(
                200,
                json!({ "auth_token": issued, "device_id": "device-1" }),
            ),
            MockReply::json(200, json!({ "auth_token": rotated })),
            MockReply::json(
                200,
                json!({ "hostname": "photos.luna.servers.libreloom.org" }),
            ),
        ],
        Some(Box::new(move || {
            let _ = std::fs::remove_file(data_dir.join(CONNECT_MANAGED_FILE));
        })),
    );
    let connect = service(dir.path(), mock.url.clone());
    write_pairing(dir.path());
    write_managed(dir.path());
    // A directory at the state path makes the atomic rename fail after the
    // credential has already been durably written.
    std::fs::create_dir(dir.path().join("connect.json")).unwrap();

    assert!(!connect.poll_status());
    assert_eq!(
        std::fs::read_to_string(dir.path().join(CONNECT_CREDENTIAL_FILE))
            .unwrap()
            .trim(),
        issued
    );
    assert!(
        dir.path().join(CONNECT_MANAGED_FILE).exists(),
        "the claim records that this Luna is managed before the state save"
    );
    assert_eq!(mock.calls().len(), 1);
    assert_eq!(mock.calls()[0].path, "/api/v1/devices/pair/claim");

    // No fingerprint was saved, because the whole state write failed. A
    // credential without one is reconciled instead of discarded: the next poll
    // rotates it, marks this Luna bound, and records the fingerprint then.
    std::fs::remove_dir(dir.path().join("connect.json")).unwrap();
    assert!(connect.poll_status(), "the kept credential is reconciled");
    assert_eq!(connect.status().state, ConnectState::Bound);
    assert_eq!(connect.token().unwrap(), rotated);
    assert_eq!(
        connect.load()["device_token_fingerprint"],
        json!(device_token_fingerprint(DEVICE_TOKEN))
    );
    assert_eq!(
        mock.calls()
            .iter()
            .map(|call| call.path.as_str())
            .collect::<Vec<_>>(),
        vec![
            "/api/v1/devices/pair/claim",
            "/api/v1/token/refresh",
            "/api/v1/status",
        ]
    );
}

#[test]
fn stale_unbound_and_revoked_labels_reconcile_a_surviving_credential() {
    for stale in ["unbound", "revoked"] {
        let dir = tempfile::tempdir().unwrap();
        let next = token(10);
        let mock = MockConnect::new(vec![
            MockReply::json(200, json!({ "auth_token": next })),
            MockReply::json(
                200,
                json!({ "hostname": "recovered.luna.servers.libreloom.org" }),
            ),
        ]);
        let connect = service(dir.path(), mock.url.clone());
        write_bound(dir.path(), &connect, TOKEN_ZERO);
        connect
            .save(&json!({ "state": stale, "bound": false, "paired": false }))
            .unwrap();

        assert!(connect.poll_status(), "stale {stale} state must recover");
        assert_eq!(connect.status().state, ConnectState::Bound);
        assert_eq!(connect.token().unwrap(), next);
        assert_eq!(
            mock.calls()
                .iter()
                .map(|call| call.path.as_str())
                .collect::<Vec<_>>(),
            vec!["/api/v1/token/refresh", "/api/v1/status"]
        );
    }
}

#[test]
fn an_existing_credential_or_bound_state_backfills_the_managed_marker() {
    // A Luna linked before the marker existed still has its rolling credential.
    let dir = tempfile::tempdir().unwrap();
    write_pairing(dir.path());
    std::fs::write(
        dir.path().join(CONNECT_CREDENTIAL_FILE),
        format!("{TOKEN_ZERO}\n"),
    )
    .unwrap();
    let connect = service(dir.path(), "http://127.0.0.1:1".into());
    assert!(connect.is_connect_managed());
    assert!(connect.status().managed);
    assert!(connect.is_connect_active());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(dir.path().join(CONNECT_MANAGED_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }

    // A saved bound state alone is enough for a Luna whose credential file was
    // already lost before the upgrade.
    let dir = tempfile::tempdir().unwrap();
    {
        let connect = service(dir.path(), "http://127.0.0.1:1".into());
        write_pairing(dir.path());
        connect
            .save(&json!({ "state": "bound", "bound": true, "paired": true }))
            .unwrap();
    }
    assert!(!dir.path().join(CONNECT_MANAGED_FILE).exists());
    let connect = service(dir.path(), "http://127.0.0.1:1".into());
    assert!(connect.is_connect_managed());
    assert!(connect.status().managed);
}

#[test]
fn stale_state_reconciliation_never_falls_back_to_pairing_claims() {
    for (reply, expected) in [
        (
            MockReply::json(403, json!({ "code": "device_unbound" })),
            ConnectState::Unbound,
        ),
        (
            MockReply::json(403, json!({ "code": "device_revoked" })),
            ConnectState::Revoked,
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let mock = MockConnect::new(vec![reply]);
        let connect = service(dir.path(), mock.url.clone());
        write_bound(dir.path(), &connect, TOKEN_ZERO);
        connect
            .save(&json!({ "state": "unbound", "bound": false, "paired": false }))
            .unwrap();

        assert!(!connect.poll_status());
        assert_eq!(connect.status().state, expected);
        assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
        assert_eq!(mock.calls().len(), 1);
        assert_eq!(mock.calls()[0].path, "/api/v1/token/refresh");
    }
}

#[test]
fn an_offline_stale_state_recovery_keeps_the_credential_for_the_next_attempt() {
    let dir = tempfile::tempdir().unwrap();
    let mock = MockConnect::new(vec![MockReply::json(500, json!({ "error": "offline" }))]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);
    connect
        .save(&json!({ "state": "unbound", "bound": false, "paired": false }))
        .unwrap();

    assert!(!connect.poll_status());
    assert!(dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    // The valid credential wins over the stale saved state; the failed poll
    // only records that Connect is unreachable, so the next attempt can use it.
    assert_eq!(connect.status().state, ConnectState::Bound);
    assert!(connect.status().connect_unreachable.is_some());
    assert_eq!(mock.calls().len(), 1);
    assert_eq!(mock.calls()[0].path, "/api/v1/token/refresh");
}

#[test]
fn a_revocation_state_save_failure_leaves_no_usable_bearer() {
    let dir = tempfile::tempdir().unwrap();
    let connect = service(dir.path(), "http://127.0.0.1:1".into());
    write_pairing(dir.path());
    std::fs::write(
        dir.path().join(CONNECT_CREDENTIAL_FILE),
        format!("{TOKEN_ZERO}\n"),
    )
    .unwrap();
    std::fs::create_dir(dir.path().join("connect.json")).unwrap();

    connect.settle_explicit_auth_failure(TOKEN_ZERO, &ConnectError::Revoked);
    // The credential goes before the state write, so a failed save cannot leave
    // a live bearer beside a revoked label.
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert!(connect.token().is_err());
    assert!(!connect.is_connect_active());
    assert_eq!(connect.status().state, ConnectState::Revoked);
}

#[test]
fn bound_device_refreshes_every_five_minutes_and_on_reconnect() {
    let dir = tempfile::tempdir().unwrap();
    let first = token(1);
    let second = token(2);
    let mock = MockConnect::new(vec![
        MockReply::json(200, json!({ "auth_token": first })),
        MockReply::json(
            200,
            json!({ "hostname": "photos.luna.servers.libreloom.org" }),
        ),
        MockReply::json(
            200,
            json!({ "hostname": "photos.luna.servers.libreloom.org" }),
        ),
        MockReply::json(200, json!({ "auth_token": second })),
        MockReply::json(
            200,
            json!({ "hostname": "photos.luna.servers.libreloom.org" }),
        ),
    ]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);

    assert!(connect.poll_status(), "boot refreshes before status");
    assert_eq!(connect.token().unwrap(), first);
    assert!(
        connect.poll_status(),
        "the next poll is before the five-minute refresh"
    );
    connect.poll_wake().wake_reconnect();
    assert!(connect.poll_status(), "reconnect refreshes immediately");

    let calls = mock.calls();
    assert_eq!(
        calls
            .iter()
            .map(|call| call.path.as_str())
            .collect::<Vec<_>>(),
        vec![
            "/api/v1/token/refresh",
            "/api/v1/status",
            "/api/v1/status",
            "/api/v1/token/refresh",
            "/api/v1/status",
        ]
    );
    assert_eq!(
        calls[0].authorization.as_deref(),
        Some(format!("Bearer {TOKEN_ZERO}").as_str())
    );
    assert_eq!(
        calls[1].authorization.as_deref(),
        Some(format!("Bearer {first}").as_str())
    );
    assert_eq!(
        calls[3].authorization.as_deref(),
        Some(format!("Bearer {first}").as_str())
    );
    assert_eq!(
        calls[4].authorization.as_deref(),
        Some(format!("Bearer {second}").as_str())
    );
}

#[test]
fn a_lost_refresh_response_retries_the_old_token() {
    let dir = tempfile::tempdir().unwrap();
    let next = token(3);
    let mock = MockConnect::new(vec![
        MockReply::json(500, json!({ "error": "lost response" })),
        MockReply::json(200, json!({ "auth_token": next })),
    ]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);

    assert!(matches!(
        connect.refresh_credential(true),
        Err(ConnectError::Unreachable)
    ));
    assert_eq!(connect.token().unwrap(), TOKEN_ZERO);
    connect.refresh_credential(true).unwrap();
    assert_eq!(connect.token().unwrap(), next);
    // The first failed attempt did not replace the credential; the successful
    // retry used the same old token, which Connect accepts for 60 seconds.
    let calls = mock.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].authorization, calls[1].authorization);
    assert_eq!(
        std::fs::read_to_string(dir.path().join(CONNECT_CREDENTIAL_FILE))
            .unwrap()
            .trim(),
        next
    );
}

#[test]
fn a_normal_route_rejection_recovers_an_immediate_rotation() {
    let dir = tempfile::tempdir().unwrap();
    let first = token(1);
    let second = token(2);
    let mock = MockConnect::new(vec![
        MockReply::json(200, json!({ "auth_token": first })),
        MockReply::json(401, json!({ "error": "rotated" })),
        MockReply::json(200, json!({ "auth_token": second })),
        MockReply::json(
            200,
            json!({ "hostname": "photos.luna.servers.libreloom.org" }),
        ),
    ]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);
    connect.refresh_credential(true).unwrap();

    assert!(connect.poll_status());
    assert_eq!(connect.token().unwrap(), second);
    let calls = mock.calls();
    assert_eq!(
        calls
            .iter()
            .map(|call| call.path.as_str())
            .collect::<Vec<_>>(),
        vec![
            "/api/v1/token/refresh",
            "/api/v1/status",
            "/api/v1/token/refresh",
            "/api/v1/status",
        ]
    );
    assert_eq!(
        calls[2].authorization.as_deref(),
        Some(format!("Bearer {first}").as_str())
    );
    assert_eq!(
        calls[3].authorization.as_deref(),
        Some(format!("Bearer {second}").as_str())
    );
}

#[test]
fn a_generic_refresh_rejection_drops_the_credential_without_revoking() {
    let dir = tempfile::tempdir().unwrap();
    let mock = MockConnect::new(vec![
        MockReply::json(401, json!({ "error": "unknown credential" })),
        MockReply::json(404, json!({ "error": "no pairing" })),
    ]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);

    assert!(!connect.poll_status());
    let status = connect.status();
    // A generic 401 is a lost credential, not a revocation.
    assert_eq!(status.state, ConnectState::Unbound);
    assert!(!status.connect_active);
    assert!(!status.tunnel_active);
    assert!(status.hostname.is_none());
    assert!(
        status.connect_error.is_none(),
        "no copy may claim Luna Connect revoked this Luna"
    );
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert!(
        dir.path().join(CONNECT_MANAGED_FILE).exists(),
        "a lost credential keeps the managed marker"
    );
    assert!(
        dir.path().join(DEVICE_TOKEN_FILE).exists(),
        "the device token survives"
    );
    // Claim polling continues so a reopened pairing window lands.
    assert!(connect.poll_needed());
    assert_eq!(connect.poll_interval_secs(false), AGGRESSIVE_POLL_SECS);
    assert!(!connect.poll_status());
    let calls = mock.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].path, "/api/v1/token/refresh");
    assert_eq!(calls[1].path, "/api/v1/devices/pair/claim");
    assert!(calls[1].authorization.is_none());
}

#[test]
fn a_generic_status_rejection_after_rotation_recovery_drops_the_credential() {
    let dir = tempfile::tempdir().unwrap();
    let first = token(1);
    let mock = MockConnect::new(vec![
        MockReply::json(200, json!({ "auth_token": first })),
        // The status route rejects the rotated credential...
        MockReply::json(401, json!({ "error": "unknown credential" })),
        // ...and the refresh-overlap recovery is refused too, so it is gone.
        MockReply::json(401, json!({ "error": "unknown credential" })),
        MockReply::json(404, json!({ "error": "no pairing" })),
    ]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);
    connect.refresh_credential(true).unwrap();

    assert!(!connect.poll_status());
    let status = connect.status();
    assert_eq!(status.state, ConnectState::Unbound);
    assert!(status.connect_error.is_none());
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert!(connect.is_connect_managed());
    assert!(connect.poll_needed());
    assert_eq!(
        mock.calls()
            .iter()
            .map(|call| call.path.as_str())
            .collect::<Vec<_>>(),
        vec![
            "/api/v1/token/refresh",
            "/api/v1/status",
            "/api/v1/token/refresh",
        ]
    );

    assert!(!connect.poll_status(), "no pairing window was reopened");
    assert_eq!(
        mock.calls().last().unwrap().path,
        "/api/v1/devices/pair/claim"
    );
}

#[test]
fn an_explicit_revocation_stops_remote_access_without_a_refresh_retry() {
    let dir = tempfile::tempdir().unwrap();
    let mock = MockConnect::new(vec![
        MockReply::json(200, json!({ "auth_token": token(4) })),
        MockReply::json(403, json!({ "code": "device_revoked" })),
    ]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);

    assert!(!connect.poll_status());
    let status = connect.status();
    assert_eq!(status.state, ConnectState::Revoked);
    assert!(!status.connect_active);
    assert!(!status.tunnel_active);
    assert!(status.hostname.is_none());
    assert_eq!(
        status.connect_error.as_deref(),
        Some(CREDENTIAL_REJECTED_MSG)
    );
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert_eq!(
        mock.calls()
            .iter()
            .map(|call| call.path.as_str())
            .collect::<Vec<_>>(),
        vec!["/api/v1/token/refresh", "/api/v1/status"]
    );
}

#[test]
fn an_explicit_revocation_on_refresh_stays_revoked() {
    let dir = tempfile::tempdir().unwrap();
    let mock = MockConnect::new(vec![MockReply::json(
        403,
        json!({ "code": "device_revoked" }),
    )]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);

    assert!(!connect.poll_status());
    let status = connect.status();
    assert_eq!(status.state, ConnectState::Revoked);
    assert!(!status.connect_active);
    assert_eq!(
        status.connect_error.as_deref(),
        Some(CREDENTIAL_REJECTED_MSG)
    );
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert!(dir.path().join(DEVICE_TOKEN_FILE).exists());
    assert_eq!(mock.calls().len(), 1);
    assert_eq!(mock.calls()[0].path, "/api/v1/token/refresh");
}

#[test]
fn a_saved_bound_state_without_a_credential_reports_unbound() {
    let dir = tempfile::tempdir().unwrap();
    let connect = service(dir.path(), "http://127.0.0.1:1".into());
    write_pairing(dir.path());
    write_managed(dir.path());
    connect
        .save(&json!({
            "state": "bound",
            "bound": true,
            "paired": true,
            "account_id": "acct-old",
            "hostname": "photos.luna.servers.libreloom.org",
            "tunnel_token": "mock-token",
        }))
        .unwrap();
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());

    let status = connect.status();
    // No credential means not linked yet, never "revoked".
    assert_eq!(status.state, ConnectState::Unbound);
    assert!(!status.connect_active);
    assert!(!status.paired);
    assert!(status.unclaimed);
    assert!(status.hostname.is_none());
    assert!(status.subdomain.is_none());
    assert!(!status.tunnel_active);
    assert!(
        status.connect_error.is_none(),
        "a missing credential is not a revocation notice"
    );
    assert!(status.managed);
    assert!(status.device_token_set);
    assert!(connect.poll_needed(), "it keeps claiming");
}

#[test]
fn a_claim_applies_the_status_reply_so_a_reopen_returns_its_address_at_once() {
    let dir = tempfile::tempdir().unwrap();
    let issued = token(30);
    let mock = MockConnect::new(vec![
        // The reopen: the old credential stops working without a revocation.
        MockReply::json(401, json!({ "error": "unknown credential" })),
        // This Luna claims the reopened window...
        MockReply::json(
            200,
            json!({
                "auth_token": issued,
                "device_id": "device-reopen",
                "account_id": "acct-reopen",
                "refresh_after_seconds": 300,
            }),
        ),
        // ...and the status reply restores what the account kept.
        MockReply::json(
            200,
            json!({
                "hostname": "photos.luna.servers.libreloom.org",
                "subdomain": "photos",
                "tunnel_token": "mock-reopened-token",
                "backup_unlocked": true,
                "backup_sources": ["/media/photos"],
                "wan_ip": "203.0.113.9",
            }),
        ),
    ]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);

    assert!(!connect.poll_status(), "the old credential is dropped");
    assert_eq!(connect.status().state, ConnectState::Unbound);
    assert!(connect.status().connect_error.is_none());
    assert!(connect.status().hostname.is_none());

    assert!(connect.poll_status(), "the reopen is claimed");
    let status = connect.status();
    assert_eq!(status.state, ConnectState::Bound);
    assert_eq!(
        status.hostname.as_deref(),
        Some("photos.luna.servers.libreloom.org")
    );
    assert_eq!(status.subdomain.as_deref(), Some("photos"));
    assert!(status.tunnel_active);
    assert!(status.backup_unlocked);
    assert_eq!(status.offsite_backup, OFFSITE_BACKUP_READY);
    assert_eq!(connect.bound_account_id().as_deref(), Some("acct-reopen"));
    assert_eq!(
        connect.wan_ip().map(|ip| ip.to_string()).as_deref(),
        Some("203.0.113.9")
    );
    assert!(status.connect_error.is_none());
    assert!(status.connect_unreachable.is_none());
    assert_eq!(
        mock.calls()
            .iter()
            .map(|call| call.path.as_str())
            .collect::<Vec<_>>(),
        vec![
            "/api/v1/token/refresh",
            "/api/v1/devices/pair/claim",
            "/api/v1/status",
        ]
    );
    assert_eq!(
        mock.calls()[2].authorization.as_deref(),
        Some(format!("Bearer {issued}").as_str())
    );
}

#[test]
fn a_claim_survives_a_failed_status_pull() {
    let dir = tempfile::tempdir().unwrap();
    let issued = token(31);
    let mock = MockConnect::new(vec![
        MockReply::json(
            200,
            json!({ "auth_token": issued, "device_id": "device-1" }),
        ),
        MockReply::json(500, json!({ "error": "status is down" })),
    ]);
    let connect = service(dir.path(), mock.url.clone());
    write_pairing(dir.path());
    write_managed(dir.path());

    assert!(connect.poll_status(), "the claim itself succeeded");
    let status = connect.status();
    assert_eq!(status.state, ConnectState::Bound);
    assert!(status.connect_active);
    assert!(status.managed);
    assert!(status.connect_unreachable.is_some());
    assert_eq!(connect.token().unwrap(), issued);
    assert!(dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
}

#[test]
fn a_backup_revocation_reply_settles_the_local_state_immediately() {
    let dir = tempfile::tempdir().unwrap();
    let mock = MockConnect::new(vec![MockReply::json(
        403,
        json!({ "code": "device_revoked" }),
    )]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);

    assert!(matches!(
        connect.put_backup_object("photo.jpg", &b"image"[..]),
        Err(ConnectError::Revoked)
    ));
    assert_eq!(connect.status().state, ConnectState::Revoked);
    assert!(!connect.is_connect_active());
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
}

#[test]
fn a_backup_unbind_reply_settles_unbound_immediately() {
    let dir = tempfile::tempdir().unwrap();
    let mock = MockConnect::new(vec![MockReply::json(
        403,
        json!({ "code": "device_unbound" }),
    )]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);

    assert!(matches!(
        connect.delete_backup_object("photo.jpg"),
        Err(ConnectError::Unbound)
    ));
    assert_eq!(connect.status().state, ConnectState::Unbound);
    assert!(!connect.is_connect_active());
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
}

#[test]
fn changing_the_device_token_while_bound_drops_the_bearer_and_leaves_unbound() {
    let dir = tempfile::tempdir().unwrap();
    let mock = MockConnect::new(vec![MockReply::json(200, json!({ "ok": true }))]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);
    assert!(connect.status().tunnel_active);

    connect
        .set_device_token("ZZZZ-YYYY-XXXX-WWWW-VVVV")
        .unwrap();
    assert!(
        mock.calls().is_empty(),
        "a token change asks Connect nothing"
    );
    assert_eq!(connect.device_token().unwrap(), "ZZZZYYYYXXXXWWWWVVVV");
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert!(!connect.is_connect_active());
    let status = connect.status();
    assert_eq!(status.state, ConnectState::Unbound);
    assert!(status.hostname.is_none());
    assert!(status.subdomain.is_none());
    assert!(!status.tunnel_active);
    assert!(status.managed, "the Luna stays provisioned");
    assert!(dir.path().join(CONNECT_MANAGED_FILE).exists());
    // The saved state no longer names the old account's address or tunnel.
    let saved = connect.load();
    for key in ["hostname", "subdomain", "tunnel_token", "account_id"] {
        assert!(saved.get(key).is_none(), "{key} is cleared");
    }
    assert_eq!(saved["bound"], json!(false));
    assert_eq!(saved["paired"], json!(false));
    assert_eq!(saved["state"], "unbound");
    // The new token is consent: the next poll may claim a pairing window.
    assert!(connect.poll_needed());
    assert_eq!(connect.poll_interval_secs(false), AGGRESSIVE_POLL_SECS);
}

#[test]
fn a_token_change_that_cannot_save_state_leaves_the_old_token_and_no_bearer() {
    let dir = tempfile::tempdir().unwrap();
    let mock = MockConnect::new(vec![MockReply::json(200, json!({ "ok": true }))]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);
    // A directory at the state path makes the atomic rename fail, the way a
    // full or read-only disk would.
    std::fs::remove_file(dir.path().join("connect.json")).unwrap();
    std::fs::create_dir(dir.path().join("connect.json")).unwrap();

    assert!(
        connect
            .set_device_token("ZZZZ-YYYY-XXXX-WWWW-VVVV")
            .is_err()
    );
    // The new token was staged, never published: a retry has to re-run the
    // whole change instead of matching the new token and stopping there.
    assert_eq!(connect.device_token().unwrap(), DEVICE_TOKEN);
    assert_eq!(
        std::fs::read_to_string(dir.path().join(DEVICE_TOKEN_FILE))
            .unwrap()
            .trim(),
        DEVICE_TOKEN
    );
    let leftovers: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| name.starts_with("device-token.tmp-"))
        .collect();
    assert!(leftovers.is_empty(), "the staged token is removed");
    // The old bearer is removed before the state save is attempted, so the
    // failed save leaves nothing that can authenticate.
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert!(connect.token().is_err());
    assert!(!connect.is_connect_active());
    assert_eq!(connect.status().state, ConnectState::Unbound);
    assert!(
        mock.calls().is_empty(),
        "a token change asks Connect nothing"
    );

    // A real failed rename leaves the old state file in place, so put the bound
    // state back: the retry the person makes then sees exactly what a full
    // disk would have left behind.
    std::fs::remove_dir(dir.path().join("connect.json")).unwrap();
    connect
        .save(&json!({
            "state": "bound",
            "bound": true,
            "paired": true,
            "account_id": "acct-old",
            "hostname": "photos.luna.servers.libreloom.org",
            "tunnel_token": "mock-token",
            "tunnel_active": true,
            "device_token_fingerprint": device_token_fingerprint(DEVICE_TOKEN),
        }))
        .unwrap();
    connect
        .set_device_token("ZZZZ-YYYY-XXXX-WWWW-VVVV")
        .unwrap();
    assert_eq!(connect.device_token().unwrap(), "ZZZZYYYYXXXXWWWWVVVV");
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert!(!connect.is_connect_active());
    let saved = connect.load();
    assert_eq!(saved["state"], "unbound");
    assert!(saved.get("device_token_fingerprint").is_none());
    assert!(
        mock.calls().is_empty(),
        "a token change asks Connect nothing"
    );
}

#[test]
fn a_token_change_leaves_the_new_token_ready_to_claim() {
    let dir = tempfile::tempdir().unwrap();
    let issued = token(21);
    let mock = MockConnect::new(vec![
        MockReply::json(404, json!({ "error": "no pairing" })),
        MockReply::json(
            200,
            json!({
                "auth_token": issued,
                "device_id": "device-new",
                "account_id": "acct-new",
            }),
        ),
        MockReply::json(200, json!({ "hostname": "new.luna.servers.libreloom.org" })),
    ]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);

    connect
        .set_device_token("ZZZZ-YYYY-XXXX-WWWW-VVVV")
        .unwrap();
    assert_eq!(connect.status().state, ConnectState::Unbound);
    assert!(connect.poll_needed());

    assert!(!connect.poll_status(), "no pairing window is open yet");
    assert!(connect.poll_status());
    assert!(connect.is_connect_active());
    assert_eq!(connect.status().state, ConnectState::Bound);
    assert_eq!(connect.token().unwrap(), issued);
    assert_eq!(connect.bound_account_id().as_deref(), Some("acct-new"));
    let calls = mock.calls();
    assert_eq!(
        calls
            .iter()
            .map(|call| call.path.as_str())
            .collect::<Vec<_>>(),
        vec![
            "/api/v1/devices/pair/claim",
            "/api/v1/devices/pair/claim",
            "/api/v1/status"
        ]
    );
    assert!(calls[0].authorization.is_none());
    assert!(calls[1].authorization.is_none());
    assert_eq!(
        calls[2].authorization.as_deref(),
        Some(format!("Bearer {issued}").as_str())
    );
    let body: Value = serde_json::from_str(&calls[1].body).unwrap();
    assert_eq!(body["device_token"], "ZZZZ-YYYY-XXXX-WWWW-VVVV");
    assert_eq!(body.as_object().unwrap().len(), 1);
    assert_eq!(
        connect.load()["device_token_fingerprint"],
        json!(device_token_fingerprint("ZZZZYYYYXXXXWWWWVVVV")),
        "the claim ties the credential to the new token"
    );
}

#[test]
fn a_credential_that_does_not_belong_to_the_saved_token_is_ignored_and_removed() {
    let dir = tempfile::tempdir().unwrap();
    let mock = MockConnect::new(vec![MockReply::json(
        200,
        json!({ "auth_token": token(6) }),
    )]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);
    // A link left by an unfinished token change: a live bearer beside unbound
    // state, with a fingerprint that names a different device token.
    connect
        .save(&json!({
            "state": "unbound",
            "bound": false,
            "paired": false,
            "device_token_fingerprint": device_token_fingerprint("ZZZZYYYYXXXXWWWWVVVV"),
        }))
        .unwrap();

    assert!(!connect.is_connect_active());
    assert!(connect.token().is_err());
    assert!(!connect.status().connect_active);
    assert_eq!(connect.status().state, ConnectState::Unbound);
    assert!(
        !dir.path().join(CONNECT_CREDENTIAL_FILE).exists(),
        "the stale bearer is deleted"
    );
    assert!(
        mock.calls().is_empty(),
        "the stale bearer is never sent to Connect"
    );
}

#[test]
fn saving_the_same_token_restores_a_missing_managed_marker() {
    let dir = tempfile::tempdir().unwrap();
    let connect = service(dir.path(), "http://127.0.0.1:1".into());
    write_pairing(dir.path());
    assert!(!connect.is_connect_managed(), "nothing marked it managed");

    connect.set_device_token(DEVICE_TOKEN).unwrap();
    assert!(connect.is_connect_managed());
    assert!(dir.path().join(CONNECT_MANAGED_FILE).exists());
    assert_eq!(connect.device_token().unwrap(), DEVICE_TOKEN);
}

#[test]
fn removing_the_device_token_while_bound_drops_the_bearer_and_stops_polling() {
    let dir = tempfile::tempdir().unwrap();
    let mock = MockConnect::new(vec![MockReply::json(200, json!({ "ok": true }))]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);

    connect.remove_device_token().unwrap();
    assert!(mock.calls().is_empty(), "removing it asks Connect nothing");
    assert!(!dir.path().join(DEVICE_TOKEN_FILE).exists());
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert!(!connect.poll_needed(), "no device token means no polling");
    let status = connect.status();
    assert_eq!(status.state, ConnectState::Unbound);
    assert!(!status.connect_active);
    assert!(!status.device_token_set);
    assert!(status.hostname.is_none());
    assert!(status.managed);
    // Removing it again is harmless.
    connect.remove_device_token().unwrap();
}

#[test]
fn saving_the_same_device_token_changes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let mock = MockConnect::new(vec![MockReply::json(200, json!({ "ok": true }))]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);

    connect.set_device_token(DEVICE_TOKEN).unwrap();
    assert!(mock.calls().is_empty());
    assert!(dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert!(connect.is_connect_active());
    assert_eq!(
        connect.public_hostname().as_deref(),
        Some("photos.luna.servers.libreloom.org")
    );
    assert!(connect.status().tunnel_active);
}

#[test]
fn a_stale_unbind_pending_file_is_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let next = token(5);
    let mock = MockConnect::new(vec![
        MockReply::json(200, json!({ "auth_token": next })),
        MockReply::json(
            200,
            json!({ "hostname": "photos.luna.servers.libreloom.org" }),
        ),
    ]);
    let connect = service(dir.path(), mock.url.clone());
    write_bound(dir.path(), &connect, TOKEN_ZERO);
    // An older build could leave this file behind. Nothing reads it now.
    std::fs::write(dir.path().join("connect-unbind-pending"), "{}").unwrap();

    assert!(connect.is_connect_active());
    assert!(connect.poll_needed());
    assert_eq!(connect.poll_interval_secs(false), STEADY_POLL_SECS);
    assert!(connect.poll_status());
    assert_eq!(connect.status().state, ConnectState::Bound);
    assert_eq!(connect.token().unwrap(), next);
    assert!(dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert_eq!(mock.calls().len(), 2);
    assert_eq!(
        mock.calls()
            .iter()
            .map(|call| call.path.as_str())
            .collect::<Vec<_>>(),
        vec!["/api/v1/token/refresh", "/api/v1/status"]
    );
}

#[test]
fn reconnect_wake_is_distinct_and_taken_once() {
    let wake = PollWake::default();
    wake.wake();
    assert!(!wake.take_reconnect());
    assert!(wake.is_set());
    wake.wake_reconnect();
    assert!(wake.take_reconnect());
    assert!(!wake.take_reconnect());
    assert!(wake.is_set());
}

#[test]
fn plain_connect_state_is_private_and_strips_removed_secret_paths() {
    let dir = tempfile::tempdir().unwrap();
    let connect = service(dir.path(), "http://127.0.0.1:1".into());
    connect
        .save(&json!({
            "hostname": "kitchen.example",
            "device_token": "legacy",
            "first_user_secret": "legacy",
        }))
        .unwrap();
    let raw = std::fs::read_to_string(dir.path().join("connect.json")).unwrap();
    let value: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(value["hostname"], "kitchen.example");
    assert!(value.get("device_token").is_none());
    assert!(value.get("first_user_secret").is_none());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(dir.path().join("connect.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
}

#[test]
fn base_url_requires_https_or_a_local_http_host() {
    for url in [
        "https://connect.luna.libreloom.org",
        "http://127.0.0.1:18765",
        "http://localhost:18765",
        "http://[::1]:18765",
        "http://10.0.0.5",
        "http://luna.local",
    ] {
        assert!(base_url_allowed(url), "{url}");
    }
    for url in [
        "http://8.8.8.8",
        "http://203.0.113.10",
        "http://connect.example.com",
        "ftp://127.0.0.1:18765",
    ] {
        assert!(!base_url_allowed(url), "{url}");
    }
}

#[test]
fn classify_403_distinguishes_revoked_unbound_and_gateway_errors() {
    assert!(matches!(
        classify_403(
            403,
            "application/json",
            r#"{"code":"device_revoked"}"#,
            None,
        ),
        ConnectError::Revoked
    ));
    assert!(matches!(
        classify_403(
            403,
            "application/json",
            r#"{"code":"device_unbound"}"#,
            None,
        ),
        ConnectError::Unbound
    ));
    for body in [
        r#"{"error":"unbound"}"#,
        r#"{"error":"revoked"}"#,
        r#"{"code":"some_other_error"}"#,
        r#"{}"#,
    ] {
        assert!(matches!(
            classify_403(403, "application/json", body, None),
            ConnectError::Unreachable
        ));
    }
    assert!(matches!(
        classify_403(403, "text/html", "Just a moment...", Some("challenge")),
        ConnectError::GatewayChallenge
    ));
    assert!(matches!(
        classify_403(403, "text/plain", "blocked", None),
        ConnectError::Unreachable
    ));
}

#[test]
fn object_key_segments_are_percent_encoded() {
    assert_eq!(encode_object_key("a/b/c.txt"), "a/b/c.txt");
    assert_eq!(
        encode_object_key("dir/what?.txt#/frag%20"),
        "dir/what%3F.txt%23/frag%2520"
    );
}

#[test]
fn idle_requires_quiet_window() {
    assert!(!auth::is_idle(100, 110));
    assert!(auth::is_idle(100, 140));
}

#[test]
fn tunnel_error_helpers_are_visible_to_the_supervisor() {
    let dir = tempfile::tempdir().unwrap();
    let connect = service(dir.path(), "http://127.0.0.1:1".into());
    write_bound(dir.path(), &connect, TOKEN_ZERO);

    connect.set_tunnel_error(TUNNEL_START_FAILED_MSG);
    assert_eq!(
        connect.status().tunnel_error.as_deref(),
        Some(TUNNEL_START_FAILED_MSG)
    );
    connect.clear_tunnel_error();
    assert!(connect.status().tunnel_error.is_none());
}

#[cfg(unix)]
#[test]
fn an_orphaned_cloudflared_counts_as_running_until_it_is_reaped() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let bin_dir = dir.path().join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let fake = bin_dir.join("cloudflared");
    let mut body = String::from(
        "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo cloudflared version fake; exit 0; fi\nsleep 3600\n",
    );
    while body.len() < MIN_CLOUDFLARED_BYTES as usize {
        body.push('#');
    }
    std::fs::write(&fake, body).unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut orphan = Command::new(&fake)
        .args(["tunnel", "--no-autoupdate", "run"])
        .env("TUNNEL_TOKEN", "orphan-token")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let connect = service(dir.path(), "http://127.0.0.1:1".into());
    write_bound(dir.path(), &connect, TOKEN_ZERO);
    connect
        .save(&json!({
            "state": "bound",
            "bound": true,
            "paired": true,
            "hostname": "photos.luna.servers.libreloom.org",
            "tunnel_token": "real-orphan-token",
        }))
        .unwrap();

    std::thread::sleep(Duration::from_millis(50));
    assert!(connect.status().tunnel_active);
    connect.stop_tunnel();
    let _ = orphan.kill();
    let _ = orphan.wait();
    assert!(!connect.tunnel_running());
}

#[cfg(unix)]
#[test]
fn a_token_change_stops_a_supervisor_start_that_is_already_in_flight() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let bin_dir = dir.path().join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let log = dir.path().join("starts.log");
    let fake = bin_dir.join("cloudflared");
    let mut body = format!(
        "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo cloudflared version fake; exit 0; fi\necho start >> {}\nsleep 3600\n",
        log.display()
    );
    while body.len() < MIN_CLOUDFLARED_BYTES as usize {
        body.push('#');
    }
    std::fs::write(&fake, body).unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mock = MockConnect::new(vec![MockReply::json(200, json!({ "ok": true }))]);
    let connect = Arc::new(service(dir.path(), mock.url.clone()));
    write_bound(dir.path(), &connect, TOKEN_ZERO);
    connect
        .save(&json!({
            "state": "bound",
            "bound": true,
            "paired": true,
            "hostname": "photos.luna.servers.libreloom.org",
            "tunnel_token": "real-race-token",
        }))
        .unwrap();

    let starting = {
        let connect = connect.clone();
        std::thread::spawn(move || connect.ensure_tunnel())
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !log.exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(log.exists(), "cloudflared start did not begin");
    let changing = {
        let connect = connect.clone();
        std::thread::spawn(move || connect.set_device_token("ZZZZ-YYYY-XXXX-WWWW-VVVV"))
    };
    let _ = starting.join().unwrap();
    changing.join().unwrap().unwrap();

    assert!(!connect.is_connect_active());
    assert!(!dir.path().join(CONNECT_CREDENTIAL_FILE).exists());
    assert!(connect.child.lock().unwrap().is_none());
    assert!(connect.ensure_tunnel().is_err());
    assert_eq!(
        std::fs::read_to_string(log).unwrap().lines().count(),
        1,
        "a queued supervisor must not restart remote access after a token change"
    );
}

#[test]
fn backup_payment_state_update_uses_the_connect_state_lock() {
    let dir = tempfile::tempdir().unwrap();
    let connect = Arc::new(service(dir.path(), "http://127.0.0.1:1".into()));
    write_bound(dir.path(), &connect, TOKEN_ZERO);
    let held = connect.state_mu_for_test().lock().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = {
        let connect = connect.clone();
        std::thread::spawn(move || {
            connect.mark_backup_locked();
            tx.send(()).unwrap();
        })
    };
    assert!(
        rx.recv_timeout(Duration::from_millis(100)).is_err(),
        "backup state update must wait for the Connect transition lock"
    );
    drop(held);
    worker.join().unwrap();
    assert!(!connect.backup_unlocked());
}

#[cfg(target_os = "linux")]
#[test]
fn a_watched_child_reports_its_exit_without_polling() {
    let mut child = std::process::Command::new("sleep")
        .arg("0.1")
        .spawn()
        .unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    assert!(watch_child_exit(child.id(), move || {
        let _ = tx.send(());
    }));
    assert!(rx.recv_timeout(Duration::from_secs(10)).is_ok());
    assert!(child.wait().unwrap().success());
}

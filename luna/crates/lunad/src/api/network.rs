//! Network status for Ethernet-only Luna.
//!
//! Wi-Fi uplink and setup-AP routes were removed. Luna ships with a patch
//! cable; there is no wpa_cli path and no setup hotspot.

use axum::extract::{Extension, State};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{Value, json};

use crate::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/network/status", get(status))
        .route("/api/v1/network/addresses", get(addresses))
}

fn current_network() -> crate::net::NetworkStatus {
    crate::net::read_status(
        std::path::Path::new("/sys/class/net"),
        &std::fs::read_to_string("/proc/net/route").unwrap_or_default(),
    )
}

async fn status(
    State(_state): State<AppState>,
    current: Option<Extension<crate::auth::CurrentUser>>,
) -> Json<Value> {
    let full = current_network();
    let admin = current.as_ref().is_some_and(|u| u.role == "admin");
    if admin {
        return Json(serde_json::to_value(&full).unwrap_or(json!({})));
    }
    // Everyone else — members, and the anonymous callers the setup window
    // lets in — only needs "are we online?", not interface names or IPs.
    Json(json!({
        "ethernet_connected": full.ethernet_connected,
        "wifi_connected": false,
        "has_default_route": full.has_default_route,
    }))
}

/// The complete, currently working list of addresses to open this Luna.
/// One answer for every UI surface and the HDMI console; the web never
/// combines network and Connect state on its own.
async fn addresses(
    State(state): State<AppState>,
    current: Option<Extension<crate::auth::CurrentUser>>,
) -> Json<Value> {
    crate::api::connect::sync_if_needed(&state).await;
    let connect = state.connect.status();
    let network = current_network();
    let admin = current.as_ref().is_some_and(|u| u.role == "admin");
    let addresses = crate::net::addresses::access_addresses(&connect, &network.ipv4, admin);
    Json(serde_json::to_value(addresses).unwrap_or_else(|_| json!({})))
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};
    use tower::ServiceExt;

    use crate::AppState;
    use crate::auth::CurrentUser;

    fn state() -> (tempfile::TempDir, AppState) {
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
        let state = AppState::new(conn, drive_manager, dir.path()).with_connect(connect);
        (dir, state)
    }

    async fn get_status(state: &AppState, user: Option<CurrentUser>) -> Value {
        let router = axum::Router::new()
            .merge(super::router())
            .with_state(state.clone());
        let mut http = axum::http::Request::builder()
            .uri("/api/v1/network/status")
            .body(axum::body::Body::empty())
            .unwrap();
        if let Some(u) = user {
            // Same shape the guard attaches: a bare CurrentUser extension.
            http.extensions_mut().insert(u);
        }
        let res = router.oneshot(http).await.unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn only_admins_see_interface_names_and_ips() {
        let (_dir, state) = state();
        // Anonymous (the setup window lets them in) and members get the same
        // "are we online?" shape — never names or addresses.
        for body in [
            get_status(&state, None).await,
            get_status(
                &state,
                Some(CurrentUser {
                    id: "m".into(),
                    username: "sam".into(),
                    role: "user".into(),
                }),
            )
            .await,
        ] {
            assert!(body.get("interfaces").is_none(), "{body}");
            assert!(body.get("ipv4").is_none(), "{body}");
            assert!(body.get("has_default_route").is_some(), "{body}");
        }
        let admin = get_status(
            &state,
            Some(CurrentUser {
                id: "a".into(),
                username: "max".into(),
                role: "admin".into(),
            }),
        )
        .await;
        assert!(admin.get("interfaces").is_some());
        assert!(admin.get("ipv4").is_some());
    }

    async fn get_addresses(state: &AppState, user: Option<CurrentUser>) -> Value {
        let router = axum::Router::new()
            .merge(super::router())
            .with_state(state.clone());
        let mut http = axum::http::Request::builder()
            .uri("/api/v1/network/addresses")
            .body(axum::body::Body::empty())
            .unwrap();
        if let Some(u) = user {
            http.extensions_mut().insert(u);
        }
        let res = router.oneshot(http).await.unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn addresses_change_to_the_connect_address_while_bound() {
        let (_dir, state) = state();
        let admin = Some(CurrentUser {
            id: "a".into(),
            username: "max".into(),
            role: "admin".into(),
        });
        let open = get_addresses(&state, admin.clone()).await;
        assert!(open.get("lan_blocked").is_some());
        assert!(open.get("local").is_some_and(Value::is_array));
        assert!(open["remote"].is_null());

        std::fs::write(
            state.data_dir.join(crate::net::connect::DEVICE_TOKEN_FILE),
            "7K4M2Q9XR8N36T5W1PZH\n",
        )
        .unwrap();
        std::fs::write(
            state
                .data_dir
                .join(crate::net::connect::CONNECT_CREDENTIAL_FILE),
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n",
        )
        .unwrap();
        state
            .connect
            .save(&json!({
                "state": "bound",
                "bound": true,
                "paired": true,
                "hostname": "photos.luna.servers.libreloom.org",
                "tunnel_token": "mock-token",
                "tunnel_active": true,
            }))
            .unwrap();

        let bound = get_addresses(&state, admin).await;
        assert_eq!(bound["lan_blocked"], true);
        assert_eq!(
            bound["remote"]["url"],
            "https://photos.luna.servers.libreloom.org"
        );
        assert_eq!(bound["local"], json!([]));
    }

    #[tokio::test]
    async fn non_admins_never_receive_interface_addresses() {
        let (_dir, state) = state();
        let member = get_addresses(
            &state,
            Some(CurrentUser {
                id: "m".into(),
                username: "sam".into(),
                role: "user".into(),
            }),
        )
        .await;
        for entry in member["local"].as_array().unwrap() {
            assert_eq!(entry["host"], crate::net::addresses::LOCAL_NAME);
        }
    }
}

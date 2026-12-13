//! The HTTP listener, and where it listens.
//!
//! Luna listens on every interface only while clients on its own network may
//! use it. While bound to Luna Connect (and root has not set the override),
//! only loopback is bound: the Connect tunnel connects from loopback, a LAN
//! client cannot open a connection at all, and no request is read or answered
//! with a 403.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use tokio_util::sync::CancellationToken;

use super::connect::ConnectService;

/// How often an open listener checks whether it may still be open. The
/// decision comes from files (`connect-credential`, `lan-override`), so a
/// short look is enough and a pairing or a removed override takes effect
/// almost at once.
const RECHECK: Duration = Duration::from_millis(500);

/// How long a listener that is being replaced waits for requests already in
/// flight. The old listener is closed at once; this only bounds how long the
/// new address waits behind a slow transfer.
const GRACE: Duration = Duration::from_secs(5);

/// The address to bind. While LAN access is closed, that is IPv4 loopback and
/// nothing else: the Connect tunnel's ingress is `127.0.0.1`, and a LAN
/// client must not be able to open a connection at all.
pub fn bind_addr(configured: SocketAddr, lan_allowed: bool) -> SocketAddr {
    if lan_allowed {
        return configured;
    }
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), configured.port())
}

/// Serve `app` until `stop` is cancelled, moving between the network listener
/// and loopback as `connect` says who may reach Luna.
///
/// A move shuts the old listener down gracefully, so connections already open
/// from the network are closed too rather than outliving the lock.
pub async fn serve(
    app: axum::Router,
    configured: SocketAddr,
    connect: Arc<ConnectService>,
    stop: CancellationToken,
) -> std::io::Result<()> {
    let mut lan = connect.lan_allowed();
    loop {
        let addr = bind_addr(configured, lan);
        let listener = tokio::net::TcpListener::bind(addr).await?;
        tracing::info!(%addr, product = "Luna", "listening");

        let close = CancellationToken::new();
        let server = tokio::spawn({
            let app = app.clone();
            let close = close.clone();
            let stop = stop.clone();
            async move {
                axum::serve(
                    listener,
                    app.into_make_service_with_connect_info::<SocketAddr>(),
                )
                .with_graceful_shutdown(async move {
                    tokio::select! {
                        _ = close.cancelled() => {}
                        _ = stop.cancelled() => {}
                    }
                })
                .await
            }
        });

        loop {
            tokio::select! {
                _ = stop.cancelled() => break,
                _ = tokio::time::sleep(RECHECK) => {
                    if connect.lan_allowed() != lan {
                        break;
                    }
                }
            }
        }

        close.cancel();
        if stop.is_cancelled() {
            server
                .await
                .expect("HTTP listener task stopped unexpectedly")?;
            return Ok(());
        }
        match tokio::time::timeout(GRACE, server).await {
            Ok(result) => result.expect("HTTP listener task stopped unexpectedly")?,
            Err(_) => tracing::warn!(
                "HTTP requests were still open when the listener moved; answering them without taking new ones"
            ),
        }
        let next = connect.lan_allowed();
        tracing::info!(
            lan,
            next,
            "changing the HTTP listener for local-network access"
        );
        crate::system::console::request_refresh();
        lan = next;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::net::connect::{CONNECT_CREDENTIAL_FILE, DEVICE_TOKEN_FILE, LAN_OVERRIDE_FILE};

    fn addr(text: &str) -> SocketAddr {
        text.parse().unwrap()
    }

    #[test]
    fn a_closed_lan_binds_loopback_and_nothing_else() {
        assert_eq!(
            bind_addr(addr("0.0.0.0:8090"), false),
            addr("127.0.0.1:8090")
        );
        assert_eq!(bind_addr(addr("[::]:80"), false), addr("127.0.0.1:80"));
        assert_eq!(
            bind_addr(addr("192.168.1.10:8090"), false),
            addr("127.0.0.1:8090")
        );
    }

    #[test]
    fn an_open_lan_keeps_the_configured_bind() {
        assert_eq!(bind_addr(addr("0.0.0.0:8090"), true), addr("0.0.0.0:8090"));
        assert_eq!(bind_addr(addr("[::]:80"), true), addr("[::]:80"));
        assert_eq!(
            bind_addr(addr("192.168.1.10:8090"), true),
            addr("192.168.1.10:8090")
        );
    }

    fn bound_service(dir: &std::path::Path) -> ConnectService {
        std::fs::write(dir.join(DEVICE_TOKEN_FILE), "7K4M2Q9XR8N36T5W1PZH\n").unwrap();
        std::fs::write(
            dir.join(CONNECT_CREDENTIAL_FILE),
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n",
        )
        .unwrap();
        let connect = ConnectService::new(dir, None);
        connect
            .save(&serde_json::json!({
                "state": "bound",
                "hostname": "photos.luna.servers.libreloom.org",
                "tunnel_token": "mock-token",
                "tunnel_active": true,
            }))
            .unwrap();
        connect
    }

    #[test]
    fn a_bound_luna_closes_the_lan_until_the_override_appears() {
        let dir = tempfile::tempdir().unwrap();
        let connect = bound_service(dir.path());
        assert!(!connect.lan_allowed());

        std::fs::write(dir.path().join(LAN_OVERRIDE_FILE), "").unwrap();
        assert!(connect.lan_allowed());
    }

    #[test]
    fn an_unbound_luna_keeps_the_lan_open() {
        let dir = tempfile::tempdir().unwrap();
        let connect = ConnectService::new(dir.path(), None);
        assert!(connect.lan_allowed());
    }

    #[test]
    fn a_device_token_alone_does_not_close_the_lan() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(DEVICE_TOKEN_FILE), "7K4M2Q9XR8N36T5W1PZH\n").unwrap();
        let connect = ConnectService::new(dir.path(), None);
        assert!(connect.lan_allowed());
    }
}

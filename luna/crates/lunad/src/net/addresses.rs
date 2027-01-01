//! The addresses that can open this Luna right now.
//!
//! This is the only place that decides which addresses are shown: the setup
//! page, Settings, the QR code, the HDMI console, and system checks all read
//! this same answer. Keep the rules here instead of re-deriving them in a
//! caller or the web UI.

use serde::Serialize;

use super::connect::ConnectStatus;

/// The fixed name Luna advertises on a local network (mDNS).
pub const LOCAL_NAME: &str = "luna.local";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AccessAddress {
    /// The address as shown to the person (hostname or IPv4).
    pub host: String,
    /// The complete URL a browser or companion app opens.
    pub url: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct AccessAddresses {
    /// The public HTTPS address while Connect is working.
    pub remote: Option<AccessAddress>,
    /// Local-network addresses while Luna accepts LAN connections.
    pub local: Vec<AccessAddress>,
    /// True while Connect is bound without the LAN override: the listener is
    /// loopback-only, so local addresses cannot work even though they are known.
    pub lan_blocked: bool,
}

/// Whether Luna refuses LAN connections: bound to Connect without the root
/// override file. Shared with the listener, the API, the console, and the UI.
pub fn lan_blocked(connect_active: bool, lan_override: bool) -> bool {
    connect_active && !lan_override
}

fn clean_host(raw: &str) -> Option<&str> {
    let host = raw.trim();
    let host = host.split_once("://").map_or(host, |(_, rest)| rest);
    let host = host.trim_end_matches('/');
    (!host.is_empty()).then_some(host)
}

fn http(host: &str) -> AccessAddress {
    AccessAddress {
        host: host.to_string(),
        url: format!("http://{host}"),
    }
}

fn https(host: &str) -> AccessAddress {
    AccessAddress {
        host: host.to_string(),
        url: format!("https://{host}"),
    }
}

/// The addresses that currently have a working path to Luna.
///
/// `include_ipv4` is for the caller's permission level: only Admins may see
/// Luna's interface addresses, while everyone can learn the fixed `luna.local`
/// name when LAN access is open.
pub fn access_addresses(
    connect: &ConnectStatus,
    ipv4: &[String],
    include_ipv4: bool,
) -> AccessAddresses {
    let lan_blocked = lan_blocked(connect.connect_active, connect.lan_override);
    let remote = (connect.connect_active && connect.connect_error.is_none())
        .then_some(connect.hostname.as_deref())
        .flatten()
        .and_then(clean_host)
        .map(https);

    let ipv4: Vec<&str> = ipv4
        .iter()
        .map(|ip| ip.trim())
        .filter(|ip| !ip.is_empty())
        .collect();
    let mut local = Vec::new();
    if !lan_blocked && !ipv4.is_empty() {
        local.push(http(LOCAL_NAME));
        if include_ipv4 {
            local.extend(ipv4.into_iter().map(http));
        }
    }

    AccessAddresses {
        remote,
        local,
        lan_blocked,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::net::connect::{ConnectState, ConnectStatus};

    fn status(active: bool, hostname: Option<&str>) -> ConnectStatus {
        ConnectStatus {
            connect_active: active,
            lan_override: false,
            enabled: active,
            base_url: String::new(),
            hostname: hostname.map(str::to_string),
            domain: hostname.map(str::to_string),
            subdomain: None,
            tunnel_active: active,
            backup_unlocked: false,
            offsite_backup: "not_linked",
            paired: active,
            unclaimed: !active,
            state: if active {
                ConnectState::Bound
            } else {
                ConnectState::Unbound
            },
            managed: false,
            device_token_set: active,
            connect_error: None,
            connect_unreachable: None,
            tunnel_error: None,
            backup_sources: Vec::new(),
        }
    }

    fn hosts(list: &[AccessAddress]) -> Vec<&str> {
        list.iter().map(|a| a.host.as_str()).collect()
    }

    #[test]
    fn unbound_luna_offers_local_name_and_admin_addresses() {
        let addresses = access_addresses(
            &status(false, None),
            &["192.168.1.20".into(), "10.0.0.5".into()],
            true,
        );
        assert!(addresses.remote.is_none());
        assert!(!addresses.lan_blocked);
        assert_eq!(
            hosts(&addresses.local),
            ["luna.local", "192.168.1.20", "10.0.0.5"]
        );
        assert_eq!(addresses.local[0].url, "http://luna.local");
        assert_eq!(addresses.local[1].url, "http://192.168.1.20");
    }

    #[test]
    fn members_only_learn_the_fixed_local_name() {
        let addresses = access_addresses(&status(false, None), &["192.168.1.20".into()], false);
        assert_eq!(hosts(&addresses.local), ["luna.local"]);
    }

    #[test]
    fn no_local_address_means_no_local_links() {
        let addresses = access_addresses(&status(false, None), &[], true);
        assert!(addresses.local.is_empty());
        assert!(!addresses.lan_blocked);
    }

    #[test]
    fn bound_connect_replaces_local_addresses_with_the_public_one() {
        let addresses = access_addresses(
            &status(true, Some("photos.luna.servers.libreloom.org")),
            &["192.168.1.20".into()],
            true,
        );
        assert_eq!(
            addresses.remote.as_ref().map(|a| a.url.as_str()),
            Some("https://photos.luna.servers.libreloom.org")
        );
        assert!(addresses.local.is_empty());
        assert!(addresses.lan_blocked);
    }

    #[test]
    fn lan_override_keeps_local_addresses_while_bound() {
        let mut connect = status(true, Some("photos.luna.servers.libreloom.org"));
        connect.lan_override = true;
        let addresses = access_addresses(&connect, &["192.168.1.20".into()], true);
        assert!(addresses.remote.is_some());
        assert_eq!(hosts(&addresses.local), ["luna.local", "192.168.1.20"]);
        assert!(!addresses.lan_blocked);
    }

    #[test]
    fn connect_error_or_missing_hostname_hides_the_public_address() {
        let mut connect = status(true, Some("photos.luna.servers.libreloom.org"));
        connect.connect_error = Some("problem".into());
        let addresses = access_addresses(&connect, &["192.168.1.20".into()], true);
        assert!(addresses.remote.is_none());
        assert!(addresses.lan_blocked);

        let no_host = access_addresses(&status(true, None), &["192.168.1.20".into()], true);
        assert!(no_host.remote.is_none());
    }

    #[test]
    fn a_hostname_with_a_scheme_is_normalized() {
        let addresses = access_addresses(
            &status(true, Some("https://photos.luna.servers.libreloom.org/")),
            &[],
            true,
        );
        assert_eq!(
            addresses.remote.as_ref().map(|a| a.url.as_str()),
            Some("https://photos.luna.servers.libreloom.org")
        );
    }
}

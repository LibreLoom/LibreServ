//! Local GeoIP lookup for device activity locations.
//!
//! Reads the DB-IP Lite City database baked into the OS image at
//! `/usr/share/luna/geoip/city.mmdb` (or an override from `LUNA_GEOIP_DB` or
//! `{data_dir}/geoip/city.mmdb`). Private, loopback and this Luna's own WAN
//! address count as "your home network"; a missing database or a missed lookup
//! is "an unknown location".

use std::collections::HashMap;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use maxminddb::{Reader, geoip2};

pub const HOME_LOCATION: &str = "your home network";
pub const UNKNOWN_LOCATION: &str = "an unknown location";
pub const DEFAULT_DB_PATH: &str = "/usr/share/luna/geoip/city.mmdb";
pub const GEOIP_DB_ENV: &str = "LUNA_GEOIP_DB";

fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
        IpAddr::V4(v4) => IpAddr::V4(v4),
    }
}

fn is_home_network(ip: IpAddr, local_wan: Option<IpAddr>) -> bool {
    let ip = normalize_ip(ip);
    if local_wan.is_some_and(|wan| normalize_ip(wan) == ip) {
        return true;
    }
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified()
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
                || v6.is_unspecified()
        }
    }
}

fn database_path(data_dir: Option<&Path>) -> PathBuf {
    if let Ok(raw) = std::env::var(GEOIP_DB_ENV) {
        let raw = raw.trim();
        if !raw.is_empty() {
            return PathBuf::from(raw);
        }
    }
    if let Some(dir) = data_dir {
        let local = dir.join("geoip").join("city.mmdb");
        if local.is_file() {
            return local;
        }
    }
    PathBuf::from(DEFAULT_DB_PATH)
}

type GeoipReaderCache = HashMap<PathBuf, Arc<Reader<Vec<u8>>>>;

fn reader_for(path: &Path) -> Option<Arc<Reader<Vec<u8>>>> {
    static CACHE: OnceLock<Mutex<GeoipReaderCache>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(map) = cache.lock()
        && let Some(reader) = map.get(path)
    {
        return Some(reader.clone());
    }
    let reader = Arc::new(Reader::open_readfile(path).ok()?);
    if let Ok(mut map) = cache.lock() {
        map.insert(path.to_path_buf(), reader.clone());
    }
    Some(reader)
}

fn clean_name(name: Option<&str>) -> Option<&str> {
    name.map(str::trim).filter(|name| !name.is_empty())
}

fn place_label(
    city: Option<&str>,
    subdivision: Option<&str>,
    country: Option<&str>,
) -> Option<String> {
    let city = clean_name(city);
    let subdivision = clean_name(subdivision);
    let country = clean_name(country);
    match (city, subdivision, country) {
        (Some(city), _, Some(country)) if city.eq_ignore_ascii_case(country) => {
            Some(city.to_string())
        }
        (Some(city), _, Some(country)) => Some(format!("{city}, {country}")),
        (Some(city), _, None) => Some(city.to_string()),
        (None, Some(subdivision), Some(country)) if subdivision.eq_ignore_ascii_case(country) => {
            Some(subdivision.to_string())
        }
        (None, Some(subdivision), Some(country)) => Some(format!("{subdivision}, {country}")),
        (None, Some(subdivision), None) => Some(subdivision.to_string()),
        (None, None, Some(country)) => Some(country.to_string()),
        (None, None, None) => None,
    }
}

fn lookup_city(reader: &Reader<Vec<u8>>, ip: IpAddr) -> Option<String> {
    let result = reader.lookup(ip).ok()?;
    let city: geoip2::City = result.decode().ok()??;
    let subdivision = city
        .subdivisions
        .first()
        .and_then(|entry| entry.names.english);
    place_label(
        city.city.names.english,
        subdivision,
        city.country.names.english,
    )
}

/// Resolve a coarse location label for `ip`. `local_wan` is this Luna's
/// external address (Luna Connect's WAN IP), so a request from the same home
/// connection reads as the home network.
pub fn location_for(ip: IpAddr, local_wan: Option<IpAddr>, data_dir: Option<&Path>) -> String {
    let path = database_path(data_dir);
    location_for_with_db(ip, local_wan, Some(&path))
}

fn location_for_with_db(ip: IpAddr, local_wan: Option<IpAddr>, db_path: Option<&Path>) -> String {
    if is_home_network(ip, local_wan) {
        return HOME_LOCATION.to_string();
    }
    let Some(path) = db_path else {
        return UNKNOWN_LOCATION.to_string();
    };
    let Some(reader) = reader_for(path) else {
        return UNKNOWN_LOCATION.to_string();
    };
    lookup_city(&reader, normalize_ip(ip)).unwrap_or_else(|| UNKNOWN_LOCATION.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_and_loopback_addresses_are_the_home_network() {
        for ip in [
            "127.0.0.1",
            "192.168.1.20",
            "10.0.0.4",
            "172.16.4.2",
            "169.254.1.2",
            "::1",
            "fe80::1234",
            "fd12:3456::1",
        ] {
            let ip: IpAddr = ip.parse().unwrap();
            assert_eq!(
                location_for_with_db(ip, None, None),
                "your home network",
                "{ip}"
            );
        }
    }

    #[test]
    fn the_lunas_own_wan_address_is_the_home_network() {
        let client: IpAddr = "203.0.113.9".parse().unwrap();
        let wan: IpAddr = "203.0.113.9".parse().unwrap();
        assert_eq!(
            location_for_with_db(client, Some(wan), None),
            "your home network"
        );
        let other: IpAddr = "203.0.113.10".parse().unwrap();
        assert_eq!(
            location_for_with_db(other, Some(wan), None),
            "an unknown location"
        );
    }

    #[test]
    fn a_missing_database_is_an_unknown_location() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing.mmdb");
        let public: IpAddr = "203.0.113.9".parse().unwrap();
        assert_eq!(
            location_for_with_db(public, None, Some(&missing)),
            "an unknown location"
        );
    }

    #[test]
    fn city_names_format_as_city_and_country() {
        assert_eq!(
            place_label(Some("Mumbai"), None, Some("India")).as_deref(),
            Some("Mumbai, India")
        );
        assert_eq!(
            place_label(None, Some("Ontario"), Some("Canada")).as_deref(),
            Some("Ontario, Canada")
        );
        assert_eq!(
            place_label(None, None, Some("Singapore")).as_deref(),
            Some("Singapore")
        );
        assert_eq!(
            place_label(Some("Singapore"), None, Some("Singapore")).as_deref(),
            Some("Singapore")
        );
        assert_eq!(place_label(None, None, None), None);
    }
}

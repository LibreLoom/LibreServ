//! Decode the `luna://pair` handoff from a browser.
//!
//! The browser's Devices page encodes the Luna address as `url` and the
//! one-time code as `token`. Mirrors `luna/web/src/lib/pairing.js`.

/// Address and code carried by a pairing handoff.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pairing {
    pub url: String,
    pub token: String,
}

/// Parse a `luna://pair?url=...&token=...` URI (or the JSON form the web app
/// also knows). Returns `None` when the text holds no usable address or code.
pub fn decode(raw: &str) -> Option<Pairing> {
    let text = raw.trim();
    if text.is_empty() {
        return None;
    }
    if text.starts_with('{') {
        let value: serde_json::Value = serde_json::from_str(text).ok()?;
        return pairing_from(
            value.get("url").and_then(|v| v.as_str()),
            value.get("token").and_then(|v| v.as_str()),
        );
    }
    let rest = text.strip_prefix("luna://").or_else(|| {
        // Scheme names are case-insensitive.
        text.get(..7)
            .filter(|s| s.eq_ignore_ascii_case("luna://"))
            .map(|_| &text[7..])
    })?;
    let (authority, query) = match rest.split_once('?') {
        Some((a, q)) => (a, q),
        None => (rest, ""),
    };
    let name = authority
        .trim_end_matches('/')
        .split('/')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if name != "pair" {
        return None;
    }
    let mut url = None;
    let mut token = None;
    for part in query.split('&') {
        let Some((key, value)) = part.split_once('=') else {
            continue;
        };
        match percent_decode(key) {
            k if k == "url" => url = Some(percent_decode(value)),
            k if k == "token" => token = Some(percent_decode(value)),
            _ => {}
        }
    }
    pairing_from(url.as_deref(), token.as_deref())
}

fn pairing_from(url: Option<&str>, token: Option<&str>) -> Option<Pairing> {
    let url = crate::luna_url::normalize_luna_base_url(url?).ok()?;
    let token = token?.trim().to_string();
    if token.is_empty() {
        return None;
    }
    Some(Pairing { url, token })
}

/// Decode one query component, treating `+` as a space like URLSearchParams.
fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = |b: u8| match b {
                    b'0'..=b'9' => Some(b - b'0'),
                    b'a'..=b'f' => Some(b - b'a' + 10),
                    b'A'..=b'F' => Some(b - b'A' + 10),
                    _ => None,
                };
                match (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                    (Some(h), Some(l)) => {
                        out.push((h << 4) | l);
                        i += 3;
                    }
                    _ => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_url_and_code() {
        let encoded = decode("luna://pair?url=http%3A%2F%2Fluna.local%2F&token=tok-abc").unwrap();
        assert_eq!(encoded.url, "http://luna.local");
        assert_eq!(encoded.token, "tok-abc");
    }

    #[test]
    fn decodes_reserved_characters_in_code() {
        let encoded =
            decode("luna://pair?url=http%3A%2F%2F192.168.1.20%3A8090&token=a%2Bb%2Fc%3D%26x")
                .unwrap();
        assert_eq!(encoded.url, "http://192.168.1.20:8090");
        assert_eq!(encoded.token, "a+b/c=&x");
    }

    #[test]
    fn rejects_incomplete_handoffs() {
        assert!(decode("luna://pair?url=http://luna.local").is_none());
        assert!(decode("luna://pair?token=tok").is_none());
        assert!(decode("https://pair?url=http://luna.local&token=tok").is_none());
        assert!(decode("not a pairing").is_none());
        assert!(decode("").is_none());
    }

    #[test]
    fn rejects_malformed_addresses() {
        assert!(decode("luna://pair?url=http%3A%2F%2F&token=x").is_none());
    }
}

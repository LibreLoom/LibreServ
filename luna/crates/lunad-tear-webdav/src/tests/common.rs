//! Shared helpers for the WebDAV Tear tests.

use base64::Engine as _;
use lunad_tear_host::Request;
use serde_json::Value;
use tear_host::Failure;

pub const HOST: &str = "luna";
pub const DRIVE: &str = "photos";

/// `Authorization: Basic ...` from a username and password.
pub fn basic_auth(user: &str, password: &str) -> String {
    let encoded = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{password}"));
    format!("Basic {encoded}")
}

pub fn bearer(token: &str) -> String {
    format!("Bearer {token}")
}

/// Extract the first value of a response header (names are lowercased in Reply).
pub fn header<'a>(reply: &'a Value, name: &str) -> Option<&'a str> {
    reply
        .get("headers")?
        .get(name)?
        .as_array()?
        .first()?
        .as_str()
}

pub fn status(reply: &Value) -> u16 {
    reply
        .get("status")
        .and_then(Value::as_u64)
        .map(|v| v as u16)
        .unwrap_or(0)
}

pub fn expect_status(reply: &Value, expected: u16, name: &str) -> Result<(), Failure> {
    let got = status(reply);
    if got != expected {
        return Err(Failure::assert(
            name,
            format!("expected HTTP {expected}, got {got}: {reply}"),
        ));
    }
    Ok(())
}

pub fn expect_status_in(reply: &Value, allowed: &[u16], name: &str) -> Result<(), Failure> {
    let got = status(reply);
    if !allowed.contains(&got) {
        return Err(Failure::assert(
            name,
            format!("expected one of {allowed:?}, got {got}: {reply}"),
        ));
    }
    Ok(())
}

pub fn expect_body_str(reply: &Value, expected: &str, name: &str) -> Result<(), Failure> {
    let got = reply.get("body").and_then(Value::as_str);
    if got != Some(expected) {
        return Err(Failure::assert(
            name,
            format!("expected body {expected:?}, got {got:?}"),
        ));
    }
    Ok(())
}

pub fn expect_error_contains(reply: &Value, needle: &str, name: &str) -> Result<(), Failure> {
    let text = reply
        .get("body")
        .and_then(|b| b.get("error"))
        .and_then(Value::as_str)
        .or_else(|| reply.get("body").and_then(Value::as_str))
        .unwrap_or("");
    if !text.contains(needle) {
        return Err(Failure::assert(
            name,
            format!("expected error containing {needle:?}, got {text:?}"),
        ));
    }
    Ok(())
}

/// Request without any browser session cookie attached.
pub fn anonymous(req: Request) -> Request {
    req.as_client("anonymous-no-session")
}

/// A device-token creation request for the seeded Admin session.
pub fn mint_token(name: &str, files: bool, extra: Value) -> Request {
    let mut body = serde_json::json!({ "name": name, "files": files });
    if let Value::Object(extra) = extra {
        for (k, v) in extra {
            body[k] = v;
        }
    }
    Request::post("/api/v1/device-tokens", body).as_client("admin")
}

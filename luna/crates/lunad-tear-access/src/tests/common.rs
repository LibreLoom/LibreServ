//! Shared assertions for the access Tear tests.

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use tear_host::{Failure, Sent};

use lunad_tear_host::Request;

const ACTION_HEADER: &str = "x-tear-action";

/// Put the semantic action name on the request headers so `reply` can tell
/// which action a host reply belongs to (the host action is the `Request`).
pub fn tag_request<A: Serialize>(req: Request, action: &A) -> Request {
    let tag = serde_json::to_value(action)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default();
    req.header(ACTION_HEADER, tag)
}

/// Recover the semantic action from the sent request's tag header.
pub fn decode_sent_action<A: DeserializeOwned>(sent: &Sent) -> Result<A, Failure> {
    let tag = sent.action["headers"][ACTION_HEADER]
        .as_str()
        .ok_or_else(|| Failure::assert("action", format!("missing action tag: {}", sent.action)))?;
    serde_json::from_value(Value::String(tag.to_owned()))
        .map_err(|e| Failure::assert("action", format!("bad action tag {tag:?}: {e}")))
}

pub fn status(reply: &Value) -> u16 {
    reply["status"].as_u64().unwrap_or(0) as u16
}

pub fn expect_status(reply: &Value, expected: u16, tag: &str) -> Result<(), Failure> {
    let got = status(reply);
    if got != expected {
        return Err(Failure::assert(
            tag.to_owned(),
            format!("expected HTTP {expected}, got {got}: {reply}"),
        ));
    }
    Ok(())
}

pub fn expect_status_in(reply: &Value, allowed: &[u16], tag: &str) -> Result<(), Failure> {
    let got = status(reply);
    if !allowed.contains(&got) {
        return Err(Failure::assert(
            tag.to_owned(),
            format!("expected HTTP in {allowed:?}, got {got}: {reply}"),
        ));
    }
    Ok(())
}

pub fn expect_text(reply: &Value, expected: &str, tag: &str) -> Result<(), Failure> {
    expect_status(reply, 200, tag)?;
    let got = reply["body"].as_str().unwrap_or("");
    if got != expected {
        return Err(Failure::assert(
            tag.to_owned(),
            format!("expected body {expected:?}, got {got:?}: {reply}"),
        ));
    }
    Ok(())
}

pub fn expect_field_str(
    value: &Value,
    field: &str,
    expected: &str,
    tag: &str,
) -> Result<(), Failure> {
    let got = value[field].as_str().unwrap_or("");
    if got != expected {
        return Err(Failure::assert(
            tag.to_owned(),
            format!("expected {field}={expected:?}, got {got:?}: {value}"),
        ));
    }
    Ok(())
}

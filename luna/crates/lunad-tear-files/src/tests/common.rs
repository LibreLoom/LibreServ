//! Shared helpers for the files Tear tests: request builders, reply checks and
//! small on-disk assertions against the live mock drive.

use lunad_tear_host::{LunaApp, Request};
use serde::Serialize;
use serde_json::Value;
use tear_host::Failure;

/// Percent-encode a query-string value (slash, space, percent, etc).
pub fn enc(value: &str) -> String {
    let mut out = String::new();
    for b in value.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub fn json_body(reply: &Value) -> &Value {
    &reply["body"]
}

pub fn status(reply: &Value) -> u64 {
    reply["status"].as_u64().unwrap_or(u64::MAX)
}

pub fn expect_status(name: &str, reply: &Value, expected: u64) -> Result<(), Failure> {
    let got = status(reply);
    if got != expected {
        return Err(Failure::assert(
            name,
            format!("expected HTTP {expected}, got HTTP {got}: {reply}"),
        ));
    }
    Ok(())
}

/// Compare two JSON-serializable values by value.
pub fn expect_eq(
    name: &str,
    observed: impl Serialize,
    expected: impl Serialize,
) -> Result<(), Failure> {
    let observed = serde_json::to_value(observed)
        .map_err(|e| Failure::assert(name, format!("observed value isn't JSON: {e}")))?;
    let expected = serde_json::to_value(expected)
        .map_err(|e| Failure::assert(name, format!("expected value isn't JSON: {e}")))?;
    if observed != expected {
        return Err(Failure::mismatch(name, expected, observed));
    }
    Ok(())
}

pub fn list(path: &str, client: &str) -> Request {
    Request::get(format!("/api/v1/drives/photos/files?path={}", enc(path))).as_client(client)
}

pub fn stat(path: &str, client: &str) -> Request {
    Request::get(format!(
        "/api/v1/drives/photos/files/stat?path={}",
        enc(path)
    ))
    .as_client(client)
}

pub fn content(path: &str, client: &str) -> Request {
    Request::get(format!(
        "/api/v1/drives/photos/files/content?path={}",
        enc(path)
    ))
    .as_client(client)
}

pub fn delete(path: &str, client: &str) -> Request {
    Request::delete(format!("/api/v1/drives/photos/files?path={}", enc(path))).as_client(client)
}

pub fn mkdir(path: &str, client: &str) -> Request {
    Request::post(
        "/api/v1/drives/photos/files/mkdir",
        serde_json::json!({ "path": path }),
    )
    .as_client(client)
}

pub fn create(path: &str, client: &str) -> Request {
    Request::post(
        "/api/v1/drives/photos/files/create",
        serde_json::json!({ "path": path }),
    )
    .as_client(client)
}

pub fn rename(path: &str, new_name: &str, client: &str) -> Request {
    Request::post(
        "/api/v1/drives/photos/files/rename",
        serde_json::json!({ "path": path, "new_name": new_name }),
    )
    .as_client(client)
}

pub fn restore(path: &str, dest: &str, client: &str) -> Request {
    Request::post(
        "/api/v1/drives/photos/files/restore",
        serde_json::json!({ "path": path, "dest": dest }),
    )
    .as_client(client)
}

pub fn purge(path: &str, client: &str) -> Request {
    Request::post(
        "/api/v1/drives/photos/files/purge",
        serde_json::json!({ "path": path }),
    )
    .as_client(client)
}

pub fn disk_file(app: &LunaApp, rel: &str) -> Result<Option<Vec<u8>>, Failure> {
    match app.read_file(rel) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(Failure::assert(
            "disk-read",
            format!("could not read drive path {rel:?}: {e}"),
        )),
    }
}

pub fn expect_disk_file(
    name: &str,
    app: &LunaApp,
    rel: &str,
    expected: Option<&[u8]>,
) -> Result<(), Failure> {
    let got = disk_file(app, rel)?;
    let wanted = expected.map(|b| b.to_vec());
    if got != wanted {
        return Err(Failure::assert(
            name,
            format!("drive path {rel:?} expected {wanted:?}, got {got:?}"),
        ));
    }
    Ok(())
}

pub fn expect_disk_dir(name: &str, app: &LunaApp, rel: &str, is_dir: bool) -> Result<(), Failure> {
    let path = app
        .drive_path(rel)
        .map_err(|e| Failure::assert(name, format!("bad drive path {rel:?}: {e}")))?;
    let got = path.is_dir();
    if got != is_dir {
        return Err(Failure::assert(
            name,
            format!("drive path {rel:?} is_dir expected {is_dir}, got {got}"),
        ));
    }
    Ok(())
}

pub fn disk_marker(app: &LunaApp, folder: &str, marker: &str) -> Result<bool, Failure> {
    let rel = format!("{folder}/{marker}");
    Ok(disk_file(app, &rel)?.is_some())
}

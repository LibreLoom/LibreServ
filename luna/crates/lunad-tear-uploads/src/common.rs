//! Shared request builders and snapshot readers for the uploads Tear tests.

use lunad_tear_host::{Body, Method, Request};
use serde_json::{Map, Value, json};
use tear_host::{Failure, World};

pub fn create(client: &str, body: Value) -> Request {
    Request::post("/api/v1/uploads", body).as_client(client)
}

pub fn chunk(client: &str, id: &str, range: &str, bytes: &[u8]) -> Request {
    Request::new(Method::Put, format!("/api/v1/uploads/{id}"))
        .bytes(bytes.to_vec())
        .header("content-range", range)
        .as_client(client)
}

pub fn chunk_without_range(client: &str, id: &str, bytes: &[u8]) -> Request {
    Request::new(Method::Put, format!("/api/v1/uploads/{id}"))
        .bytes(bytes.to_vec())
        .as_client(client)
}

pub fn complete(client: &str, id: &str, query: &str) -> Request {
    Request::new(
        Method::Post,
        format!("/api/v1/uploads/{id}/complete{query}"),
    )
    .as_client(client)
}

pub fn cancel(client: &str, id: &str) -> Request {
    Request::delete(format!("/api/v1/uploads/{id}")).as_client(client)
}

pub fn grant_path(client: &str, user_id: &str, path: &str, caps: &str) -> Request {
    Request::post(
        "/api/v1/access/members",
        json!({
            "kind": "path",
            "drive_id": "photos",
            "path": path,
            "user_id": user_id,
            "caps": caps,
        }),
    )
    .as_client(client)
}

pub fn status(reply: &Value) -> u64 {
    reply["status"].as_u64().unwrap_or(0)
}

pub fn assert_status(name: &str, reply: &Value, expected: u16) -> Result<(), Failure> {
    let got = status(reply);
    if got != expected as u64 {
        return Err(Failure::assert(
            name,
            format!("expected HTTP {expected}, got {got}: {}", reply["body"]),
        ));
    }
    Ok(())
}

pub fn assert_status_in(name: &str, reply: &Value, expected: &[u16]) -> Result<u16, Failure> {
    let got = status(reply);
    if !expected.contains(&(got as u16)) {
        return Err(Failure::assert(
            name,
            format!("expected one of {expected:?}, got {got}: {}", reply["body"]),
        ));
    }
    Ok(got as u16)
}

pub fn request_bytes(request: &Request) -> Option<&[u8]> {
    match request.body.as_ref()? {
        Body::Bytes(bytes) => Some(bytes.as_slice()),
        Body::Json(_) => None,
    }
}

pub fn snapshot_files<S>(w: &World<'_, S>) -> Map<String, Value> {
    w.snapshot("luna")
        .and_then(|snap| snap.get("files"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

pub fn snapshot_uploads<S>(w: &World<'_, S>) -> Vec<Value> {
    w.snapshot("luna")
        .and_then(|snap| snap.get("uploads"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

pub fn upload_rows_with_id(rows: &[Value], id: &str) -> Vec<Value> {
    rows.iter()
        .filter(|row| row["id"].as_str() == Some(id))
        .cloned()
        .collect()
}

/// Internal upload staging files are named `*-upload.<id>.part` or `*.part`.
pub fn upload_part_keys(files: &Map<String, Value>) -> Vec<String> {
    files
        .keys()
        .filter(|key| key.ends_with(".part") || key.contains("-upload."))
        .cloned()
        .collect()
}

//! Shared request builders and reply assertions for the forms Tear tests.

use lunad_tear_host::{LunaApp, Request};
use serde_json::{Value, json};
use tear_host::{Failure, World};

pub fn status(reply: &Value) -> u64 {
    reply["status"].as_u64().unwrap_or(0)
}

pub fn body(reply: &Value) -> &Value {
    &reply["body"]
}

pub fn expect_status(reply: &Value, want: u64, name: &str) -> Result<(), Failure> {
    let got = status(reply);
    if got != want {
        return Err(Failure::assert(
            name,
            format!("expected HTTP {want}, got {got}: {reply}"),
        ));
    }
    Ok(())
}

pub fn expect_error_contains(reply: &Value, needle: &str, name: &str) -> Result<(), Failure> {
    let err = body(reply)["error"].as_str().unwrap_or("");
    if !err.contains(needle) {
        return Err(Failure::assert(
            name,
            format!("expected error containing {needle:?}, got {reply}"),
        ));
    }
    Ok(())
}

pub fn expect_error_equals(reply: &Value, want: &str, name: &str) -> Result<(), Failure> {
    let err = body(reply)["error"].as_str().unwrap_or("");
    if err != want {
        return Err(Failure::assert(
            name,
            format!("expected error {want:?}, got {reply}"),
        ));
    }
    Ok(())
}

pub fn expect_json_str<'a>(value: &'a Value, key: &str, name: &str) -> Result<&'a str, Failure> {
    value[key]
        .as_str()
        .ok_or_else(|| Failure::assert(name, format!("expected string {key:?} in {value}")))
}

pub fn expect_u64(value: &Value, key: &str, name: &str) -> Result<u64, Failure> {
    value[key]
        .as_u64()
        .ok_or_else(|| Failure::assert(name, format!("expected number {key:?} in {value}")))
}

pub fn upload_request(query: &str, filename: &str, bytes: &[u8]) -> Request {
    let boundary = "----luna-tear-forms-boundary";
    let mut raw = Vec::new();
    raw.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        )
        .as_bytes(),
    );
    raw.extend_from_slice(bytes);
    raw.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    let path = if query.is_empty() {
        "/api/v1/drives/photos/files/upload".to_owned()
    } else {
        format!("/api/v1/drives/photos/files/upload?{query}")
    };
    Request::new(lunad_tear_host::Method::Post, path)
        .bytes(raw)
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .as_client("admin")
}

pub fn upload_form_request(filename: &str, doc: &Value, overwrite: bool) -> Request {
    let bytes = serde_json::to_vec(doc).expect("form document is JSON");
    let query = if overwrite {
        "path=&overwrite=1"
    } else {
        "path="
    };
    upload_request(query, filename, &bytes)
}

pub fn create_link_request(filename: &str, caps: &str) -> Request {
    Request::post(
        "/api/v1/access/links",
        json!({
            "kind": "file",
            "drive_id": "photos",
            "path": filename,
            "caps": caps,
        }),
    )
    .as_client("admin")
}

pub fn grant_member_request(filename: &str, caps: &str) -> Request {
    Request::post(
        "/api/v1/access/members",
        json!({
            "kind": "path",
            "drive_id": "photos",
            "path": filename,
            "user_id": lunad_tear_host::MEMBER_ID,
            "caps": caps,
        }),
    )
    .as_client("admin")
}

pub fn respond_file_request(
    token: &str,
    question_id: Option<&str>,
    filename: &str,
    bytes: &[u8],
    client: &str,
) -> Request {
    let boundary = "----luna-tear-forms-respond";
    let mut raw = Vec::new();
    if let Some(id) = question_id {
        raw.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"question_id\"\r\n\r\n{id}\r\n"
            )
            .as_bytes(),
        );
    }
    raw.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        )
        .as_bytes(),
    );
    raw.extend_from_slice(bytes);
    raw.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    Request::new(
        lunad_tear_host::Method::Post,
        format!("/s/{token}/respond-file"),
    )
    .bytes(raw)
    .header(
        "content-type",
        format!("multipart/form-data; boundary={boundary}"),
    )
    .as_client(client)
}

pub fn submit_request(token: &str, answers: Value, client: &str) -> Request {
    Request::post(format!("/s/{token}/respond"), json!({ "answers": answers })).as_client(client)
}

pub fn submit_edit_request(
    token: &str,
    answers: Value,
    client: &str,
    edit_token: &str,
    response_id: &str,
) -> Request {
    Request::post(
        format!("/s/{token}/respond"),
        json!({
            "answers": answers,
            "edit_token": edit_token,
            "response_id": response_id,
        }),
    )
    .as_client(client)
}

/// Flush the drive's RAM-cached uploads after a successful HTTP upload so the
/// next form route reads the file from disk. Form routes resolve paths from
/// the drive, not from the dirty overlay.
pub fn flush_drive_uploads<S>(w: &World<'_, S>) -> Result<(), Failure> {
    let app = w.app::<LunaApp>("luna");
    app.state()
        .ram_cache
        .flush_drive_dirty("photos", app.drive_root())
        .map_err(|e| Failure::assert("flush-drive", format!("could not flush uploads: {e}")))
}

pub fn is_file_upload(request: &Request) -> bool {
    request
        .path
        .starts_with("/api/v1/drives/photos/files/upload")
}

pub fn snapshot_files(snapshot: &Value) -> Option<&serde_json::Map<String, Value>> {
    snapshot.get("files").and_then(Value::as_object)
}

pub fn has_file_ending(snapshot: &Value, suffix: &str) -> bool {
    snapshot_files(snapshot).is_some_and(|files| {
        files
            .iter()
            .any(|(path, entry)| path.ends_with(suffix) && entry["kind"].as_str() == Some("file"))
    })
}

pub fn has_file_named(snapshot: &Value, name: &str) -> bool {
    snapshot_files(snapshot).is_some_and(|files| {
        files.iter().any(|(path, entry)| {
            (path == name || path.ends_with(&format!("/{name}")))
                && entry["kind"].as_str() == Some("file")
        })
    })
}

pub fn has_pending_file(snapshot: &Value, name: &str) -> bool {
    snapshot_files(snapshot).is_some_and(|files| {
        files.iter().any(|(path, entry)| {
            path.ends_with(&format!("/pending/{name}")) && entry["kind"].as_str() == Some("file")
        })
    })
}

pub fn has_sent_file(snapshot: &Value, name: &str) -> bool {
    snapshot_files(snapshot).is_some_and(|files| {
        files.iter().any(|(path, entry)| {
            path.ends_with(&format!("/{name}"))
                && !path.contains("/pending/")
                && entry["kind"].as_str() == Some("file")
        })
    })
}

//! Concurrent uploads with the same target name: both sessions race to finish
//! with `keep_both`, and whichever complete replies succeed must land distinct
//! names with their own bytes and never touch the original file.

use std::collections::BTreeSet;

use lunad_tear_host::{LunaApp, LunaHost, Method, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use crate::common::{
    assert_status, assert_status_in, cancel, chunk, complete, create, request_bytes,
    snapshot_files, snapshot_uploads, upload_part_keys, upload_rows_with_id,
};

const PAYLOADS: [&str; 4] = ["ONE!", "TWO!", "THR!", "FOU!"];

#[derive(Clone, Debug, Serialize)]
pub struct Session {
    id: String,
    payload: String,
    chunked: bool,
    status: String,
    final_name: Option<String>,
    complete_ok: u32,
}

#[derive(Clone, Debug, Serialize)]
pub struct ConcurrentState {
    sessions: Vec<Session>,
}

pub struct UploadConcurrentSameName;

fn id_from_path(path: &str) -> Option<&str> {
    path.strip_prefix("/api/v1/uploads/")?.split('/').next()
}

impl Test for UploadConcurrentSameName {
    type State = ConcurrentState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "upload-concurrent-same-name".to_owned(),
            description: Some(
                "two concurrent uploads of the same name complete with keep_both without overwriting the original or each other"
                    .to_owned(),
            ),
            max_steps: Some(20),
            bug: None,
            services: None,
            hosts: vec!["luna".to_owned()],
            concurrency: Some(2),
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host(
            "luna",
            LunaHost::seeded_with_files(vec![("race.bin".into(), b"base".to_vec())]),
        )
    }

    fn state(&self) -> ConcurrentState {
        ConcurrentState {
            sessions: Vec::new(),
        }
    }

    fn choices(&self, w: &World<'_, ConcurrentState>) -> Vec<Choice<Request>> {
        let st = &*w.state;
        if st.sessions.len() < 2 {
            return vec![Choice::exact(create(
                "admin",
                json!({
                    "drive_id":"photos",
                    "name":"race.bin",
                    "size":4,
                    "on_conflict":"keep_both"
                }),
            ))];
        }
        let chunks: Vec<Choice<Request>> = st
            .sessions
            .iter()
            .filter(|s| !s.chunked)
            .map(|s| Choice::exact(chunk("admin", &s.id, "bytes 0-3/4", s.payload.as_bytes())))
            .collect();
        if !chunks.is_empty() {
            return chunks;
        }
        let completes: Vec<Choice<Request>> = st
            .sessions
            .iter()
            .filter(|s| s.status == "active")
            .map(|s| Choice::exact(complete("admin", &s.id, "?keep_both=1")))
            .collect();
        if !completes.is_empty() {
            return completes;
        }
        if let Some(s) = st.sessions.iter().find(|s| s.status == "failed") {
            return vec![Choice::exact(cancel("admin", &s.id))];
        }
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, ConcurrentState>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, ConcurrentState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let req = sent.decode::<Request>()?;
        let st = &mut *w.state;
        match (req.method, req.path.as_str()) {
            (Method::Post, "/api/v1/uploads") => {
                assert_status("create-status", &reply, 200)?;
                let id = reply["body"]["upload_id"]
                    .as_str()
                    .ok_or_else(|| {
                        Failure::assert("create-id", format!("no upload_id: {}", reply["body"]))
                    })?
                    .to_string();
                let index = st.sessions.len();
                let payload = PAYLOADS.get(index).ok_or_else(|| {
                    Failure::assert("too-many-sessions", format!("unexpected session #{index}"))
                })?;
                st.sessions.push(Session {
                    id,
                    payload: (*payload).to_string(),
                    chunked: false,
                    status: "active".to_string(),
                    final_name: None,
                    complete_ok: 0,
                });
            }
            (Method::Put, path) => {
                let id = id_from_path(path).ok_or_else(|| {
                    Failure::assert("chunk-path", format!("bad chunk path {path}"))
                })?;
                assert_status("chunk-status", &reply, 200)?;
                let bytes = request_bytes(&req)
                    .ok_or_else(|| Failure::assert("chunk-body", "chunk has no raw bytes"))?;
                let session = st
                    .sessions
                    .iter_mut()
                    .find(|s| s.id == id)
                    .ok_or_else(|| Failure::assert("chunk-session", format!("unknown {id}")))?;
                if bytes != session.payload.as_bytes() {
                    return Err(Failure::assert(
                        "chunk-payload",
                        "chunk bytes do not match session payload",
                    ));
                }
                if reply["body"]["received"] != 4 {
                    return Err(Failure::assert(
                        "chunk-received",
                        format!("expected received 4: {}", reply["body"]),
                    ));
                }
                session.chunked = true;
            }
            (Method::Post, path)
                if path
                    .split('?')
                    .next()
                    .unwrap_or(path)
                    .ends_with("/complete") =>
            {
                let id = id_from_path(path).ok_or_else(|| {
                    Failure::assert("complete-path", format!("bad complete path {path}"))
                })?;
                let code = assert_status_in("complete-status", &reply, &[200, 404, 409])?;
                let session =
                    st.sessions.iter_mut().find(|s| s.id == id).ok_or_else(|| {
                        Failure::assert("complete-session", format!("unknown {id}"))
                    })?;
                if code == 200 {
                    let body = &reply["body"];
                    let name = body["name"]
                        .as_str()
                        .ok_or_else(|| {
                            Failure::assert("complete-name", format!("no name: {body}"))
                        })?
                        .to_string();
                    if name == "race.bin" || body["size"] != 4 || body["kind"] != "file" {
                        return Err(Failure::assert(
                            "complete-shape",
                            format!("keep_both complete installed unexpected entry: {body}"),
                        ));
                    }
                    session.final_name = Some(name);
                    session.complete_ok += 1;
                    session.status = "completed".to_string();
                } else if session.status != "completed" {
                    session.status = "failed".to_string();
                }
            }
            (Method::Delete, path) => {
                let id = id_from_path(path).ok_or_else(|| {
                    Failure::assert("cancel-path", format!("bad cancel path {path}"))
                })?;
                assert_status_in("cancel-status", &reply, &[200, 404])?;
                let session =
                    st.sessions.iter_mut().find(|s| s.id == id).ok_or_else(|| {
                        Failure::assert("cancel-session", format!("unknown {id}"))
                    })?;
                session.status = "cancelled".to_string();
            }
            _ => {
                return Err(Failure::assert(
                    "unexpected-request",
                    format!("unexpected action {} {}", req.path, reply["status"]),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, ConcurrentState>) -> Result<(), Failure> {
        let st = &*w.state;
        let app = w.app::<LunaApp>("luna");
        let files = snapshot_files(w);
        let uploads = snapshot_uploads(w);

        let base = app
            .read_file("race.bin")
            .map_err(|e| Failure::assert("base-exists", format!("race.bin missing: {e}")))?;
        if base != b"base" {
            return Err(Failure::assert(
                "base-kept",
                format!("original race.bin changed to {base:?}"),
            ));
        }

        let mut expected_names: BTreeSet<String> = BTreeSet::new();
        expected_names.insert("race.bin".to_string());
        let mut seen_final: BTreeSet<String> = BTreeSet::new();
        let mut completed = 0usize;

        for session in &st.sessions {
            if session.complete_ok > 1 {
                return Err(Failure::assert(
                    "single-complete",
                    format!(
                        "session {} completed {} times",
                        session.id, session.complete_ok
                    ),
                ));
            }
            if let Some(name) = session.final_name.as_deref() {
                completed += 1;
                if !seen_final.insert(name.to_string()) {
                    return Err(Failure::assert(
                        "distinct-names",
                        format!("two uploads completed under {name}"),
                    ));
                }
                expected_names.insert(name.to_string());
                let bytes = app.read_file(name).map_err(|e| {
                    Failure::assert("completed-file", format!("{name} missing: {e}"))
                })?;
                if bytes != session.payload.as_bytes() {
                    return Err(Failure::assert(
                        "completed-bytes",
                        format!(
                            "{name} holds {bytes:?}, expected payload {:?}",
                            session.payload
                        ),
                    ));
                }
            }
            if session.status == "completed" || session.status == "cancelled" {
                if !upload_rows_with_id(&uploads, &session.id).is_empty() {
                    return Err(Failure::assert(
                        "session-row-removed",
                        format!(
                            "upload row {} survived {}: {uploads:?}",
                            session.id, session.status
                        ),
                    ));
                }
            }
        }

        let mut actual_names: BTreeSet<String> = BTreeSet::new();
        for key in files.keys() {
            let leaf = key.rsplit('/').next().unwrap_or(key);
            if leaf.starts_with("race") && leaf.ends_with(".bin") {
                actual_names.insert(leaf.to_string());
            }
        }
        if actual_names != expected_names {
            return Err(Failure::assert(
                "race-file-set",
                format!("race files are {actual_names:?}, expected {expected_names:?}"),
            ));
        }

        let done = st.sessions.len() >= 2
            && st.sessions.iter().all(|s| s.chunked)
            && st
                .sessions
                .iter()
                .all(|s| s.status == "completed" || s.status == "cancelled");
        if done {
            if completed == 0 {
                return Err(Failure::assert(
                    "some-completed",
                    "no concurrent upload completed",
                ));
            }
            let parts = upload_part_keys(&files);
            if !parts.is_empty() {
                return Err(Failure::assert(
                    "no-parts",
                    format!("upload temp files survived: {parts:?}"),
                ));
            }
            if !uploads.is_empty() {
                return Err(Failure::assert(
                    "uploads-empty",
                    format!("upload rows remain: {uploads:?}"),
                ));
            }
        }
        Ok(())
    }
}

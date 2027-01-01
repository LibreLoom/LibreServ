//! Full resumable upload lifecycle: out-of-order chunks, overlapping retries,
//! checksummed completion, and cancellation.

use lunad_tear_host::{LunaApp, LunaHost, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use crate::common::{
    assert_status, cancel, chunk, complete, create, snapshot_files, snapshot_uploads, status,
    upload_part_keys, upload_rows_with_id,
};

const DATA: &[u8] = b"ABCDEFG";

fn chunk_plan() -> Vec<(&'static str, &'static [u8], u64)> {
    vec![
        ("bytes 3-5/7", b"DEF", 6),
        ("bytes 0-2/7", b"ABC", 6),
        ("bytes 0-1/7", b"AB", 6),
        ("bytes 2-4/7", b"CDE", 6),
        ("bytes 6-6/7", b"G", 7),
        ("bytes 3-5/7", b"DEF", 7),
    ]
}

fn hash_of(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

#[derive(Clone, Debug, Serialize)]
pub struct LifecycleState {
    stage: u32,
    upload_id: Option<String>,
    cancel_id: Option<String>,
    chunk_ix: usize,
    completed_id: Option<String>,
    cancelled: bool,
}

pub struct UploadLifecycle;

impl Test for UploadLifecycle {
    type State = LifecycleState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "upload-lifecycle-resume".to_owned(),
            description: Some(
                "resumable upload accepts out-of-order and overlapping chunks, verifies the hash on complete, and cancel removes temp data"
                    .to_owned(),
            ),
            max_steps: Some(20),
            bug: None,
            services: None,
            hosts: vec!["luna".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", LunaHost::seeded())
    }

    fn state(&self) -> LifecycleState {
        LifecycleState {
            stage: 0,
            upload_id: None,
            cancel_id: None,
            chunk_ix: 0,
            completed_id: None,
            cancelled: false,
        }
    }

    fn choices(&self, w: &World<'_, LifecycleState>) -> Vec<Choice<Request>> {
        let st = &*w.state;
        match st.stage {
            0 => vec![Choice::exact(create(
                "admin",
                json!({"drive_id":"photos","name":"resume.bin","size":7}),
            ))],
            1 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                let plan = chunk_plan();
                let Some((range, bytes, _)) = plan.get(st.chunk_ix) else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk("admin", id, range, bytes))]
            }
            2 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(complete(
                    "admin",
                    id,
                    &format!("?hash={}", hash_of(DATA)),
                ))]
            }
            3 => vec![Choice::exact(create(
                "admin",
                json!({"drive_id":"photos","name":"temp.bin","size":4}),
            ))],
            4 => {
                let Some(id) = st.cancel_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk("admin", id, "bytes 0-3/4", b"data"))]
            }
            5 => {
                let Some(id) = st.cancel_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(cancel("admin", id))]
            }
            6 => {
                let Some(id) = st.cancel_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk("admin", id, "bytes 0-3/4", b"data"))]
            }
            7 => {
                let Some(id) = st.cancel_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(cancel("admin", id))]
            }
            _ => Vec::new(),
        }
    }

    fn act(&self, w: &mut World<'_, LifecycleState>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, LifecycleState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let req = sent.decode::<Request>()?;
        let st = &mut *w.state;
        match (req.method, req.path.as_str()) {
            (lunad_tear_host::Method::Post, "/api/v1/uploads") => {
                assert_status("create-status", &reply, 200)?;
                let body = &reply["body"];
                let id = body["upload_id"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("create-id", format!("no upload_id: {body}")))?
                    .to_string();
                if body["received"] != 0 {
                    return Err(Failure::assert(
                        "create-received",
                        format!("new upload should start at 0: {body}"),
                    ));
                }
                match st.stage {
                    0 => {
                        if body["size"] != 7 || body["name"] != "resume.bin" {
                            return Err(Failure::assert(
                                "create-shape",
                                format!("unexpected create body: {body}"),
                            ));
                        }
                        st.upload_id = Some(id);
                        st.stage = 1;
                    }
                    3 => {
                        if body["size"] != 4 || body["name"] != "temp.bin" {
                            return Err(Failure::assert(
                                "cancel-create-shape",
                                format!("unexpected create body: {body}"),
                            ));
                        }
                        st.cancel_id = Some(id);
                        st.stage = 4;
                    }
                    other => {
                        return Err(Failure::assert(
                            "create-stage",
                            format!("unexpected create at stage {other}"),
                        ));
                    }
                }
            }
            (lunad_tear_host::Method::Put, path) if path.starts_with("/api/v1/uploads/") => {
                match st.stage {
                    1 => {
                        assert_status("chunk-status", &reply, 200)?;
                        let plan = chunk_plan();
                        let (_, _, expected_received) = plan[st.chunk_ix];
                        let id = st.upload_id.clone().unwrap_or_default();
                        let body = &reply["body"];
                        if body["upload_id"].as_str() != Some(id.as_str()) {
                            return Err(Failure::assert(
                                "chunk-id",
                                format!("reply names wrong upload: {body}"),
                            ));
                        }
                        if body["received"] != expected_received {
                            return Err(Failure::assert(
                                "chunk-received",
                                format!(
                                    "chunk {} should report received {expected_received}: {body}",
                                    st.chunk_ix
                                ),
                            ));
                        }
                        st.chunk_ix += 1;
                        if st.chunk_ix == plan.len() {
                            st.stage = 2;
                        }
                    }
                    4 => {
                        assert_status("cancel-chunk-status", &reply, 200)?;
                        if reply["body"]["received"] != 4 {
                            return Err(Failure::assert(
                                "cancel-chunk-received",
                                format!("expected received 4: {}", reply["body"]),
                            ));
                        }
                        st.stage = 5;
                    }
                    6 => {
                        assert_status("chunk-after-cancel", &reply, 404)?;
                        st.stage = 7;
                    }
                    other => {
                        return Err(Failure::assert(
                            "chunk-stage",
                            format!("unexpected chunk at stage {other}"),
                        ));
                    }
                }
            }
            (lunad_tear_host::Method::Post, path)
                if path
                    .split('?')
                    .next()
                    .unwrap_or(path)
                    .ends_with("/complete") =>
            {
                assert_status("complete-status", &reply, 200)?;
                let body = &reply["body"];
                if body["name"] != "resume.bin" || body["size"] != 7 || body["kind"] != "file" {
                    return Err(Failure::assert(
                        "complete-shape",
                        format!("unexpected complete body: {body}"),
                    ));
                }
                st.completed_id = st.upload_id.clone();
                st.stage = 3;
            }
            (lunad_tear_host::Method::Delete, _) => match st.stage {
                5 => {
                    assert_status("cancel-status", &reply, 200)?;
                    if reply["body"]["ok"] != true {
                        return Err(Failure::assert(
                            "cancel-body",
                            format!("expected ok true: {}", reply["body"]),
                        ));
                    }
                    st.cancelled = true;
                    st.stage = 6;
                }
                7 => {
                    assert_status("cancel-twice", &reply, 404)?;
                    st.stage = 8;
                }
                other => {
                    return Err(Failure::assert(
                        "cancel-stage",
                        format!("unexpected cancel at stage {other}"),
                    ));
                }
            },
            _ => {
                return Err(Failure::assert(
                    "unexpected-request",
                    format!("unexpected action {} {}", req.path, status(&reply)),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, LifecycleState>) -> Result<(), Failure> {
        let st = &*w.state;
        let app = w.app::<LunaApp>("luna");
        let files = snapshot_files(w);
        let uploads = snapshot_uploads(w);

        if st.stage >= 1 && st.upload_id.is_none() {
            return Err(Failure::assert(
                "upload-id",
                "stage advanced without upload id",
            ));
        }
        if st.stage >= 4 && st.cancel_id.is_none() {
            return Err(Failure::assert(
                "cancel-id",
                "cancel stage without upload id",
            ));
        }

        if let Some(id) = st.completed_id.as_deref() {
            let bytes = app
                .read_file("resume.bin")
                .map_err(|e| Failure::assert("resume-file", format!("resume.bin missing: {e}")))?;
            if bytes != DATA {
                return Err(Failure::assert(
                    "resume-bytes",
                    format!("resume.bin holds {bytes:?}, expected {DATA:?}"),
                ));
            }
            let entry = files.get("resume.bin").ok_or_else(|| {
                Failure::assert("resume-snapshot", "resume.bin missing from snapshot")
            })?;
            if entry["kind"] != "file" || entry["size"] != 7 {
                return Err(Failure::assert(
                    "resume-snapshot-shape",
                    format!("unexpected snapshot entry: {entry}"),
                ));
            }
            if entry["blake3"] != hash_of(DATA) {
                return Err(Failure::assert(
                    "resume-blake3",
                    format!("snapshot hash mismatch: {entry}"),
                ));
            }
            if !upload_rows_with_id(&uploads, id).is_empty() {
                return Err(Failure::assert(
                    "completed-row-removed",
                    format!("upload row {id} survived completion: {uploads:?}"),
                ));
            }
        }

        if st.cancelled {
            let cancel_id = st.cancel_id.as_deref().unwrap_or_default();
            if app.read_file("temp.bin").is_ok() {
                return Err(Failure::assert(
                    "cancel-no-file",
                    "cancelled upload installed temp.bin",
                ));
            }
            if files.contains_key("temp.bin") {
                return Err(Failure::assert(
                    "cancel-snapshot",
                    "cancelled upload appears in snapshot files",
                ));
            }
            if !upload_rows_with_id(&uploads, cancel_id).is_empty() {
                return Err(Failure::assert(
                    "cancel-row-removed",
                    format!("upload row {cancel_id} survived cancel: {uploads:?}"),
                ));
            }
        }

        if st.stage == 8 {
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
                    format!("upload rows remain after completion/cancel: {uploads:?}"),
                ));
            }
        }
        Ok(())
    }
}

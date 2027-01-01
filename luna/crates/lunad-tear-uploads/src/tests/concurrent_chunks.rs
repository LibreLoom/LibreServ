//! Concurrent chunks written to the same range of one upload must leave a
//! coherent final file matching one accepted payload, and completion installs
//! exactly that file.

use lunad_tear_host::{LunaApp, LunaHost, Method, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use crate::common::{
    assert_status, assert_status_in, cancel, chunk, complete, create, request_bytes,
    snapshot_files, snapshot_uploads, upload_part_keys, upload_rows_with_id,
};

#[derive(Clone, Debug, Serialize)]
pub struct ChunkRaceState {
    ids: Vec<String>,
    cancelled_extras: Vec<String>,
    tried_a: bool,
    tried_b: bool,
    accepted: Vec<String>,
    complete_name: Option<String>,
    complete_ok: u32,
}

pub struct UploadConcurrentChunks;

fn id_from_path(path: &str) -> Option<&str> {
    path.strip_prefix("/api/v1/uploads/")?.split('/').next()
}

impl Test for UploadConcurrentChunks {
    type State = ChunkRaceState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "upload-concurrent-chunks".to_owned(),
            description: Some(
                "two chunks racing over the same byte range settle to one accepted payload, and completion installs a coherent file"
                    .to_owned(),
            ),
            max_steps: Some(16),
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
        Hosts::new().host("luna", LunaHost::seeded())
    }

    fn state(&self) -> ChunkRaceState {
        ChunkRaceState {
            ids: Vec::new(),
            cancelled_extras: Vec::new(),
            tried_a: false,
            tried_b: false,
            accepted: Vec::new(),
            complete_name: None,
            complete_ok: 0,
        }
    }

    fn choices(&self, w: &World<'_, ChunkRaceState>) -> Vec<Choice<Request>> {
        let st = &*w.state;
        if st.ids.is_empty() {
            return vec![Choice::exact(create(
                "admin",
                json!({"drive_id":"photos","name":"chunk.bin","size":3}),
            ))];
        }
        let main = &st.ids[0];
        if !st.tried_a || !st.tried_b {
            let mut out = Vec::new();
            if !st.tried_a {
                out.push(Choice::exact(chunk("admin", main, "bytes 0-2/3", b"AAA")));
            }
            if !st.tried_b {
                out.push(Choice::exact(chunk("admin", main, "bytes 0-2/3", b"BBB")));
            }
            return out;
        }
        if st.complete_name.is_none() {
            return vec![Choice::exact(complete("admin", main, ""))];
        }
        if let Some(extra) = st
            .ids
            .iter()
            .skip(1)
            .find(|id| !st.cancelled_extras.contains(id))
        {
            return vec![Choice::exact(cancel("admin", extra))];
        }
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, ChunkRaceState>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, ChunkRaceState>,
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
                st.ids.push(id);
            }
            (Method::Put, path) => {
                let id = id_from_path(path).ok_or_else(|| {
                    Failure::assert("chunk-path", format!("bad chunk path {path}"))
                })?;
                assert_status("chunk-status", &reply, 200)?;
                let bytes = request_bytes(&req)
                    .ok_or_else(|| Failure::assert("chunk-body", "chunk has no raw bytes"))?;
                let payload = match bytes {
                    b"AAA" => {
                        st.tried_a = true;
                        "AAA".to_string()
                    }
                    b"BBB" => {
                        st.tried_b = true;
                        "BBB".to_string()
                    }
                    other => {
                        return Err(Failure::assert(
                            "chunk-payload",
                            format!("unexpected chunk bytes {other:?}"),
                        ));
                    }
                };
                if reply["body"]["upload_id"].as_str() != Some(id) {
                    return Err(Failure::assert(
                        "chunk-id",
                        format!("chunk reply names wrong upload: {}", reply["body"]),
                    ));
                }
                if reply["body"]["received"] != 3 {
                    return Err(Failure::assert(
                        "chunk-received",
                        format!("expected received 3: {}", reply["body"]),
                    ));
                }
                if id != st.ids[0] {
                    return Err(Failure::assert(
                        "chunk-main-only",
                        format!("chunk written to non-main session {id}"),
                    ));
                }
                st.accepted.push(payload);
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
                if id != st.ids[0] {
                    return Err(Failure::assert(
                        "complete-main-only",
                        format!("completed non-main session {id}"),
                    ));
                }
                let code = assert_status_in("complete-status", &reply, &[200, 404])?;
                if code == 200 {
                    let body = &reply["body"];
                    if body["name"] != "chunk.bin" || body["size"] != 3 || body["kind"] != "file" {
                        return Err(Failure::assert(
                            "complete-shape",
                            format!("unexpected complete body: {body}"),
                        ));
                    }
                    st.complete_name = Some("chunk.bin".to_string());
                    st.complete_ok += 1;
                }
            }
            (Method::Delete, path) => {
                let id = id_from_path(path).ok_or_else(|| {
                    Failure::assert("cancel-path", format!("bad cancel path {path}"))
                })?;
                assert_status_in("cancel-status", &reply, &[200, 404])?;
                if !st.cancelled_extras.iter().any(|existing| existing == id) {
                    st.cancelled_extras.push(id.to_string());
                }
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

    fn check(&self, w: &World<'_, ChunkRaceState>) -> Result<(), Failure> {
        let st = &*w.state;
        let app = w.app::<LunaApp>("luna");
        let files = snapshot_files(w);
        let uploads = snapshot_uploads(w);

        if st.complete_ok > 1 {
            return Err(Failure::assert(
                "single-complete",
                format!("completion succeeded {} times", st.complete_ok),
            ));
        }

        if st.complete_name.is_some() {
            let bytes = app
                .read_file("chunk.bin")
                .map_err(|e| Failure::assert("chunk-file", format!("chunk.bin missing: {e}")))?;
            let final_payload = match bytes.as_slice() {
                b"AAA" => "AAA",
                b"BBB" => "BBB",
                other => {
                    return Err(Failure::assert(
                        "coherent-bytes",
                        format!("chunk.bin holds torn bytes {other:?}"),
                    ));
                }
            };
            if !st.accepted.iter().any(|p| p == final_payload) {
                return Err(Failure::assert(
                    "accepted-payload",
                    format!(
                        "final payload {final_payload} was never accepted: {:?}",
                        st.accepted
                    ),
                ));
            }
            let entry = files.get("chunk.bin").ok_or_else(|| {
                Failure::assert("chunk-snapshot", "chunk.bin missing from snapshot")
            })?;
            if entry["kind"] != "file" || entry["size"] != 3 {
                return Err(Failure::assert(
                    "chunk-snapshot-shape",
                    format!("unexpected snapshot entry: {entry}"),
                ));
            }
            if let Some(main) = st.ids.first() {
                if !upload_rows_with_id(&uploads, main).is_empty() {
                    return Err(Failure::assert(
                        "complete-row-removed",
                        format!("upload row {main} survived completion: {uploads:?}"),
                    ));
                }
            }
        } else if files.contains_key("chunk.bin") {
            return Err(Failure::assert(
                "no-file-before-complete",
                "chunk.bin appeared before completion",
            ));
        }

        for extra in &st.cancelled_extras {
            if !upload_rows_with_id(&uploads, extra).is_empty() {
                return Err(Failure::assert(
                    "extra-row-removed",
                    format!("extra upload row {extra} survived cancel: {uploads:?}"),
                ));
            }
        }

        let done = !st.ids.is_empty()
            && st.tried_a
            && st.tried_b
            && st.complete_name.is_some()
            && st
                .ids
                .iter()
                .skip(1)
                .all(|id| st.cancelled_extras.contains(id));
        if done {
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
            // Only chunk.bin may land under this test's name.
            let chunk_like: Vec<String> = files
                .keys()
                .filter(|key| {
                    let leaf = key.rsplit('/').next().unwrap_or(key);
                    leaf.starts_with("chunk") && leaf.ends_with(".bin")
                })
                .cloned()
                .collect();
            if chunk_like.len() != 1 || chunk_like[0] != "chunk.bin" {
                return Err(Failure::assert(
                    "single-file",
                    format!("unexpected chunk files: {chunk_like:?}"),
                ));
            }
        }
        Ok(())
    }
}

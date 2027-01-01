//! Name/path validation, chunk range checks, checksum mismatch, and incomplete
//! completion.

use lunad_tear_host::{LunaApp, LunaHost, Method, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use crate::common::{
    assert_status, cancel, chunk, chunk_without_range, complete, create, snapshot_files,
    snapshot_uploads, upload_part_keys, upload_rows_with_id,
};

#[derive(Clone, Debug, Serialize)]
pub struct ValidationState {
    stage: u32,
    upload_id: Option<String>,
}

pub struct UploadValidation;

impl Test for UploadValidation {
    type State = ValidationState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "upload-validation".to_owned(),
            description: Some(
                "bad names and paths, wrong chunk ranges or sizes, checksum mismatch and incomplete completion are refused without installing a file"
                    .to_owned(),
            ),
            max_steps: Some(24),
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
        Hosts::new().host(
            "luna",
            LunaHost::seeded_with_files(vec![("folder/inside.txt".into(), b"x".to_vec())]),
        )
    }

    fn state(&self) -> ValidationState {
        ValidationState {
            stage: 0,
            upload_id: None,
        }
    }

    fn choices(&self, w: &World<'_, ValidationState>) -> Vec<Choice<Request>> {
        let st = &*w.state;
        match st.stage {
            0 => vec![Choice::exact(create(
                "admin",
                json!({"drive_id":"photos","name":"..","size":1}),
            ))],
            1 => vec![Choice::exact(create(
                "admin",
                json!({"drive_id":"photos","name":"","size":1}),
            ))],
            2 => vec![Choice::exact(create(
                "admin",
                json!({"drive_id":"photos","name":"a/b","size":1}),
            ))],
            3 => vec![Choice::exact(create(
                "admin",
                json!({"drive_id":"photos","name":"folder","size":1}),
            ))],
            4 => vec![Choice::exact(create(
                "admin",
                json!({"drive_id":"photos","path":"..","name":"escape.bin","size":1}),
            ))],
            5 => vec![Choice::exact(create(
                "admin",
                json!({"drive_id":"photos","path":"nested/sub","name":"deep.bin","size":4}),
            ))],
            6 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk_without_range("admin", id, b"deep"))]
            }
            7 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk("admin", id, "bytes 0-3/4", b"de"))]
            }
            8 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk("admin", id, "bytes 0-4/4", b"deep!"))]
            }
            9 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk("admin", id, "bytes 0-3/4", b"deep"))]
            }
            10 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(complete(
                    "admin",
                    id,
                    "?hash=0000000000000000000000000000000000000000000000000000000000000000",
                ))]
            }
            11 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk("admin", id, "bytes 0-3/4", b"deep"))]
            }
            12 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(cancel("admin", id))]
            }
            13 => vec![Choice::exact(create(
                "admin",
                json!({"drive_id":"photos","path":"nested/sub","name":"partial.bin","size":4}),
            ))],
            14 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk("admin", id, "bytes 2-3/4", b"rt"))]
            }
            15 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(complete("admin", id, ""))]
            }
            16 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(cancel("admin", id))]
            }
            _ => Vec::new(),
        }
    }

    fn act(&self, w: &mut World<'_, ValidationState>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, ValidationState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let req = sent.decode::<Request>()?;
        let st = &mut *w.state;
        match (req.method, req.path.as_str()) {
            (Method::Post, "/api/v1/uploads") => match st.stage {
                0..=2 => {
                    assert_status("bad-create-status", &reply, 400)?;
                    let body = &reply["body"];
                    if body["code"] != "bad_name" {
                        return Err(Failure::assert(
                            "bad-name-code",
                            format!("expected code bad_name at stage {}: {body}", st.stage),
                        ));
                    }
                    st.stage += 1;
                }
                3 => {
                    assert_status("folder-clash-status", &reply, 409)?;
                    let body = &reply["body"];
                    if body["code"] != "exists" || body["existing_kind"] != "dir" {
                        return Err(Failure::assert(
                            "folder-clash-shape",
                            format!("expected exists/dir: {body}"),
                        ));
                    }
                    st.stage = 4;
                }
                4 => {
                    assert_status("bad-path-status", &reply, 400)?;
                    if reply["body"]["error"].as_str().is_none() {
                        return Err(Failure::assert(
                            "bad-path-error",
                            format!("missing error text: {}", reply["body"]),
                        ));
                    }
                    st.stage = 5;
                }
                5 => {
                    assert_status("deep-create", &reply, 200)?;
                    let id = reply["body"]["upload_id"]
                        .as_str()
                        .ok_or_else(|| {
                            Failure::assert("deep-id", format!("no upload_id: {}", reply["body"]))
                        })?
                        .to_string();
                    st.upload_id = Some(id);
                    st.stage = 6;
                }
                13 => {
                    assert_status("partial-create", &reply, 200)?;
                    let id = reply["body"]["upload_id"]
                        .as_str()
                        .ok_or_else(|| {
                            Failure::assert(
                                "partial-id",
                                format!("no upload_id: {}", reply["body"]),
                            )
                        })?
                        .to_string();
                    st.upload_id = Some(id);
                    st.stage = 14;
                }
                other => {
                    return Err(Failure::assert(
                        "create-stage",
                        format!("unexpected create at stage {other}"),
                    ));
                }
            },
            (Method::Put, _) => match st.stage {
                6 => {
                    assert_status("missing-range", &reply, 400)?;
                    st.stage = 7;
                }
                7 => {
                    assert_status("size-range-mismatch", &reply, 400)?;
                    st.stage = 8;
                }
                8 => {
                    assert_status("chunk-past-end", &reply, 400)?;
                    st.stage = 9;
                }
                9 => {
                    assert_status("deep-chunk", &reply, 200)?;
                    if reply["body"]["received"] != 4 {
                        return Err(Failure::assert(
                            "deep-received",
                            format!("expected received 4: {}", reply["body"]),
                        ));
                    }
                    st.stage = 10;
                }
                11 => {
                    assert_status("chunk-after-error", &reply, 409)?;
                    st.stage = 12;
                }
                14 => {
                    assert_status("tail-chunk", &reply, 200)?;
                    if reply["body"]["received"] != 4 {
                        return Err(Failure::assert(
                            "tail-received",
                            format!("expected received 4: {}", reply["body"]),
                        ));
                    }
                    st.stage = 15;
                }
                other => {
                    return Err(Failure::assert(
                        "chunk-stage",
                        format!("unexpected chunk at stage {other}"),
                    ));
                }
            },
            (Method::Post, path)
                if path
                    .split('?')
                    .next()
                    .unwrap_or(path)
                    .ends_with("/complete") =>
            {
                match st.stage {
                    10 => {
                        assert_status("bad-hash-status", &reply, 400)?;
                        let err = reply["body"]["error"].as_str().unwrap_or("");
                        if !err.contains("damaged") {
                            return Err(Failure::assert(
                                "bad-hash-error",
                                format!("expected damaged-file message: {}", reply["body"]),
                            ));
                        }
                        st.stage = 11;
                    }
                    15 => {
                        assert_status("incomplete-complete", &reply, 400)?;
                        st.stage = 16;
                    }
                    other => {
                        return Err(Failure::assert(
                            "complete-stage",
                            format!("unexpected complete at stage {other}"),
                        ));
                    }
                }
            }
            (Method::Delete, _) => match st.stage {
                12 => {
                    assert_status("cancel-error-session", &reply, 200)?;
                    st.upload_id = None;
                    st.stage = 13;
                }
                16 => {
                    assert_status("cancel-partial-session", &reply, 200)?;
                    st.upload_id = None;
                    st.stage = 17;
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
                    format!("unexpected action {} {}", req.path, reply["status"]),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, ValidationState>) -> Result<(), Failure> {
        let st = &*w.state;
        let app = w.app::<LunaApp>("luna");
        let files = snapshot_files(w);
        let uploads = snapshot_uploads(w);

        if st.stage >= 6 && st.stage < 13 && st.upload_id.is_none() {
            return Err(Failure::assert("upload-id", "deep upload id missing"));
        }

        let inside = app
            .read_file("folder/inside.txt")
            .map_err(|e| Failure::assert("seed-intact", format!("seed file missing: {e}")))?;
        if inside != b"x" {
            return Err(Failure::assert("seed-intact", "seed file changed"));
        }

        if app.read_file("nested/sub/deep.bin").is_ok() || files.contains_key("nested/sub/deep.bin")
        {
            return Err(Failure::assert(
                "no-deep-file",
                "checksum-mismatched upload installed deep.bin",
            ));
        }
        if app.read_file("nested/sub/partial.bin").is_ok()
            || files.contains_key("nested/sub/partial.bin")
        {
            return Err(Failure::assert(
                "no-partial-file",
                "incomplete upload installed partial.bin",
            ));
        }

        if st.stage == 17 {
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

        if let Some(id) = st.upload_id.as_deref() {
            if st.stage >= 14 && upload_rows_with_id(&uploads, id).is_empty() {
                return Err(Failure::assert(
                    "active-row-exists",
                    format!("active upload row {id} missing"),
                ));
            }
        }
        Ok(())
    }
}

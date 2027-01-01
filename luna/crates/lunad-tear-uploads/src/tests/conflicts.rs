//! Name conflicts and completion options: a taken name is refused until the
//! caller decides, `keep_both` lands under the next free name, and overwrite
//! replaces the existing file.

use lunad_tear_host::{LunaApp, LunaHost, Method, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use crate::common::{
    assert_status, chunk, complete, create, snapshot_files, snapshot_uploads, status,
    upload_part_keys, upload_rows_with_id,
};

#[derive(Clone, Debug, Serialize)]
pub struct ConflictState {
    stage: u32,
    upload_id: Option<String>,
    completed_ids: Vec<String>,
}

pub struct UploadConflicts;

impl Test for UploadConflicts {
    type State = ConflictState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "upload-conflicts".to_owned(),
            description: Some(
                "existing file clashes refuse create/complete until resolved, keep_both makes the next free name, overwrite replaces bytes"
                    .to_owned(),
            ),
            max_steps: Some(16),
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
            LunaHost::seeded_with_files(vec![("note.txt".into(), b"old!".to_vec())]),
        )
    }

    fn state(&self) -> ConflictState {
        ConflictState {
            stage: 0,
            upload_id: None,
            completed_ids: Vec::new(),
        }
    }

    fn choices(&self, w: &World<'_, ConflictState>) -> Vec<Choice<Request>> {
        let st = &*w.state;
        match st.stage {
            0 => vec![Choice::exact(create(
                "admin",
                json!({"drive_id":"photos","name":"note.txt","size":4}),
            ))],
            1 => vec![Choice::exact(create(
                "admin",
                json!({"drive_id":"photos","name":"note.txt","size":4,"on_conflict":"keep_both"}),
            ))],
            2 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk("admin", id, "bytes 0-3/4", b"new!"))]
            }
            3 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(complete("admin", id, ""))]
            }
            4 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(complete("admin", id, "?keep_both=1"))]
            }
            5 => vec![Choice::exact(create(
                "admin",
                json!({"drive_id":"photos","name":"note.txt","size":3,"on_conflict":"overwrite"}),
            ))],
            6 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                vec![Choice::exact(chunk("admin", id, "bytes 0-2/3", b"NEW"))]
            }
            7 => {
                let Some(id) = st.upload_id.as_deref() else {
                    return Vec::new();
                };
                // Both flags: overwrite wins over keep_both.
                vec![Choice::exact(complete(
                    "admin",
                    id,
                    "?overwrite=1&keep_both=1",
                ))]
            }
            _ => Vec::new(),
        }
    }

    fn act(&self, w: &mut World<'_, ConflictState>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, ConflictState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let req = sent.decode::<Request>()?;
        let st = &mut *w.state;
        match (req.method, req.path.as_str()) {
            (Method::Post, "/api/v1/uploads") => {
                if st.stage == 0 {
                    assert_status("create-clash-status", &reply, 409)?;
                    let body = &reply["body"];
                    if body["code"] != "exists" || body["existing_kind"] != "file" {
                        return Err(Failure::assert(
                            "create-clash-shape",
                            format!("expected exists/file: {body}"),
                        ));
                    }
                    st.stage = 1;
                    return Ok(());
                }
                assert_status("create-status", &reply, 200)?;
                let body = &reply["body"];
                let id = body["upload_id"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("create-id", format!("no upload_id: {body}")))?
                    .to_string();
                match st.stage {
                    1 => {
                        if body["name"] != "note.txt" || body["size"] != 4 {
                            return Err(Failure::assert(
                                "keep-both-create",
                                format!("unexpected create body: {body}"),
                            ));
                        }
                        st.upload_id = Some(id);
                        st.stage = 2;
                    }
                    5 => {
                        if body["name"] != "note.txt" || body["size"] != 3 {
                            return Err(Failure::assert(
                                "overwrite-create",
                                format!("unexpected create body: {body}"),
                            ));
                        }
                        st.upload_id = Some(id);
                        st.stage = 6;
                    }
                    other => {
                        return Err(Failure::assert(
                            "create-stage",
                            format!("unexpected create at stage {other}"),
                        ));
                    }
                }
            }
            (Method::Put, _) => {
                assert_status("chunk-status", &reply, 200)?;
                match st.stage {
                    2 => {
                        if reply["body"]["received"] != 4 {
                            return Err(Failure::assert(
                                "chunk-received",
                                format!("expected received 4: {}", reply["body"]),
                            ));
                        }
                        st.stage = 3;
                    }
                    6 => {
                        if reply["body"]["received"] != 3 {
                            return Err(Failure::assert(
                                "overwrite-chunk-received",
                                format!("expected received 3: {}", reply["body"]),
                            ));
                        }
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
            (Method::Post, path)
                if path
                    .split('?')
                    .next()
                    .unwrap_or(path)
                    .ends_with("/complete") =>
            {
                match st.stage {
                    3 => {
                        assert_status("plain-complete-clash", &reply, 409)?;
                        let body = &reply["body"];
                        if body["code"] != "exists" || body["existing_kind"] != "file" {
                            return Err(Failure::assert(
                                "plain-clash-shape",
                                format!("expected exists/file: {body}"),
                            ));
                        }
                        st.stage = 4;
                    }
                    4 => {
                        assert_status("keep-both-complete", &reply, 200)?;
                        let body = &reply["body"];
                        if body["name"] != "note (1).txt" || body["size"] != 4 {
                            return Err(Failure::assert(
                                "keep-both-name",
                                format!("expected note (1).txt size 4: {body}"),
                            ));
                        }
                        if let Some(id) = st.upload_id.clone() {
                            st.completed_ids.push(id);
                        }
                        st.stage = 5;
                    }
                    7 => {
                        assert_status("overwrite-complete", &reply, 200)?;
                        let body = &reply["body"];
                        if body["name"] != "note.txt" || body["size"] != 3 {
                            return Err(Failure::assert(
                                "overwrite-name",
                                format!("expected note.txt size 3: {body}"),
                            ));
                        }
                        if let Some(id) = st.upload_id.clone() {
                            st.completed_ids.push(id);
                        }
                        st.stage = 8;
                    }
                    other => {
                        return Err(Failure::assert(
                            "complete-stage",
                            format!("unexpected complete at stage {other}"),
                        ));
                    }
                }
            }
            _ => {
                return Err(Failure::assert(
                    "unexpected-request",
                    format!("unexpected action {} {}", req.path, status(&reply)),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, ConflictState>) -> Result<(), Failure> {
        let st = &*w.state;
        let app = w.app::<LunaApp>("luna");
        let files = snapshot_files(w);
        let uploads = snapshot_uploads(w);

        if st.stage >= 2 && st.upload_id.is_none() {
            return Err(Failure::assert(
                "upload-id",
                "stage advanced without upload id",
            ));
        }

        if st.stage >= 5 && st.stage < 8 {
            let original = app
                .read_file("note.txt")
                .map_err(|e| Failure::assert("note-exists", format!("note.txt missing: {e}")))?;
            if original != b"old!" {
                return Err(Failure::assert(
                    "note-kept",
                    format!("keep_both changed note.txt: {original:?}"),
                ));
            }
            let kept = app.read_file("note (1).txt").map_err(|e| {
                Failure::assert("kept-exists", format!("note (1).txt missing: {e}"))
            })?;
            if kept != b"new!" {
                return Err(Failure::assert(
                    "kept-bytes",
                    format!("note (1).txt holds {kept:?}"),
                ));
            }
        }

        if st.stage >= 8 {
            let overwritten = app
                .read_file("note.txt")
                .map_err(|e| Failure::assert("note-exists", format!("note.txt missing: {e}")))?;
            if overwritten != b"NEW" {
                return Err(Failure::assert(
                    "overwrite-bytes",
                    format!("note.txt holds {overwritten:?}, expected NEW"),
                ));
            }
            let kept = app.read_file("note (1).txt").map_err(|e| {
                Failure::assert("kept-exists", format!("note (1).txt missing: {e}"))
            })?;
            if kept != b"new!" {
                return Err(Failure::assert(
                    "kept-bytes",
                    format!("note (1).txt holds {kept:?}"),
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

        for id in &st.completed_ids {
            if !upload_rows_with_id(&uploads, id).is_empty() {
                return Err(Failure::assert(
                    "completed-row-removed",
                    format!("upload row {id} survived completion: {uploads:?}"),
                ));
            }
        }
        Ok(())
    }
}

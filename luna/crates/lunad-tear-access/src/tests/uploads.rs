//! Public uploads and drop boxes: a drop-box link accepts chunked uploads
//! without revealing names, clashes auto-rename, and a view-only link refuses
//! uploads.

use serde::{Deserialize, Serialize};
use serde_json::json;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use lunad_tear_host::{LunaHost, Method, Request};

use super::common::{decode_sent_action, expect_field_str, expect_status, tag_request};

#[derive(Clone, Debug, Serialize)]
pub struct UploadState {
    phase: u8,
    drop_token: Option<String>,
    upload_a: Option<String>,
    upload_b: Option<String>,
    completed_names: Vec<String>,
    view_token: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub enum Action {
    CreateUploadLink,
    GuestDropboxRoot,
    UploadCreateA,
    UploadCreateB,
    UploadChunkA,
    UploadChunkB,
    UploadCompleteA,
    UploadCompleteB,
    GuestListDenied,
    CreateViewLink,
    GuestUploadWithoutCapDenied,
}

pub struct PublicUploadDropbox;

impl Test for PublicUploadDropbox {
    type State = UploadState;
    type Action = Action;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "public-upload-dropbox".to_owned(),
            description: Some(
                "anonymous chunked uploads through an upload link, clash rename, and cap enforcement"
                    .to_owned(),
            ),
            max_steps: Some(12),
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
            LunaHost::seeded_with_files(vec![("drop/keep.txt".to_owned(), b"existing".to_vec())]),
        )
    }

    fn state(&self) -> UploadState {
        UploadState {
            phase: 0,
            drop_token: None,
            upload_a: None,
            upload_b: None,
            completed_names: Vec::new(),
            view_token: None,
        }
    }

    fn choices(&self, w: &World<'_, UploadState>) -> Vec<Choice<Action>> {
        let next = match w.state.phase {
            0 => Action::CreateUploadLink,
            1 => Action::GuestDropboxRoot,
            2 => Action::UploadCreateA,
            3 => Action::UploadCreateB,
            4 => Action::UploadChunkA,
            5 => Action::UploadChunkB,
            6 => Action::UploadCompleteA,
            7 => Action::UploadCompleteB,
            8 => Action::GuestListDenied,
            9 => Action::CreateViewLink,
            10 => Action::GuestUploadWithoutCapDenied,
            _ => return Vec::new(),
        };
        vec![Choice::exact(next)]
    }

    fn act(&self, w: &mut World<'_, UploadState>, action: Action) -> Result<(), Failure> {
        let token = w.state.drop_token.clone().unwrap_or_default();
        let up_a = w.state.upload_a.clone().unwrap_or_default();
        let up_b = w.state.upload_b.clone().unwrap_or_default();
        let view_token = w.state.view_token.clone().unwrap_or_default();
        let req = match &action {
            Action::CreateUploadLink => Request::post(
                "/api/v1/access/links",
                json!({
                    "kind": "path",
                    "drive_id": "photos",
                    "path": "drop",
                    "caps": "upload",
                }),
            )
            .as_client("admin"),
            Action::GuestDropboxRoot => Request::get(format!("/s/{token}")).as_client("guest"),
            Action::UploadCreateA => Request::post(
                format!("/s/{token}/upload"),
                json!({ "name": "up.txt", "size": 5 }),
            )
            .as_client("guest"),
            Action::UploadCreateB => Request::post(
                format!("/s/{token}/upload"),
                json!({ "name": "up.txt", "size": 5 }),
            )
            .as_client("guest"),
            Action::UploadChunkA => Request::new(Method::Put, format!("/s/{token}/upload/{up_a}"))
                .header("content-range", "bytes 0-4/5")
                .bytes(b"hello".to_vec())
                .as_client("guest"),
            Action::UploadChunkB => Request::new(Method::Put, format!("/s/{token}/upload/{up_b}"))
                .header("content-range", "bytes 0-4/5")
                .bytes(b"hello".to_vec())
                .as_client("guest"),
            Action::UploadCompleteA => {
                Request::new(Method::Post, format!("/s/{token}/upload/{up_a}/complete"))
                    .as_client("guest")
            }
            Action::UploadCompleteB => {
                Request::new(Method::Post, format!("/s/{token}/upload/{up_b}/complete"))
                    .as_client("guest")
            }
            Action::GuestListDenied => Request::get(format!("/s/{token}/list")).as_client("guest"),
            Action::CreateViewLink => Request::post(
                "/api/v1/access/links",
                json!({
                    "kind": "path",
                    "drive_id": "photos",
                    "path": "drop",
                    "caps": "view",
                }),
            )
            .as_client("admin"),
            Action::GuestUploadWithoutCapDenied => Request::post(
                format!("/s/{view_token}/upload"),
                json!({ "name": "denied.txt", "size": 3 }),
            )
            .as_client("guest2"),
        };
        w.state.phase += 1;
        w.send("luna", tag_request(req, &action));
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, UploadState>,
        sent: &Sent,
        reply: serde_json::Value,
    ) -> Result<(), Failure> {
        let action = decode_sent_action::<Action>(sent)?;
        match action {
            Action::CreateUploadLink => {
                expect_status(&reply, 200, "create-upload-link")?;
                expect_field_str(&reply["body"], "caps", "upload", "upload-link-caps")?;
                let token = reply["body"]["token"]
                    .as_str()
                    .filter(|t| !t.is_empty())
                    .ok_or_else(|| {
                        Failure::assert("upload-link-token", format!("no token: {reply}"))
                    })?;
                w.state.drop_token = Some(token.to_owned());
            }
            Action::GuestDropboxRoot => {
                expect_status(&reply, 200, "dropbox-root")?;
                expect_field_str(&reply["body"], "kind", "dropbox", "dropbox-kind")?;
                expect_field_str(&reply["body"], "caps", "upload", "dropbox-caps")?;
            }
            Action::UploadCreateA | Action::UploadCreateB => {
                expect_status(&reply, 200, "upload-create")?;
                let id = reply["body"]["upload_id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| {
                        Failure::assert("upload-create-id", format!("no upload_id: {reply}"))
                    })?;
                if action == Action::UploadCreateA {
                    w.state.upload_a = Some(id.to_owned());
                } else {
                    w.state.upload_b = Some(id.to_owned());
                }
            }
            Action::UploadChunkA | Action::UploadChunkB => {
                expect_status(&reply, 200, "upload-chunk")?;
                if reply["body"]["received"] != 5 {
                    return Err(Failure::assert(
                        "upload-chunk-received",
                        format!("expected received=5: {reply}"),
                    ));
                }
            }
            Action::UploadCompleteA | Action::UploadCompleteB => {
                expect_status(&reply, 200, "upload-complete")?;
                let name = reply["body"]["name"]
                    .as_str()
                    .filter(|n| !n.is_empty())
                    .ok_or_else(|| {
                        Failure::assert("upload-complete-name", format!("no name: {reply}"))
                    })?
                    .to_owned();
                if w.state.completed_names.contains(&name) {
                    return Err(Failure::assert(
                        "upload-complete-duplicate",
                        format!(
                            "two uploads landed on the same name {name}: {:?}",
                            w.state.completed_names
                        ),
                    ));
                }
                w.state.completed_names.push(name);
            }
            Action::GuestListDenied => {
                expect_status(&reply, 410, "dropbox-list-denied")?;
            }
            Action::CreateViewLink => {
                expect_status(&reply, 200, "create-view-link")?;
                expect_field_str(&reply["body"], "caps", "view", "view-link-caps")?;
                let token = reply["body"]["token"]
                    .as_str()
                    .filter(|t| !t.is_empty())
                    .ok_or_else(|| {
                        Failure::assert("view-link-token", format!("no token: {reply}"))
                    })?;
                w.state.view_token = Some(token.to_owned());
            }
            Action::GuestUploadWithoutCapDenied => {
                expect_status(&reply, 403, "upload-without-cap")?;
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, UploadState>) -> Result<(), Failure> {
        let app = w.app::<lunad_tear_host::LunaApp>("luna");
        for name in &w.state.completed_names {
            let rel = format!("drop/{name}");
            let bytes = app
                .read_file(&rel)
                .map_err(|e| Failure::assert("upload-file", format!("{rel} should exist: {e}")))?;
            if bytes != b"hello" {
                return Err(Failure::assert(
                    "upload-bytes",
                    format!(
                        "{rel} has {:?}, expected hello",
                        String::from_utf8_lossy(&bytes)
                    ),
                ));
            }
        }
        if w.state.completed_names.len() == 2 {
            let mut sorted = w.state.completed_names.clone();
            sorted.sort();
            let mut expected = vec!["up (1).txt".to_owned(), "up.txt".to_owned()];
            expected.sort();
            if sorted != expected {
                return Err(Failure::assert(
                    "upload-clash-names",
                    format!("expected {expected:?}, got {sorted:?}"),
                ));
            }
            let empty = serde_json::Map::new();
            let files = w
                .snapshot("luna")
                .and_then(|s| s.get("files"))
                .and_then(|f| f.as_object())
                .unwrap_or(&empty);
            let user_files: Vec<&str> = files
                .iter()
                .filter(|(rel, meta)| {
                    rel.starts_with("drop/")
                        && meta["kind"] == "file"
                        && !rel
                            .rsplit('/')
                            .next()
                            .is_some_and(|name| name.starts_with('.'))
                })
                .map(|(rel, _)| rel.as_str())
                .collect();
            if user_files.len() != 3 {
                return Err(Failure::assert(
                    "upload-file-count",
                    format!("expected keep.txt plus two uploads, got {user_files:?}"),
                ));
            }
        }
        Ok(())
    }
}

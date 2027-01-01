//! Share link lifecycle: a view link serves reads, denies changes and escapes,
//! an admin upgrade grants writes, and deleting the link revokes access with
//! the same 404 an unknown token gets.

use serde::{Deserialize, Serialize};
use serde_json::json;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use lunad_tear_host::{LunaHost, Request};

use super::common::{
    decode_sent_action, expect_field_str, expect_status, expect_status_in, expect_text, tag_request,
};

#[derive(Clone, Debug, Serialize)]
pub struct LinkState {
    phase: u8,
    link_id: Option<String>,
    token: Option<String>,
    revoked_error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub enum Action {
    CreateViewLink,
    GuestRootMeta,
    GuestList,
    GuestFile,
    GuestTraversalDenied,
    GuestDeleteDenied,
    AdminUpdateFull,
    GuestMkdirAllowed,
    AdminDeleteLink,
    GuestRevokedList,
    GuestInvalidToken,
    GuestRevokedStat,
}

pub struct ShareLinkLifecycle;

impl Test for ShareLinkLifecycle {
    type State = LinkState;
    type Action = Action;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "share-link-lifecycle".to_owned(),
            description: Some(
                "public share links enforce caps, confine paths, update and revoke to a consistent 404"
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
            LunaHost::seeded_with_files(vec![
                ("shared/docs/a.txt".to_owned(), b"alpha".to_vec()),
                ("shared/docs/sub/b.txt".to_owned(), b"beta".to_vec()),
                ("outside.txt".to_owned(), b"not shared".to_vec()),
            ]),
        )
    }

    fn state(&self) -> LinkState {
        LinkState {
            phase: 0,
            link_id: None,
            token: None,
            revoked_error: None,
        }
    }

    fn choices(&self, w: &World<'_, LinkState>) -> Vec<Choice<Action>> {
        let next = match w.state.phase {
            0 => Action::CreateViewLink,
            1 => Action::GuestRootMeta,
            2 => Action::GuestList,
            3 => Action::GuestFile,
            4 => Action::GuestTraversalDenied,
            5 => Action::GuestDeleteDenied,
            6 => Action::AdminUpdateFull,
            7 => Action::GuestMkdirAllowed,
            8 => Action::AdminDeleteLink,
            9 => Action::GuestRevokedList,
            10 => Action::GuestInvalidToken,
            11 => Action::GuestRevokedStat,
            _ => return Vec::new(),
        };
        vec![Choice::exact(next)]
    }

    fn act(&self, w: &mut World<'_, LinkState>, action: Action) -> Result<(), Failure> {
        let token = w.state.token.clone().unwrap_or_default();
        let id = w.state.link_id.clone().unwrap_or_default();
        let req = match &action {
            Action::CreateViewLink => Request::post(
                "/api/v1/access/links",
                json!({
                    "kind": "path",
                    "drive_id": "photos",
                    "path": "shared",
                    "caps": "view",
                }),
            )
            .as_client("admin"),
            Action::GuestRootMeta => Request::get(format!("/s/{token}?meta=1")).as_client("guest"),
            Action::GuestList => {
                Request::get(format!("/s/{token}/list?path=docs")).as_client("guest")
            }
            Action::GuestFile => {
                Request::get(format!("/s/{token}/file?path=docs/a.txt")).as_client("guest")
            }
            Action::GuestTraversalDenied => {
                Request::get(format!("/s/{token}/file?path=docs/../../outside.txt"))
                    .as_client("guest")
            }
            Action::GuestDeleteDenied => {
                Request::delete(format!("/s/{token}/file?path=docs/a.txt")).as_client("guest")
            }
            Action::AdminUpdateFull => Request::patch(
                format!("/api/v1/access/links/{id}"),
                json!({ "caps": "full" }),
            )
            .as_client("admin"),
            Action::GuestMkdirAllowed => {
                Request::post(format!("/s/{token}/mkdir"), json!({ "path": "newdir" }))
                    .as_client("guest")
            }
            Action::AdminDeleteLink => {
                Request::delete(format!("/api/v1/access/links/{id}")).as_client("admin")
            }
            Action::GuestRevokedList => {
                Request::get(format!("/s/{token}/list")).as_client("guest2")
            }
            Action::GuestInvalidToken => {
                Request::get("/s/not-a-real-token/list").as_client("guest2")
            }
            Action::GuestRevokedStat => {
                Request::get(format!("/s/{token}/stat")).as_client("guest2")
            }
        };
        w.state.phase += 1;
        w.send("luna", tag_request(req, &action));
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, LinkState>,
        sent: &Sent,
        reply: serde_json::Value,
    ) -> Result<(), Failure> {
        let action = decode_sent_action::<Action>(sent)?;
        match action {
            Action::CreateViewLink => {
                expect_status(&reply, 200, "create-link")?;
                expect_field_str(&reply["body"], "caps", "view", "create-link-caps")?;
                let id = reply["body"]["id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| Failure::assert("create-link-id", format!("no id: {reply}")))?;
                let token = reply["body"]["token"]
                    .as_str()
                    .filter(|t| !t.is_empty())
                    .ok_or_else(|| {
                        Failure::assert("create-link-token", format!("no token: {reply}"))
                    })?;
                let url = reply["body"]["url"].as_str().unwrap_or("");
                if url != format!("/s/{token}") {
                    return Err(Failure::assert(
                        "create-link-url",
                        format!("expected /s/{token}, got {url:?}"),
                    ));
                }
                w.state.link_id = Some(id.to_owned());
                w.state.token = Some(token.to_owned());
            }
            Action::GuestRootMeta => {
                expect_status(&reply, 200, "guest-root")?;
                expect_field_str(&reply["body"], "kind", "folder", "guest-root-kind")?;
                expect_field_str(&reply["body"], "name", "shared", "guest-root-name")?;
                expect_field_str(&reply["body"], "caps", "view", "guest-root-caps")?;
            }
            Action::GuestList => {
                expect_status(&reply, 200, "guest-list")?;
                let mut names: Vec<&str> = reply["body"]["entries"]
                    .as_array()
                    .map(|rows| rows.iter().filter_map(|r| r["name"].as_str()).collect())
                    .unwrap_or_default();
                names.sort();
                if names != ["a.txt", "sub"] {
                    return Err(Failure::assert(
                        "guest-list-entries",
                        format!("expected [a.txt, sub], got {names:?}: {reply}"),
                    ));
                }
            }
            Action::GuestFile => {
                expect_text(&reply, "alpha", "guest-file")?;
            }
            Action::GuestTraversalDenied => {
                expect_status_in(&reply, &[400, 404], "guest-traversal")?;
                let text = reply.to_string();
                if text.contains("not shared") {
                    return Err(Failure::assert(
                        "guest-traversal-leak",
                        format!("traversal leaked outside file: {reply}"),
                    ));
                }
            }
            Action::GuestDeleteDenied => {
                expect_status(&reply, 403, "guest-delete-denied")?;
            }
            Action::AdminUpdateFull => {
                expect_status(&reply, 200, "update-link")?;
                expect_field_str(&reply["body"], "caps", "full", "update-link-caps")?;
            }
            Action::GuestMkdirAllowed => {
                expect_status(&reply, 200, "guest-mkdir")?;
            }
            Action::AdminDeleteLink => {
                expect_status(&reply, 200, "delete-link")?;
            }
            Action::GuestRevokedList => {
                expect_status(&reply, 404, "revoked-list")?;
                let error = reply["body"]["error"].as_str().unwrap_or("").to_owned();
                if error.is_empty() {
                    return Err(Failure::assert(
                        "revoked-list-error",
                        format!("expected an error body: {reply}"),
                    ));
                }
                w.state.revoked_error = Some(error);
            }
            Action::GuestInvalidToken => {
                expect_status(&reply, 404, "invalid-token")?;
                let error = reply["body"]["error"].as_str().unwrap_or("");
                let revoked = w.state.revoked_error.as_deref().unwrap_or("");
                if error != revoked {
                    return Err(Failure::assert(
                        "invalid-token-consistent",
                        format!("unknown token error {error:?} != revoked error {revoked:?}"),
                    ));
                }
            }
            Action::GuestRevokedStat => {
                expect_status(&reply, 404, "revoked-stat")?;
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, LinkState>) -> Result<(), Failure> {
        if w.state.phase < 10 {
            return Ok(());
        }
        let app = w.app::<lunad_tear_host::LunaApp>("luna");
        let conn = app.state().db.lock().expect("db lock");
        let links = lunad::db::list_access_links(&conn)
            .map_err(|e| Failure::assert("link-db", format!("list links: {e}")))?;
        let token = w.state.token.as_deref().unwrap_or("");
        let hash = blake3::hash(token.as_bytes()).to_hex().to_string();
        if links.iter().any(|l| l.token_hash == hash) {
            return Err(Failure::assert(
                "link-revoked",
                format!("deleted link token still has a row: {links:?}"),
            ));
        }
        Ok(())
    }
}

//! Member grant lifecycle: grant, read/write according to caps, denied outside,
//! admin retunes and removes, member cannot manage grants or mint a link.

use serde::{Deserialize, Serialize};
use serde_json::json;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use lunad_tear_host::{ADMIN_ID, LunaHost, MEMBER_ID, Request};

use super::common::{
    decode_sent_action, expect_field_str, expect_status, expect_text, tag_request,
};

#[derive(Clone, Debug, Serialize)]
pub struct GrantsState {
    phase: u8,
    grant_id: Option<String>,
    caps: String,
    removed: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub enum Action {
    AddGrant,
    MemberList,
    MemberContent,
    MemberCreateDenied,
    MemberOutsideDenied,
    MemberLinkDenied,
    MemberGrantDenied,
    AdminUpdateFull,
    MemberMkdir,
    MemberRename,
    AdminRemove,
    MemberAfterRemove,
}

pub struct MemberGrantLifecycle;

impl Test for MemberGrantLifecycle {
    type State = GrantsState;
    type Action = Action;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "member-grant-lifecycle".to_owned(),
            description: Some(
                "member grants allow view/edit/upload inside the grant, deny outside and after removal"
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
                ("family/hello.txt".to_owned(), b"hello family".to_vec()),
                ("family/notes/todo.txt".to_owned(), b"todo".to_vec()),
                ("secret/private.txt".to_owned(), b"secret".to_vec()),
            ]),
        )
    }

    fn state(&self) -> GrantsState {
        GrantsState {
            phase: 0,
            grant_id: None,
            caps: String::new(),
            removed: false,
        }
    }

    fn choices(&self, w: &World<'_, GrantsState>) -> Vec<Choice<Action>> {
        let next = match w.state.phase {
            0 => Action::AddGrant,
            1 => Action::MemberList,
            2 => Action::MemberContent,
            3 => Action::MemberCreateDenied,
            4 => Action::MemberOutsideDenied,
            5 => Action::MemberLinkDenied,
            6 => Action::MemberGrantDenied,
            7 => Action::AdminUpdateFull,
            8 => Action::MemberMkdir,
            9 => Action::MemberRename,
            10 => Action::AdminRemove,
            11 => Action::MemberAfterRemove,
            _ => return Vec::new(),
        };
        vec![Choice::exact(next)]
    }

    fn act(&self, w: &mut World<'_, GrantsState>, action: Action) -> Result<(), Failure> {
        let req = match &action {
            Action::AddGrant => Request::post(
                "/api/v1/access/members",
                json!({
                    "kind": "path",
                    "drive_id": "photos",
                    "path": "family",
                    "user_id": MEMBER_ID,
                    "caps": "view",
                }),
            )
            .as_client("admin"),
            Action::MemberList => {
                Request::get("/api/v1/drives/photos/files?path=family").as_client("member")
            }
            Action::MemberContent => {
                Request::get("/api/v1/drives/photos/files/content?path=family/hello.txt")
                    .as_client("member")
            }
            Action::MemberCreateDenied => Request::post(
                "/api/v1/drives/photos/files/mkdir",
                json!({ "path": "family/blocked" }),
            )
            .as_client("member"),
            Action::MemberOutsideDenied => {
                Request::get("/api/v1/drives/photos/files/content?path=secret/private.txt")
                    .as_client("member")
            }
            Action::MemberLinkDenied => Request::post(
                "/api/v1/access/links",
                json!({
                    "kind": "path",
                    "drive_id": "photos",
                    "path": "family",
                    "caps": "view",
                }),
            )
            .as_client("member"),
            Action::MemberGrantDenied => Request::post(
                "/api/v1/access/members",
                json!({
                    "kind": "path",
                    "drive_id": "photos",
                    "path": "family",
                    "user_id": ADMIN_ID,
                    "caps": "view",
                }),
            )
            .as_client("member"),
            Action::AdminUpdateFull => {
                let id = w.state.grant_id.as_deref().unwrap_or("");
                Request::patch(
                    format!("/api/v1/access/members/{id}"),
                    json!({ "caps": "full" }),
                )
                .as_client("admin")
            }
            Action::MemberMkdir => Request::post(
                "/api/v1/drives/photos/files/mkdir",
                json!({ "path": "family/sub" }),
            )
            .as_client("member"),
            Action::MemberRename => Request::post(
                "/api/v1/drives/photos/files/rename",
                json!({ "path": "family/hello.txt", "new_name": "hello2.txt" }),
            )
            .as_client("member"),
            Action::AdminRemove => {
                let id = w.state.grant_id.as_deref().unwrap_or("");
                Request::delete(format!("/api/v1/access/members/{id}")).as_client("admin")
            }
            Action::MemberAfterRemove => {
                Request::get("/api/v1/drives/photos/files?path=family").as_client("member")
            }
        };
        w.state.phase += 1;
        w.send("luna", tag_request(req, &action));
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, GrantsState>,
        sent: &Sent,
        reply: serde_json::Value,
    ) -> Result<(), Failure> {
        let action = decode_sent_action::<Action>(sent)?;
        match action {
            Action::AddGrant => {
                expect_status(&reply, 200, "add-grant")?;
                expect_field_str(&reply["body"], "caps", "view", "add-grant-caps")?;
                let id = reply["body"]["id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| Failure::assert("add-grant-id", format!("no id: {reply}")))?;
                w.state.grant_id = Some(id.to_owned());
                w.state.caps = "view".to_owned();
            }
            Action::MemberList => {
                expect_status(&reply, 200, "member-list")?;
                let names: Vec<&str> = reply["body"]
                    .as_array()
                    .map(|rows| rows.iter().filter_map(|r| r["name"].as_str()).collect())
                    .unwrap_or_default();
                if !names.contains(&"hello.txt") {
                    return Err(Failure::assert(
                        "member-list-hello",
                        format!("expected hello.txt in listing, got {names:?}: {reply}"),
                    ));
                }
            }
            Action::MemberContent => {
                expect_text(&reply, "hello family", "member-content")?;
            }
            Action::MemberCreateDenied => {
                expect_status(&reply, 403, "member-create-denied")?;
            }
            Action::MemberOutsideDenied => {
                expect_status(&reply, 403, "member-outside-denied")?;
            }
            Action::MemberLinkDenied => {
                expect_status(&reply, 403, "member-link-denied")?;
            }
            Action::MemberGrantDenied => {
                expect_status(&reply, 403, "member-grant-denied")?;
            }
            Action::AdminUpdateFull => {
                expect_status(&reply, 200, "update-grant")?;
                expect_field_str(&reply["body"], "caps", "full", "update-grant-caps")?;
                w.state.caps = "full".to_owned();
            }
            Action::MemberMkdir => {
                expect_status(&reply, 200, "member-mkdir")?;
            }
            Action::MemberRename => {
                expect_status(&reply, 200, "member-rename")?;
            }
            Action::AdminRemove => {
                expect_status(&reply, 200, "remove-grant")?;
                w.state.removed = true;
            }
            Action::MemberAfterRemove => {
                expect_status(&reply, 403, "member-after-remove")?;
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, GrantsState>) -> Result<(), Failure> {
        let app = w.app::<lunad_tear_host::LunaApp>("luna");
        let conn = app.state().db.lock().expect("db lock");
        let rows = lunad::db::list_all_access_members(&conn)
            .map_err(|e| Failure::assert("grant-db", format!("list members: {e}")))?;
        let matching: Vec<_> = rows
            .iter()
            .filter(|r| r.user_id == MEMBER_ID && r.drive_id == "photos" && r.path == "family")
            .collect();
        if matching.len() > 1 {
            return Err(Failure::assert(
                "grant-duplicate",
                format!("duplicate grant rows for member: {matching:?}"),
            ));
        }
        if w.state.removed && !matching.is_empty() {
            return Err(Failure::assert(
                "grant-removed",
                format!("grant row survived removal: {matching:?}"),
            ));
        }
        if !w.state.removed
            && let Some(id) = &w.state.grant_id
        {
            let row = lunad::db::get_access_member(&conn, id)
                .map_err(|e| Failure::assert("grant-db", format!("get member: {e}")))?;
            let row = row.ok_or_else(|| {
                Failure::assert("grant-missing", format!("grant {id} disappeared"))
            })?;
            let want = lunad::access::caps_from_str(&w.state.caps).unwrap_or(0);
            if row.caps != want {
                return Err(Failure::assert(
                    "grant-caps",
                    format!("db caps {} != state {}", row.caps, want),
                ));
            }
        }
        Ok(())
    }
}

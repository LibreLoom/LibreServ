//! Seeded Admin and Member role checks across users and setup routes.

use lunad_tear_host::{ADMIN_CLIENT, ADMIN_ID, LunaHost, MEMBER_CLIENT, MEMBER_ID, Request};
use serde::Serialize;
use serde_json::json;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::{
    Act, assert_body, assert_status, decode_act, info, luna_hosts, send_act, single_choice,
};

#[derive(Default, Serialize)]
pub struct RoleState {
    phase: u8,
}

pub struct RoleMatrixTest;

impl Test for RoleMatrixTest {
    type State = RoleState;
    type Action = Act;

    fn info(&self) -> TestInfo {
        info(
            "auth-role-matrix",
            "seeded Admin and Member authorization matrix for users and setup routes",
            12,
            None,
        )
    }

    fn hosts(&self) -> Hosts {
        luna_hosts(LunaHost::seeded())
    }

    fn state(&self) -> RoleState {
        RoleState::default()
    }

    fn choices(&self, w: &World<'_, RoleState>) -> Vec<Choice<Act>> {
        let action = match w.state.phase {
            0 => Act::new(
                "anon-list-users",
                Request::get("/api/v1/users").as_client("guest"),
            ),
            1 => Act::new(
                "member-list-users",
                Request::get("/api/v1/users").as_client(MEMBER_CLIENT),
            ),
            2 => Act::new(
                "member-create-user",
                Request::post(
                    "/api/v1/users",
                    json!({
                        "username": "newbie",
                        "display_name": "Newbie",
                        "password": "hunter22hunter1",
                        "role": "user",
                    }),
                )
                .as_client(MEMBER_CLIENT),
            ),
            3 => Act::new(
                "member-patch-admin",
                Request::patch(
                    format!("/api/v1/users/{ADMIN_ID}"),
                    json!({ "display_name": "Taken over" }),
                )
                .as_client(MEMBER_CLIENT),
            ),
            4 => Act::new(
                "member-delete-admin",
                Request::delete(format!("/api/v1/users/{ADMIN_ID}")).as_client(MEMBER_CLIENT),
            ),
            5 => Act::new(
                "member-directory",
                Request::get("/api/v1/users/directory").as_client(MEMBER_CLIENT),
            ),
            6 => Act::new(
                "admin-list-users",
                Request::get("/api/v1/users").as_client(ADMIN_CLIENT),
            ),
            7 => Act::new(
                "admin-demote-self",
                Request::patch(
                    format!("/api/v1/users/{ADMIN_ID}"),
                    json!({ "role": "user" }),
                )
                .as_client(ADMIN_CLIENT),
            ),
            8 => Act::new(
                "admin-invalid-role",
                Request::patch(
                    format!("/api/v1/users/{MEMBER_ID}"),
                    json!({ "role": "owner" }),
                )
                .as_client(ADMIN_CLIENT),
            ),
            9 => Act::new(
                "admin-delete-self",
                Request::delete(format!("/api/v1/users/{ADMIN_ID}")).as_client(ADMIN_CLIENT),
            ),
            10 => Act::new(
                "anon-get-setup",
                Request::get("/api/v1/setup").as_client("guest"),
            ),
            11 => Act::new(
                "member-save-setup",
                Request::post("/api/v1/setup", json!({ "name": "Nope" })).as_client(MEMBER_CLIENT),
            ),
            _ => return Vec::new(),
        };
        single_choice(action)
    }

    fn act(&self, w: &mut World<'_, RoleState>, action: Act) -> Result<(), Failure> {
        send_act(w, action)
    }

    fn reply(
        &self,
        w: &mut World<'_, RoleState>,
        sent: &Sent,
        reply: serde_json::Value,
    ) -> Result<(), Failure> {
        let act = decode_act(sent)?;
        let status_name = format!("{}-status", act.kind);
        let expected = match act.kind.as_str() {
            "anon-list-users" => 401,
            "member-list-users"
            | "member-create-user"
            | "member-patch-admin"
            | "member-delete-admin"
            | "member-save-setup" => 403,
            "member-directory" | "admin-list-users" => 200,
            "admin-demote-self" | "admin-invalid-role" | "admin-delete-self" => 400,
            "anon-get-setup" => 401,
            other => {
                return Err(Failure::assert(
                    "unknown-action",
                    format!("unexpected action kind in reply: {other}"),
                ));
            }
        };
        assert_status(&status_name, &reply, expected)?;

        match act.kind.as_str() {
            "member-list-users"
            | "member-create-user"
            | "member-patch-admin"
            | "member-delete-admin" => {
                assert_body(
                    "member-admin-route-denied",
                    reply["body"]["error"]
                        .as_str()
                        .is_some_and(|m| m.contains("Only an Admin")),
                    format!("member should be refused as non-Admin: {reply}"),
                )?;
            }
            "member-directory" => {
                let entries = reply["body"].as_array().ok_or_else(|| {
                    Failure::assert("member-directory-shape", format!("not an array: {reply}"))
                })?;
                assert_body(
                    "member-directory-shape",
                    entries.len() == 2
                        && entries.iter().any(|e| e["id"] == ADMIN_ID)
                        && entries.iter().any(|e| e["id"] == MEMBER_ID)
                        && entries.iter().all(|e| e.get("role").is_none())
                        && entries.iter().all(|e| e.get("password_hash").is_none()),
                    format!("unexpected directory body: {reply}"),
                )?;
            }
            "admin-list-users" => {
                let users = reply["body"].as_array().ok_or_else(|| {
                    Failure::assert("admin-list-shape", format!("not an array: {reply}"))
                })?;
                assert_body(
                    "admin-list-shape",
                    users.len() == 2
                        && users
                            .iter()
                            .any(|u| u["id"] == ADMIN_ID && u["role"] == "admin")
                        && users
                            .iter()
                            .any(|u| u["id"] == MEMBER_ID && u["role"] == "user"),
                    format!("unexpected user list: {reply}"),
                )?;
            }
            "admin-demote-self" => {
                assert_body(
                    "self-demote-message",
                    reply["body"]["error"] == "You can't remove your own Admin role.",
                    format!("wrong self-demote refusal: {reply}"),
                )?;
            }
            "admin-invalid-role" => {
                assert_body(
                    "invalid-role-message",
                    reply["body"]["error"] == "Choose Admin or Member.",
                    format!("wrong invalid-role refusal: {reply}"),
                )?;
            }
            "admin-delete-self" => {
                assert_body(
                    "self-delete-message",
                    reply["body"]["error"] == "You can't remove your own account.",
                    format!("wrong self-delete refusal: {reply}"),
                )?;
            }
            "member-save-setup" => {
                assert_body(
                    "member-setup-denied",
                    reply["body"]["error"] == "Only an Admin can change setup.",
                    format!("wrong member setup refusal: {reply}"),
                )?;
            }
            _ => {}
        }

        w.state.phase += 1;
        Ok(())
    }

    fn check(&self, w: &World<'_, RoleState>) -> Result<(), Failure> {
        let users = w
            .snapshot("luna")
            .and_then(|snap| snap["users"].as_array())
            .cloned()
            .unwrap_or_default();
        assert_body(
            "role-matrix-users-unchanged",
            users.len() == 2,
            format!("expected the two seeded users, found {}", users.len()),
        )
    }
}

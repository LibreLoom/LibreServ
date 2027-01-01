//! Device token creation, bearer use, scope limits, ownership and revocation.

use lunad_tear_host::{ADMIN_CLIENT, LunaHost, MEMBER_CLIENT, MEMBER_ID, Request};
use serde::Serialize;
use serde_json::json;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::{
    Act, assert_body, assert_status, decode_act, info, luna_hosts, send_act, single_choice,
};

#[derive(Default, Serialize)]
pub struct DeviceState {
    phase: u8,
    token: String,
    token_id: String,
}

pub struct DeviceTokenLifecycleTest;

impl Test for DeviceTokenLifecycleTest {
    type State = DeviceState;
    type Action = Act;

    fn info(&self) -> TestInfo {
        info(
            "auth-device-token-lifecycle",
            "device token bearer access, scope enforcement, ownership and revocation",
            12,
            None,
        )
    }

    fn hosts(&self) -> Hosts {
        luna_hosts(LunaHost::seeded())
    }

    fn state(&self) -> DeviceState {
        DeviceState::default()
    }

    fn choices(&self, w: &World<'_, DeviceState>) -> Vec<Choice<Act>> {
        let bearer = |client: &str, path: &str| {
            Request::get(path)
                .header("authorization", format!("Bearer {}", w.state.token))
                .as_client(client)
        };
        let action = match w.state.phase {
            0 => Act::new(
                "create-file-token",
                Request::post(
                    "/api/v1/device-tokens",
                    json!({ "name": "Script", "rotate": false, "files": true }),
                )
                .as_client(MEMBER_CLIENT),
            ),
            1 => Act::new(
                "admin-delete-member-device",
                Request::delete(format!("/api/v1/device-tokens/{}", w.state.token_id))
                    .as_client(ADMIN_CLIENT),
            ),
            2 => Act::new(
                "bearer-directory",
                bearer("script-a", "/api/v1/users/directory"),
            ),
            3 => Act::new("bearer-me", bearer("script-a", "/api/v1/auth/me")),
            4 => Act::new(
                "bearer-create-denied",
                Request::post(
                    "/api/v1/device-tokens",
                    json!({ "name": "Child", "files": false }),
                )
                .header("authorization", format!("Bearer {}", w.state.token))
                .as_client("script-a"),
            ),
            5 => Act::new(
                "bearer-profile-patch-denied",
                Request::patch("/api/v1/auth/me", json!({ "display_name": "Hacked" }))
                    .header("authorization", format!("Bearer {}", w.state.token))
                    .as_client("script-a"),
            ),
            6 => Act::new(
                "member-list-devices",
                Request::get("/api/v1/device-tokens").as_client(MEMBER_CLIENT),
            ),
            7 => Act::new(
                "member-delete-device",
                Request::delete(format!("/api/v1/device-tokens/{}", w.state.token_id))
                    .as_client(MEMBER_CLIENT),
            ),
            8 => Act::new(
                "bearer-after-delete",
                bearer("script-a", "/api/v1/users/directory"),
            ),
            9 => Act::new(
                "member-list-after-delete",
                Request::get("/api/v1/device-tokens").as_client(MEMBER_CLIENT),
            ),
            10 => Act::new(
                "create-zero-scope-token",
                Request::post(
                    "/api/v1/device-tokens",
                    json!({
                        "name": "No access",
                        "files": false,
                        "manage_other_apps": false,
                    }),
                )
                .as_client(MEMBER_CLIENT),
            ),
            11 => Act::new(
                "zero-scope-directory-denied",
                bearer("script-b", "/api/v1/users/directory"),
            ),
            _ => return Vec::new(),
        };
        single_choice(action)
    }

    fn act(&self, w: &mut World<'_, DeviceState>, action: Act) -> Result<(), Failure> {
        send_act(w, action)
    }

    fn reply(
        &self,
        w: &mut World<'_, DeviceState>,
        sent: &Sent,
        reply: serde_json::Value,
    ) -> Result<(), Failure> {
        let act = decode_act(sent)?;
        let status_name = format!("{}-status", act.kind);
        let expected = match act.kind.as_str() {
            "create-file-token"
            | "create-zero-scope-token"
            | "member-list-devices"
            | "member-list-after-delete" => 200,
            "member-delete-device" => 204,
            "bearer-directory" | "bearer-me" => 200,
            "bearer-create-denied"
            | "bearer-profile-patch-denied"
            | "zero-scope-directory-denied" => 403,
            "admin-delete-member-device" => 404,
            "bearer-after-delete" => 401,
            other => {
                return Err(Failure::assert(
                    "unknown-action",
                    format!("unexpected action kind in reply: {other}"),
                ));
            }
        };
        assert_status(&status_name, &reply, expected)?;

        match act.kind.as_str() {
            "create-file-token" => {
                let token = reply["body"]["token"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string();
                let id = reply["body"]["id"].as_str().unwrap_or_default().to_string();
                assert_body(
                    "device-create-shape",
                    token.len() >= 40
                        && !id.is_empty()
                        && reply["body"]["files"] == true
                        && reply["body"]["manage_other_apps"] == false
                        && reply["body"]["rotatable"] == false,
                    format!("unexpected created device token: {reply}"),
                )?;
                w.state.token = token;
                w.state.token_id = id;
            }
            "admin-delete-member-device" => {
                assert_body(
                    "device-owner-only-delete",
                    reply["body"]["error"] == "Luna can't find that device.",
                    format!("wrong cross-user device refusal: {reply}"),
                )?;
            }
            "bearer-directory" => {
                let entries = reply["body"].as_array().cloned().unwrap_or_default();
                assert_body(
                    "device-bearer-directory-shape",
                    entries.len() == 2,
                    format!("bearer directory wrong body: {reply}"),
                )?;
            }
            "bearer-me" => {
                assert_body(
                    "device-bearer-identity",
                    reply["body"]["id"] == MEMBER_ID
                        && reply["body"]["username"] == "member"
                        && reply["body"]["role"] == "user",
                    format!("device token resolved to wrong user: {reply}"),
                )?;
            }
            "bearer-create-denied" => {
                assert_body(
                    "device-files-only-cannot-manage",
                    reply["body"]["error"] == "This app is not allowed to manage other apps.",
                    format!("wrong files-only device management refusal: {reply}"),
                )?;
            }
            "bearer-profile-patch-denied" => {
                assert_body(
                    "device-browser-only-mutation",
                    reply["body"]["error"] == "This app is not allowed to change account settings.",
                    format!("wrong device browser-only refusal: {reply}"),
                )?;
            }
            "member-list-devices" => {
                let list = reply["body"].as_array().cloned().unwrap_or_default();
                assert_body(
                    "device-list-hides-secret",
                    list.len() == 1
                        && list[0]["id"] == w.state.token_id.as_str()
                        && list[0]["name"] == "Script"
                        && list[0].get("token").is_none(),
                    format!("unexpected device list: {reply}"),
                )?;
            }
            "member-delete-device" => {
                let _ = &w.state.token_id;
            }
            "bearer-after-delete" => {
                assert_body(
                    "device-revoked-401",
                    reply["body"]["error"] == "Sign in to Luna first.",
                    format!("revoked device token got wrong refusal: {reply}"),
                )?;
            }
            "member-list-after-delete" => {
                assert_body(
                    "device-list-empty-after-delete",
                    reply["body"] == json!([]),
                    format!("revoked device still listed: {reply}"),
                )?;
            }
            "create-zero-scope-token" => {
                let token = reply["body"]["token"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string();
                assert_body(
                    "device-zero-scope-shape",
                    token.len() >= 40
                        && reply["body"]["files"] == false
                        && reply["body"]["manage_other_apps"] == false
                        && reply["body"]["rotatable"] == true,
                    format!("unexpected zero-scope token: {reply}"),
                )?;
                w.state.token = token;
            }
            "zero-scope-directory-denied" => {
                assert_body(
                    "device-zero-scope-files-denied",
                    reply["body"]["error"] == "This app is not allowed to access your files.",
                    format!("wrong zero-scope refusal: {reply}"),
                )?;
            }
            _ => {}
        }
        w.state.phase += 1;
        Ok(())
    }

    fn check(&self, w: &World<'_, DeviceState>) -> Result<(), Failure> {
        let users = w
            .snapshot("luna")
            .and_then(|snap| snap["users"].as_array())
            .cloned()
            .unwrap_or_default();
        assert_body(
            "device-users-unchanged",
            users.len() == 2,
            format!(
                "device token actions changed the user list: {} users",
                users.len()
            ),
        )
    }
}

//! Password-protected share links: missing and wrong passwords are refused,
//! the right password sets a proof cookie, changing the password invalidates
//! the old proof, and clearing it reopens the link.

use serde::{Deserialize, Serialize};
use serde_json::json;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use lunad_tear_host::{LunaHost, Request};

use super::common::{decode_sent_action, expect_status, expect_text, tag_request};

const PASSWORD: &str = "hunter22hunter1";
const NEW_PASSWORD: &str = "another22pass1";

#[derive(Clone, Debug, Serialize)]
pub struct PasswordState {
    phase: u8,
    link_id: Option<String>,
    token: Option<String>,
    proof_cookie: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub enum Action {
    CreatePasswordLink,
    GuestNoPassword,
    GuestWrongPassword,
    GuestRightPassword,
    GuestProofCookie,
    AdminChangePassword,
    GuestOldProofRejected,
    GuestNewPassword,
    AdminClearPassword,
    GuestAfterClear,
}

pub struct ShareLinkPassword;

impl Test for ShareLinkPassword {
    type State = PasswordState;
    type Action = Action;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "share-link-password".to_owned(),
            description: Some(
                "password links require the header or proof cookie and changing the password revokes old proofs"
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
                ("shared/docs/b.txt".to_owned(), b"beta".to_vec()),
            ]),
        )
    }

    fn state(&self) -> PasswordState {
        PasswordState {
            phase: 0,
            link_id: None,
            token: None,
            proof_cookie: None,
        }
    }

    fn choices(&self, w: &World<'_, PasswordState>) -> Vec<Choice<Action>> {
        let next = match w.state.phase {
            0 => Action::CreatePasswordLink,
            1 => Action::GuestNoPassword,
            2 => Action::GuestWrongPassword,
            3 => Action::GuestRightPassword,
            4 => Action::GuestProofCookie,
            5 => Action::AdminChangePassword,
            6 => Action::GuestOldProofRejected,
            7 => Action::GuestNewPassword,
            8 => Action::AdminClearPassword,
            9 => Action::GuestAfterClear,
            _ => return Vec::new(),
        };
        vec![Choice::exact(next)]
    }

    fn act(&self, w: &mut World<'_, PasswordState>, action: Action) -> Result<(), Failure> {
        let token = w.state.token.clone().unwrap_or_default();
        let id = w.state.link_id.clone().unwrap_or_default();
        let proof = w.state.proof_cookie.clone().unwrap_or_default();
        let req = match &action {
            Action::CreatePasswordLink => Request::post(
                "/api/v1/access/links",
                json!({
                    "kind": "path",
                    "drive_id": "photos",
                    "path": "shared",
                    "caps": "view",
                    "password": PASSWORD,
                }),
            )
            .as_client("admin"),
            Action::GuestNoPassword => {
                Request::get(format!("/s/{token}/list?path=docs")).as_client("guest")
            }
            Action::GuestWrongPassword => Request::get(format!("/s/{token}/list?path=docs"))
                .header("x-share-password", "wrong-password")
                .as_client("guest"),
            Action::GuestRightPassword => Request::get(format!("/s/{token}/list?path=docs"))
                .header("x-share-password", PASSWORD)
                .as_client("guest"),
            Action::GuestProofCookie => Request::get(format!("/s/{token}/file?path=docs/a.txt"))
                .header("cookie", proof)
                .as_client("guest"),
            Action::AdminChangePassword => Request::patch(
                format!("/api/v1/access/links/{id}"),
                json!({ "password": NEW_PASSWORD }),
            )
            .as_client("admin"),
            Action::GuestOldProofRejected => Request::get(format!("/s/{token}/list?path=docs"))
                .header("cookie", proof)
                .as_client("guest"),
            Action::GuestNewPassword => Request::get(format!("/s/{token}/file?path=docs/a.txt"))
                .header("x-share-password", NEW_PASSWORD)
                .as_client("guest2"),
            Action::AdminClearPassword => Request::patch(
                format!("/api/v1/access/links/{id}"),
                json!({ "password": null }),
            )
            .as_client("admin"),
            Action::GuestAfterClear => {
                Request::get(format!("/s/{token}/list?path=docs")).as_client("guest2")
            }
        };
        w.state.phase += 1;
        w.send("luna", tag_request(req, &action));
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, PasswordState>,
        sent: &Sent,
        reply: serde_json::Value,
    ) -> Result<(), Failure> {
        let action = decode_sent_action::<Action>(sent)?;
        match action {
            Action::CreatePasswordLink => {
                expect_status(&reply, 200, "create-password-link")?;
                let id = reply["body"]["id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| {
                        Failure::assert("password-link-id", format!("no id: {reply}"))
                    })?;
                let token = reply["body"]["token"]
                    .as_str()
                    .filter(|t| !t.is_empty())
                    .ok_or_else(|| {
                        Failure::assert("password-link-token", format!("no token: {reply}"))
                    })?;
                w.state.link_id = Some(id.to_owned());
                w.state.token = Some(token.to_owned());
            }
            Action::GuestNoPassword | Action::GuestWrongPassword => {
                expect_status(&reply, 401, "password-required")?;
            }
            Action::GuestRightPassword => {
                expect_status(&reply, 200, "right-password")?;
                let id = w.state.link_id.as_deref().unwrap_or("");
                let cookie_name = format!("luna_link_{id}=");
                let set_cookies = reply["headers"]["set-cookie"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                let proof = set_cookies
                    .iter()
                    .filter_map(|v| v.as_str())
                    .find_map(|v| {
                        let first = v.split(';').next().unwrap_or("").trim();
                        first.starts_with(&cookie_name).then(|| first.to_owned())
                    })
                    .ok_or_else(|| {
                        Failure::assert(
                            "proof-cookie",
                            format!("expected {cookie_name} set-cookie, got {set_cookies:?}"),
                        )
                    })?;
                w.state.proof_cookie = Some(proof);
            }
            Action::GuestProofCookie => {
                expect_text(&reply, "alpha", "proof-cookie-file")?;
            }
            Action::AdminChangePassword => {
                expect_status(&reply, 200, "change-password")?;
            }
            Action::GuestOldProofRejected => {
                expect_status(&reply, 401, "old-proof-rejected")?;
            }
            Action::GuestNewPassword => {
                expect_text(&reply, "alpha", "new-password-file")?;
            }
            Action::AdminClearPassword => {
                expect_status(&reply, 200, "clear-password")?;
            }
            Action::GuestAfterClear => {
                expect_status(&reply, 200, "after-clear-list")?;
            }
        }
        Ok(())
    }
}

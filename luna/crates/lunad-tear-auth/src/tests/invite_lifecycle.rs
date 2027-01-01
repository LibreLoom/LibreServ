//! Invite create/list/redeem lifecycle, with two clients racing one single-use link.

use lunad_tear_host::{ADMIN_CLIENT, LunaHost, MEMBER_CLIENT, Request};
use serde::Serialize;
use serde_json::json;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::{Act, assert_body, assert_status, decode_act, info, luna_hosts, send_act};

#[derive(Default, Serialize)]
pub struct InviteState {
    phase: u8,
    invite_id: String,
    token: String,
    creates: u32,
    redeems: u32,
    successes: u32,
}

pub struct InviteLifecycleTest;

impl Test for InviteLifecycleTest {
    type State = InviteState;
    type Action = Act;

    fn info(&self) -> TestInfo {
        info(
            "auth-invite-lifecycle",
            "single-use invite create/list/redeem lifecycle with concurrent redemption",
            8,
            Some(2),
        )
    }

    fn hosts(&self) -> Hosts {
        luna_hosts(LunaHost::seeded())
    }

    fn state(&self) -> InviteState {
        InviteState::default()
    }

    fn choices(&self, w: &World<'_, InviteState>) -> Vec<Choice<Act>> {
        match w.state.phase {
            0 => vec![Choice::exact(Act::new(
                "member-list-invites-denied",
                Request::get("/api/v1/users/invites").as_client(MEMBER_CLIENT),
            ))],
            1 => vec![Choice::exact(Act::new(
                "create-invite",
                Request::post("/api/v1/users/invites", json!({ "role": "user" }))
                    .as_client(ADMIN_CLIENT),
            ))],
            2 => vec![Choice::exact(Act::new(
                "list-after-create",
                Request::get("/api/v1/users/invites").as_client(ADMIN_CLIENT),
            ))],
            3 => {
                // Two independent clients opening the same link in one round.
                vec![
                    Choice::exact(Act::new(
                        "redeem",
                        Request::post(
                            format!("/api/v1/invites/{}/redeem", w.state.token),
                            json!({
                                "display_name": "Guest A",
                                "username": "guesta",
                                "password": "a-Brand-new-p4ssphrase!",
                            }),
                        )
                        .as_client("guest-a"),
                    )),
                    Choice::exact(Act::new(
                        "redeem",
                        Request::post(
                            format!("/api/v1/invites/{}/redeem", w.state.token),
                            json!({
                                "display_name": "Guest B",
                                "username": "guestb",
                                "password": "a-Brand-new-p4ssphrase!",
                            }),
                        )
                        .as_client("guest-b"),
                    )),
                ]
            }
            4 => vec![Choice::exact(Act::new(
                "redeem",
                Request::post(
                    format!("/api/v1/invites/{}/redeem", w.state.token),
                    json!({
                        "display_name": "Guest C",
                        "username": "guestc",
                        "password": "a-Brand-new-p4ssphrase!",
                    }),
                )
                .as_client("guest-c"),
            ))],
            5 => vec![Choice::exact(Act::new(
                "read-redeemed-invite",
                Request::get(format!("/api/v1/invites/{}", w.state.token)).as_client("guest-a"),
            ))],
            6 => vec![Choice::exact(Act::new(
                "list-after-redeem",
                Request::get("/api/v1/users/invites").as_client(ADMIN_CLIENT),
            ))],
            _ => Vec::new(),
        }
    }

    fn act(&self, w: &mut World<'_, InviteState>, action: Act) -> Result<(), Failure> {
        send_act(w, action)
    }

    fn reply(
        &self,
        w: &mut World<'_, InviteState>,
        sent: &Sent,
        reply: serde_json::Value,
    ) -> Result<(), Failure> {
        let act = decode_act(sent)?;
        match act.kind.as_str() {
            "member-list-invites-denied" => {
                assert_status("invite-member-list-status", &reply, 403)?;
                w.state.phase = 1;
            }
            "create-invite" => {
                assert_status("invite-create-status", &reply, 201)?;
                let token = reply["body"]["token"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string();
                let id = reply["body"]["id"].as_str().unwrap_or_default().to_string();
                assert_body(
                    "invite-create-shape",
                    token.len() >= 43 && !id.is_empty(),
                    format!("invite create body missing token/id: {reply}"),
                )?;
                assert_body(
                    "invite-create-role",
                    reply["body"]["role"] == "user"
                        && reply["body"]["path"] == format!("/invite/{token}"),
                    format!("wrong invite role or path: {reply}"),
                )?;
                w.state.token = token;
                w.state.invite_id = id;
                w.state.creates += 1;
                w.state.phase = 2;
            }
            "list-after-create" => {
                assert_status("invite-list-status", &reply, 200)?;
                let invites = reply["body"]["invites"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                assert_body(
                    "invite-list-shape",
                    invites.len() == w.state.creates as usize
                        && invites
                            .iter()
                            .any(|i| i["id"] == w.state.invite_id.as_str())
                        && invites.iter().all(|i| i.get("token").is_none())
                        && invites.iter().all(|i| i.get("token_hash").is_none()),
                    format!(
                        "unexpected pending invite list (created {}): {reply}",
                        w.state.creates
                    ),
                )?;
                w.state.phase = 3;
            }
            "redeem" => {
                let status = reply["status"].as_u64().unwrap_or(0);
                assert_body(
                    "invite-redeem-status",
                    status == 200 || status == 404,
                    format!("redeem must be 200 or 404, got {status}: {reply}"),
                )?;
                if status == 200 {
                    w.state.successes += 1;
                    assert_body(
                        "invite-single-use",
                        w.state.successes <= 1,
                        format!(
                            "the same single-use invite created {} accounts: {reply}",
                            w.state.successes
                        ),
                    )?;
                    assert_body(
                        "invite-redeem-role",
                        reply["body"]["role"] == "user" && reply["body"]["ok"] == true,
                        format!("redeemed invite returned wrong shape: {reply}"),
                    )?;
                }
                w.state.redeems += 1;
                w.state.phase = if w.state.redeems >= 2 { 5 } else { 4 };
            }
            "read-redeemed-invite" => {
                assert_status("invite-read-status", &reply, 200)?;
                assert_body(
                    "invite-exactly-one-success",
                    w.state.successes == 1,
                    format!(
                        "expected one successful redemption, saw {}",
                        w.state.successes
                    ),
                )?;
                assert_body(
                    "invite-redeemed-invalid",
                    reply["body"] == json!({ "valid": false }),
                    format!("redeemed invite still looked valid: {reply}"),
                )?;
                w.state.phase = 6;
            }
            "list-after-redeem" => {
                assert_status("invite-list-empty-status", &reply, 200)?;
                let invites = reply["body"]["invites"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                assert_body(
                    "invite-list-after-redeem",
                    invites.len() == (w.state.creates - w.state.successes) as usize
                        && invites
                            .iter()
                            .all(|i| i["id"] != w.state.invite_id.as_str()),
                    format!(
                        "redeemed invite still listed or count wrong (created {}, success {}): {reply}",
                        w.state.creates, w.state.successes
                    ),
                )?;
                w.state.phase = 7;
            }
            other => {
                return Err(Failure::assert(
                    "unknown-action",
                    format!("unexpected action kind in reply: {other}"),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, InviteState>) -> Result<(), Failure> {
        assert_body(
            "invite-at-most-one-success",
            w.state.successes <= 1,
            format!(
                "more than one invite redemption succeeded: {}",
                w.state.successes
            ),
        )?;
        let users = w
            .snapshot("luna")
            .and_then(|snap| snap["users"].as_array())
            .cloned()
            .unwrap_or_default();
        assert_body(
            "invite-user-count",
            users.len() == 2 + w.state.successes as usize,
            format!(
                "expected {} users, found {}",
                2 + w.state.successes,
                users.len()
            ),
        )
    }
}

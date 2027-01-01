//! WebDAV honours member folder grants: read-only grants deny writes, full
//! grants allow them, outside paths stay hidden, and revoking a grant closes
//! the drive.

use lunad_tear_host::{LunaHost, Method, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::common::{DRIVE, HOST, anonymous, bearer, expect_body_str, expect_status};

#[derive(Default, Serialize)]
pub struct GrantsState {
    phase: u32,
    grant_id: String,
    token: String,
}

impl GrantsState {
    fn next_request(&self) -> Option<Request> {
        let auth = || Some(bearer(&self.token));
        Some(match self.phase {
            0 => Request::post(
                "/api/v1/access/members",
                json!({
                    "kind": "path",
                    "drive_id": DRIVE,
                    "path": "family",
                    "user_id": "user-member",
                    "caps": "view"
                }),
            )
            .as_client("admin"),
            1 => mint_token_for_member("Member webdav"),
            2 => anonymous(
                Request::get(format!("/dav/{DRIVE}/family/hi.txt"))
                    .header("authorization", auth().unwrap()),
            ),
            3 => anonymous(
                Request::get(format!("/dav/{DRIVE}/secret/nope.txt"))
                    .header("authorization", auth().unwrap()),
            ),
            4 => anonymous(
                Request::new(Method::Put, format!("/dav/{DRIVE}/family/new.txt"))
                    .header("authorization", auth().unwrap())
                    .bytes(b"data".to_vec()),
            ),
            5 => Request::post(
                "/api/v1/access/members",
                json!({
                    "kind": "path",
                    "drive_id": DRIVE,
                    "path": "family",
                    "user_id": "user-member",
                    "caps": "full"
                }),
            )
            .as_client("admin"),
            6 => anonymous(
                Request::new(Method::Put, format!("/dav/{DRIVE}/family/new.txt"))
                    .header("authorization", auth().unwrap())
                    .bytes(b"data".to_vec()),
            ),
            7 => anonymous(
                Request::get(format!("/dav/{DRIVE}/family/new.txt"))
                    .header("authorization", auth().unwrap()),
            ),
            8 => anonymous(
                Request::new(Method::Put, format!("/dav/{DRIVE}/secret/new.txt"))
                    .header("authorization", auth().unwrap())
                    .bytes(b"bad".to_vec()),
            ),
            9 => anonymous(
                Request::delete(format!("/dav/{DRIVE}/family/new.txt"))
                    .header("authorization", auth().unwrap()),
            ),
            10 => anonymous(
                Request::get(format!("/dav/{DRIVE}/family/new.txt"))
                    .header("authorization", auth().unwrap()),
            ),
            11 => Request::delete(format!("/api/v1/access/members/{}", self.grant_id))
                .as_client("admin"),
            12 => anonymous(
                Request::get(format!("/dav/{DRIVE}/family/hi.txt"))
                    .header("authorization", auth().unwrap()),
            ),
            _ => return None,
        })
    }
}

fn mint_token_for_member(name: &str) -> Request {
    Request::post(
        "/api/v1/device-tokens",
        json!({ "name": name, "files": true }),
    )
    .as_client("member")
}

pub struct DavGrantsTest;

impl Test for DavGrantsTest {
    type State = GrantsState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "dav-member-grants".to_owned(),
            description: Some(
                "WebDAV follows member grants: view reads only, full writes, outside paths denied, revoked grants close access"
                    .to_owned(),
            ),
            max_steps: Some(18),
            bug: None,
            services: None,
            hosts: vec![HOST.to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host(
            HOST,
            LunaHost::seeded_with_files(vec![
                ("family/hi.txt".to_owned(), b"hello".to_vec()),
                ("family/sub/inside.txt".to_owned(), b"inside".to_vec()),
                ("secret/nope.txt".to_owned(), b"nope".to_vec()),
            ]),
        )
    }

    fn state(&self) -> GrantsState {
        GrantsState::default()
    }

    fn choices(&self, w: &World<'_, GrantsState>) -> Vec<Choice<Request>> {
        w.state
            .next_request()
            .map(Choice::exact)
            .into_iter()
            .collect()
    }

    fn act(&self, w: &mut World<'_, GrantsState>, action: Request) -> Result<(), Failure> {
        w.state.phase += 1;
        w.send(HOST, action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, GrantsState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let step = w.state.phase - 1;
        match step {
            0 => {
                expect_status(&reply, 200, "grant-view-status")?;
                let id = reply["body"]["id"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("grant-view-id", format!("{reply}")))?;
                w.state.grant_id = id.to_owned();
            }
            1 => {
                expect_status(&reply, 200, "member-mint-status")?;
                let token = reply["body"]["token"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("member-mint-token", format!("{reply}")))?;
                w.state.token = token.to_owned();
            }
            2 => {
                expect_status(&reply, 200, "member-get-granted-status")?;
                expect_body_str(&reply, "hello", "member-get-granted-body")?;
            }
            3 => {
                expect_status(&reply, 403, "member-get-ungranted-status")?;
            }
            4 => {
                expect_status(&reply, 403, "view-grant-put-denied")?;
            }
            5 => {
                expect_status(&reply, 200, "grant-full-status")?;
                let id = reply["body"]["id"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("grant-full-id", format!("{reply}")))?;
                w.state.grant_id = id.to_owned();
            }
            6 => {
                expect_status(&reply, 201, "full-grant-put-status")?;
            }
            7 => {
                expect_status(&reply, 200, "full-grant-get-status")?;
                expect_body_str(&reply, "data", "full-grant-get-body")?;
            }
            8 => {
                expect_status(&reply, 403, "outside-put-denied")?;
            }
            9 => {
                expect_status(&reply, 204, "full-grant-delete-status")?;
            }
            10 => {
                expect_status(&reply, 404, "deleted-get-status")?;
            }
            11 => {
                expect_status(&reply, 200, "revoke-grant-status")?;
                if reply["body"]["ok"] != true {
                    return Err(Failure::assert(
                        "revoke-grant-ok",
                        format!("expected ok true: {reply}"),
                    ));
                }
            }
            12 => {
                expect_status(&reply, 403, "revoked-grant-status")?;
            }
            _ => {
                return Err(Failure::assert(
                    "unexpected-step",
                    format!("reply for unknown step {step}: {reply}"),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, GrantsState>) -> Result<(), Failure> {
        let phase = w.state.phase;
        let app = w.app::<lunad_tear_host::LunaApp>(HOST);
        let exists = |rel: &str| app.read_file(rel).is_ok();

        if phase >= 10 && exists("family/new.txt") {
            return Err(Failure::assert(
                "new-deleted",
                "family/new.txt still exists after DELETE",
            ));
        }
        if (7..10).contains(&phase) && !exists("family/new.txt") {
            return Err(Failure::assert(
                "new-exists",
                "family/new.txt missing after full-grant PUT",
            ));
        }
        if exists("secret/new.txt") {
            return Err(Failure::assert(
                "secret-untouched",
                "secret/new.txt exists after denied PUT",
            ));
        }
        if !exists("secret/nope.txt") || !exists("family/hi.txt") {
            return Err(Failure::assert(
                "seeded-untouched",
                "seeded files changed unexpectedly",
            ));
        }
        Ok(())
    }
}

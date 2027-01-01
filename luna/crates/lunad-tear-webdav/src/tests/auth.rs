//! WebDAV authentication, device-token scopes, Basic auth, session auth, and
//! token rotation/revocation.

use lunad_tear_host::{LunaHost, Method, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::common::{
    DRIVE, HOST, anonymous, basic_auth, bearer, expect_body_str, expect_error_contains,
    expect_status, header, mint_token,
};

#[derive(Default, Serialize)]
pub struct AuthState {
    phase: u32,
    no_files_token: String,
    files_token: String,
    files_token_id: String,
    enroll_code: String,
    rotated_token: String,
}

impl AuthState {
    fn next_request(&self) -> Option<Request> {
        Some(match self.phase {
            0 => mint_token("No files app", false, json!({})),
            1 => anonymous(
                Request::get(format!("/dav/{DRIVE}/hello.txt"))
                    .header("authorization", bearer(&self.no_files_token)),
            ),
            2 => mint_token("Files app", true, json!({})),
            3 => anonymous(
                Request::get(format!("/dav/{DRIVE}/hello.txt"))
                    .header("authorization", bearer(&self.files_token)),
            ),
            4 => anonymous(
                Request::new(Method::Head, format!("/dav/{DRIVE}/hello.txt"))
                    .header("authorization", basic_auth("admin", &self.files_token)),
            ),
            5 => anonymous(
                Request::get(format!("/dav/{DRIVE}/hello.txt"))
                    .header("authorization", basic_auth(&self.files_token, "")),
            ),
            6 => anonymous(Request::get(format!("/dav/{DRIVE}/hello.txt"))),
            7 => anonymous(
                Request::get(format!("/dav/{DRIVE}/hello.txt"))
                    .header("authorization", bearer("not-a-real-token")),
            ),
            8 => anonymous(
                Request::get(format!("/dav/{DRIVE}/hello.txt"))
                    .header("authorization", basic_auth("admin", "hunter22hunter1")),
            ),
            9 => Request::get(format!("/dav/{DRIVE}/hello.txt")).as_client("admin"),
            10 => Request::delete(format!("/api/v1/device-tokens/{}", self.files_token_id))
                .as_client("admin"),
            11 => anonymous(
                Request::get(format!("/dav/{DRIVE}/hello.txt"))
                    .header("authorization", bearer(&self.files_token)),
            ),
            12 => mint_token("Enrolling Mac", true, json!({ "enroll": true })),
            13 => anonymous(
                Request::get(format!("/dav/{DRIVE}/hello.txt"))
                    .header("authorization", bearer(&self.enroll_code)),
            ),
            14 => anonymous(
                Request::get(format!("/dav/{DRIVE}/hello.txt"))
                    .header("authorization", bearer(&self.enroll_code)),
            ),
            15 => anonymous(
                Request::get(format!("/dav/{DRIVE}/hello.txt"))
                    .header("authorization", bearer(&self.rotated_token)),
            ),
            _ => return None,
        })
    }
}

pub struct DavAuthTest;

impl Test for DavAuthTest {
    type State = AuthState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "dav-auth-scopes".to_owned(),
            description: Some(
                "WebDAV accepts only device tokens with file scope (Bearer, Basic, session) and honours revocation and rotation"
                    .to_owned(),
            ),
            max_steps: Some(20),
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
            LunaHost::seeded_with_files(vec![("hello.txt".to_owned(), b"hello".to_vec())]),
        )
    }

    fn state(&self) -> AuthState {
        AuthState::default()
    }

    fn choices(&self, w: &World<'_, AuthState>) -> Vec<Choice<Request>> {
        w.state
            .next_request()
            .map(Choice::exact)
            .into_iter()
            .collect()
    }

    fn act(&self, w: &mut World<'_, AuthState>, action: Request) -> Result<(), Failure> {
        w.state.phase += 1;
        w.send(HOST, action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, AuthState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let request = sent.decode::<Request>()?;
        let step = w.state.phase - 1;
        match step {
            0 => {
                expect_status(&reply, 200, "mint-no-files-status")?;
                let token = reply["body"]["token"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("mint-no-files-token", format!("{reply}")))?;
                w.state.no_files_token = token.to_owned();
            }
            1 => {
                expect_status(&reply, 403, "no-files-token-status")?;
                expect_error_contains(
                    &reply,
                    "not allowed to access your files",
                    "no-files-token-error",
                )?;
            }
            2 => {
                expect_status(&reply, 200, "mint-files-status")?;
                let token = reply["body"]["token"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("mint-files-token", format!("{reply}")))?;
                let id = reply["body"]["id"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("mint-files-id", format!("{reply}")))?;
                w.state.files_token = token.to_owned();
                w.state.files_token_id = id.to_owned();
            }
            3 => {
                expect_status(&reply, 200, "bearer-get-status")?;
                expect_body_str(&reply, "hello", "bearer-get-body")?;
            }
            4 => {
                expect_status(&reply, 200, "basic-password-head-status")?;
                if reply["body"] != Value::Null {
                    return Err(Failure::assert(
                        "basic-password-head-empty",
                        format!("HEAD returned a body: {reply}"),
                    ));
                }
                if header(&reply, "content-length") != Some("5") {
                    return Err(Failure::assert(
                        "basic-password-head-length",
                        format!("expected content-length 5: {reply}"),
                    ));
                }
            }
            5 => {
                expect_status(&reply, 200, "basic-username-get-status")?;
                expect_body_str(&reply, "hello", "basic-username-get-body")?;
            }
            6 => {
                expect_status(&reply, 401, "missing-auth-status")?;
            }
            7 => {
                expect_status(&reply, 401, "invalid-bearer-status")?;
            }
            8 => {
                expect_status(&reply, 401, "household-password-status")?;
                expect_error_contains(
                    &reply,
                    "code from Settings -> Devices",
                    "household-password-hint",
                )?;
            }
            9 => {
                expect_status(&reply, 200, "session-cookie-get-status")?;
                expect_body_str(&reply, "hello", "session-cookie-get-body")?;
            }
            10 => {
                expect_status(&reply, 204, "revoke-token-status")?;
            }
            11 => {
                expect_status(&reply, 401, "revoked-token-status")?;
            }
            12 => {
                expect_status(&reply, 200, "mint-enroll-status")?;
                let code = reply["body"]["token"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("mint-enroll-token", format!("{reply}")))?;
                w.state.enroll_code = code.to_owned();
            }
            13 => {
                expect_status(&reply, 200, "enroll-first-use-status")?;
                expect_body_str(&reply, "hello", "enroll-first-use-body")?;
                let rotated = header(&reply, "x-luna-token-rotation")
                    .ok_or_else(|| Failure::assert("enroll-rotation-header", format!("{reply}")))?;
                if rotated == w.state.enroll_code {
                    return Err(Failure::assert(
                        "enroll-rotation-new",
                        "rotation header repeated the enrollment code",
                    ));
                }
                w.state.rotated_token = rotated.to_owned();
            }
            14 => {
                expect_status(&reply, 200, "grace-replay-status")?;
                let rotated = header(&reply, "x-luna-token-rotation").ok_or_else(|| {
                    Failure::assert("grace-replay-rotation-header", format!("{reply}"))
                })?;
                if rotated != w.state.rotated_token {
                    return Err(Failure::assert(
                        "grace-replay-rotation-same",
                        format!("replay gave {rotated}, expected {}", w.state.rotated_token),
                    ));
                }
            }
            15 => {
                expect_status(&reply, 200, "rotated-token-status")?;
                expect_body_str(&reply, "hello", "rotated-token-body")?;
            }
            _ => {
                return Err(Failure::assert(
                    "unexpected-step",
                    format!("reply for unknown step {step}: {request:?}"),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, AuthState>) -> Result<(), Failure> {
        let app = w.app::<lunad_tear_host::LunaApp>(HOST);
        let bytes = app
            .read_file("hello.txt")
            .map_err(|e| Failure::assert("hello-unchanged", format!("{e}")))?;
        if bytes != b"hello" {
            return Err(Failure::assert(
                "hello-unchanged",
                format!("WebDAV reads mutated the drive: {bytes:?}"),
            ));
        }
        Ok(())
    }
}

pub struct DavPreSetupTest;

#[derive(Default, Serialize)]
pub struct PreSetupState {
    phase: u32,
}

impl Test for DavPreSetupTest {
    type State = PreSetupState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "dav-pre-setup".to_owned(),
            description: Some("WebDAV is closed until Luna has an account".to_owned()),
            max_steps: Some(2),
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
        Hosts::new().host(HOST, LunaHost::fresh())
    }

    fn state(&self) -> PreSetupState {
        PreSetupState::default()
    }

    fn choices(&self, w: &World<'_, PreSetupState>) -> Vec<Choice<Request>> {
        if w.state.phase == 0 {
            vec![Choice::exact(anonymous(Request::get(
                "/dav/photos/hello.txt",
            )))]
        } else {
            Vec::new()
        }
    }

    fn act(&self, w: &mut World<'_, PreSetupState>, action: Request) -> Result<(), Failure> {
        w.state.phase += 1;
        w.send(HOST, action);
        Ok(())
    }

    fn reply(
        &self,
        _w: &mut World<'_, PreSetupState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        expect_status(&reply, 403, "pre-setup-status")?;
        expect_error_contains(&reply, "isn't set up yet", "pre-setup-error")?;
        Ok(())
    }
}

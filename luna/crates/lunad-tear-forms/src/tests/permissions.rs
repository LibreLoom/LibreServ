//! Member access to form answers: no grant is denied, Read reads answers but
//! cannot change them, and Write can delete them.

use lunad_tear_host::{LunaHost, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use crate::common::{
    body, create_link_request, expect_json_str, expect_status, expect_u64, flush_drive_uploads,
    grant_member_request, has_file_ending, has_file_named, is_file_upload, submit_request,
    upload_form_request,
};

const FORM_PATH: &str = "rsvp.lunaform";

fn form_doc() -> Value {
    json!({
        "version": 2,
        "title": "Family reunion RSVP",
        "settings": { "collecting": true, "allowEdits": true },
        "questions": [
            {
                "id": "q_1",
                "type": "choice",
                "label": "Coming?",
                "required": true,
                "config": { "options": ["Yes", "No"] }
            }
        ]
    })
}

#[derive(Default, Serialize)]
pub struct PermissionsState {
    phase: u8,
    token: String,
    response_id: String,
}

pub struct FormPermissionsTest;

impl Test for FormPermissionsTest {
    type State = PermissionsState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "form-permissions".to_owned(),
            description: Some(
                "form answers need Read to view and Write to delete; a member without a grant cannot read or share"
                    .to_owned(),
            ),
            max_steps: Some(30),
            hosts: vec!["luna".to_owned()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", LunaHost::seeded())
    }

    fn state(&self) -> PermissionsState {
        PermissionsState::default()
    }

    fn choices(&self, w: &World<'_, PermissionsState>) -> Vec<Choice<Request>> {
        let s = &*w.state;
        let form_q = format!("drive_id=photos&path={FORM_PATH}");
        let action = match s.phase {
            0 => upload_form_request(FORM_PATH, &form_doc(), false),
            1 => create_link_request(FORM_PATH, "respond"),
            2 => Request::get(format!("/s/{}", s.token)).as_client("guest"),
            3 => submit_request(&s.token, json!({ "q_1": "Yes" }), "guest"),
            4 => Request::get(format!("/api/v1/forms/responses?{form_q}")).as_client("member"),
            5 => Request::get(format!("/api/v1/forms/summary?{form_q}")).as_client("member"),
            6 => Request::get(format!("/api/v1/forms/export?{form_q}&format=jsonl"))
                .as_client("member"),
            7 => Request::get(format!("/api/v1/forms/usage?{form_q}")).as_client("member"),
            8 => Request::get(format!("/api/v1/forms/sqlite?{form_q}")).as_client("member"),
            9 => Request::post(
                "/api/v1/access/links",
                json!({
                    "kind": "file",
                    "drive_id": "photos",
                    "path": FORM_PATH,
                    "caps": "respond"
                }),
            )
            .as_client("member"),
            10 => grant_member_request(FORM_PATH, "view"),
            11 => Request::get(format!("/api/v1/forms/responses?{form_q}")).as_client("member"),
            12 => Request::get(format!("/api/v1/forms/summary?{form_q}")).as_client("member"),
            13 => Request::get(format!("/api/v1/forms/export?{form_q}&format=jsonl"))
                .as_client("member"),
            14 => Request::get(format!("/api/v1/forms/usage?{form_q}")).as_client("member"),
            15 => Request::get(format!("/api/v1/forms/sqlite?{form_q}")).as_client("member"),
            16 => Request::delete(format!(
                "/api/v1/forms/responses?{form_q}&id={}",
                s.response_id
            ))
            .as_client("member"),
            17 => Request::post(
                "/api/v1/forms/responses/delete",
                json!({
                    "drive_id": "photos",
                    "path": FORM_PATH,
                    "ids": [s.response_id]
                }),
            )
            .as_client("member"),
            18 => Request::delete(format!("/api/v1/forms/responses?{form_q}&clear=1"))
                .as_client("member"),
            19 => Request::new(
                lunad_tear_host::Method::Put,
                format!("/api/v1/forms/sqlite?{form_q}&revision=1"),
            )
            .bytes(Vec::new())
            .header("content-type", "application/vnd.sqlite3")
            .as_client("member"),
            20 => grant_member_request(FORM_PATH, "full"),
            21 => Request::get(format!("/api/v1/forms/responses?{form_q}")).as_client("member"),
            22 => Request::delete(format!(
                "/api/v1/forms/responses?{form_q}&id={}",
                s.response_id
            ))
            .as_client("member"),
            23 => Request::get(format!("/api/v1/forms/responses?{form_q}&count=1"))
                .as_client("member"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(action)]
    }

    fn act(&self, w: &mut World<'_, PermissionsState>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, PermissionsState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let request = sent.decode::<Request>()?;
        if is_file_upload(&request) && crate::common::status(&reply) == 200 {
            flush_drive_uploads(w)?;
        }
        let s = &mut *w.state;
        match s.phase {
            0 => {
                expect_status(&reply, 200, "create-form")?;
                s.phase = 1;
            }
            1 => {
                expect_status(&reply, 200, "create-link")?;
                s.token = expect_json_str(body(&reply), "token", "link-token")?.to_owned();
                s.phase = 2;
            }
            2 => {
                expect_status(&reply, 200, "open-form")?;
                s.phase = 3;
            }
            3 => {
                expect_status(&reply, 200, "submit-valid")?;
                s.response_id = expect_json_str(body(&reply), "id", "response-id")?.to_owned();
                s.phase = 4;
            }
            4..=8 => {
                expect_status(&reply, 403, "member-without-grant-denied")?;
                s.phase += 1;
            }
            9 => {
                expect_status(&reply, 403, "member-without-grant-cannot-link")?;
                s.phase = 10;
            }
            10 => {
                expect_status(&reply, 200, "grant-view")?;
                s.phase = 11;
            }
            11 => {
                expect_status(&reply, 200, "read-member-list")?;
                let b = body(&reply);
                if b["total"] != 1 || b["responses"][0]["id"] != s.response_id.as_str() {
                    return Err(Failure::assert(
                        "read-member-list-body",
                        format!("unexpected response list: {b}"),
                    ));
                }
                s.phase = 12;
            }
            12 => {
                expect_status(&reply, 200, "read-member-summary")?;
                if body(&reply)["total"] != 1 {
                    return Err(Failure::assert(
                        "read-member-summary-body",
                        format!("unexpected summary: {reply}"),
                    ));
                }
                s.phase = 13;
            }
            13 => {
                expect_status(&reply, 200, "read-member-export")?;
                let text = body(&reply).as_str().unwrap_or("");
                if !text.contains("Yes") {
                    return Err(Failure::assert(
                        "read-member-export-body",
                        format!("unexpected export: {text:?}"),
                    ));
                }
                s.phase = 14;
            }
            14 => {
                expect_status(&reply, 200, "read-member-usage")?;
                let used = expect_u64(body(&reply), "used_bytes", "usage-used")?;
                if used == 0 {
                    return Err(Failure::assert(
                        "read-member-usage-positive",
                        format!("expected positive usage: {reply}"),
                    ));
                }
                s.phase = 15;
            }
            15 => {
                expect_status(&reply, 200, "read-member-sqlite")?;
                let has_revision = reply["headers"]
                    .get("x-form-revision")
                    .and_then(Value::as_array)
                    .is_some_and(|v| !v.is_empty());
                if !has_revision {
                    return Err(Failure::assert(
                        "sqlite-revision-header",
                        format!("missing x-form-revision header: {reply}"),
                    ));
                }
                s.phase = 16;
            }
            16 => {
                expect_status(&reply, 403, "read-member-cannot-delete")?;
                s.phase = 17;
            }
            17 => {
                expect_status(&reply, 403, "read-member-cannot-bulk-delete")?;
                s.phase = 18;
            }
            18 => {
                expect_status(&reply, 403, "read-member-cannot-clear")?;
                s.phase = 19;
            }
            19 => {
                expect_status(&reply, 403, "read-member-cannot-save-sqlite")?;
                s.phase = 20;
            }
            20 => {
                expect_status(&reply, 200, "grant-full")?;
                s.phase = 21;
            }
            21 => {
                expect_status(&reply, 200, "full-member-list")?;
                if body(&reply)["total"] != 1 {
                    return Err(Failure::assert(
                        "full-member-list-body",
                        format!("unexpected response list: {reply}"),
                    ));
                }
                s.phase = 22;
            }
            22 => {
                expect_status(&reply, 200, "full-member-delete")?;
                if body(&reply)["ok"] != true {
                    return Err(Failure::assert(
                        "full-member-delete-ok",
                        format!("delete did not report ok: {reply}"),
                    ));
                }
                s.phase = 23;
            }
            23 => {
                expect_status(&reply, 200, "full-member-count")?;
                let count = expect_u64(body(&reply), "count", "full-member-count")?;
                if count != 0 {
                    return Err(Failure::assert(
                        "full-member-count-zero",
                        format!("expected 0 responses, got {count}"),
                    ));
                }
                s.phase = 24;
            }
            other => {
                return Err(Failure::assert(
                    "unexpected-phase",
                    format!("unexpected reply in phase {other}"),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, PermissionsState>) -> Result<(), Failure> {
        let Some(snapshot) = w.snapshot("luna") else {
            return Ok(());
        };
        let s = &*w.state;
        if s.phase >= 2 && !has_file_named(snapshot, FORM_PATH) {
            return Err(Failure::assert(
                "form-file-exists",
                format!("{FORM_PATH} is missing from the drive snapshot"),
            ));
        }
        if s.phase >= 5 && !has_file_ending(snapshot, ".rsvp.lunaform.responses.sqlite") {
            return Err(Failure::assert(
                "answers-sidecar-exists",
                "the answers database sidecar should exist after the submission",
            ));
        }
        Ok(())
    }
}

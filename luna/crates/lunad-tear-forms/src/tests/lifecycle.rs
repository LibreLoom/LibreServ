//! Form lifecycle through the real HTTP API: create, share, open, submit, read,
//! edit, delete, and close.

use lunad_tear_host::Request;
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use crate::common::{
    body, create_link_request, expect_json_str, expect_status, expect_u64, flush_drive_uploads,
    has_file_ending, has_file_named, is_file_upload, submit_edit_request, submit_request,
    upload_form_request,
};
use lunad_tear_host::LunaHost;

const FORM_PATH: &str = "rsvp.lunaform";

fn open_form() -> Value {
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

fn closed_form() -> Value {
    let mut doc = open_form();
    doc["settings"]["collecting"] = json!(false);
    doc
}

#[derive(Default, Serialize)]
pub struct LifecycleState {
    phase: u8,
    respond_token: String,
    manage_token: String,
    response_id: String,
    edit_token: String,
    /// The live response count last reported by the server.
    live_count: u64,
}

pub struct FormLifecycleTest;

impl Test for FormLifecycleTest {
    type State = LifecycleState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "form-lifecycle".to_owned(),
            description: Some(
                "create a form, open it with a respond link, submit, read, edit, delete and close it"
                    .to_owned(),
            ),
            max_steps: Some(26),
            hosts: vec!["luna".to_owned()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", LunaHost::seeded())
    }

    fn state(&self) -> LifecycleState {
        LifecycleState::default()
    }

    fn choices(&self, w: &World<'_, LifecycleState>) -> Vec<Choice<Request>> {
        let s = &*w.state;
        let action = match s.phase {
            0 => upload_form_request(FORM_PATH, &open_form(), false),
            1 => create_link_request(FORM_PATH, "respond"),
            2 => create_link_request(FORM_PATH, "full"),
            3 => Request::get(format!("/s/{}", s.respond_token)).as_client("guest"),
            4 => submit_request(&s.respond_token, json!({ "q_1": "Yes" }), "guest"),
            5 => Request::get(format!("/s/{}/responses", s.manage_token)).as_client("guest"),
            6 => Request::get(format!(
                "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}"
            ))
            .as_client("admin"),
            7 => Request::get(format!(
                "/api/v1/forms/summary?drive_id=photos&path={FORM_PATH}"
            ))
            .as_client("admin"),
            8 => Request::get(format!(
                "/api/v1/forms/usage?drive_id=photos&path={FORM_PATH}"
            ))
            .as_client("admin"),
            9 => Request::get(format!(
                "/api/v1/forms/export?drive_id=photos&path={FORM_PATH}&format=csv"
            ))
            .as_client("admin"),
            10 => Request::get(format!(
                "/api/v1/forms/export?drive_id=photos&path={FORM_PATH}&format=jsonl"
            ))
            .as_client("admin"),
            11 => Request::get(format!(
                "/s/{}/respond?edit_token={}",
                s.respond_token, s.edit_token
            ))
            .as_client("guest"),
            12 => submit_edit_request(
                &s.respond_token,
                json!({ "q_1": "No" }),
                "guest",
                &s.edit_token,
                &s.response_id,
            ),
            13 => Request::get(format!(
                "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}&count=1"
            ))
            .as_client("admin"),
            14 => Request::get(format!(
                "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}"
            ))
            .as_client("admin"),
            15 => Request::get(format!("/s/{}/responses", s.respond_token)).as_client("guest"),
            16 => Request::delete(format!(
                "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}&id={}",
                s.response_id
            ))
            .as_client("admin"),
            17 => Request::get(format!(
                "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}&count=1"
            ))
            .as_client("admin"),
            18 => upload_form_request(FORM_PATH, &closed_form(), true),
            19 => Request::get(format!("/s/{}", s.respond_token)).as_client("guest"),
            20 => submit_request(&s.respond_token, json!({ "q_1": "Yes" }), "guest"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(action)]
    }

    fn act(&self, w: &mut World<'_, LifecycleState>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, LifecycleState>,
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
                expect_status(&reply, 200, "create-respond-link")?;
                s.respond_token =
                    expect_json_str(body(&reply), "token", "respond-link-token")?.to_owned();
                s.phase = 2;
            }
            2 => {
                expect_status(&reply, 200, "create-manage-link")?;
                s.manage_token =
                    expect_json_str(body(&reply), "token", "manage-link-token")?.to_owned();
                s.phase = 3;
            }
            3 => {
                expect_status(&reply, 200, "open-form")?;
                let b = body(&reply);
                if b["kind"] != "form" {
                    return Err(Failure::assert(
                        "open-form-kind",
                        format!("expected kind=form, got {b}"),
                    ));
                }
                if b["form"]["title"] != "Family reunion RSVP"
                    || b["form"]["questions"][0]["id"] != "q_1"
                {
                    return Err(Failure::assert(
                        "open-form-shape",
                        format!("unexpected form document: {b}"),
                    ));
                }
                if b["accepting"] != true || b["full"] != false {
                    return Err(Failure::assert(
                        "open-form-state",
                        format!("expected accepting and not full: {b}"),
                    ));
                }
                if b.get("entries").is_some() {
                    return Err(Failure::assert(
                        "open-form-no-entries",
                        "respond link must not list drive entries",
                    ));
                }
                s.phase = 4;
            }
            4 => {
                expect_status(&reply, 200, "submit-valid")?;
                let b = body(&reply);
                if b["ok"] != true {
                    return Err(Failure::assert(
                        "submit-ok",
                        format!("submit did not report ok: {b}"),
                    ));
                }
                s.response_id = expect_json_str(b, "id", "submit-id")?.to_owned();
                if !s.response_id.starts_with("r_") {
                    return Err(Failure::assert(
                        "submit-id-prefix",
                        format!("unexpected response id {}", s.response_id),
                    ));
                }
                s.edit_token = expect_json_str(b, "edit_token", "submit-edit-token")?.to_owned();
                if s.edit_token.len() < 16 {
                    return Err(Failure::assert(
                        "submit-edit-token-entropy",
                        "edit token should be a minted secret",
                    ));
                }
                s.phase = 5;
            }
            5 => {
                expect_status(&reply, 200, "full-link-read")?;
                let b = body(&reply);
                if b["total"] != 1 {
                    return Err(Failure::assert(
                        "full-link-total",
                        format!("expected 1 response, got {b}"),
                    ));
                }
                let rows = b["responses"].as_array().cloned().unwrap_or_default();
                if rows.len() != 1
                    || rows[0]["id"] != s.response_id
                    || rows[0]["answers"]["q_1"] != "Yes"
                    || rows[0].get("edit").is_some()
                {
                    return Err(Failure::assert(
                        "full-link-rows",
                        format!("unexpected response list: {b}"),
                    ));
                }
                if reply["headers"]["cache-control"]
                    .as_array()
                    .is_none_or(|v| !v.iter().any(|x| x == "no-store"))
                {
                    return Err(Failure::assert(
                        "full-link-no-store",
                        format!("missing no-store header: {reply}"),
                    ));
                }
                s.phase = 6;
            }
            6 => {
                expect_status(&reply, 200, "admin-read-responses")?;
                let b = body(&reply);
                if b["total"] != 1 || b["responses"][0]["id"] != s.response_id {
                    return Err(Failure::assert(
                        "admin-responses",
                        format!("unexpected admin response list: {b}"),
                    ));
                }
                s.phase = 7;
            }
            7 => {
                expect_status(&reply, 200, "summary")?;
                let b = body(&reply);
                if b["total"] != 1 {
                    return Err(Failure::assert(
                        "summary-total",
                        format!("expected total 1, got {b}"),
                    ));
                }
                let questions = b["questions"].as_array().cloned().unwrap_or_default();
                let q1 = questions.iter().find(|q| q["id"] == "q_1");
                let Some(q1) = q1 else {
                    return Err(Failure::assert(
                        "summary-q1",
                        format!("q_1 missing from summary: {b}"),
                    ));
                };
                if q1["answered"] != 1
                    || q1["values"][0]["value"] != "Yes"
                    || q1["values"][0]["count"] != 1
                {
                    return Err(Failure::assert(
                        "summary-values",
                        format!("unexpected q_1 summary: {q1}"),
                    ));
                }
                s.phase = 8;
            }
            8 => {
                expect_status(&reply, 200, "usage")?;
                let b = body(&reply);
                let used = expect_u64(b, "used_bytes", "usage-used")?;
                let quota = expect_u64(b, "quota_bytes", "usage-quota")?;
                if used == 0 || quota == 0 {
                    return Err(Failure::assert(
                        "usage-positive",
                        format!("expected positive usage and quota: {b}"),
                    ));
                }
                s.phase = 9;
            }
            9 => {
                expect_status(&reply, 200, "export-csv")?;
                let text = body(&reply).as_str().unwrap_or("");
                if !text.contains("Yes") {
                    return Err(Failure::assert(
                        "export-csv-content",
                        format!("CSV export did not include the answer: {text:?}"),
                    ));
                }
                s.phase = 10;
            }
            10 => {
                expect_status(&reply, 200, "export-jsonl")?;
                let text = body(&reply).as_str().unwrap_or("");
                if !text.contains("\"q_1\"") || !text.contains("Yes") || text.lines().count() != 1 {
                    return Err(Failure::assert(
                        "export-jsonl-content",
                        format!("unexpected JSONL export: {text:?}"),
                    ));
                }
                s.phase = 11;
            }
            11 => {
                expect_status(&reply, 200, "lookup-own")?;
                let b = body(&reply);
                if b["id"] != s.response_id.as_str() || b["answers"]["q_1"] != "Yes" {
                    return Err(Failure::assert(
                        "lookup-own-answer",
                        format!("unexpected own response lookup: {b}"),
                    ));
                }
                s.phase = 12;
            }
            12 => {
                expect_status(&reply, 200, "edit-response")?;
                let b = body(&reply);
                if b["id"] != s.response_id.as_str() {
                    return Err(Failure::assert(
                        "edit-keeps-id",
                        format!("edit changed the response id: {b}"),
                    ));
                }
                s.phase = 13;
            }
            13 => {
                expect_status(&reply, 200, "count-after-edit")?;
                let count = expect_u64(body(&reply), "count", "count-after-edit")?;
                s.live_count = count;
                if count != 1 {
                    return Err(Failure::assert(
                        "count-after-edit-one",
                        format!("editing must not add a response, got count {count}"),
                    ));
                }
                s.phase = 14;
            }
            14 => {
                expect_status(&reply, 200, "read-after-edit")?;
                let b = body(&reply);
                if b["responses"][0]["answers"]["q_1"] != "No" {
                    return Err(Failure::assert(
                        "edit-content",
                        format!("edit did not replace the answer: {b}"),
                    ));
                }
                s.phase = 15;
            }
            15 => {
                expect_status(&reply, 403, "respond-link-cannot-read")?;
                s.phase = 16;
            }
            16 => {
                expect_status(&reply, 200, "delete-response")?;
                if body(&reply)["ok"] != true {
                    return Err(Failure::assert(
                        "delete-ok",
                        format!("delete did not report ok: {reply}"),
                    ));
                }
                s.phase = 17;
            }
            17 => {
                expect_status(&reply, 200, "count-after-delete")?;
                let count = expect_u64(body(&reply), "count", "count-after-delete")?;
                s.live_count = count;
                if count != 0 {
                    return Err(Failure::assert(
                        "count-after-delete-zero",
                        format!("expected 0 responses after delete, got {count}"),
                    ));
                }
                s.phase = 18;
            }
            18 => {
                expect_status(&reply, 200, "close-form")?;
                s.phase = 19;
            }
            19 => {
                expect_status(&reply, 200, "open-closed-form")?;
                let b = body(&reply);
                if b["accepting"] != false {
                    return Err(Failure::assert(
                        "closed-accepting",
                        format!("closed form must not accept answers: {b}"),
                    ));
                }
                if b["form"]["settings"]["collecting"] != false {
                    return Err(Failure::assert(
                        "closed-setting",
                        format!("form document did not carry collecting=false: {b}"),
                    ));
                }
                if body(&reply)["closed_message"] != "This form isn't collecting answers anymore." {
                    return Err(Failure::assert(
                        "closed-message",
                        format!("unexpected closed message: {b}"),
                    ));
                }
                s.phase = 20;
            }
            20 => {
                expect_status(&reply, 403, "closed-submit")?;
                crate::common::expect_error_contains(
                    &reply,
                    "isn't collecting answers anymore",
                    "closed-submit-message",
                )?;
                s.phase = 21;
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

    fn check(&self, w: &World<'_, LifecycleState>) -> Result<(), Failure> {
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
        if s.phase >= 6
            && s.phase < 18
            && !has_file_ending(snapshot, ".rsvp.lunaform.responses.sqlite")
        {
            return Err(Failure::assert(
                "answers-sidecar-exists",
                "the answers database sidecar should exist while a response is stored",
            ));
        }
        if s.phase > 4 && s.phase < 18 && s.live_count > 0 && s.response_id.is_empty() {
            return Err(Failure::assert(
                "response-id-known",
                "a live response must have a known id",
            ));
        }
        Ok(())
    }
}

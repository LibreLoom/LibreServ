//! Answer validation and the `maxResponses` cap, including live-count freeing
//! after a response is deleted and a full reset.

use lunad_tear_host::{LunaHost, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use crate::common::{
    body, create_link_request, expect_error_contains, expect_error_equals, expect_json_str,
    expect_status, expect_u64, flush_drive_uploads, has_file_ending, has_file_named,
    is_file_upload, submit_request, upload_form_request,
};

const FORM_PATH: &str = "signup.lunaform";
const MAX_RESPONSES: u64 = 2;

fn signup_form() -> Value {
    json!({
        "version": 2,
        "title": "Signup",
        "settings": { "collecting": true, "allowEdits": true, "maxResponses": MAX_RESPONSES },
        "questions": [
            {
                "id": "q_choice",
                "type": "choice",
                "label": "Coming?",
                "required": true,
                "config": { "options": ["Yes", "No"] }
            },
            {
                "id": "q_num",
                "type": "number",
                "label": "Guests",
                "required": true,
                "config": { "min": 1, "max": 5 }
            },
            {
                "id": "q_note",
                "type": "short_text",
                "label": "Note",
                "config": { "maxLength": 5 }
            },
            {
                "id": "q_long",
                "type": "long_text",
                "label": "Story"
            }
        ]
    })
}

#[derive(Default, Serialize)]
pub struct ValidationState {
    phase: u8,
    token: String,
    first_id: String,
    second_id: String,
    third_id: String,
    live_count: u64,
}

pub struct FormValidationLimitsTest;

impl Test for FormValidationLimitsTest {
    type State = ValidationState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "form-validation-limits".to_owned(),
            description: Some(
                "required, shape, range and length checks, unknown answer dropping, and maxResponses with delete and clear"
                    .to_owned(),
            ),
            max_steps: Some(24),
            hosts: vec!["luna".to_owned()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", LunaHost::seeded())
    }

    fn state(&self) -> ValidationState {
        ValidationState::default()
    }

    fn choices(&self, w: &World<'_, ValidationState>) -> Vec<Choice<Request>> {
        let s = &*w.state;
        let action = match s.phase {
            0 => upload_form_request(FORM_PATH, &signup_form(), false),
            1 => create_link_request(FORM_PATH, "respond"),
            2 => Request::get(format!("/s/{}", s.token)).as_client("guest"),
            3 => submit_request(&s.token, json!({}), "guest"),
            4 => submit_request(
                &s.token,
                json!({ "q_choice": "Maybe", "q_num": 2 }),
                "guest",
            ),
            5 => submit_request(&s.token, json!({ "q_choice": "Yes", "q_num": 9 }), "guest"),
            6 => submit_request(
                &s.token,
                json!({ "q_choice": "Yes", "q_num": 2, "q_note": "abcdef" }),
                "guest",
            ),
            7 => submit_request(
                &s.token,
                json!({
                    "q_choice": "Yes",
                    "q_num": 2,
                    "q_long": "x".repeat(32 * 1024 + 1)
                }),
                "guest",
            ),
            8 => submit_request(
                &s.token,
                json!({
                    "q_choice": "Yes",
                    "q_num": 2,
                    "q_unknown": "ignored"
                }),
                "guest",
            ),
            9 => Request::get(format!(
                "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}"
            ))
            .as_client("admin"),
            10 => submit_request(&s.token, json!({ "q_choice": "No", "q_num": 1 }), "guest"),
            11 => submit_request(&s.token, json!({ "q_choice": "Yes", "q_num": 3 }), "guest"),
            12 => Request::get(format!("/s/{}", s.token)).as_client("guest"),
            13 => Request::get(format!(
                "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}&count=1"
            ))
            .as_client("admin"),
            14 => Request::delete(format!(
                "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}&id={}",
                s.first_id
            ))
            .as_client("admin"),
            15 => submit_request(&s.token, json!({ "q_choice": "Yes", "q_num": 3 }), "guest"),
            16 => Request::get(format!(
                "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}&count=1"
            ))
            .as_client("admin"),
            17 => Request::delete(format!(
                "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}&clear=1"
            ))
            .as_client("admin"),
            18 => Request::get(format!(
                "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}&count=1"
            ))
            .as_client("admin"),
            19 => Request::get(format!("/s/{}", s.token)).as_client("guest"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(action)]
    }

    fn act(&self, w: &mut World<'_, ValidationState>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, ValidationState>,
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
                let b = body(&reply);
                if b["accepting"] != true || b["full"] != false {
                    return Err(Failure::assert(
                        "open-form-state",
                        format!("unexpected open form state: {b}"),
                    ));
                }
                s.phase = 3;
            }
            3 => {
                expect_status(&reply, 400, "missing-required")?;
                expect_error_contains(&reply, "still needs an answer", "missing-required-msg")?;
                s.phase = 4;
            }
            4 => {
                expect_status(&reply, 400, "choice-out-of-options")?;
                expect_error_contains(&reply, "Coming?", "choice-out-of-options-msg")?;
                s.phase = 5;
            }
            5 => {
                expect_status(&reply, 400, "number-out-of-range")?;
                expect_error_contains(&reply, "Guests", "number-out-of-range-msg")?;
                s.phase = 6;
            }
            6 => {
                expect_status(&reply, 400, "too-long-max-length")?;
                expect_error_contains(&reply, "Note", "too-long-max-length-msg")?;
                expect_error_contains(&reply, "too long", "too-long-max-length-sentence")?;
                s.phase = 7;
            }
            7 => {
                expect_status(&reply, 400, "too-long-text")?;
                expect_error_contains(&reply, "Story", "too-long-text-msg")?;
                s.phase = 8;
            }
            8 => {
                expect_status(&reply, 200, "valid-submit-drops-unknown")?;
                s.first_id = expect_json_str(body(&reply), "id", "first-id")?.to_owned();
                s.phase = 9;
            }
            9 => {
                expect_status(&reply, 200, "read-stored-answers")?;
                let b = body(&reply);
                if b["total"] != 1 {
                    return Err(Failure::assert(
                        "stored-total",
                        format!("expected one stored response, got {b}"),
                    ));
                }
                let answers = &b["responses"][0]["answers"];
                if answers["q_choice"] != "Yes"
                    || answers["q_num"] != 2
                    || answers.get("q_unknown").is_some()
                {
                    return Err(Failure::assert(
                        "unknown-field-dropped",
                        format!("unexpected stored answers: {answers}"),
                    ));
                }
                s.live_count = 1;
                s.phase = 10;
            }
            10 => {
                expect_status(&reply, 200, "second-submit")?;
                s.second_id = expect_json_str(body(&reply), "id", "second-id")?.to_owned();
                s.phase = 11;
            }
            11 => {
                expect_status(&reply, 403, "cap-reached")?;
                expect_error_equals(
                    &reply,
                    "This form has all the answers it can take.",
                    "cap-message",
                )?;
                s.phase = 12;
            }
            12 => {
                expect_status(&reply, 200, "open-full-form")?;
                let b = body(&reply);
                if b["full"] != true || b["accepting"] != true {
                    return Err(Failure::assert(
                        "full-form-state",
                        format!("expected full but still accepting: {b}"),
                    ));
                }
                if b["closed_message"] != "This form has all the answers it can take." {
                    return Err(Failure::assert(
                        "full-message",
                        format!("unexpected full message: {b}"),
                    ));
                }
                s.phase = 13;
            }
            13 => {
                expect_status(&reply, 200, "count-at-cap")?;
                let count = expect_u64(body(&reply), "count", "count-at-cap")?;
                s.live_count = count;
                if count != MAX_RESPONSES {
                    return Err(Failure::assert(
                        "count-at-cap-two",
                        format!("expected {MAX_RESPONSES} responses, got {count}"),
                    ));
                }
                s.phase = 14;
            }
            14 => {
                expect_status(&reply, 200, "delete-first")?;
                s.phase = 15;
            }
            15 => {
                expect_status(&reply, 200, "submit-after-delete")?;
                s.third_id = expect_json_str(body(&reply), "id", "third-id")?.to_owned();
                if s.third_id == s.first_id || s.third_id == s.second_id {
                    return Err(Failure::assert(
                        "new-id-after-delete",
                        "a new submission should get a fresh response id",
                    ));
                }
                s.phase = 16;
            }
            16 => {
                expect_status(&reply, 200, "count-after-refill")?;
                let count = expect_u64(body(&reply), "count", "count-after-refill")?;
                s.live_count = count;
                if count != MAX_RESPONSES {
                    return Err(Failure::assert(
                        "count-after-refill-two",
                        format!("expected {MAX_RESPONSES} responses, got {count}"),
                    ));
                }
                s.phase = 17;
            }
            17 => {
                expect_status(&reply, 200, "clear-all")?;
                s.phase = 18;
            }
            18 => {
                expect_status(&reply, 200, "count-after-clear")?;
                let count = expect_u64(body(&reply), "count", "count-after-clear")?;
                s.live_count = count;
                if count != 0 {
                    return Err(Failure::assert(
                        "count-after-clear-zero",
                        format!("expected 0 responses after clear, got {count}"),
                    ));
                }
                s.phase = 19;
            }
            19 => {
                expect_status(&reply, 200, "open-after-clear")?;
                let b = body(&reply);
                if b["full"] != false || b["accepting"] != true {
                    return Err(Failure::assert(
                        "open-after-clear-state",
                        format!("cleared form should be open and accepting: {b}"),
                    ));
                }
                s.phase = 20;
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

    fn check(&self, w: &World<'_, ValidationState>) -> Result<(), Failure> {
        let Some(snapshot) = w.snapshot("luna") else {
            return Ok(());
        };
        let s = &*w.state;
        if s.live_count > MAX_RESPONSES {
            return Err(Failure::assert(
                "cap-never-exceeded",
                format!("live count {} exceeded cap {MAX_RESPONSES}", s.live_count),
            ));
        }
        if s.phase >= 2 && !has_file_named(snapshot, FORM_PATH) {
            return Err(Failure::assert(
                "form-file-exists",
                format!("{FORM_PATH} is missing from the drive snapshot"),
            ));
        }
        if s.phase >= 10 && !has_file_ending(snapshot, ".signup.lunaform.responses.sqlite") {
            return Err(Failure::assert(
                "answers-sidecar-exists",
                "the answers database sidecar should exist once answers were saved",
            ));
        }
        Ok(())
    }
}

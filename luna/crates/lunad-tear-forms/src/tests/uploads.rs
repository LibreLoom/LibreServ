//! Attachment upload constraints, claiming an upload exactly once, and removal
//! with the answer.

use lunad_tear_host::{LunaHost, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use crate::common::{
    body, create_link_request, expect_error_contains, expect_json_str, expect_status,
    flush_drive_uploads, has_file_ending, has_file_named, has_pending_file, has_sent_file,
    is_file_upload, respond_file_request, submit_request, upload_form_request,
};

const FORM_PATH: &str = "receipts.lunaform";
const VALID_PDF: &[u8] = b"%PDF-1.4\nhello";

fn receipts_form() -> Value {
    json!({
        "version": 2,
        "title": "Receipts",
        "settings": { "collecting": true, "allowEdits": true, "maxResponses": 5 },
        "questions": [
            {
                "id": "q_file",
                "type": "file",
                "label": "Receipt",
                "config": { "maxFileMb": 0.01 }
            },
            {
                "id": "q_name",
                "type": "short_text",
                "label": "Name",
                "required": true
            }
        ]
    })
}

#[derive(Default, Serialize)]
pub struct UploadState {
    phase: u8,
    token: String,
    file_name: String,
    response_id: String,
}

pub struct FormFileUploadsTest;

impl Test for FormFileUploadsTest {
    type State = UploadState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "form-file-uploads".to_owned(),
            description: Some(
                "public form uploads enforce question, kind, content and size limits and are claimed once"
                    .to_owned(),
            ),
            max_steps: Some(22),
            hosts: vec!["luna".to_owned()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", LunaHost::seeded())
    }

    fn state(&self) -> UploadState {
        UploadState::default()
    }

    fn choices(&self, w: &World<'_, UploadState>) -> Vec<Choice<Request>> {
        let s = &*w.state;
        let token = s.token.clone();
        let action = match s.phase {
            0 => upload_form_request(FORM_PATH, &receipts_form(), false),
            1 => create_link_request(FORM_PATH, "respond"),
            2 => Request::get(format!("/s/{token}")).as_client("guest"),
            3 => respond_file_request(&token, None, "scan.pdf", VALID_PDF, "guest"),
            4 => respond_file_request(&token, Some("q_missing"), "scan.pdf", VALID_PDF, "guest"),
            5 => respond_file_request(&token, Some("q_file"), "notes.txt", b"hello", "guest"),
            6 => respond_file_request(&token, Some("q_file"), "fake.pdf", b"not a pdf", "guest"),
            7 => {
                let mut too_big = b"%PDF-1.4\n".to_vec();
                too_big.resize(20_000, b'0');
                respond_file_request(&token, Some("q_file"), "big.pdf", &too_big, "guest")
            }
            8 => respond_file_request(&token, Some("q_file"), "empty.pdf", b"", "guest"),
            9 => respond_file_request(&token, Some("q_file"), "receipt.pdf", VALID_PDF, "guest"),
            10 => submit_request(
                &token,
                json!({ "q_name": "Ann", "q_file": s.file_name }),
                "guest",
            ),
            11 => Request::get(format!(
                "/api/v1/forms/file?drive_id=photos&path={FORM_PATH}&name={}",
                s.file_name
            ))
            .as_client("admin"),
            12 => submit_request(
                &token,
                json!({ "q_name": "Bob", "q_file": s.file_name }),
                "guest-b",
            ),
            13 => Request::get(format!(
                "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}"
            ))
            .as_client("admin"),
            14 => Request::delete(format!(
                "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}&id={}",
                s.response_id
            ))
            .as_client("admin"),
            15 => Request::get(format!(
                "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}&count=1"
            ))
            .as_client("admin"),
            16 => Request::get(format!(
                "/api/v1/forms/file?drive_id=photos&path={FORM_PATH}&name={}",
                s.file_name
            ))
            .as_client("admin"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(action)]
    }

    fn act(&self, w: &mut World<'_, UploadState>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, UploadState>,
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
                expect_status(&reply, 400, "upload-no-question")?;
                expect_error_contains(&reply, "which question", "upload-no-question-msg")?;
                s.phase = 4;
            }
            4 => {
                expect_status(&reply, 400, "upload-unknown-question")?;
                expect_error_contains(&reply, "isn't on this form", "upload-unknown-question-msg")?;
                s.phase = 5;
            }
            5 => {
                expect_status(&reply, 400, "upload-wrong-kind")?;
                expect_error_contains(
                    &reply,
                    "only takes images or PDF files",
                    "upload-wrong-kind-msg",
                )?;
                s.phase = 6;
            }
            6 => {
                expect_status(&reply, 400, "upload-wrong-content")?;
                expect_error_contains(
                    &reply,
                    "only takes images or PDF files",
                    "upload-wrong-content-msg",
                )?;
                s.phase = 7;
            }
            7 => {
                expect_status(&reply, 413, "upload-over-question-limit")?;
                expect_error_contains(&reply, "over", "upload-over-question-limit-msg")?;
                s.phase = 8;
            }
            8 => {
                expect_status(&reply, 400, "upload-empty")?;
                expect_error_contains(&reply, "was empty", "upload-empty-msg")?;
                s.phase = 9;
            }
            9 => {
                expect_status(&reply, 200, "upload-valid")?;
                let name = expect_json_str(body(&reply), "name", "upload-name")?.to_owned();
                if !name.ends_with(".pdf") {
                    return Err(Failure::assert(
                        "upload-name-ext",
                        format!("expected a minted PDF name, got {name}"),
                    ));
                }
                s.file_name = name;
                s.phase = 10;
            }
            10 => {
                expect_status(&reply, 200, "submit-with-file")?;
                s.response_id = expect_json_str(body(&reply), "id", "submit-id")?.to_owned();
                s.phase = 11;
            }
            11 => {
                expect_status(&reply, 200, "admin-read-attachment")?;
                let content_type = reply["headers"]["content-type"]
                    .as_array()
                    .map(|v| v.iter().any(|x| x == "application/pdf"))
                    .unwrap_or(false);
                if !content_type {
                    return Err(Failure::assert(
                        "attachment-content-type",
                        format!("expected application/pdf, got {reply}"),
                    ));
                }
                let text = body(&reply).as_str().unwrap_or("");
                if !text.starts_with("%PDF-") {
                    return Err(Failure::assert(
                        "attachment-bytes",
                        format!("attachment body did not hold the PDF: {reply}"),
                    ));
                }
                s.phase = 12;
            }
            12 => {
                expect_status(&reply, 400, "reuse-claimed-file")?;
                expect_error_contains(&reply, "Attach the file", "reuse-claimed-file-msg")?;
                s.phase = 13;
            }
            13 => {
                expect_status(&reply, 200, "read-responses")?;
                let b = body(&reply);
                if b["total"] != 1 || b["responses"][0]["answers"]["q_file"] != s.file_name.as_str()
                {
                    return Err(Failure::assert(
                        "response-names-file",
                        format!("unexpected stored response: {b}"),
                    ));
                }
                s.phase = 14;
            }
            14 => {
                expect_status(&reply, 200, "delete-response")?;
                s.phase = 15;
            }
            15 => {
                expect_status(&reply, 200, "count-after-delete")?;
                let count = crate::common::expect_u64(body(&reply), "count", "count")?;
                if count != 0 {
                    return Err(Failure::assert(
                        "count-zero",
                        format!("expected 0 responses, got {count}"),
                    ));
                }
                s.phase = 16;
            }
            16 => {
                expect_status(&reply, 404, "attachment-gone-after-delete")?;
                s.phase = 17;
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

    fn check(&self, w: &World<'_, UploadState>) -> Result<(), Failure> {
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
        if s.phase == 10 && !s.file_name.is_empty() && !has_pending_file(snapshot, &s.file_name) {
            return Err(Failure::assert(
                "pending-upload-exists",
                format!("upload {} should wait in pending", s.file_name),
            ));
        }
        if s.phase >= 11 && s.phase < 15 && !s.file_name.is_empty() {
            if !has_sent_file(snapshot, &s.file_name) {
                return Err(Failure::assert(
                    "claimed-upload-exists",
                    format!(
                        "claimed attachment {} should sit in the form folder",
                        s.file_name
                    ),
                ));
            }
            if has_pending_file(snapshot, &s.file_name) {
                return Err(Failure::assert(
                    "claimed-upload-left-pending",
                    format!("attachment {} should have left pending", s.file_name),
                ));
            }
        }
        if s.phase >= 11 && !has_file_ending(snapshot, ".receipts.lunaform.responses.sqlite") {
            return Err(Failure::assert(
                "answers-sidecar-exists",
                "the answers database sidecar should exist after the submission",
            ));
        }
        if s.phase >= 15 && !s.file_name.is_empty() && has_file_named(snapshot, &s.file_name) {
            return Err(Failure::assert(
                "attachment-removed",
                format!(
                    "attachment {} should be removed with its response",
                    s.file_name
                ),
            ));
        }
        Ok(())
    }
}

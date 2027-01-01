//! Three public respondents race for the last two slots of a capped form.
//! Whatever the interleaving, exactly two succeed and the stored count stays
//! within `maxResponses`.

use lunad_tear_host::{LunaHost, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use crate::common::{
    body, create_link_request, expect_error_equals, expect_json_str, expect_status, expect_u64,
    has_file_ending, has_file_named, submit_request,
};

const FORM_PATH: &str = "potluck.lunaform";
const MAX_RESPONSES: u64 = 2;
const CLIENTS: [&str; 3] = ["guest-a", "guest-b", "guest-c"];

fn potluck_form() -> Value {
    json!({
        "version": 2,
        "title": "Potluck",
        "settings": { "collecting": true, "allowEdits": true, "maxResponses": MAX_RESPONSES },
        "questions": [
            { "id": "q_name", "type": "short_text", "label": "Name", "required": true }
        ]
    })
}

#[derive(Default, Serialize)]
pub struct RaceState {
    phase: u8,
    token: String,
    attempted: Vec<String>,
    submits: u32,
    replies: Vec<u64>,
    count: u64,
}

pub struct FormConcurrentCapTest;

impl Test for FormConcurrentCapTest {
    type State = RaceState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "form-concurrent-cap".to_owned(),
            description: Some(
                "concurrent public submissions cannot exceed maxResponses and the full form rejects the rest"
                    .to_owned(),
            ),
            max_steps: Some(12),
            hosts: vec!["luna".to_owned()],
            concurrency: Some(2),
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host(
            "luna",
            LunaHost::seeded_with_files(vec![(
                FORM_PATH.to_owned(),
                serde_json::to_vec(&potluck_form()).expect("form document is JSON"),
            )]),
        )
    }

    fn state(&self) -> RaceState {
        RaceState::default()
    }

    fn choices(&self, w: &World<'_, RaceState>) -> Vec<Choice<Request>> {
        let s = &*w.state;
        match s.phase {
            0 => vec![Choice::exact(create_link_request(FORM_PATH, "respond"))],
            1 => CLIENTS
                .iter()
                .filter(|client| !s.attempted.iter().any(|seen| seen == *client))
                .map(|client| {
                    Choice::exact(submit_request(
                        &s.token,
                        json!({ "q_name": *client }),
                        client,
                    ))
                })
                .collect(),
            2 => vec![Choice::exact(
                Request::get(format!(
                    "/api/v1/forms/responses?drive_id=photos&path={FORM_PATH}&count=1"
                ))
                .as_client("admin"),
            )],
            3 => vec![Choice::exact(
                Request::get(format!("/s/{}", s.token)).as_client("guest-a"),
            )],
            _ => Vec::new(),
        }
    }

    fn act(&self, w: &mut World<'_, RaceState>, action: Request) -> Result<(), Failure> {
        if action.method == lunad_tear_host::Method::Post && action.path.ends_with("/respond") {
            let client = action.client.clone().unwrap_or_default();
            if !w.state.attempted.iter().any(|seen| seen == &client) {
                w.state.attempted.push(client);
            }
            w.state.submits += 1;
        }
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, RaceState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let request = sent.decode::<Request>()?;
        let s = &mut *w.state;
        // Tear may repeat a setup choice to fill a concurrent round, so dispatch
        // on the request itself and keep each repeated request idempotent.
        if request.method == lunad_tear_host::Method::Post && request.path == "/api/v1/access/links"
        {
            expect_status(&reply, 200, "create-link")?;
            s.token = expect_json_str(body(&reply), "token", "link-token")?.to_owned();
            if s.phase < 1 {
                s.phase = 1;
            }
            return Ok(());
        }
        if request.method == lunad_tear_host::Method::Post && request.path.ends_with("/respond") {
            let code = crate::common::status(&reply);
            match code {
                200 => {
                    if body(&reply)["ok"] != true {
                        return Err(Failure::assert(
                            "submit-ok",
                            format!("successful submit did not report ok: {reply}"),
                        ));
                    }
                }
                403 => {
                    expect_error_equals(
                        &reply,
                        "This form has all the answers it can take.",
                        "cap-refusal",
                    )?;
                }
                other => {
                    return Err(Failure::assert(
                        "submit-status",
                        format!("unexpected submit status {other}: {reply}"),
                    ));
                }
            }
            s.replies.push(code);
            let all_attempted = CLIENTS
                .iter()
                .all(|client| s.attempted.iter().any(|seen| seen == client));
            if all_attempted && s.replies.len() as u32 == s.submits {
                s.phase = 2;
            }
            return Ok(());
        }
        if request.method == lunad_tear_host::Method::Get
            && request.path.starts_with("/api/v1/forms/responses")
        {
            expect_status(&reply, 200, "count-after-race")?;
            let count = expect_u64(body(&reply), "count", "count-after-race")?;
            s.count = count;
            if count != MAX_RESPONSES {
                return Err(Failure::assert(
                    "count-at-cap",
                    format!("expected {MAX_RESPONSES} stored responses, got {count}"),
                ));
            }
            if s.phase < 3 {
                s.phase = 3;
            }
            return Ok(());
        }
        if request.method == lunad_tear_host::Method::Get
            && request.path == format!("/s/{}", s.token)
        {
            expect_status(&reply, 200, "open-full-form")?;
            let b = body(&reply);
            if b["full"] != true || b["accepting"] != true {
                return Err(Failure::assert(
                    "full-form-state",
                    format!("expected full and accepting: {b}"),
                ));
            }
            if b["closed_message"] != "This form has all the answers it can take." {
                return Err(Failure::assert(
                    "full-message",
                    format!("unexpected full message: {b}"),
                ));
            }
            if s.phase < 4 {
                s.phase = 4;
            }
            return Ok(());
        }
        Err(Failure::assert(
            "unexpected-request",
            format!(
                "unexpected reply to {:?} {}: {reply}",
                request.method, request.path
            ),
        ))
    }

    fn check(&self, w: &World<'_, RaceState>) -> Result<(), Failure> {
        let s = &*w.state;
        let successes = s.replies.iter().filter(|code| **code == 200).count();
        let refusals = s.replies.iter().filter(|code| **code == 403).count();
        if successes + refusals != s.replies.len() {
            return Err(Failure::assert(
                "submit-replies-known",
                format!("unexpected submit statuses: {:?}", s.replies),
            ));
        }
        if successes > MAX_RESPONSES as usize {
            return Err(Failure::assert(
                "cap-success-count",
                format!("{successes} submissions succeeded, over the cap of {MAX_RESPONSES}"),
            ));
        }
        if s.phase >= 2 && successes != MAX_RESPONSES as usize {
            return Err(Failure::assert(
                "cap-filled-exactly",
                format!(
                    "expected {MAX_RESPONSES} successful submissions, saw {successes} ({:?})",
                    s.replies
                ),
            ));
        }
        if s.phase >= 2 && s.count > MAX_RESPONSES {
            return Err(Failure::assert(
                "stored-count-within-cap",
                format!("stored count {} exceeds cap {MAX_RESPONSES}", s.count),
            ));
        }
        let Some(snapshot) = w.snapshot("luna") else {
            return Ok(());
        };
        if s.phase >= 1 && !has_file_named(snapshot, FORM_PATH) {
            return Err(Failure::assert(
                "form-file-exists",
                format!("{FORM_PATH} is missing from the drive snapshot"),
            ));
        }
        if s.phase >= 2 && !has_file_ending(snapshot, ".potluck.lunaform.responses.sqlite") {
            return Err(Failure::assert(
                "answers-sidecar-exists",
                "the answers database sidecar should exist after the race",
            ));
        }
        Ok(())
    }
}

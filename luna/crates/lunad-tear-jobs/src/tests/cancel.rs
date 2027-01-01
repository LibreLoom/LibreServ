use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, World};

use crate::support::{
    JobAction, assert_ok, body, check_common, copy_request, expect_file, expect_missing,
    expect_status, get_job_request, hosts, info, jobs, snapshot,
};
use lunad_tear_host::Request;

const SMALL: &[u8] = b"tiny-cancel-target";

fn big_bytes() -> Vec<u8> {
    vec![0x5Au8; 8 * 1024 * 1024]
}

#[derive(Default, Serialize)]
pub struct CancelState {
    phase: usize,
    big_id: String,
    small_id: String,
}

pub struct CancelTest;

impl Test for CancelTest {
    type State = CancelState;
    type Action = JobAction;

    fn info(&self) -> tear_host::TestInfo {
        info(
            "jobs-cancel",
            "cancelling a job mid-copy or after completion leaves consistent files and rows",
            6,
            None,
        )
    }

    fn hosts(&self) -> Hosts {
        hosts(vec![
            ("big/in.bin".into(), big_bytes()),
            ("small.txt".into(), SMALL.to_vec()),
            ("out/placeholder.txt".into(), b"out".to_vec()),
        ])
    }

    fn state(&self) -> CancelState {
        CancelState::default()
    }

    fn choices(&self, w: &World<'_, CancelState>) -> Vec<Choice<JobAction>> {
        let action = match w.state.phase {
            0 => JobAction::CreateThenCancel(copy_request("big/in.bin", "out", json!({}))),
            1 => JobAction::Http(copy_request("small.txt", "out", json!({}))),
            2 => JobAction::Http(
                Request::delete(format!("/api/v1/jobs/{}", w.state.small_id)).as_client("admin"),
            ),
            3 => JobAction::Http(get_job_request(&w.state.small_id, "admin")),
            _ => return Vec::new(),
        };
        vec![Choice::exact(action)]
    }

    fn act(&self, w: &mut World<'_, CancelState>, action: JobAction) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, CancelState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let snap = snapshot(w)?.clone();
        match w.state.phase {
            0 => {
                expect_status(&reply, 200, "create-big")?;
                let id = body(&reply)["id"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("big-id", format!("no id in {reply}")))?
                    .to_string();
                w.state.big_id = id.clone();
                let cancel = reply.get("cancel").ok_or_else(|| {
                    Failure::assert("cancel-reply", format!("no cancel reply in {reply}"))
                })?;
                let cancel_status = crate::support::status(cancel);
                assert_ok(
                    cancel_status == 200 || cancel_status == 404,
                    "cancel-status",
                    format!("cancel answered {cancel_status}: {cancel}"),
                )?;
                if cancel_status == 200 {
                    assert_ok(
                        body(cancel)["ok"] == true,
                        "cancel-ok",
                        format!("cancel did not return ok: {cancel}"),
                    )?;
                } else {
                    assert_ok(
                        !body(cancel)["error"].as_str().unwrap_or("").is_empty(),
                        "cancel-404-message",
                        format!("cancel 404 lacks a message: {cancel}"),
                    )?;
                }
                let big = big_bytes();
                expect_file(&snap, "big/in.bin", &big)?;
                expect_file(&snap, "out/placeholder.txt", b"out")?;
                let row = jobs(&snap)?
                    .iter()
                    .find(|j| j["id"] == id.as_str())
                    .ok_or_else(|| Failure::assert("big-row", "big job missing from snapshot"))?;
                let state = row["state"].as_str().unwrap_or("");
                assert_ok(
                    state == "cancelled" || state == "done",
                    "big-job-state",
                    format!("cancelled job settled as {state}: {row}"),
                )?;
                if state == "cancelled" {
                    expect_missing(&snap, "out/in.bin")?;
                } else {
                    expect_file(&snap, "out/in.bin", &big)?;
                }
                w.state.phase += 1;
            }
            1 => {
                expect_status(&reply, 200, "create-small")?;
                let id = body(&reply)["id"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("small-id", format!("no id in {reply}")))?
                    .to_string();
                w.state.small_id = id.clone();
                let row = jobs(&snap)?
                    .iter()
                    .find(|j| j["id"] == id.as_str())
                    .ok_or_else(|| Failure::assert("small-row", "small job missing"))?;
                assert_ok(
                    row["state"] == "done"
                        && row["progress"].as_u64() == Some(SMALL.len() as u64)
                        && row["total"].as_u64() == Some(SMALL.len() as u64),
                    "small-job-done",
                    format!("unexpected small job row {row}"),
                )?;
                expect_file(&snap, "out/small.txt", SMALL)?;
                w.state.phase += 1;
            }
            2 => {
                expect_status(&reply, 404, "cancel-finished")?;
                assert_ok(
                    body(&reply)["error"]
                        .as_str()
                        .is_some_and(|m| m.contains("no longer running")),
                    "cancel-finished-message",
                    format!("unexpected cancel reply {reply}"),
                )?;
                let row = jobs(&snap)?
                    .iter()
                    .find(|j| j["id"] == w.state.small_id.as_str())
                    .ok_or_else(|| Failure::assert("small-row", "small job missing"))?;
                assert_ok(
                    row["state"] == "done",
                    "cancel-finished-keeps-done",
                    format!("finished job changed state: {row}"),
                )?;
                w.state.phase += 1;
            }
            3 => {
                expect_status(&reply, 200, "get-small")?;
                let b = body(&reply);
                assert_ok(
                    b["id"] == w.state.small_id.as_str()
                        && b["state"] == "done"
                        && b["error"] == ""
                        && b["progress"].as_u64() == Some(SMALL.len() as u64)
                        && b["total"].as_u64() == Some(SMALL.len() as u64),
                    "get-small-done",
                    format!("unexpected small job {b}"),
                )?;
                w.state.phase += 1;
            }
            _ => {
                return Err(Failure::assert(
                    "phase",
                    format!("reply in unexpected phase {}", w.state.phase),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, CancelState>) -> Result<(), Failure> {
        check_common(w)?;
        if w.state.phase >= 3 {
            let snap = snapshot(w)?.clone();
            let big = big_bytes();
            expect_file(&snap, "big/in.bin", &big)?;
            expect_file(&snap, "out/placeholder.txt", b"out")?;
            expect_file(&snap, "out/small.txt", SMALL)?;
            let row = jobs(&snap)?
                .iter()
                .find(|j| j["id"] == w.state.big_id.as_str())
                .ok_or_else(|| Failure::assert("big-row", "big job missing"))?;
            if row["state"] == "cancelled" {
                expect_missing(&snap, "out/in.bin")?;
            } else {
                expect_file(&snap, "out/in.bin", &big)?;
            }
            let small = jobs(&snap)?
                .iter()
                .find(|j| j["id"] == w.state.small_id.as_str())
                .ok_or_else(|| Failure::assert("small-row", "small job missing"))?;
            assert_ok(
                small["state"] == "done",
                "small-still-done",
                format!("small job changed state: {small}"),
            )?;
        }
        Ok(())
    }
}

use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, World};

use crate::support::{
    JobAction, assert_ok, body, check_common, copy_request, expect_file, expect_status,
    get_job_request, hosts, info, jobs, snapshot,
};
use lunad_tear_host::{ADMIN_ID, MEMBER_ID, Request};

const README: &[u8] = b"shared readme";
const NOTE: &[u8] = b"hello member";
const OTHER: &[u8] = b"secret other";

#[derive(Default, Serialize)]
pub struct PermissionState {
    phase: usize,
    member_job: String,
    admin_job: String,
}

pub struct PermissionTest;

fn grant_request(caps: &str) -> Request {
    Request::post(
        "/api/v1/access/members",
        json!({
            "kind": "path",
            "drive_id": "photos",
            "path": "docs",
            "user_id": MEMBER_ID,
            "caps": caps,
        }),
    )
    .as_client("admin")
}

impl Test for PermissionTest {
    type State = PermissionState;
    type Action = JobAction;

    fn info(&self) -> tear_host::TestInfo {
        info(
            "jobs-permissions",
            "member grants gate copy/move jobs, job listing is owner-scoped, and drive rows hide mount details",
            20,
            None,
        )
    }

    fn hosts(&self) -> Hosts {
        hosts(vec![
            ("docs/readme.txt".into(), README.to_vec()),
            ("docs/inner/note.txt".into(), NOTE.to_vec()),
            ("other/secret.txt".into(), OTHER.to_vec()),
        ])
    }

    fn state(&self) -> PermissionState {
        PermissionState::default()
    }

    fn choices(&self, w: &World<'_, PermissionState>) -> Vec<Choice<JobAction>> {
        let action = match w.state.phase {
            0 => JobAction::Http(grant_request("view")),
            1 => JobAction::Http(Request::get("/api/v1/drives").as_client("member")),
            2 => JobAction::Http(Request::get("/api/v1/drives/photos/summary").as_client("member")),
            3 => JobAction::Http(
                copy_request("docs/inner/note.txt", "docs", json!({})).as_client("member"),
            ),
            4 => JobAction::Http(
                Request::post(
                    "/api/v1/jobs",
                    json!({
                        "kind": "move",
                        "from_drive": "photos",
                        "from_path": "docs/readme.txt",
                        "to_drive": "photos",
                        "to_path": "docs",
                    }),
                )
                .as_client("member"),
            ),
            5 => JobAction::Http(Request::get("/api/v1/jobs").as_client("member")),
            6 => JobAction::Http(grant_request("full")),
            7 => JobAction::Http(
                copy_request("docs/inner/note.txt", "docs", json!({})).as_client("member"),
            ),
            8 => JobAction::Http(get_job_request(&w.state.member_job, "member")),
            9 => JobAction::Http(
                copy_request("other/secret.txt", "docs", json!({})).as_client("member"),
            ),
            10 => {
                JobAction::Http(copy_request("docs/readme.txt", "", json!({})).as_client("member"))
            }
            11 => JobAction::Http(
                copy_request("docs/readme.txt", "other", json!({})).as_client("member"),
            ),
            12 => JobAction::Http(copy_request("other/secret.txt", "docs", json!({}))),
            13 => JobAction::Http(Request::get("/api/v1/jobs").as_client("member")),
            14 => JobAction::Http(get_job_request(&w.state.admin_job, "member")),
            15 => JobAction::Http(Request::get("/api/v1/jobs").as_client("admin")),
            16 => JobAction::Http(get_job_request(&w.state.member_job, "admin")),
            17 => JobAction::Http(
                Request::delete(format!("/api/v1/jobs/{}", w.state.admin_job)).as_client("member"),
            ),
            _ => return Vec::new(),
        };
        vec![Choice::exact(action)]
    }

    fn act(&self, w: &mut World<'_, PermissionState>, action: JobAction) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, PermissionState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let snap = snapshot(w)?.clone();
        match w.state.phase {
            0 | 6 => {
                expect_status(&reply, 200, "grant")?;
                let b = body(&reply);
                assert_ok(
                    b["user_id"] == MEMBER_ID,
                    "grant-member",
                    format!("grant went to {} instead of {MEMBER_ID}", b["user_id"]),
                )?;
                let caps = if w.state.phase == 0 { "view" } else { "full" };
                assert_ok(
                    b["caps"] == caps,
                    "grant-caps",
                    format!("expected caps {caps}, got {}", b["caps"]),
                )?;
                w.state.phase += 1;
            }
            1 => {
                expect_status(&reply, 200, "member-drives")?;
                let drives = body(&reply).as_array().ok_or_else(|| {
                    Failure::assert("drives-array", format!("not an array: {reply}"))
                })?;
                assert_ok(
                    drives.len() == 1 && drives[0]["id"] == "photos",
                    "member-drives-visible",
                    format!("expected only photos drive, got {drives:?}"),
                )?;
                assert_ok(
                    drives[0]["mount_point"] == "" && drives[0]["device"] == "",
                    "member-drives-redacted",
                    format!("member saw server plumbing: {}", drives[0]),
                )?;
                assert_ok(
                    drives[0]["writable"] == false,
                    "member-drives-readonly",
                    format!("view-only member drive marked writable: {}", drives[0]),
                )?;
                w.state.phase += 1;
            }
            2 => {
                expect_status(&reply, 200, "member-summary")?;
                let b = body(&reply);
                assert_ok(
                    b["id"] == "photos" && b["mounted"] == true,
                    "member-summary-shape",
                    format!("unexpected summary {b}"),
                )?;
                assert_ok(
                    b["shortcuts"]
                        .as_array()
                        .is_some_and(|a| a == &vec![json!("docs")]),
                    "member-summary-shortcuts",
                    format!("expected docs shortcut, got {}", b["shortcuts"]),
                )?;
                assert_ok(
                    b["files"].is_null() && b["folders"].is_null(),
                    "member-summary-counts",
                    format!("member without root access got counts: {b}"),
                )?;
                assert_ok(
                    b["total_bytes"].as_u64().is_some()
                        && b["free_bytes"].as_u64().is_some()
                        && b["used_bytes"].as_u64().is_some(),
                    "member-summary-space",
                    format!("view grant should expose space stats: {b}"),
                )?;
                w.state.phase += 1;
            }
            3 => {
                expect_status(&reply, 403, "member-copy-no-upload")?;
                assert_ok(
                    jobs(&snap)?.is_empty(),
                    "member-copy-no-job",
                    "forbidden copy must not create a job",
                )?;
                w.state.phase += 1;
            }
            4 => {
                expect_status(&reply, 403, "member-move-no-edit")?;
                assert_ok(
                    jobs(&snap)?.is_empty(),
                    "member-move-no-job",
                    "forbidden move must not create a job",
                )?;
                expect_file(&snap, "docs/readme.txt", README)?;
                w.state.phase += 1;
            }
            5 => {
                expect_status(&reply, 200, "member-jobs-empty")?;
                let list = body(&reply).as_array().ok_or_else(|| {
                    Failure::assert("jobs-array", format!("not an array: {reply}"))
                })?;
                assert_ok(
                    list.is_empty(),
                    "member-jobs-empty-list",
                    format!("member should have no jobs yet, got {list:?}"),
                )?;
                w.state.phase += 1;
            }
            7 => {
                expect_status(&reply, 200, "member-copy")?;
                let id = body(&reply)["id"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("job-id", format!("no id in {reply}")))?
                    .to_string();
                w.state.member_job = id.clone();
                let row = jobs(&snap)?
                    .iter()
                    .find(|j| j["id"] == id.as_str())
                    .ok_or_else(|| Failure::assert("member-job-row", "member job missing"))?;
                assert_ok(
                    row["state"] == "done"
                        && row["progress"].as_u64() == Some(NOTE.len() as u64)
                        && row["total"].as_u64() == Some(NOTE.len() as u64),
                    "member-job-done",
                    format!("unexpected member job {row}"),
                )?;
                expect_file(&snap, "docs/inner/note.txt", NOTE)?;
                expect_file(&snap, "docs/note.txt", NOTE)?;
                w.state.phase += 1;
            }
            8 => {
                expect_status(&reply, 200, "member-get-own")?;
                let b = body(&reply);
                assert_ok(
                    b["id"] == w.state.member_job.as_str()
                        && b["user_id"] == MEMBER_ID
                        && b["state"] == "done"
                        && b["from_path"] == ""
                        && b["to_path"] == "",
                    "member-own-job",
                    format!("unexpected own job {b}"),
                )?;
                w.state.phase += 1;
            }
            9 | 10 | 11 => {
                expect_status(&reply, 403, "member-forbidden-path")?;
                assert_ok(
                    jobs(&snap)?.len() == 1,
                    "member-forbidden-no-job",
                    format!("forbidden path created a job: {}", jobs(&snap)?[0]),
                )?;
                w.state.phase += 1;
            }
            12 => {
                expect_status(&reply, 200, "admin-copy")?;
                let id = body(&reply)["id"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("job-id", format!("no id in {reply}")))?
                    .to_string();
                w.state.admin_job = id.clone();
                let row = jobs(&snap)?
                    .iter()
                    .find(|j| j["id"] == id.as_str())
                    .ok_or_else(|| Failure::assert("admin-job-row", "admin job missing"))?;
                assert_ok(
                    row["state"] == "done" && row["progress"].as_u64() == Some(OTHER.len() as u64),
                    "admin-job-done",
                    format!("unexpected admin job {row}"),
                )?;
                expect_file(&snap, "other/secret.txt", OTHER)?;
                expect_file(&snap, "docs/secret.txt", OTHER)?;
                w.state.phase += 1;
            }
            13 => {
                expect_status(&reply, 200, "member-list")?;
                let list = body(&reply).as_array().ok_or_else(|| {
                    Failure::assert("jobs-array", format!("not an array: {reply}"))
                })?;
                assert_ok(
                    list.len() == 1
                        && list[0]["id"] == w.state.member_job.as_str()
                        && list[0]["user_id"] == MEMBER_ID,
                    "member-list-only-own",
                    format!("member list leaked another job: {list:?}"),
                )?;
                w.state.phase += 1;
            }
            14 => {
                expect_status(&reply, 404, "member-get-admin-job")?;
                w.state.phase += 1;
            }
            15 => {
                expect_status(&reply, 200, "admin-list")?;
                let list = body(&reply).as_array().ok_or_else(|| {
                    Failure::assert("jobs-array", format!("not an array: {reply}"))
                })?;
                let member = list
                    .iter()
                    .find(|j| j["id"] == w.state.member_job.as_str())
                    .ok_or_else(|| {
                        Failure::assert("admin-list-member", "member job missing for admin")
                    })?;
                let admin = list
                    .iter()
                    .find(|j| j["id"] == w.state.admin_job.as_str())
                    .ok_or_else(|| {
                        Failure::assert("admin-list-admin", "admin job missing for admin")
                    })?;
                assert_ok(
                    list.len() == 2
                        && member["user_id"] == MEMBER_ID
                        && admin["user_id"] == ADMIN_ID,
                    "admin-list-all",
                    format!("unexpected admin job list {list:?}"),
                )?;
                w.state.phase += 1;
            }
            16 => {
                expect_status(&reply, 200, "admin-get-member-job")?;
                let b = body(&reply);
                assert_ok(
                    b["id"] == w.state.member_job.as_str()
                        && b["user_id"] == MEMBER_ID
                        && b["from_path"] == ""
                        && b["to_path"] == ""
                        && b["state"] == "done",
                    "admin-sees-normal-paths",
                    format!("unexpected admin view of member job {b}"),
                )?;
                w.state.phase += 1;
            }
            17 => {
                expect_status(&reply, 404, "member-cancel-admin-job")?;
                let admin = jobs(&snap)?
                    .iter()
                    .find(|j| j["id"] == w.state.admin_job.as_str())
                    .ok_or_else(|| Failure::assert("admin-job-row", "admin job missing"))?;
                assert_ok(
                    admin["state"] == "done",
                    "admin-job-unchanged",
                    format!("member cancel changed admin job: {admin}"),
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

    fn check(&self, w: &World<'_, PermissionState>) -> Result<(), Failure> {
        check_common(w)?;
        if w.state.phase >= 18 {
            let snap = snapshot(w)?.clone();
            let mut files: Vec<String> = snap["files"]
                .as_object()
                .map(|map| {
                    map.iter()
                        .filter(|(p, m)| {
                            m["kind"] == "file"
                                && !p
                                    .split('/')
                                    .any(|seg| seg.starts_with(".luna-") || seg.starts_with('.'))
                        })
                        .map(|(p, _)| p.clone())
                        .collect()
                })
                .unwrap_or_default();
            files.sort();
            let expected = vec![
                "docs/inner/note.txt",
                "docs/note.txt",
                "docs/readme.txt",
                "docs/secret.txt",
                "other/secret.txt",
            ];
            assert_ok(
                files == expected,
                "permission-final-files",
                format!("final files {files:?}, expected {expected:?}"),
            )?;
        }
        Ok(())
    }
}

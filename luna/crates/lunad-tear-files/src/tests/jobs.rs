//! Copy and move jobs over the real HTTP API: conflict handling, keep-both
//! naming, same-drive moves, job snapshots and member denial.

use lunad_tear_host::{LunaApp, LunaHost, Request};
use serde::Serialize;
use serde_json::Value;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::common::*;

pub struct CopyMoveJobsTest;

#[derive(Default, Serialize)]
pub struct Model {
    step: usize,
    job_copy: String,
    job_keep: String,
    job_move: String,
    job_move2: String,
}

fn job_request(
    kind: &str,
    from_path: &str,
    to_path: &str,
    on_conflict: Option<&str>,
    client: &str,
) -> Request {
    let mut body = serde_json::json!({
        "kind": kind,
        "from_drive": "photos",
        "from_path": from_path,
        "to_drive": "photos",
        "to_path": to_path,
    });
    if let Some(conflict) = on_conflict {
        body["on_conflict"] = serde_json::json!(conflict);
    }
    Request::post("/api/v1/jobs", body).as_client(client)
}

fn job_id(reply: &Value, name: &str) -> Result<String, Failure> {
    let id = json_body(reply)["id"]
        .as_str()
        .ok_or_else(|| Failure::assert(name, format!("no job id in {reply}")))?;
    if id.is_empty() {
        return Err(Failure::assert(name, "job id is empty"));
    }
    Ok(id.to_owned())
}

impl Test for CopyMoveJobsTest {
    type State = Model;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "copy-move-jobs".to_owned(),
            description: Some(
                "copy/move jobs: conflict, keep_both, same-drive move, job list and member denial"
                    .to_owned(),
            ),
            max_steps: Some(12),
            bug: None,
            services: None,
            hosts: vec!["luna".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host(
            "luna",
            LunaHost::seeded_with_files(vec![
                ("inbox/a.txt".to_owned(), b"alpha".to_vec()),
                ("inbox/b.txt".to_owned(), b"beta".to_vec()),
            ]),
        )
    }

    fn state(&self) -> Model {
        Model::default()
    }

    fn choices(&self, w: &World<'_, Model>) -> Vec<Choice<Request>> {
        let action = match w.state.step {
            0 => mkdir("dest", "admin"),
            1 => mkdir("dest/sub", "admin"),
            2 => job_request("copy", "inbox/a.txt", "dest", None, "admin"),
            3 => job_request("copy", "inbox/a.txt", "dest", None, "admin"),
            4 => job_request("copy", "inbox/a.txt", "dest", Some("keep_both"), "admin"),
            5 => job_request("move", "inbox/b.txt", "dest/sub", None, "admin"),
            6 => job_request("move", "dest/sub/b.txt", "dest", None, "admin"),
            7 => job_request("copy", "inbox/a.txt", "dest", None, "member"),
            8 => Request::get("/api/v1/jobs").as_client("member"),
            9 => Request::get("/api/v1/jobs").as_client("admin"),
            10 => Request::get(format!("/api/v1/jobs/{}", w.state.job_move)).as_client("admin"),
            11 => job_request("zip", "inbox/a.txt", "dest", None, "admin"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(action)]
    }

    fn act(&self, w: &mut World<'_, Model>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        w.state.step += 1;
        Ok(())
    }

    fn reply(&self, w: &mut World<'_, Model>, _sent: &Sent, reply: Value) -> Result<(), Failure> {
        let app = w.app::<LunaApp>("luna");
        let body = json_body(&reply);
        match w.state.step {
            1 => {
                expect_status("mkdir-dest-status", &reply, 200)?;
                expect_disk_dir("mkdir-dest-dir", app, "dest", true)?;
            }
            2 => {
                expect_status("mkdir-sub-status", &reply, 200)?;
                expect_disk_dir("mkdir-sub-dir", app, "dest/sub", true)?;
            }
            3 => {
                expect_status("job-copy-status", &reply, 200)?;
                expect_eq("job-copy-kind", &body["kind"], "copy")?;
                w.state.job_copy = job_id(&reply, "job-copy-id")?;
            }
            4 => {
                expect_status("job-conflict-status", &reply, 409)?;
                expect_eq("job-conflict-code", &body["code"], "exists")?;
                expect_eq("job-conflict-kind", &body["existing_kind"], "file")?;
            }
            5 => {
                expect_status("job-keep-both-status", &reply, 200)?;
                expect_eq("job-keep-both-kind", &body["kind"], "copy")?;
                w.state.job_keep = job_id(&reply, "job-keep-both-id")?;
                if w.state.job_keep == w.state.job_copy {
                    return Err(Failure::assert(
                        "job-keep-both-new-id",
                        "keep_both returned the same job id as the first copy",
                    ));
                }
            }
            6 => {
                expect_status("job-move-status", &reply, 200)?;
                expect_eq("job-move-kind", &body["kind"], "move")?;
                w.state.job_move = job_id(&reply, "job-move-id")?;
            }
            7 => {
                expect_status("job-move2-status", &reply, 200)?;
                expect_eq("job-move2-kind", &body["kind"], "move")?;
                w.state.job_move2 = job_id(&reply, "job-move2-id")?;
            }
            8 => {
                expect_status("member-copy-status", &reply, 403)?;
            }
            9 => {
                expect_status("member-jobs-status", &reply, 200)?;
                expect_eq(
                    "member-jobs-empty",
                    body,
                    serde_json::Value::Array(Vec::new()),
                )?;
            }
            10 => {
                expect_status("admin-jobs-status", &reply, 200)?;
                let jobs = body.as_array().ok_or_else(|| {
                    Failure::assert("admin-jobs-body", format!("not an array: {body}"))
                })?;
                expect_eq("admin-jobs-len", jobs.len(), 4)?;
                let mut ids: Vec<&str> = jobs
                    .iter()
                    .map(|j| j["id"].as_str().unwrap_or(""))
                    .collect();
                ids.sort_unstable();
                let mut expected = vec![
                    w.state.job_copy.as_str(),
                    w.state.job_keep.as_str(),
                    w.state.job_move.as_str(),
                    w.state.job_move2.as_str(),
                ];
                expected.sort_unstable();
                expect_eq("admin-jobs-ids", ids, expected)?;
                for job in jobs {
                    expect_eq("admin-job-state", &job["state"], "done")?;
                    expect_eq("admin-job-error", &job["error"], "")?;
                    expect_eq("admin-job-from-path-scrubbed", &job["from_path"], "")?;
                    expect_eq("admin-job-to-path-scrubbed", &job["to_path"], "")?;
                }
            }
            11 => {
                expect_status("get-move-job-status", &reply, 200)?;
                expect_eq("get-move-job-id", &body["id"], &w.state.job_move)?;
                expect_eq("get-move-job-kind", &body["kind"], "move")?;
                expect_eq("get-move-job-state", &body["state"], "done")?;
                expect_eq("get-move-job-from-drive", &body["from_drive"], "photos")?;
                // A finished job forgets the filenames it touched.
                expect_eq("get-move-job-from-path", &body["from_path"], "")?;
                expect_eq("get-move-job-to-drive", &body["to_drive"], "photos")?;
                expect_eq("get-move-job-to-path", &body["to_path"], "")?;
                expect_eq("get-move-job-progress", &body["progress"], 4)?;
                expect_eq("get-move-job-total", &body["total"], 4)?;
                expect_eq("get-move-job-error", &body["error"], "")?;
            }
            12 => {
                expect_status("invalid-job-kind-status", &reply, 400)?;
            }
            other => {
                return Err(Failure::assert(
                    "unexpected-step",
                    format!("reply hook saw unexpected step {other}"),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, Model>) -> Result<(), Failure> {
        let app = w.app::<LunaApp>("luna");
        let step = w.state.step;
        // The source of the copy is never removed.
        expect_disk_file("check-copy-source", app, "inbox/a.txt", Some(b"alpha"))?;
        if step >= 3 {
            expect_disk_file("check-copy-dest", app, "dest/a.txt", Some(b"alpha"))?;
        } else if step >= 1 {
            expect_disk_file("check-copy-not-yet", app, "dest/a.txt", None)?;
        }
        if step >= 5 {
            expect_disk_file(
                "check-keep-both-dest",
                app,
                "dest/a (1).txt",
                Some(b"alpha"),
            )?;
        }
        if step == 6 {
            expect_disk_file("check-move-source-gone", app, "inbox/b.txt", None)?;
            expect_disk_file("check-move-dest", app, "dest/sub/b.txt", Some(b"beta"))?;
        }
        if step >= 7 {
            expect_disk_file("check-move-source-gone", app, "inbox/b.txt", None)?;
            expect_disk_file("check-move2-source-gone", app, "dest/sub/b.txt", None)?;
            expect_disk_file("check-move2-dest", app, "dest/b.txt", Some(b"beta"))?;
        }
        if step >= 7 {
            let snap = app.snapshot();
            let jobs = snap["jobs"].as_array().ok_or_else(|| {
                Failure::assert("check-jobs-array", format!("jobs not an array: {snap}"))
            })?;
            expect_eq("check-jobs-len", jobs.len(), 4)?;
            for job in jobs {
                expect_eq("check-job-done", &job["state"], "done")?;
                expect_eq("check-job-no-error", &job["error"], "")?;
            }
        }
        Ok(())
    }
}

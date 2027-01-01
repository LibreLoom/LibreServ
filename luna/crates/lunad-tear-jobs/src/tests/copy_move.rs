use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, World};

use crate::support::{
    JobAction, assert_ok, body, check_common, copy_request, expect_file, expect_missing,
    expect_status, get_job_request, hosts, info, jobs, move_request, snapshot,
};
use lunad_tear_host::{ADMIN_ID, Request};

const REPORT: &[u8] = b"quarterly report\n";
const ALPHA: &[u8] = b"alpha";

fn deep_bytes() -> Vec<u8> {
    (0..=255u8).cycle().take(1024).collect()
}

#[derive(Default, Serialize)]
pub struct CopyMoveState {
    phase: usize,
    jobs: Vec<String>,
}

pub struct CopyMoveTest;

impl Test for CopyMoveTest {
    type State = CopyMoveState;
    type Action = JobAction;

    fn info(&self) -> tear_host::TestInfo {
        info(
            "jobs-copy-move",
            "copy and move jobs preserve bytes and report job rows",
            14,
            None,
        )
    }

    fn hosts(&self) -> Hosts {
        hosts(vec![
            ("src/report.txt".into(), REPORT.to_vec()),
            ("src/tree/a.txt".into(), ALPHA.to_vec()),
            ("src/tree/sub/b.bin".into(), deep_bytes()),
            ("dest/placeholder.txt".into(), b"keep me".to_vec()),
            ("nested/deep/placeholder.txt".into(), b"x".to_vec()),
        ])
    }

    fn state(&self) -> CopyMoveState {
        CopyMoveState::default()
    }

    fn choices(&self, w: &World<'_, CopyMoveState>) -> Vec<Choice<JobAction>> {
        let action = match w.state.phase {
            0 => copy_request("src/report.txt", "dest", json!({})),
            1 => get_job_request(&w.state.jobs[0], "admin"),
            2 => copy_request("src/tree", "dest", json!({})),
            3 => get_job_request(&w.state.jobs[1], "admin"),
            4 => move_request("src/report.txt", "nested/deep"),
            5 => get_job_request(&w.state.jobs[2], "admin"),
            6 => move_request("src/tree", "nested/deep"),
            7 => get_job_request(&w.state.jobs[3], "admin"),
            8 => copy_request("src/ghost.txt", "dest", json!({})),
            9 => Request::post(
                "/api/v1/jobs",
                json!({
                    "kind": "copy",
                    "from_drive": "photos",
                    "from_path": "src/report.txt",
                    "to_drive": "missing",
                    "to_path": "dest",
                }),
            )
            .as_client("admin"),
            10 => copy_request("src/../dest/placeholder.txt", "dest", json!({})),
            11 => copy_request("src/tree/a.txt", "../escape", json!({})),
            12 => copy_request("", "dest", json!({})),
            _ => return Vec::new(),
        };
        vec![Choice::exact(JobAction::Http(action))]
    }

    fn act(&self, w: &mut World<'_, CopyMoveState>, action: JobAction) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, CopyMoveState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let JobAction::Http(request) = sent.decode::<JobAction>()? else {
            return Err(Failure::assert("action", "expected an HTTP action"));
        };
        let snap = snapshot(w)?.clone();
        let phase = w.state.phase;
        let path = request.path.as_str();
        match phase {
            0 | 2 | 4 | 6 => {
                let (kind, total) = match phase {
                    0 => ("copy", REPORT.len() as u64),
                    2 => ("copy", (ALPHA.len() + deep_bytes().len()) as u64),
                    4 => ("move", REPORT.len() as u64),
                    _ => ("move", (ALPHA.len() + deep_bytes().len()) as u64),
                };
                expect_status(&reply, 200, "create-job")?;
                let b = body(&reply);
                let id = b["id"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("job-id", format!("no job id in {reply}")))?;
                assert_ok(
                    b["kind"] == kind,
                    "job-kind",
                    format!("expected {kind}, got {}", b["kind"]),
                )?;
                assert_ok(
                    b["total"].as_u64() == Some(total),
                    "job-total",
                    format!("expected total {total}, got {}", b["total"]),
                )?;
                w.state.jobs.push(id.to_string());
                // The newly created job is already settled and visible in the snapshot.
                let row = jobs(&snap)?.iter().find(|j| j["id"] == id).ok_or_else(|| {
                    Failure::assert("job-row", format!("job {id} missing from snapshot"))
                })?;
                assert_ok(
                    row["state"] == "done",
                    "new-job-done",
                    format!("job {id} state is {} error={}", row["state"], row["error"]),
                )?;
                // Finished jobs keep only the outcome, never the paths they touched.
                assert_ok(
                    row["from_path"] == "" && row["to_path"] == "",
                    "job-paths-cleared",
                    format!("finished job kept paths: {row}"),
                )?;
                assert_ok(
                    row["progress"].as_u64() == Some(total),
                    "job-progress",
                    format!("job {id} progress {} != {total}", row["progress"]),
                )?;
                match phase {
                    0 => {
                        expect_file(&snap, "src/report.txt", REPORT)?;
                        expect_file(&snap, "dest/report.txt", REPORT)?;
                    }
                    2 => {
                        expect_file(&snap, "src/tree/a.txt", ALPHA)?;
                        expect_file(&snap, "src/tree/sub/b.bin", &deep_bytes())?;
                        expect_file(&snap, "dest/tree/a.txt", ALPHA)?;
                        expect_file(&snap, "dest/tree/sub/b.bin", &deep_bytes())?;
                    }
                    4 => {
                        expect_missing(&snap, "src/report.txt")?;
                        expect_file(&snap, "nested/deep/report.txt", REPORT)?;
                        expect_file(&snap, "dest/report.txt", REPORT)?;
                    }
                    _ => {
                        expect_missing(&snap, "src/tree/a.txt")?;
                        expect_missing(&snap, "src/tree/sub/b.bin")?;
                        expect_file(&snap, "nested/deep/tree/a.txt", ALPHA)?;
                        expect_file(&snap, "nested/deep/tree/sub/b.bin", &deep_bytes())?;
                    }
                }
                w.state.phase += 1;
            }
            1 | 3 | 5 | 7 => {
                let index = (phase - 1) / 2;
                let id = &w.state.jobs[index];
                let (kind, total) = match phase {
                    1 => ("copy", REPORT.len() as u64),
                    3 => ("copy", (ALPHA.len() + deep_bytes().len()) as u64),
                    5 => ("move", REPORT.len() as u64),
                    _ => ("move", (ALPHA.len() + deep_bytes().len()) as u64),
                };
                assert_ok(
                    path == format!("/api/v1/jobs/{id}"),
                    "get-path",
                    format!("unexpected GET path {path}"),
                )?;
                expect_status(&reply, 200, "get-job")?;
                let b = body(&reply);
                assert_ok(
                    b["id"] == id.as_str()
                        && b["kind"] == kind
                        && b["state"] == "done"
                        && b["from_path"] == ""
                        && b["to_path"] == ""
                        && b["from_drive"] == "photos"
                        && b["to_drive"] == "photos",
                    "job-fields",
                    format!("unexpected job row {b}"),
                )?;
                assert_ok(
                    b["progress"].as_u64() == Some(total)
                        && b["total"].as_u64() == Some(total)
                        && b["error"] == "",
                    "job-completion",
                    format!("unexpected job completion {b}"),
                )?;
                assert_ok(
                    b["user_id"] == ADMIN_ID,
                    "job-owner",
                    format!("job owner is {}", b["user_id"]),
                )?;
                w.state.phase += 1;
            }
            8 => {
                expect_status(&reply, 400, "missing-source")?;
                assert_ok(
                    jobs(&snap)?.len() == 4,
                    "missing-source-no-job",
                    "a failed enqueue must not create a job row",
                )?;
                w.state.phase += 1;
            }
            9 => {
                // The access gate fails closed for an unknown drive before enqueue.
                expect_status(&reply, 403, "unknown-drive")?;
                assert_ok(
                    jobs(&snap)?.len() == 4,
                    "unknown-drive-no-job",
                    "an unknown drive must not create a job row",
                )?;
                w.state.phase += 1;
            }
            10 | 11 | 12 => {
                expect_status(&reply, 400, "bad-path")?;
                assert_ok(
                    jobs(&snap)?.len() == 4,
                    "bad-path-no-job",
                    "a bad path must not create a job row",
                )?;
                w.state.phase += 1;
            }
            _ => {
                return Err(Failure::assert(
                    "phase",
                    format!("reply for out-of-range phase {phase}"),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, CopyMoveState>) -> Result<(), Failure> {
        check_common(w)?;
        if w.state.phase == 13 {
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
                "dest/placeholder.txt",
                "dest/report.txt",
                "dest/tree/a.txt",
                "dest/tree/sub/b.bin",
                "nested/deep/placeholder.txt",
                "nested/deep/report.txt",
                "nested/deep/tree/a.txt",
                "nested/deep/tree/sub/b.bin",
            ];
            assert_ok(
                files == expected,
                "final-files",
                format!("final files {files:?}, expected {expected:?}"),
            )?;
        }
        Ok(())
    }
}

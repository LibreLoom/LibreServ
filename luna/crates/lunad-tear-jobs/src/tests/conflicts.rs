use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, World};

use crate::support::{
    JobAction, assert_ok, body, check_common, copy_request, expect_file, expect_status, hosts,
    info, jobs, snapshot,
};

const SRC: &[u8] = b"new-src-bytes";
const OLD: &[u8] = b"existing-dest";
const FRESH: &[u8] = b"fresh";
const KEEP: &[u8] = b"keep";

#[derive(Default, Serialize)]
pub struct ConflictState {
    phase: usize,
    jobs: Vec<String>,
}

pub struct ConflictTest;

impl Test for ConflictTest {
    type State = ConflictState;
    type Action = JobAction;

    fn info(&self) -> tear_host::TestInfo {
        info(
            "jobs-conflicts",
            "clashing destinations refuse by default and keep_both renames without overwriting",
            11,
            None,
        )
    }

    fn hosts(&self) -> Hosts {
        hosts(vec![
            ("src.txt".into(), SRC.to_vec()),
            ("dest/src.txt".into(), OLD.to_vec()),
            ("dir/fresh.txt".into(), FRESH.to_vec()),
            ("dest/dir/keep.txt".into(), KEEP.to_vec()),
        ])
    }

    fn state(&self) -> ConflictState {
        ConflictState::default()
    }

    fn choices(&self, w: &World<'_, ConflictState>) -> Vec<Choice<JobAction>> {
        let action = match w.state.phase {
            0 => copy_request("src.txt", "dest", json!({})),
            1 => copy_request("src.txt", "dest", json!({"on_conflict": "keep_both"})),
            2 => crate::support::get_job_request(&w.state.jobs[0], "admin"),
            3 => copy_request("src.txt", "dest", json!({"on_conflict": "keep_both"})),
            4 => crate::support::get_job_request(&w.state.jobs[1], "admin"),
            5 => copy_request("dir", "dest", json!({})),
            6 => copy_request("dir", "dest", json!({"on_conflict": "keep_both"})),
            7 => crate::support::get_job_request(&w.state.jobs[2], "admin"),
            8 => copy_request("src.txt", "dest", json!({"on_conflict": "overwrite"})),
            _ => return Vec::new(),
        };
        vec![Choice::exact(JobAction::Http(action))]
    }

    fn act(&self, w: &mut World<'_, ConflictState>, action: JobAction) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, ConflictState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        sent.decode::<JobAction>()?;
        let snap = snapshot(w)?.clone();
        match w.state.phase {
            0 | 5 | 8 => {
                let existing_kind = if w.state.phase == 5 { "dir" } else { "file" };
                expect_status(&reply, 409, "conflict")?;
                let b = body(&reply);
                assert_ok(
                    b["code"] == "exists" && b["existing_kind"] == existing_kind,
                    "conflict-shape",
                    format!("expected exists/{existing_kind}, got {b}"),
                )?;
                let expected_jobs = match w.state.phase {
                    0 => 0,
                    5 => 2,
                    _ => 3,
                };
                assert_ok(
                    jobs(&snap)?.len() == expected_jobs,
                    "conflict-no-job",
                    format!(
                        "refused enqueue should leave {expected_jobs} jobs, saw {}",
                        jobs(&snap)?.len()
                    ),
                )?;
                expect_file(&snap, "src.txt", SRC)?;
                expect_file(&snap, "dest/src.txt", OLD)?;
                expect_file(&snap, "dest/dir/keep.txt", KEEP)?;
                crate::support::expect_missing(&snap, "dest/dir/fresh.txt")?;
                w.state.phase += 1;
            }
            1 | 3 => {
                let expected_name = if w.state.phase == 1 {
                    "dest/src (1).txt"
                } else {
                    "dest/src (2).txt"
                };
                expect_status(&reply, 200, "keep-both")?;
                let id = body(&reply)["id"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("job-id", format!("no job id in {reply}")))?
                    .to_string();
                w.state.jobs.push(id.clone());
                let row = jobs(&snap)?
                    .iter()
                    .find(|j| j["id"] == id.as_str())
                    .ok_or_else(|| Failure::assert("job-row", "created job missing"))?;
                assert_ok(
                    row["state"] == "done"
                        && row["progress"].as_u64() == Some(SRC.len() as u64)
                        && row["total"].as_u64() == Some(SRC.len() as u64),
                    "keep-both-job",
                    format!("unexpected job row {row}"),
                )?;
                expect_file(&snap, "dest/src.txt", OLD)?;
                expect_file(&snap, expected_name, SRC)?;
                if w.state.phase == 3 {
                    expect_file(&snap, "dest/src (1).txt", SRC)?;
                }
                w.state.phase += 1;
            }
            2 | 4 | 7 => {
                let index = match w.state.phase {
                    2 => 0,
                    4 => 1,
                    _ => 2,
                };
                let id = &w.state.jobs[index];
                expect_status(&reply, 200, "get-job")?;
                let b = body(&reply);
                assert_ok(
                    b["id"] == id.as_str() && b["state"] == "done" && b["error"] == "",
                    "get-job-done",
                    format!("unexpected job {b}"),
                )?;
                w.state.phase += 1;
            }
            6 => {
                expect_status(&reply, 200, "keep-both-dir")?;
                let id = body(&reply)["id"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("job-id", format!("no job id in {reply}")))?
                    .to_string();
                w.state.jobs.push(id.clone());
                let row = jobs(&snap)?
                    .iter()
                    .find(|j| j["id"] == id.as_str())
                    .ok_or_else(|| Failure::assert("job-row", "created job missing"))?;
                assert_ok(
                    row["state"] == "done" && row["progress"].as_u64() == Some(FRESH.len() as u64),
                    "keep-both-dir-job",
                    format!("unexpected job row {row}"),
                )?;
                expect_file(&snap, "dest/dir/keep.txt", KEEP)?;
                expect_file(&snap, "dest/dir (1)/fresh.txt", FRESH)?;
                w.state.phase += 1;
            }
            _ => {
                return Err(Failure::assert(
                    "phase",
                    format!("unexpected phase {}", w.state.phase),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, ConflictState>) -> Result<(), Failure> {
        check_common(w)?;
        if w.state.phase == 9 {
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
                "dest/dir (1)/fresh.txt",
                "dest/dir/keep.txt",
                "dest/src (1).txt",
                "dest/src (2).txt",
                "dest/src.txt",
                "dir/fresh.txt",
                "src.txt",
            ];
            assert_ok(
                files == expected,
                "conflict-final-files",
                format!("final files {files:?}, expected {expected:?}"),
            )?;
        }
        Ok(())
    }
}

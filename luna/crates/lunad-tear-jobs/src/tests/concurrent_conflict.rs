use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, World};

use crate::support::{
    JobAction, assert_ok, body, check_common, copy_request, expect_file, hosts, info, jobs,
    snapshot, status,
};

fn content_a() -> Vec<u8> {
    (0..262_144u32).map(|i| (i % 251) as u8).collect()
}

fn content_b() -> Vec<u8> {
    (0..262_144u32).map(|i| ((i * 7 + 3) % 251) as u8).collect()
}

#[derive(Default, Serialize)]
pub struct ConcurrentState {
    phase: usize,
    created_ok: usize,
}

pub struct ConcurrentConflictTest;

impl Test for ConcurrentConflictTest {
    type State = ConcurrentState;
    type Action = JobAction;

    fn info(&self) -> tear_host::TestInfo {
        info(
            "jobs-concurrent-conflict",
            "two concurrent copies to one new name never overwrite or truncate; exactly one wins",
            2,
            Some(2),
        )
    }

    fn hosts(&self) -> Hosts {
        hosts(vec![
            ("one/dup.txt".into(), content_a()),
            ("two/dup.txt".into(), content_b()),
            ("dest/placeholder.txt".into(), b"keep".to_vec()),
        ])
    }

    fn state(&self) -> ConcurrentState {
        ConcurrentState::default()
    }

    fn choices(&self, w: &World<'_, ConcurrentState>) -> Vec<Choice<JobAction>> {
        if w.state.phase > 0 {
            return Vec::new();
        }
        vec![Choice::exact(JobAction::Concurrent {
            requests: vec![
                copy_request("one/dup.txt", "dest", json!({})),
                copy_request("two/dup.txt", "dest", json!({})),
            ],
        })]
    }

    fn act(&self, w: &mut World<'_, ConcurrentState>, action: JobAction) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, ConcurrentState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let replies = reply["replies"].as_array().ok_or_else(|| {
            Failure::assert("concurrent-shape", format!("no replies array in {reply}"))
        })?;
        assert_ok(
            replies.len() >= 2,
            "concurrent-count",
            format!(
                "expected at least 2 concurrent replies, got {}",
                replies.len()
            ),
        )?;
        for sub in replies {
            match status(sub) {
                200 => {
                    assert_ok(
                        body(sub)["id"].as_str().is_some(),
                        "concurrent-job-id",
                        format!("successful copy has no job id: {sub}"),
                    )?;
                    w.state.created_ok += 1;
                }
                409 => {
                    assert_ok(
                        body(sub)["code"] == "exists",
                        "concurrent-conflict-code",
                        format!("409 without exists code: {sub}"),
                    )?;
                }
                other => {
                    return Err(Failure::assert(
                        "concurrent-status",
                        format!("unexpected concurrent status {other}: {sub}"),
                    ));
                }
            }
        }
        w.state.phase = 1;
        Ok(())
    }

    fn check(&self, w: &World<'_, ConcurrentState>) -> Result<(), Failure> {
        check_common(w)?;
        if w.state.phase > 0 {
            assert_ok(
                w.state.created_ok >= 1,
                "concurrent-one-accepted",
                "no concurrent copy was accepted",
            )?;
            let snap = snapshot(w)?.clone();
            expect_file(&snap, "dest/placeholder.txt", b"keep")?;
            let a = content_a();
            let b = content_b();
            let entry = snap["files"].get("dest/dup.txt").ok_or_else(|| {
                Failure::assert("concurrent-dest", "winner did not leave dest/dup.txt")
            })?;
            let size = entry["size"].as_u64().unwrap_or(0) as usize;
            let hash = entry["blake3"].as_str().unwrap_or("");
            let a_hash = crate::support::hash_hex(&a);
            let b_hash = crate::support::hash_hex(&b);
            assert_ok(
                size == a.len() && (hash == a_hash || hash == b_hash),
                "concurrent-dest-bytes",
                format!("dest/dup.txt is truncated or mixed: size={size}, hash={hash}"),
            )?;
            // No keep_both rename was requested, so no sibling may appear.
            crate::support::expect_missing(&snap, "dest/dup (1).txt")?;
            let rows = jobs(&snap)?;
            assert_ok(
                (1..=4).contains(&rows.len()),
                "concurrent-job-count",
                format!("expected 1..=4 jobs, saw {}: {rows:?}", rows.len()),
            )?;
            let done: Vec<&Value> = rows.iter().filter(|j| j["state"] == "done").collect();
            let failed: Vec<&Value> = rows.iter().filter(|j| j["state"] == "error").collect();
            assert_ok(
                done.len() == 1 && done.len() + failed.len() == rows.len(),
                "concurrent-one-done",
                format!("expected exactly one done and the rest error: {rows:?}"),
            )?;
            let winner = done[0];
            assert_ok(
                winner["progress"].as_u64() == Some(a.len() as u64)
                    && winner["total"].as_u64() == Some(a.len() as u64)
                    && winner["kind"] == "copy",
                "concurrent-winner-progress",
                format!("winner progress wrong: {winner}"),
            )?;
            for row in failed {
                assert_ok(
                    !row["error"].as_str().unwrap_or("").is_empty(),
                    "concurrent-loser-error",
                    format!("losing job has no error: {row}"),
                )?;
            }
        }
        Ok(())
    }
}

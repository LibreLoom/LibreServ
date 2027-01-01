use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, World};

use crate::support::{
    JobAction, assert_ok, body, check_common, expect_file, expect_status, hosts, info, snapshot,
};
use lunad_tear_host::Request;

const DOC_A: &[u8] = b"a";
const DOC_B: &[u8] = b"b";
const PHOTO: &[u8] = b"jpeg";
const README: &[u8] = b"root";
const ZETA: &[u8] = b"z";

#[derive(Default, Serialize)]
pub struct DriveState {
    phase: usize,
}

pub struct DriveEndpointsTest;

impl Test for DriveEndpointsTest {
    type State = DriveState;
    type Action = JobAction;

    fn info(&self) -> tear_host::TestInfo {
        info(
            "drive-endpoints",
            "drive list, summary, health and rescan expose the right fields and permissions",
            16,
            None,
        )
    }

    fn hosts(&self) -> Hosts {
        hosts(vec![
            ("Documents/a.txt".into(), DOC_A.to_vec()),
            ("Documents/b.txt".into(), DOC_B.to_vec()),
            ("Photos/pic.jpg".into(), PHOTO.to_vec()),
            ("readme.txt".into(), README.to_vec()),
            ("Zeta/note.txt".into(), ZETA.to_vec()),
        ])
    }

    fn state(&self) -> DriveState {
        DriveState::default()
    }

    fn choices(&self, w: &World<'_, DriveState>) -> Vec<Choice<JobAction>> {
        let action = match w.state.phase {
            0 => JobAction::Http(Request::get("/health").as_client("admin")),
            1 => JobAction::Http(Request::get("/api/v1/health").as_client("admin")),
            2 => JobAction::Http(Request::get("/api/v1/drives").as_client("admin")),
            3 => JobAction::Http(Request::get("/api/v1/drives/photos/summary").as_client("admin")),
            4 => JobAction::Http(Request::get("/api/v1/drives/photos/health").as_client("admin")),
            5 => JobAction::Http(Request::get("/api/v1/drives/nope/summary").as_client("admin")),
            6 => JobAction::Http(Request::get("/api/v1/drives/nope/health").as_client("admin")),
            7 => JobAction::Http(
                Request::post("/api/v1/drives/nope/rescan", json!({})).as_client("admin"),
            ),
            8 => JobAction::Http(
                Request::post("/api/v1/drives/photos/rescan", json!({})).as_client("admin"),
            ),
            9 => JobAction::Http(Request::get("/api/v1/drives/photos/summary").as_client("admin")),
            10 => JobAction::Http(Request::get("/api/v1/drives").as_client("member")),
            11 => {
                JobAction::Http(Request::get("/api/v1/drives/photos/summary").as_client("member"))
            }
            12 => JobAction::Http(Request::get("/api/v1/drives/photos/health").as_client("member")),
            13 => JobAction::Http(
                Request::post("/api/v1/drives/photos/rescan", json!({})).as_client("member"),
            ),
            14 => JobAction::Http(Request::get("/api/v1/drives").as_client("admin")),
            _ => return Vec::new(),
        };
        vec![Choice::exact(action)]
    }

    fn act(&self, w: &mut World<'_, DriveState>, action: JobAction) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, DriveState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        match w.state.phase {
            0 | 1 => {
                expect_status(&reply, 200, "health")?;
                let b = body(&reply);
                assert_ok(
                    b["status"] == "ok" && b["product"] == "Luna",
                    "health-shape",
                    format!("unexpected health body {b}"),
                )?;
                assert_ok(
                    b["api"]["version"].is_u64() && b["api"]["oldest_supported"].is_u64(),
                    "health-api-numbers",
                    format!("api versions must be numbers: {b}"),
                )?;
                w.state.phase += 1;
            }
            2 | 14 => {
                expect_status(&reply, 200, "drives")?;
                let list = body(&reply).as_array().ok_or_else(|| {
                    Failure::assert("drives-array", format!("not an array: {reply}"))
                })?;
                assert_ok(
                    list.len() == 1 && list[0]["id"] == "photos",
                    "drives-one",
                    format!("expected one photos drive, got {list:?}"),
                )?;
                let d = &list[0];
                assert_ok(
                    d["label"] == "Photos"
                        && d["state"] == "as_is"
                        && d["fs_type"] == "ext4"
                        && d["device"] == "sda"
                        && d["mounted"] == true
                        && d["writable"] == true
                        && d["encrypted"] == false
                        && d["caps"] == "full+share"
                        && d["mount_point"].as_str().is_some_and(|m| !m.is_empty()),
                    "drives-fields",
                    format!("unexpected drive row {d}"),
                )?;
                w.state.phase += 1;
            }
            3 | 9 => {
                expect_status(&reply, 200, "summary")?;
                let b = body(&reply);
                assert_ok(
                    b["id"] == "photos"
                        && b["mounted"] == true
                        && b["folders"].as_u64() == Some(3)
                        && b["files"].as_u64() == Some(1),
                    "summary-counts",
                    format!("unexpected summary {b}"),
                )?;
                assert_ok(
                    b["shortcuts"].as_array().is_some_and(|a| {
                        a == &vec![json!("Documents"), json!("Photos"), json!("Zeta")]
                    }),
                    "summary-shortcuts",
                    format!("unexpected shortcuts {}", b["shortcuts"]),
                )?;
                let total = b["total_bytes"].as_u64();
                let free = b["free_bytes"].as_u64();
                let used = b["used_bytes"].as_u64();
                assert_ok(
                    total.is_some_and(|t| t > 0)
                        && free.is_some()
                        && used.is_some()
                        && Some(total.unwrap() - free.unwrap()) == used,
                    "summary-space",
                    format!("unexpected space fields {b}"),
                )?;
                w.state.phase += 1;
            }
            4 => {
                expect_status(&reply, 200, "drive-health")?;
                let b = body(&reply);
                assert_ok(
                    b["available"].is_boolean()
                        && b["verdict"].is_string()
                        && b["overall"].is_string()
                        && b["signals"].is_array(),
                    "drive-health-shape",
                    format!("unexpected drive health {b}"),
                )?;
                w.state.phase += 1;
            }
            5 | 6 | 7 => {
                expect_status(&reply, 404, "unknown-drive")?;
                assert_ok(
                    body(&reply)["error"]
                        .as_str()
                        .is_some_and(|e| e.contains("doesn't know")),
                    "unknown-drive-message",
                    format!("unexpected unknown-drive reply {reply}"),
                )?;
                w.state.phase += 1;
            }
            8 => {
                expect_status(&reply, 200, "rescan")?;
                let b = body(&reply);
                assert_ok(
                    b["ok"] == true && b["queued"] == 1 && b["busy"] == true,
                    "rescan-shape",
                    format!("unexpected rescan reply {b}"),
                )?;
                w.state.phase += 1;
            }
            10 => {
                expect_status(&reply, 200, "member-drives")?;
                let list = body(&reply).as_array().ok_or_else(|| {
                    Failure::assert("drives-array", format!("not an array: {reply}"))
                })?;
                assert_ok(
                    list.is_empty(),
                    "member-drives-hidden",
                    format!("member without a grant saw drives: {list:?}"),
                )?;
                w.state.phase += 1;
            }
            11 | 12 | 13 => {
                expect_status(&reply, 403, "member-drive-denied")?;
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

    fn check(&self, w: &World<'_, DriveState>) -> Result<(), Failure> {
        check_common(w)?;
        let snap = snapshot(w)?.clone();
        // Read-only probes and invalid operations never alter seeded files.
        expect_file(&snap, "Documents/a.txt", DOC_A)?;
        expect_file(&snap, "Documents/b.txt", DOC_B)?;
        expect_file(&snap, "Photos/pic.jpg", PHOTO)?;
        expect_file(&snap, "readme.txt", README)?;
        expect_file(&snap, "Zeta/note.txt", ZETA)?;
        Ok(())
    }
}

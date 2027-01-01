//! Per-user notices: visibility, dismissal isolation and unknown ids.

use lunad_tear_host::{LunaApp, LunaHost, MEMBER_ID, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

fn info(id: &str, description: &str, max_steps: u32) -> TestInfo {
    TestInfo {
        id: id.to_owned(),
        description: Some(description.to_owned()),
        max_steps: Some(max_steps),
        bug: None,
        services: None,
        hosts: vec!["luna".to_owned()],
        concurrency: None,
        allow_pending: None,
        processes: None,
        cover: None,
    }
}

fn expect_status(step: usize, reply: &Value, want: u16) -> Result<(), Failure> {
    let got = reply["status"].as_u64().unwrap_or(0);
    if got != u64::from(want) {
        return Err(Failure::assert(
            "http-status",
            format!("step {step}: expected HTTP {want}, got {got}: {reply}"),
        ));
    }
    Ok(())
}

fn expect_error(step: usize, reply: &Value, want: u16) -> Result<(), Failure> {
    expect_status(step, reply, want)?;
    if reply["body"]["error"].as_str().unwrap_or("").is_empty() {
        return Err(Failure::assert(
            "error-body",
            format!("step {step}: refusal has no error message: {reply}"),
        ));
    }
    Ok(())
}

pub struct NoticesPerUser;

#[derive(Default, Serialize)]
pub struct NoticeState {
    next: usize,
    current: usize,
    drive_notice: String,
    luna_notice: String,
}

impl Test for NoticesPerUser {
    type State = NoticeState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        info(
            "notices-per-user",
            "notices list, per-user dismissal, admin-only update notice and unknown ids",
            11,
        )
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", LunaHost::seeded())
    }

    fn state(&self) -> NoticeState {
        NoticeState::default()
    }

    fn choices(&self, w: &World<'_, NoticeState>) -> Vec<Choice<Request>> {
        let s = &*w.state;
        let req = match s.next {
            0 => Request::get("/api/v1/me/notices").as_client("member"),
            1 => Request::post(
                "/api/v1/access/members",
                json!({
                    "kind": "path",
                    "drive_id": "photos",
                    "path": "",
                    "user_id": MEMBER_ID,
                    "caps": "view"
                }),
            )
            .as_client("admin"),
            2 => Request::get("/api/v1/me/notices").as_client("member"),
            3 => Request::post(
                format!("/api/v1/me/notices/{}/dismiss", s.drive_notice),
                json!({}),
            )
            .as_client("member"),
            4 => Request::post(
                format!("/api/v1/me/notices/{}/dismiss", s.drive_notice),
                json!({}),
            )
            .as_client("member"),
            5 => Request::get("/api/v1/me/notices").as_client("member"),
            6 => Request::get("/api/v1/me/notices").as_client("admin"),
            7 => Request::post(
                format!("/api/v1/me/notices/{}/dismiss", s.luna_notice),
                json!({}),
            )
            .as_client("member"),
            8 => Request::post(
                format!("/api/v1/me/notices/{}/dismiss", s.luna_notice),
                json!({}),
            )
            .as_client("admin"),
            9 => Request::get("/api/v1/me/notices").as_client("admin"),
            10 => Request::post("/api/v1/me/notices/does-not-exist/dismiss", json!({}))
                .as_client("admin"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(req)]
    }

    fn act(&self, w: &mut World<'_, NoticeState>, action: Request) -> Result<(), Failure> {
        let idx = w.state.next;
        if idx == 0 {
            let (drive_id, luna_id) = {
                let app = w.app::<LunaApp>("luna");
                let state = app.state();
                let root = app.drive_root();
                let mount = root.to_str().expect("drive root is UTF-8");
                lunad::drives::fsck::record(root, lunad::drives::fsck::Outcome::Repaired);
                let conn = state.db.lock().expect("db lock");
                lunad::notices::publish_drive_repair(&conn, "photos", mount)
                    .expect("publish drive repair notice");
                lunad::notices::publish_luna_updated(&conn, "9.9.9", "test notes")
                    .expect("publish update notice");
                let rows =
                    lunad::notices::list_live(&conn, lunad::db::now_unix()).expect("list notices");
                let mut drive_id = String::new();
                let mut luna_id = String::new();
                for row in rows {
                    if row.kind == lunad::notices::DRIVE_REPAIR {
                        drive_id = row.id;
                    } else if row.kind == lunad::notices::LUNA_UPDATED {
                        luna_id = row.id;
                    }
                }
                (drive_id, luna_id)
            };
            if drive_id.is_empty() || luna_id.is_empty() {
                return Err(Failure::assert(
                    "seed-notices",
                    format!("notices were not created: drive={drive_id:?} luna={luna_id:?}"),
                ));
            }
            w.state.drive_notice = drive_id;
            w.state.luna_notice = luna_id;
        }
        w.state.current = idx;
        w.state.next += 1;
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, NoticeState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let step = w.state.current;
        match step {
            0 => {
                expect_status(step, &reply, 200)?;
                if reply["body"].as_array().map(Vec::len) != Some(0) {
                    return Err(Failure::assert(
                        "member-no-access",
                        format!("member without access should see no notices: {reply}"),
                    ));
                }
            }
            1 | 3 | 4 | 8 => {
                expect_status(step, &reply, 200)?;
                if (step == 3 || step == 4 || step == 8) && reply["body"]["ok"] != true {
                    return Err(Failure::assert(
                        "dismiss-ok",
                        format!("dismiss did not answer ok: {}", reply["body"]),
                    ));
                }
            }
            2 => {
                expect_status(step, &reply, 200)?;
                let rows = reply["body"].as_array().cloned().unwrap_or_default();
                if rows.len() != 1
                    || rows[0]["id"] != w.state.drive_notice.as_str()
                    || rows[0]["kind"] != lunad::notices::DRIVE_REPAIR
                    || rows[0]["drive_label"] != "Photos"
                    || rows[0]["data"]["outcome"] != "repaired"
                {
                    return Err(Failure::assert(
                        "member-drive-notice",
                        format!("unexpected member notices: {}", reply["body"]),
                    ));
                }
            }
            5 => {
                expect_status(step, &reply, 200)?;
                if reply["body"].as_array().map(Vec::len) != Some(0) {
                    return Err(Failure::assert(
                        "member-dismissed",
                        format!("member dismissal should hide the notice: {reply}"),
                    ));
                }
            }
            6 => {
                expect_status(step, &reply, 200)?;
                let rows = reply["body"].as_array().cloned().unwrap_or_default();
                let has_drive = rows
                    .iter()
                    .any(|r| r["id"] == w.state.drive_notice.as_str());
                let has_luna = rows.iter().any(|r| r["id"] == w.state.luna_notice.as_str());
                if rows.len() != 2 || !has_drive || !has_luna {
                    return Err(Failure::assert(
                        "admin-isolation",
                        format!("admin should still see both notices: {}", reply["body"]),
                    ));
                }
            }
            7 => {
                expect_error(step, &reply, 403)?;
            }
            9 => {
                expect_status(step, &reply, 200)?;
                let rows = reply["body"].as_array().cloned().unwrap_or_default();
                if rows.len() != 1
                    || rows[0]["id"] != w.state.drive_notice.as_str()
                    || rows[0]["kind"] != lunad::notices::DRIVE_REPAIR
                {
                    return Err(Failure::assert(
                        "admin-after-dismiss",
                        format!(
                            "only the drive notice should remain for admin: {}",
                            reply["body"]
                        ),
                    ));
                }
            }
            10 => {
                expect_error(step, &reply, 404)?;
            }
            _ => {}
        }
        Ok(())
    }
}

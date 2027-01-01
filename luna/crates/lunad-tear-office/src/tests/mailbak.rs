//! Mail backup staged delete workflow and guards.

use std::path::PathBuf;

use lunad::mailbak::mime;
use lunad::mailbak::store::{FLAG_SEEN, NewMessage, Store};
use lunad_tear_host::{LunaHost, MEMBER_ID, Method, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

const PATH: &str = "Mail/Family.lunamailbak";

fn raw_message(subject: &str, from: &str) -> Vec<u8> {
    format!("From: {from}\r\nSubject: {subject}\r\n\r\nBody of {subject}\r\n").into_bytes()
}

fn message(folder_id: i64, uid: u32, from: &str, subject: &str) -> NewMessage {
    let raw = raw_message(subject, from);
    NewMessage {
        folder_id,
        uid,
        message_id: format!("<{uid}@example.test>"),
        thread_key: format!("t{uid}"),
        date: 1_764_400_000 + i64::from(uid),
        from_name: "Sender".to_string(),
        from_addr: from.to_string(),
        to: vec![lunad::mailbak::store::Person {
            name: "Family".to_string(),
            addr: "family@example.test".to_string(),
        }],
        cc: Vec::new(),
        subject: subject.to_string(),
        snippet: format!("Preview {subject}"),
        flags: FLAG_SEEN,
        size: raw.len() as i64,
        has_attachments: false,
        list_id: String::new(),
        list_unsubscribe: String::new(),
        raw_zstd: mime::compress(&raw),
        attachments: Vec::new(),
        events: Vec::new(),
    }
}

/// Build a ready `.lunamailbak` fixture with three messages in Inbox.
fn fixture_bytes() -> Vec<u8> {
    let dir = PathBuf::from("/tmp/opencode");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join(format!(
        "luna-tear-mailbak-{}.lunamailbak",
        uuid::Uuid::new_v4().simple()
    ));
    {
        let mut store = Store::open(&path).expect("open mailbak fixture");
        store
            .set_setting("address", "family@example.test")
            .expect("address");
        store.set_setting("provider", "fastmail").expect("provider");
        let inbox = store.upsert_folder("Inbox", "inbox", 2).expect("folder");
        store
            .insert_message(&message(inbox, 1, "alice@example.test", "Alice one"))
            .expect("insert 1");
        store
            .insert_message(&message(inbox, 2, "bob@example.test", "Bob one"))
            .expect("insert 2");
        store
            .insert_message(&message(inbox, 3, "alice@example.test", "Alice two"))
            .expect("insert 3");
    }
    let bytes = std::fs::read(&path).expect("read mailbak fixture");
    let _ = std::fs::remove_file(&path);
    let _ = std::fs::remove_file(path.with_extension("lunamailbak-journal"));
    let _ = std::fs::remove_file(path.with_extension("lunamailbak-wal"));
    let _ = std::fs::remove_file(path.with_extension("lunamailbak-shm"));
    bytes
}

fn mail_host() -> LunaHost {
    LunaHost::seeded_with_files(vec![
        (PATH.to_string(), fixture_bytes()),
        ("Mail/note.txt".to_string(), b"not an email backup".to_vec()),
    ])
}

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

fn file_url(route: &str, path: &str) -> String {
    format!("/api/v1/mailbak/{route}?drive_id=photos&path={path}")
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

pub struct MailbakDeletes;

#[derive(Default, Serialize)]
pub struct DeletesState {
    next: usize,
    current: usize,
}

impl Test for MailbakDeletes {
    type State = DeletesState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        info(
            "mailbak-deletes",
            "mailbak conversations, staged delete, unstage, commit and counts",
            10,
        )
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", mail_host())
    }

    fn state(&self) -> DeletesState {
        DeletesState::default()
    }

    fn choices(&self, w: &World<'_, DeletesState>) -> Vec<Choice<Request>> {
        let req = match w.state.next {
            0 => Request::get(file_url("conversations", PATH)).as_client("admin"),
            1 => Request::get(file_url("status", PATH)).as_client("admin"),
            2 => Request::post(
                file_url("deletes", PATH),
                json!({ "sender": "alice@example.test" }),
            )
            .as_client("admin"),
            3 => Request::get(file_url("deletes", PATH)).as_client("admin"),
            4 => Request::post(
                file_url("deletes/remove", PATH),
                json!({ "sender": "alice@example.test" }),
            )
            .as_client("admin"),
            5 => Request::post(file_url("deletes", PATH), json!({})).as_client("admin"),
            6 => Request::post(
                file_url("deletes", PATH),
                json!({ "sender": "bob@example.test" }),
            )
            .as_client("admin"),
            7 => Request::new(Method::Post, file_url("deletes/commit", PATH)).as_client("admin"),
            8 => Request::get(file_url("status", PATH)).as_client("admin"),
            9 => Request::get(file_url("conversations", PATH)).as_client("admin"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(req)]
    }

    fn act(&self, w: &mut World<'_, DeletesState>, action: Request) -> Result<(), Failure> {
        w.state.current = w.state.next;
        w.state.next += 1;
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, DeletesState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let step = w.state.current;
        match step {
            0 | 9 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                let want_total = if step == 0 { 3 } else { 2 };
                let items = body["items"].as_array().map(Vec::len).unwrap_or(0);
                if body["total"].as_i64() != Some(want_total) || items != want_total as usize {
                    return Err(Failure::assert(
                        "conversations",
                        format!("expected {want_total} conversations, got {body}"),
                    ));
                }
            }
            1 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if body["state"] != "ready"
                    || body["counts"]["messages"].as_i64() != Some(3)
                    || body["pending_deletes"].as_i64() != Some(0)
                    || body["can_edit"] != true
                {
                    return Err(Failure::assert(
                        "status-ready",
                        format!("unexpected ready status: {body}"),
                    ));
                }
            }
            2 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if body["added"].as_i64() != Some(2)
                    || body["count"].as_i64() != Some(2)
                    || body["bytes"].as_i64().unwrap_or(0) <= 0
                {
                    return Err(Failure::assert(
                        "stage-alice",
                        format!("unexpected stage result: {body}"),
                    ));
                }
            }
            3 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                let ids = body["message_ids"].as_array().map(Vec::len).unwrap_or(0);
                if body["count"].as_i64() != Some(2) || ids != 2 {
                    return Err(Failure::assert(
                        "pending-list",
                        format!("unexpected pending deletes: {body}"),
                    ));
                }
            }
            4 => {
                expect_status(step, &reply, 200)?;
                if reply["body"]["count"].as_i64() != Some(0) {
                    return Err(Failure::assert(
                        "unstage",
                        format!("expected no staged deletes: {}", reply["body"]),
                    ));
                }
            }
            5 => {
                expect_error(step, &reply, 400)?;
            }
            6 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if body["added"].as_i64() != Some(1) || body["count"].as_i64() != Some(1) {
                    return Err(Failure::assert(
                        "stage-bob",
                        format!("unexpected stage result: {body}"),
                    ));
                }
            }
            7 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if body["removed"].as_i64() != Some(1)
                    || body["freed_bytes"].as_i64().unwrap_or(-1) < 0
                {
                    return Err(Failure::assert(
                        "commit",
                        format!("unexpected commit result: {body}"),
                    ));
                }
            }
            8 => {
                expect_status(step, &reply, 200)?;
                let body = &reply["body"];
                if body["counts"]["messages"].as_i64() != Some(2)
                    || body["pending_deletes"].as_i64() != Some(0)
                {
                    return Err(Failure::assert(
                        "status-after-commit",
                        format!("commit did not settle the file: {body}"),
                    ));
                }
            }
            _ => {}
        }
        Ok(())
    }
}

pub struct MailbakGuards;

#[derive(Default, Serialize)]
pub struct GuardsState {
    next: usize,
    current: usize,
}

impl Test for MailbakGuards {
    type State = GuardsState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        info(
            "mailbak-guards",
            "mailbak read/write permission split, bad extension, missing file and auth guard",
            8,
        )
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", mail_host())
    }

    fn state(&self) -> GuardsState {
        GuardsState::default()
    }

    fn choices(&self, w: &World<'_, GuardsState>) -> Vec<Choice<Request>> {
        let req = match w.state.next {
            0 => Request::get(file_url("status", PATH)).as_client("admin"),
            1 => Request::post(
                "/api/v1/access/members",
                json!({
                    "kind": "path",
                    "drive_id": "photos",
                    "path": PATH,
                    "user_id": MEMBER_ID,
                    "caps": "view"
                }),
            )
            .as_client("admin"),
            2 => Request::get(file_url("conversations", PATH)).as_client("member"),
            3 => Request::post(
                file_url("deletes", PATH),
                json!({ "sender": "alice@example.test" }),
            )
            .as_client("member"),
            4 => Request::get(file_url("conversations", "Mail/note.txt")).as_client("admin"),
            5 => Request::get(file_url("conversations", "Mail/Missing.lunamailbak"))
                .as_client("admin"),
            6 => Request::new(Method::Post, file_url("compact", PATH)).as_client("admin"),
            7 => Request::get(file_url("conversations", PATH)).as_client("anon"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(req)]
    }

    fn act(&self, w: &mut World<'_, GuardsState>, action: Request) -> Result<(), Failure> {
        w.state.current = w.state.next;
        w.state.next += 1;
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, GuardsState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let step = w.state.current;
        match step {
            0 => {
                expect_status(step, &reply, 200)?;
                if reply["body"]["state"] != "ready" || reply["body"]["can_edit"] != true {
                    return Err(Failure::assert(
                        "admin-status",
                        format!("admin should edit the backup: {}", reply["body"]),
                    ));
                }
            }
            1 => {
                expect_status(step, &reply, 200)?;
            }
            2 => {
                expect_status(step, &reply, 200)?;
                if reply["body"]["total"].as_i64() != Some(3) {
                    return Err(Failure::assert(
                        "member-read",
                        format!("member with view should list 3: {}", reply["body"]),
                    ));
                }
            }
            3 => {
                expect_error(step, &reply, 403)?;
            }
            4 => {
                expect_error(step, &reply, 400)?;
            }
            5 => {
                expect_error(step, &reply, 404)?;
            }
            6 => {
                expect_status(step, &reply, 200)?;
                if reply["body"]["freed_bytes"].as_i64().unwrap_or(-1) < 0 {
                    return Err(Failure::assert(
                        "compact",
                        format!("compact did not report freed_bytes: {}", reply["body"]),
                    ));
                }
            }
            7 => {
                expect_error(step, &reply, 401)?;
            }
            _ => {}
        }
        Ok(())
    }
}

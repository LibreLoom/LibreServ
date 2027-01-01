//! Two simultaneous backup creates for the same folder and target keep one
//! backup row and never lose source files.

use lunad::backup::drive_store::Store;
use lunad::db;
use lunad::drives::layout::Layout;
use lunad_tear_host::{LunaApp, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::common::{
    BACKUP_DRIVE_ID, admin, blake3_hex, ensure_backup_drive, fail, grant_member, member,
    request_status, seeded_host_with_docs, wait_for_drive_run,
};

const README: &[u8] = b"hello backup";
const TODO: &[u8] = b"buy milk";

#[derive(Default, Serialize)]
pub struct ConcurrentState {
    creates_seen: u32,
    backup_id: Option<String>,
    list_done: bool,
}

pub struct BackupConcurrentCreateTest;

impl Test for BackupConcurrentCreateTest {
    type State = ConcurrentState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "backup-concurrent-create".to_owned(),
            description: Some(
                "two simultaneous backup creates for photos/docs keep one backup and intact files"
                    .to_owned(),
            ),
            max_steps: Some(8),
            bug: None,
            services: None,
            hosts: vec!["luna".to_owned()],
            concurrency: Some(2),
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("luna", seeded_host_with_docs())
    }

    fn state(&self) -> ConcurrentState {
        ConcurrentState::default()
    }

    fn choices(&self, w: &World<'_, ConcurrentState>) -> Vec<Choice<Request>> {
        let create_body = json!({
            "source_drive_id": "photos",
            "source_path": "docs",
            "target_drive_id": BACKUP_DRIVE_ID,
        });
        if w.state.creates_seen < 2 {
            return vec![
                Choice::exact(
                    Request::post("/api/v1/backups", create_body.clone()).as_client(admin()),
                ),
                Choice::exact(Request::post("/api/v1/backups", create_body).as_client(member())),
            ];
        }
        let get_list = || {
            vec![Choice::exact(
                Request::get("/api/v1/backups?drive=photos&path=docs").as_client(admin()),
            )]
        };
        let Some(id) = w.state.backup_id.as_deref() else {
            return get_list();
        };
        let app = w.app::<LunaApp>("luna");
        let state = app.state();
        let (running, row_pending) = {
            let conn = state.db.lock().unwrap_or_else(|p| p.into_inner());
            let row = db::get_protection(&conn, id).ok().flatten();
            let pending = row
                .as_ref()
                .is_some_and(|r| r.last_ok_at == 0 && r.last_error.is_empty());
            (
                lunad::backup::drive_backup::is_running(&state.db, id),
                pending,
            )
        };
        if running || row_pending || !w.state.list_done {
            get_list()
        } else {
            Vec::new()
        }
    }

    fn act(&self, w: &mut World<'_, ConcurrentState>, action: Request) -> Result<(), Failure> {
        ensure_backup_drive(w)?;
        grant_member(w, "photos", "docs", lunad::access::CAP_VIEW)?;
        grant_member(w, BACKUP_DRIVE_ID, "", lunad::access::CAP_EDIT)?;
        if w.state.creates_seen >= 2 {
            if let Some(id) = w.state.backup_id.clone() {
                wait_for_drive_run(w, &id)?;
            }
        }
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, ConcurrentState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let req = sent.decode::<Request>()?;
        let body = &reply["body"];
        if req.method == lunad_tear_host::Method::Post && req.path == "/api/v1/backups" {
            request_status(&reply, 200, "create")?;
            let id = body["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| fail("create", format!("no backup id: {body}")))?
                .to_string();
            if let Some(existing) = w.state.backup_id.as_deref() {
                if existing != id {
                    return Err(fail(
                        "create",
                        format!("duplicate backup created: {existing} and {id}"),
                    ));
                }
            } else {
                w.state.backup_id = Some(id);
            }
            w.state.creates_seen += 1;
        } else if req.method == lunad_tear_host::Method::Get
            && req.path.starts_with("/api/v1/backups")
        {
            request_status(&reply, 200, "list")?;
            let rows = body
                .as_array()
                .ok_or_else(|| fail("list", format!("not an array: {body}")))?;
            let id = w
                .state
                .backup_id
                .as_deref()
                .ok_or_else(|| fail("list", "no backup id recorded"))?;
            let matching: Vec<&Value> = rows
                .iter()
                .filter(|r| r["source_path"] == "docs" && r["target_drive"] == BACKUP_DRIVE_ID)
                .collect();
            if matching.len() != 1 || matching[0]["id"] != id {
                return Err(fail(
                    "list",
                    format!("expected one backup {id}, got: {body}"),
                ));
            }
            if matching[0]["running"] == false {
                w.state.list_done = true;
            }
        } else {
            return Err(fail(
                "reply",
                format!("unexpected action {} {}", req.path, reply["status"]),
            ));
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, ConcurrentState>) -> Result<(), Failure> {
        let snapshot = w
            .snapshot("luna")
            .ok_or_else(|| fail("check", "missing luna snapshot"))?;
        let files = &snapshot["files"];
        for (path, bytes) in [("docs/readme.txt", README), ("docs/notes/todo.txt", TODO)] {
            let entry = files
                .get(path)
                .ok_or_else(|| fail("source-intact", format!("source file {path} is missing")))?;
            if entry["kind"] != "file" || entry["blake3"] != blake3_hex(bytes) {
                return Err(fail(
                    "source-intact",
                    format!("source file {path} changed: {entry}"),
                ));
            }
        }
        let Some(id) = w.state.backup_id.as_deref() else {
            return Ok(());
        };
        let app = w.app::<LunaApp>("luna");
        let state = app.state();
        let conn = state.db.lock().unwrap_or_else(|p| p.into_inner());
        let rows: Vec<db::ProtectionRow> = db::list_protections(&conn)
            .map_err(|e| fail("check", format!("could not list protections: {e}")))?
            .into_iter()
            .filter(|r| {
                r.kind == db::PROTECTION_DRIVE
                    && r.source_drive == "photos"
                    && r.source_path == "docs"
                    && r.target_drive == BACKUP_DRIVE_ID
            })
            .collect();
        if rows.len() != 1 || rows[0].id != id {
            return Err(fail(
                "check",
                format!("expected one backup row {id}, found {}", rows.len()),
            ));
        }
        let row = &rows[0];
        if row.state != db::PROTECTION_ACTIVE {
            return Err(fail("check", format!("backup row not active: {row:?}")));
        }
        if w.state.list_done {
            if !row.last_error.is_empty() || row.last_ok_at <= 0 {
                return Err(fail(
                    "check",
                    format!("completed backup has error or no last_ok_at: {row:?}"),
                ));
            }
        }
        drop(conn);
        if w.state.list_done {
            let root = state.data_dir.join("backup-drive");
            let layout =
                Layout::detect(&root).ok_or_else(|| fail("check", "backup drive has no layout"))?;
            let store = Store::existing(&root, &layout, id)
                .ok_or_else(|| fail("check", "backup store is missing on the target drive"))?;
            let bytes = std::fs::read(store.current_dir().join("readme.txt"))
                .map_err(|e| fail("check", format!("could not read backup copy: {e}")))?;
            if bytes != README {
                return Err(fail("check", "backup copy differs from the source"));
            }
        }
        Ok(())
    }
}

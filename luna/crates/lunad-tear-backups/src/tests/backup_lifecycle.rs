//! Local drive backup lifecycle: create, run, list, browse the backup folder,
//! download, delete, and confirm the source is untouched.

use lunad::backup::drive_store::Store;
use lunad::db;
use lunad::drives::layout::Layout;
use lunad_tear_host::Request;
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::common::{
    BACKUP_DRIVE_ID, admin, blake3_hex, ensure_backup_drive, fail, request_status,
    seeded_host_with_docs, wait_for_drive_run,
};

const README: &[u8] = b"hello backup";
const TODO: &[u8] = b"buy milk";

#[derive(Default, Serialize)]
pub struct LifecycleState {
    phase: u8,
    backup_id: Option<String>,
    run_tries: u8,
}

pub struct BackupLifecycleTest;

impl Test for BackupLifecycleTest {
    type State = LifecycleState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "backup-lifecycle".to_owned(),
            description: Some(
                "a local backup of photos/docs to a second drive: create, run, browse, download, delete"
                    .to_owned(),
            ),
            max_steps: Some(10),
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
        Hosts::new().host("luna", seeded_host_with_docs())
    }

    fn state(&self) -> LifecycleState {
        LifecycleState::default()
    }

    fn choices(&self, w: &World<'_, LifecycleState>) -> Vec<Choice<Request>> {
        match w.state.phase {
            0 => vec![Choice::exact(
                Request::post(
                    "/api/v1/backups",
                    json!({
                        "source_drive_id": "photos",
                        "source_path": "docs",
                        "target_drive_id": BACKUP_DRIVE_ID,
                    }),
                )
                .as_client(admin()),
            )],
            1 => {
                let id = w.state.backup_id.as_deref().unwrap_or_default();
                vec![Choice::exact(
                    Request::post(format!("/api/v1/backups/{id}/run"), json!({}))
                        .as_client(admin()),
                )]
            }
            2 => vec![Choice::exact(
                Request::get("/api/v1/backups?drive=photos&path=docs").as_client(admin()),
            )],
            3 => vec![Choice::exact(
                Request::get(format!("/api/v1/drives/{BACKUP_DRIVE_ID}/backups"))
                    .as_client(admin()),
            )],
            4 => {
                let id = w.state.backup_id.as_deref().unwrap_or_default();
                vec![Choice::exact(
                    Request::get(format!(
                        "/api/v1/drives/{BACKUP_DRIVE_ID}/backups/{id}/list?path="
                    ))
                    .as_client(admin()),
                )]
            }
            5 => {
                let id = w.state.backup_id.as_deref().unwrap_or_default();
                vec![Choice::exact(
                    Request::get(format!(
                        "/api/v1/drives/{BACKUP_DRIVE_ID}/backups/{id}/download?path=readme.txt"
                    ))
                    .as_client(admin()),
                )]
            }
            6 => {
                let id = w.state.backup_id.as_deref().unwrap_or_default();
                vec![Choice::exact(
                    Request::delete(format!("/api/v1/backups/{id}")).as_client(admin()),
                )]
            }
            7 => vec![Choice::exact(
                Request::get(format!("/api/v1/drives/{BACKUP_DRIVE_ID}/backups"))
                    .as_client(admin()),
            )],
            _ => Vec::new(),
        }
    }

    fn act(&self, w: &mut World<'_, LifecycleState>, action: Request) -> Result<(), Failure> {
        ensure_backup_drive(w)?;
        if w.state.phase == 1 {
            if let Some(id) = w.state.backup_id.clone() {
                wait_for_drive_run(w, &id)?;
            }
        }
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, LifecycleState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let req = sent.decode::<Request>()?;
        let body = &reply["body"];
        match w.state.phase {
            0 => {
                request_status(&reply, 200, "create")?;
                let id = body["id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| fail("create", format!("no backup id: {body}")))?
                    .to_string();
                if body["source_path"] != "docs" {
                    return Err(fail("create", format!("unexpected source: {body}")));
                }
                if body["private"] != false {
                    return Err(fail(
                        "create",
                        format!("shared backup marked private: {body}"),
                    ));
                }
                if body["status"] != "active" {
                    return Err(fail("create", format!("new backup not active: {body}")));
                }
                w.state.backup_id = Some(id);
                w.state.phase = 1;
            }
            1 => {
                if !req.path.ends_with("/run") {
                    return Err(fail("run", format!("unexpected action path {}", req.path)));
                }
                request_status(&reply, 200, "run")?;
                if body["done"] == true {
                    w.state.phase = 2;
                } else {
                    let problem = body["problem"].as_str().unwrap_or("");
                    w.state.run_tries += 1;
                    if problem.contains("busy") && w.state.run_tries <= 4 {
                        // A create-started run still holds the backup; try again.
                    } else {
                        return Err(fail("run", format!("backup run did not finish: {body}")));
                    }
                }
            }
            2 => {
                request_status(&reply, 200, "list-backups")?;
                let rows = body
                    .as_array()
                    .ok_or_else(|| fail("list-backups", format!("not an array: {body}")))?;
                let id = w.state.backup_id.as_deref().unwrap_or_default();
                let row = rows
                    .iter()
                    .find(|r| r["id"] == id)
                    .ok_or_else(|| fail("list-backups", format!("backup {id} missing: {body}")))?;
                if row["source_path"] != "docs" || row["status"] != "active" {
                    return Err(fail("list-backups", format!("unexpected row: {row}")));
                }
                if row["state"] != "ok" {
                    return Err(fail("list-backups", format!("backup not healthy: {row}")));
                }
                if row["running"] != false {
                    return Err(fail("list-backups", format!("backup still running: {row}")));
                }
                w.state.phase = 3;
            }
            3 => {
                request_status(&reply, 200, "backup-folder")?;
                let rows = body
                    .as_array()
                    .ok_or_else(|| fail("backup-folder", format!("not an array: {body}")))?;
                let id = w.state.backup_id.as_deref().unwrap_or_default();
                let row = rows
                    .iter()
                    .find(|r| r["id"] == id)
                    .ok_or_else(|| fail("backup-folder", format!("backup {id} missing: {body}")))?;
                if row["source_path"] != "docs" || row["source_name"] != "docs" {
                    return Err(fail("backup-folder", format!("unexpected row: {row}")));
                }
                if row["status"] != "active" || row["state"] != "ok" {
                    return Err(fail("backup-folder", format!("unexpected state: {row}")));
                }
                let size = row["size_bytes"].as_u64().unwrap_or(0);
                if size != (README.len() + TODO.len()) as u64 {
                    return Err(fail(
                        "backup-folder",
                        format!("backup size {size}, expected {}", README.len() + TODO.len()),
                    ));
                }
                w.state.phase = 4;
            }
            4 => {
                request_status(&reply, 200, "list-folder")?;
                let entries = body
                    .as_array()
                    .ok_or_else(|| fail("list-folder", format!("not an array: {body}")))?;
                let readme = entries
                    .iter()
                    .find(|e| e["name"] == "readme.txt")
                    .ok_or_else(|| fail("list-folder", format!("readme.txt missing: {body}")))?;
                if readme["is_dir"] != false || readme["size"] != README.len() as u64 {
                    return Err(fail(
                        "list-folder",
                        format!("unexpected readme entry: {readme}"),
                    ));
                }
                let notes = entries
                    .iter()
                    .find(|e| e["name"] == "notes")
                    .ok_or_else(|| fail("list-folder", format!("notes folder missing: {body}")))?;
                if notes["is_dir"] != true {
                    return Err(fail(
                        "list-folder",
                        format!("notes is not a folder: {notes}"),
                    ));
                }
                w.state.phase = 5;
            }
            5 => {
                request_status(&reply, 200, "download")?;
                if body.as_str() != Some("hello backup") {
                    return Err(fail(
                        "download",
                        format!("unexpected downloaded body: {body}"),
                    ));
                }
                w.state.phase = 6;
            }
            6 => {
                request_status(&reply, 200, "delete")?;
                if body["ok"] != true {
                    return Err(fail("delete", format!("delete reply: {body}")));
                }
                w.state.phase = 7;
            }
            7 => {
                request_status(&reply, 200, "list-after-delete")?;
                let rows = body
                    .as_array()
                    .ok_or_else(|| fail("list-after-delete", format!("not an array: {body}")))?;
                if !rows.is_empty() {
                    return Err(fail(
                        "list-after-delete",
                        format!("backup still listed after delete: {body}"),
                    ));
                }
                w.state.phase = 8;
            }
            _ => return Err(fail("reply", "unexpected phase")),
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, LifecycleState>) -> Result<(), Failure> {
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

        let app = w.app::<lunad_tear_host::LunaApp>("luna");
        let state = app.state();
        let conn = state.db.lock().unwrap_or_else(|p| p.into_inner());
        let id = w.state.backup_id.clone();

        if w.state.phase >= 1 && w.state.phase <= 6 {
            let id = id
                .as_deref()
                .ok_or_else(|| fail("check", "backup id not recorded"))?;
            let row = db::get_protection(&conn, id)
                .map_err(|e| fail("check", format!("could not read backup: {e}")))?
                .ok_or_else(|| fail("check", "backup row is missing"))?;
            if row.kind != db::PROTECTION_DRIVE
                || row.source_drive != "photos"
                || row.source_path != "docs"
                || row.target_drive != BACKUP_DRIVE_ID
                || row.state != db::PROTECTION_ACTIVE
            {
                return Err(fail("check", format!("unexpected backup row: {row:?}")));
            }
            if w.state.phase >= 2 {
                if !row.last_error.is_empty() || row.last_ok_at <= 0 {
                    return Err(fail(
                        "check",
                        format!("completed backup has error or no last_ok_at: {row:?}"),
                    ));
                }
            }
        }
        let matching = db::list_protections(&conn)
            .map_err(|e| fail("check", format!("could not list protections: {e}")))?
            .into_iter()
            .filter(|r| {
                r.kind == db::PROTECTION_DRIVE
                    && r.source_drive == "photos"
                    && r.source_path == "docs"
                    && r.target_drive == BACKUP_DRIVE_ID
            })
            .count();
        let expected = if w.state.phase >= 1 && w.state.phase <= 6 {
            1
        } else {
            0
        };
        if matching != expected {
            return Err(fail(
                "check",
                format!("{matching} backup rows for docs, expected {expected}"),
            ));
        }
        if w.state.phase >= 7 {
            let id = id
                .as_deref()
                .ok_or_else(|| fail("check", "backup id not recorded"))?;
            if db::get_protection(&conn, id)
                .map_err(|e| fail("check", format!("could not read backup: {e}")))?
                .is_some()
            {
                return Err(fail("check", "deleted backup row still exists"));
            }
            if db::get_meta(&conn, &format!("deleted_backup:{id}"))
                .map_err(|e| fail("check", format!("could not read tombstone: {e}")))?
                .is_none()
            {
                return Err(fail("check", "deleted backup tombstone is missing"));
            }
        }
        drop(conn);

        if w.state.phase == 0 {
            return Ok(());
        }
        let target_root = state.data_dir.join("backup-drive");
        let layout = Layout::detect(&target_root)
            .ok_or_else(|| fail("check", "backup drive has no layout"))?;
        if let Some(id) = w.state.backup_id.as_deref() {
            let store = Store::existing(&target_root, &layout, id);
            if w.state.phase >= 2 && w.state.phase <= 6 {
                let store = store
                    .clone()
                    .ok_or_else(|| fail("check", "backup store is missing on the target drive"))?;
                let bytes = std::fs::read(store.current_dir().join("readme.txt"))
                    .map_err(|e| fail("check", format!("could not read backup copy: {e}")))?;
                if bytes != README {
                    return Err(fail("check", "backup copy differs from the source"));
                }
            }
            if w.state.phase >= 7 && store.is_some() {
                return Err(fail("check", "deleted backup store still exists"));
            }
        }
        Ok(())
    }
}

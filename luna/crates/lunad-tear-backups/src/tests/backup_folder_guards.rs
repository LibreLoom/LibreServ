//! Backup folder browse/restore guards: listing, path validation, visibility,
//! versions, download, and restore without overwriting the source.

use std::collections::BTreeMap;

use lunad::backup::access_list::AccessList;
use lunad::backup::drive_store::{MANIFEST_FORMAT, Manifest, Store};
use lunad::db;
use lunad::drives::layout::Layout;
use lunad_tear_host::{ADMIN_ID, LunaApp, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::common::{
    BACKUP_DRIVE_ID, admin, blake3_hex, ensure_backup_drive, fail, member, request_status,
    seeded_host_with_docs,
};

const README: &[u8] = b"hello backup";
const TODO: &[u8] = b"buy milk";
const BACKUP_ID: &str = "browse-backup";

#[derive(Default, Serialize)]
pub struct GuardState {
    phase: u8,
}

pub struct BackupFolderGuardsTest;

fn ensure_seeded_store<S>(w: &World<'_, S>) -> Result<(), Failure> {
    ensure_backup_drive(w)?;
    let app = w.app::<LunaApp>("luna");
    let state = app.state();
    let root = state.data_dir.join("backup-drive");
    let layout =
        Layout::detect(&root).ok_or_else(|| fail("setup", "backup drive has no layout"))?;
    if Store::existing(&root, &layout, BACKUP_ID).is_some() {
        return Ok(());
    }
    let store = Store::open(&root, &layout, BACKUP_ID)
        .map_err(|e| fail("setup", format!("could not open seed store: {e}")))?;
    let current = store.current_dir();
    std::fs::create_dir_all(current.join("notes"))
        .map_err(|e| fail("setup", format!("could not create seed folders: {e}")))?;
    std::fs::write(current.join("readme.txt"), README)
        .map_err(|e| fail("setup", format!("could not write seed readme: {e}")))?;
    std::fs::write(current.join("notes/todo.txt"), TODO)
        .map_err(|e| fail("setup", format!("could not write seed todo: {e}")))?;
    let now = db::now_unix();
    let manifest = Manifest {
        format: MANIFEST_FORMAT,
        protection_id: BACKUP_ID.to_string(),
        luna_id: None,
        source_drive_id: "photos".to_string(),
        source_drive_label: "Photos".to_string(),
        source_path: "docs".to_string(),
        private_owner: None,
        created_by: ADMIN_ID.to_string(),
        created_at: now,
        access: AccessList {
            users: Vec::new(),
            admins: true,
        },
        last_ok_at: now,
        deleted: BTreeMap::new(),
        paused_secs: 0,
        paused_since: 0,
    };
    store
        .write_manifest(&manifest)
        .map_err(|e| fail("setup", format!("could not write seed manifest: {e}")))?;
    Ok(())
}

impl Test for BackupFolderGuardsTest {
    type State = GuardState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "backup-folder-guards".to_owned(),
            description: Some(
                "backup folder listing, path guards, member visibility, versions, download and restore"
                    .to_owned(),
            ),
            max_steps: Some(8),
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

    fn state(&self) -> GuardState {
        GuardState::default()
    }

    fn choices(&self, w: &World<'_, GuardState>) -> Vec<Choice<Request>> {
        match w.state.phase {
            0 => vec![Choice::exact(
                Request::get("/api/v1/drives/no-such-drive/backups").as_client(admin()),
            )],
            1 => vec![Choice::exact(
                Request::get(format!("/api/v1/drives/{BACKUP_DRIVE_ID}/backups"))
                    .as_client(admin()),
            )],
            2 => vec![Choice::exact(
                Request::get(format!(
                    "/api/v1/drives/{BACKUP_DRIVE_ID}/backups/{BACKUP_ID}/list?path="
                ))
                .as_client(admin()),
            )],
            3 => vec![Choice::exact(
                Request::get(format!(
                    "/api/v1/drives/{BACKUP_DRIVE_ID}/backups/{BACKUP_ID}/list?path=.."
                ))
                .as_client(admin()),
            )],
            4 => vec![Choice::exact(
                Request::get(format!(
                    "/api/v1/drives/{BACKUP_DRIVE_ID}/backups/{BACKUP_ID}/download?path=readme.txt"
                ))
                .as_client(admin()),
            )],
            5 => vec![Choice::exact(
                Request::get(format!(
                    "/api/v1/drives/{BACKUP_DRIVE_ID}/backups/{BACKUP_ID}/versions?path=readme.txt"
                ))
                .as_client(admin()),
            )],
            6 => vec![Choice::exact(
                Request::get(format!(
                    "/api/v1/drives/{BACKUP_DRIVE_ID}/backups/{BACKUP_ID}/list?path=notes"
                ))
                .as_client(member()),
            )],
            7 => vec![Choice::exact(
                Request::post(
                    format!("/api/v1/drives/{BACKUP_DRIVE_ID}/backups/{BACKUP_ID}/restore"),
                    json!({ "path": "readme.txt" }),
                )
                .as_client(admin()),
            )],
            _ => Vec::new(),
        }
    }

    fn act(&self, w: &mut World<'_, GuardState>, action: Request) -> Result<(), Failure> {
        ensure_seeded_store(w)?;
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, GuardState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let body = &reply["body"];
        match w.state.phase {
            0 => {
                request_status(&reply, 409, "unknown-drive")?;
                if !body["error"]
                    .as_str()
                    .unwrap_or("")
                    .contains("Connect that drive")
                {
                    return Err(fail("unknown-drive", format!("unexpected error: {body}")));
                }
                w.state.phase = 1;
            }
            1 => {
                request_status(&reply, 200, "list-backups")?;
                let rows = body
                    .as_array()
                    .ok_or_else(|| fail("list-backups", format!("not an array: {body}")))?;
                let row = rows
                    .iter()
                    .find(|r| r["id"] == BACKUP_ID)
                    .ok_or_else(|| fail("list-backups", format!("seed backup missing: {body}")))?;
                if row["source_path"] != "docs" || row["status"] != "active" || row["state"] != "ok"
                {
                    return Err(fail("list-backups", format!("unexpected row: {row}")));
                }
                if row["size_bytes"] != (README.len() + TODO.len()) as u64 {
                    return Err(fail("list-backups", format!("unexpected size: {row}")));
                }
                w.state.phase = 2;
            }
            2 => {
                request_status(&reply, 200, "list-folder")?;
                let entries = body
                    .as_array()
                    .ok_or_else(|| fail("list-folder", format!("not an array: {body}")))?;
                if !entries
                    .iter()
                    .any(|e| e["name"] == "readme.txt" && e["is_dir"] == false)
                    || !entries
                        .iter()
                        .any(|e| e["name"] == "notes" && e["is_dir"] == true)
                {
                    return Err(fail("list-folder", format!("missing entries: {body}")));
                }
                w.state.phase = 3;
            }
            3 => {
                request_status(&reply, 400, "bad-path")?;
                if !body["error"].as_str().unwrap_or("").contains("not valid") {
                    return Err(fail("bad-path", format!("unexpected error: {body}")));
                }
                w.state.phase = 4;
            }
            4 => {
                request_status(&reply, 200, "download")?;
                if body.as_str() != Some("hello backup") {
                    return Err(fail("download", format!("unexpected download: {body}")));
                }
                w.state.phase = 5;
            }
            5 => {
                request_status(&reply, 200, "versions")?;
                let versions = body
                    .as_array()
                    .ok_or_else(|| fail("versions", format!("not an array: {body}")))?;
                if !versions
                    .iter()
                    .any(|v| v["at"].is_null() && v["size"] == README.len() as u64)
                {
                    return Err(fail("versions", format!("missing current version: {body}")));
                }
                w.state.phase = 6;
            }
            6 => {
                request_status(&reply, 404, "member-hidden")?;
                w.state.phase = 7;
            }
            7 => {
                request_status(&reply, 200, "restore")?;
                let path = body["path"]
                    .as_str()
                    .ok_or_else(|| fail("restore", format!("no restored path: {body}")))?;
                if !path.starts_with("readme (restored ") || !path.ends_with(".txt") {
                    return Err(fail("restore", format!("unexpected restored path: {path}")));
                }
                if body["name"] == "readme.txt" {
                    return Err(fail("restore", "restore overwrote the existing name"));
                }
                w.state.phase = 8;
            }
            _ => return Err(fail("reply", "unexpected phase")),
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, GuardState>) -> Result<(), Failure> {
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
        if w.state.phase == 0 {
            return Ok(());
        }
        let app = w.app::<LunaApp>("luna");
        let state = app.state();
        let root = state.data_dir.join("backup-drive");
        let layout =
            Layout::detect(&root).ok_or_else(|| fail("check", "backup drive has no layout"))?;
        let store = Store::existing(&root, &layout, BACKUP_ID)
            .ok_or_else(|| fail("check", "seed backup store disappeared"))?;
        let bytes = std::fs::read(store.current_dir().join("readme.txt"))
            .map_err(|e| fail("check", format!("could not read backup copy: {e}")))?;
        if bytes != README {
            return Err(fail("check", "backup copy changed"));
        }
        if w.state.phase >= 8 {
            let restored = files.as_object().and_then(|map| {
                map.iter().find(|(path, _)| {
                    path.starts_with("docs/readme (restored ") && path.ends_with(".txt")
                })
            });
            let Some((path, entry)) = restored else {
                return Err(fail("check", "restored file is missing from the drive"));
            };
            if entry["kind"] != "file" || entry["blake3"] != blake3_hex(README) {
                return Err(fail(
                    "check",
                    format!("restored file {path} has wrong content: {entry}"),
                ));
            }
        }
        Ok(())
    }
}

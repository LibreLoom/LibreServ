//! Private backups endpoints: private folder creation, private drive backup,
//! owner/admin visibility, summary redaction and owner removal guards.

use lunad::db;
use lunad_tear_host::{ADMIN_ID, LunaApp, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::common::{
    BACKUP_DRIVE_ID, admin, blake3_hex, ensure_backup_drive, fail, member, request_status,
    seeded_host_with_docs, wait_for_drive_run,
};

const README: &[u8] = b"hello backup";
const TODO: &[u8] = b"buy milk";

#[derive(Default, Serialize)]
pub struct PrivateState {
    phase: u8,
    backup_id: Option<String>,
}

pub struct PrivateBackupsTest;

impl Test for PrivateBackupsTest {
    type State = PrivateState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "private-backups".to_owned(),
            description: Some(
                "private backups: item, mine, summary, owner removal guards and old copies"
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
        Hosts::new().host("luna", seeded_host_with_docs())
    }

    fn state(&self) -> PrivateState {
        PrivateState::default()
    }

    fn choices(&self, w: &World<'_, PrivateState>) -> Vec<Choice<Request>> {
        match w.state.phase {
            0 => vec![Choice::exact(
                Request::post(
                    "/api/v1/drives/photos/files/mkdir",
                    json!({ "path": "Vault", "private": true }),
                )
                .as_client(admin()),
            )],
            1 => vec![Choice::exact(
                Request::post(
                    "/api/v1/backups",
                    json!({
                        "source_drive_id": "photos",
                        "source_path": "Vault",
                        "target_drive_id": BACKUP_DRIVE_ID,
                    }),
                )
                .as_client(admin()),
            )],
            2 => vec![Choice::exact(
                Request::get("/api/v1/private-backups/item?drive=photos&path=Vault")
                    .as_client(admin()),
            )],
            3 => vec![Choice::exact(
                Request::get("/api/v1/private-backups/item?drive=photos&path=Vault")
                    .as_client(member()),
            )],
            4 => vec![Choice::exact(
                Request::get("/api/v1/private-backups/mine").as_client(admin()),
            )],
            5 => vec![Choice::exact(
                Request::get("/api/v1/private-backups/mine").as_client(member()),
            )],
            6 => vec![Choice::exact(
                Request::get("/api/v1/private-backups/summary").as_client(admin()),
            )],
            7 => vec![Choice::exact(
                Request::get("/api/v1/private-backups/summary").as_client(member()),
            )],
            8 => vec![Choice::exact(
                Request::delete(format!("/api/v1/private-backups/owners/{ADMIN_ID}"))
                    .as_client(member()),
            )],
            9 => vec![Choice::exact(
                Request::delete(format!("/api/v1/private-backups/owners/{ADMIN_ID}"))
                    .as_client(admin()),
            )],
            10 => vec![Choice::exact(
                Request::delete("/api/v1/private-backups/old-copies").as_client(member()),
            )],
            11 => vec![Choice::exact(
                Request::delete("/api/v1/private-backups/older-versions").as_client(member()),
            )],
            _ => Vec::new(),
        }
    }

    fn act(&self, w: &mut World<'_, PrivateState>, action: Request) -> Result<(), Failure> {
        ensure_backup_drive(w)?;
        if w.state.phase >= 2 {
            if let Some(id) = w.state.backup_id.clone() {
                wait_for_drive_run(w, &id)?;
            }
        }
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, PrivateState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let body = &reply["body"];
        match w.state.phase {
            0 => {
                request_status(&reply, 200, "mkdir-private")?;
                if body["ok"] != true || body["path"] != "Vault" {
                    return Err(fail("mkdir-private", format!("unexpected reply: {body}")));
                }
                w.state.phase = 1;
            }
            1 => {
                request_status(&reply, 200, "private-backup")?;
                let id = body["id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| fail("private-backup", format!("no backup id: {body}")))?
                    .to_string();
                if body["private"] != true
                    || body["source_path"] != "Vault"
                    || body["status"] != db::PROTECTION_ACTIVE
                    || body["can_delete"] != true
                {
                    return Err(fail("private-backup", format!("unexpected reply: {body}")));
                }
                w.state.backup_id = Some(id);
                w.state.phase = 2;
            }
            2 => {
                request_status(&reply, 200, "item-owner")?;
                if body["private"] != true
                    || body["inside_private"] != false
                    || body["mine"] != true
                    || body["owner_name"] != "Admin"
                {
                    return Err(fail("item-owner", format!("unexpected item: {body}")));
                }
                w.state.phase = 3;
            }
            3 => {
                request_status(&reply, 404, "item-member")?;
                if body["error"] != "Luna can't find this folder." {
                    return Err(fail("item-member", format!("unexpected error: {body}")));
                }
                w.state.phase = 4;
            }
            4 => {
                request_status(&reply, 200, "mine-admin")?;
                let items = body["items"]
                    .as_array()
                    .ok_or_else(|| fail("mine-admin", format!("no items array: {body}")))?;
                let item = items
                    .iter()
                    .find(|i| i["path"] == "/Vault")
                    .ok_or_else(|| fail("mine-admin", format!("Vault missing: {body}")))?;
                if item["name"] != "Vault"
                    || item["drive_id"] != "photos"
                    || item["drive_backups"] != 1
                    || item["offsite_backup"] != false
                {
                    return Err(fail("mine-admin", format!("unexpected item: {item}")));
                }
                w.state.phase = 5;
            }
            5 => {
                request_status(&reply, 200, "mine-member")?;
                let items = body["items"]
                    .as_array()
                    .ok_or_else(|| fail("mine-member", format!("no items array: {body}")))?;
                if !items.is_empty() {
                    return Err(fail(
                        "mine-member",
                        format!("member saw private items: {body}"),
                    ));
                }
                w.state.phase = 6;
            }
            6 => {
                request_status(&reply, 200, "summary-admin")?;
                let owners = body["owners"]
                    .as_array()
                    .ok_or_else(|| fail("summary-admin", format!("no owners array: {body}")))?;
                let owner = owners
                    .iter()
                    .find(|o| o["owner_id"] == ADMIN_ID)
                    .ok_or_else(|| fail("summary-admin", format!("owner missing: {body}")))?;
                if owner["name"] != "Admin" || owner["deleted"] != false || owner["backups"] != 1 {
                    return Err(fail("summary-admin", format!("unexpected owner: {owner}")));
                }
                let text = body.to_string();
                if text.contains("Vault")
                    || text.contains("\"path\"")
                    || text.contains("source_path")
                {
                    return Err(fail(
                        "summary-admin",
                        format!("summary leaked path: {text}"),
                    ));
                }
                w.state.phase = 7;
            }
            7 => {
                request_status(&reply, 200, "summary-member")?;
                let owners = body["owners"]
                    .as_array()
                    .ok_or_else(|| fail("summary-member", format!("no owners array: {body}")))?;
                if !owners.is_empty() {
                    return Err(fail(
                        "summary-member",
                        format!("member saw another owner: {body}"),
                    ));
                }
                w.state.phase = 8;
            }
            8 => {
                request_status(&reply, 403, "member-remove-owner")?;
                if body["error"] != "Only an Admin can remove these backups." {
                    return Err(fail(
                        "member-remove-owner",
                        format!("unexpected error: {body}"),
                    ));
                }
                w.state.phase = 9;
            }
            9 => {
                request_status(&reply, 409, "admin-remove-live-owner")?;
                if !body["error"]
                    .as_str()
                    .unwrap_or("")
                    .contains("still has an account")
                {
                    return Err(fail(
                        "admin-remove-live-owner",
                        format!("unexpected error: {body}"),
                    ));
                }
                w.state.phase = 10;
            }
            10 => {
                request_status(&reply, 200, "old-copies")?;
                if body["ok"] != true {
                    return Err(fail("old-copies", format!("unexpected reply: {body}")));
                }
                w.state.phase = 11;
            }
            11 => {
                request_status(&reply, 200, "older-versions")?;
                if body["ok"] != true {
                    return Err(fail("older-versions", format!("unexpected reply: {body}")));
                }
                w.state.phase = 12;
            }
            _ => return Err(fail("reply", "unexpected phase")),
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, PrivateState>) -> Result<(), Failure> {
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
        let item = lunad::private::item_at(app.drive_root(), "Vault")
            .ok_or_else(|| fail("check", "private folder Vault disappeared"))?;
        if item.owner != ADMIN_ID {
            return Err(fail(
                "check",
                format!("private folder owner changed to {}", item.owner),
            ));
        }
        if w.state.phase >= 2 {
            let id = w
                .state
                .backup_id
                .as_deref()
                .ok_or_else(|| fail("check", "no private backup id recorded"))?;
            let conn = state.db.lock().unwrap_or_else(|p| p.into_inner());
            let rows: Vec<db::ProtectionRow> = db::list_protections(&conn)
                .map_err(|e| fail("check", format!("could not list protections: {e}")))?
                .into_iter()
                .filter(|r| r.private_owner == ADMIN_ID)
                .collect();
            if rows.len() != 1 || rows[0].id != id {
                return Err(fail(
                    "check",
                    format!("expected one private backup row {id}, found {}", rows.len()),
                ));
            }
            let row = &rows[0];
            if row.kind != db::PROTECTION_DRIVE
                || row.source_drive != "photos"
                || row.source_path != "Vault"
                || row.target_drive != BACKUP_DRIVE_ID
            {
                return Err(fail(
                    "check",
                    format!("unexpected private backup row: {row:?}"),
                ));
            }
        }
        Ok(())
    }
}

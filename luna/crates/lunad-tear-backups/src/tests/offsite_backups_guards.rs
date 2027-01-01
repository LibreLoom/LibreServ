//! Offsite backup guards without Luna Connect: phrase requirement, permissions,
//! list/run/check reporting "not set up", and delete refusing to drop local rows.

use lunad::backup::offsite::ops::NOT_SET_UP;
use lunad::db;
use lunad_tear_host::{LunaApp, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::common::{
    admin, assert_no_secrets, blake3_hex, fail, member, phrase_set_body, request_status,
    seeded_host_with_docs,
};

const README: &[u8] = b"hello backup";
const TODO: &[u8] = b"buy milk";

#[derive(Default, Serialize)]
pub struct OffsiteGuardState {
    phase: u8,
    backup_id: Option<String>,
}

pub struct OffsiteBackupsGuardsTest;

impl Test for OffsiteBackupsGuardsTest {
    type State = OffsiteGuardState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "offsite-backups-guards".to_owned(),
            description: Some(
                "offsite backups offline: phrase guard, create/list, run/check, member isolation, delete refusal"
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

    fn state(&self) -> OffsiteGuardState {
        OffsiteGuardState::default()
    }

    fn choices(&self, w: &World<'_, OffsiteGuardState>) -> Vec<Choice<Request>> {
        let id = w.state.backup_id.clone().unwrap_or_default();
        match w.state.phase {
            0 => vec![Choice::exact(
                Request::post(
                    "/api/v1/offsite/backups",
                    json!({ "source_drive_id": "photos", "source_path": "docs" }),
                )
                .as_client(admin()),
            )],
            1 => vec![Choice::exact(
                Request::post(
                    "/api/v1/offsite/backups",
                    json!({ "source_drive_id": "photos", "source_path": "" }),
                )
                .as_client(member()),
            )],
            2 => vec![Choice::exact(
                Request::put("/api/v1/offsite/phrase", phrase_set_body(Some(24)))
                    .as_client(admin()),
            )],
            3 => vec![Choice::exact(
                Request::post(
                    "/api/v1/offsite/backups",
                    json!({ "source_drive_id": "photos", "source_path": "docs" }),
                )
                .as_client(admin()),
            )],
            4 => vec![Choice::exact(
                Request::get("/api/v1/offsite/backups").as_client(admin()),
            )],
            5 => vec![Choice::exact(
                Request::post(format!("/api/v1/offsite/backups/{id}/run"), json!({}))
                    .as_client(admin()),
            )],
            6 => vec![Choice::exact(
                Request::post(format!("/api/v1/offsite/backups/{id}/check"), json!({}))
                    .as_client(admin()),
            )],
            7 => vec![Choice::exact(
                Request::get("/api/v1/offsite/backups").as_client(member()),
            )],
            8 => vec![Choice::exact(
                Request::post(format!("/api/v1/offsite/backups/{id}/run"), json!({}))
                    .as_client(member()),
            )],
            9 => vec![Choice::exact(
                Request::delete(format!("/api/v1/offsite/backups/{id}")).as_client(member()),
            )],
            10 => vec![Choice::exact(
                Request::delete(format!("/api/v1/offsite/backups/{id}")).as_client(admin()),
            )],
            11 => vec![Choice::exact(
                Request::delete("/api/v1/offsite/backups/does-not-exist").as_client(admin()),
            )],
            _ => Vec::new(),
        }
    }

    fn act(&self, w: &mut World<'_, OffsiteGuardState>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, OffsiteGuardState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        assert_no_secrets(&reply)?;
        let body = &reply["body"];
        match w.state.phase {
            0 => {
                request_status(&reply, 409, "needs-phrase")?;
                if body["code"] != "needs_phrase"
                    || !body["error"]
                        .as_str()
                        .unwrap_or("")
                        .contains("recovery phrase")
                {
                    return Err(fail("needs-phrase", format!("unexpected reply: {body}")));
                }
                w.state.phase = 1;
            }
            1 => {
                request_status(&reply, 403, "member-whole-drive")?;
                if body["error"] != "Only an Admin can back up a whole drive." {
                    return Err(fail(
                        "member-whole-drive",
                        format!("unexpected error: {body}"),
                    ));
                }
                w.state.phase = 2;
            }
            2 => {
                request_status(&reply, 200, "set-phrase")?;
                if body["set"] != true {
                    return Err(fail("set-phrase", format!("unexpected reply: {body}")));
                }
                w.state.phase = 3;
            }
            3 => {
                request_status(&reply, 200, "create-offsite")?;
                let id = body["id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| fail("create-offsite", format!("no backup id: {body}")))?
                    .to_string();
                if body["kind"] != db::PROTECTION_OFFSITE
                    || body["source_path"] != "docs"
                    || body["private"] != false
                    || body["status"] != db::PROTECTION_ACTIVE
                    || body["can_delete"] != true
                {
                    return Err(fail("create-offsite", format!("unexpected reply: {body}")));
                }
                w.state.backup_id = Some(id);
                w.state.phase = 4;
            }
            4 => {
                request_status(&reply, 200, "list-offsite")?;
                let rows = body
                    .as_array()
                    .ok_or_else(|| fail("list-offsite", format!("not an array: {body}")))?;
                let id = w.state.backup_id.as_deref().unwrap_or_default();
                let row = rows
                    .iter()
                    .find(|r| r["id"] == id)
                    .ok_or_else(|| fail("list-offsite", format!("backup {id} missing: {body}")))?;
                if row["kind"] != db::PROTECTION_OFFSITE
                    || row["source_path"] != "docs"
                    || row["status"] != db::PROTECTION_ACTIVE
                    || row["can_delete"] != true
                {
                    return Err(fail("list-offsite", format!("unexpected row: {row}")));
                }
                w.state.phase = 5;
            }
            5 => {
                request_status(&reply, 200, "run-offsite")?;
                if body["done"] != false || body["problem"] != NOT_SET_UP {
                    return Err(fail("run-offsite", format!("unexpected reply: {body}")));
                }
                w.state.phase = 6;
            }
            6 => {
                request_status(&reply, 200, "check-offsite")?;
                if body["done"] != false || body["problem"] != NOT_SET_UP {
                    return Err(fail("check-offsite", format!("unexpected reply: {body}")));
                }
                w.state.phase = 7;
            }
            7 => {
                request_status(&reply, 200, "member-list")?;
                let rows = body
                    .as_array()
                    .ok_or_else(|| fail("member-list", format!("not an array: {body}")))?;
                if !rows.is_empty() {
                    return Err(fail(
                        "member-list",
                        format!("member saw an admin-only offsite backup: {body}"),
                    ));
                }
                w.state.phase = 8;
            }
            8 => {
                request_status(&reply, 404, "member-run")?;
                w.state.phase = 9;
            }
            9 => {
                request_status(&reply, 403, "member-delete")?;
                w.state.phase = 10;
            }
            10 => {
                request_status(&reply, 409, "admin-delete-offline")?;
                if !body["error"]
                    .as_str()
                    .unwrap_or("")
                    .contains("Luna Connect")
                {
                    return Err(fail(
                        "admin-delete-offline",
                        format!("unexpected error: {body}"),
                    ));
                }
                w.state.phase = 11;
            }
            11 => {
                request_status(&reply, 404, "delete-missing")?;
                w.state.phase = 12;
            }
            _ => return Err(fail("reply", "unexpected phase")),
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, OffsiteGuardState>) -> Result<(), Failure> {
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
        let app = w.app::<LunaApp>("luna");
        let state = app.state();
        let conn = state.db.lock().unwrap_or_else(|p| p.into_inner());
        let rows: Vec<db::ProtectionRow> = db::list_protections(&conn)
            .map_err(|e| fail("check", format!("could not list protections: {e}")))?
            .into_iter()
            .filter(|r| r.kind == db::PROTECTION_OFFSITE)
            .collect();
        let admin_keys = db::get_user_keys(&conn, lunad_tear_host::ADMIN_ID)
            .map_err(|e| fail("check", format!("could not read admin keys: {e}")))?;
        let member_keys = db::get_user_keys(&conn, lunad_tear_host::MEMBER_ID)
            .map_err(|e| fail("check", format!("could not read member keys: {e}")))?;

        if w.state.phase < 3 {
            if !rows.is_empty() {
                return Err(fail("check", "an offsite row was written without a phrase"));
            }
            if admin_keys.is_some() {
                return Err(fail("check", "phrase keys exist before a valid set"));
            }
        } else {
            if admin_keys.is_none() {
                return Err(fail("check", "admin phrase keys are missing after set"));
            }
            if member_keys.is_some() {
                return Err(fail("check", "member has phrase keys it never set"));
            }
            if lunad::backup::offsite::identity::load(&conn)
                .map_err(|e| fail("check", format!("could not load identity: {e}")))?
                .is_none()
            {
                return Err(fail("check", "offsite identity was not minted"));
            }
        }
        if w.state.phase >= 4 {
            let id = w
                .state
                .backup_id
                .as_deref()
                .ok_or_else(|| fail("check", "no offsite backup id recorded"))?;
            if rows.len() != 1 || rows[0].id != id {
                return Err(fail(
                    "check",
                    format!("expected one offsite row {id}, found {}", rows.len()),
                ));
            }
            let row = &rows[0];
            if row.kind != db::PROTECTION_OFFSITE
                || row.source_drive != "photos"
                || row.source_path != "docs"
                || row.state != db::PROTECTION_ACTIVE
            {
                return Err(fail("check", format!("unexpected offsite row: {row:?}")));
            }
        }
        Ok(())
    }
}

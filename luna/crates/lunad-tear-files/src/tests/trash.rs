//! Trash, restore and purge invariants: deleting keeps provenance, restore
//! refuses to overwrite, restores the bytes, and purge removes the entry while
//! refusing paths that are not in the trash.

use lunad_tear_host::{LunaApp, LunaHost, Request};
use serde::Serialize;
use serde_json::Value;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::common::*;

pub struct TrashRestorePurgeTest;

#[derive(Default, Serialize)]
pub struct Model {
    step: usize,
    trash1: String,
    trash2: String,
}

fn trash_path(reply: &Value, name: &str) -> Result<String, Failure> {
    let path = json_body(reply)["trash_path"]
        .as_str()
        .ok_or_else(|| Failure::assert(name, format!("no trash_path in {reply}")))?;
    if !path.starts_with(".luna-trash/") {
        return Err(Failure::assert(
            name,
            format!("trash_path must use the API alias, got {path:?}"),
        ));
    }
    Ok(path.to_owned())
}

impl Test for TrashRestorePurgeTest {
    type State = Model;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "trash-restore-purge".to_owned(),
            description: Some(
                "trash provenance, restore conflict and success, purge and non-trash purge refusal"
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
        Hosts::new().host(
            "luna",
            LunaHost::seeded_with_files(vec![
                ("docs/report.txt".to_owned(), b"report".to_vec()),
                ("docs/sub/deep.txt".to_owned(), b"deep".to_vec()),
            ]),
        )
    }

    fn state(&self) -> Model {
        Model::default()
    }

    fn choices(&self, w: &World<'_, Model>) -> Vec<Choice<Request>> {
        let action = match w.state.step {
            0 => delete("docs/report.txt", "admin"),
            1 => list("docs", "admin"),
            2 => stat(&w.state.trash1, "admin"),
            3 => list(".luna-trash", "admin"),
            4 => create("docs/report.txt", "admin"),
            5 => restore(&w.state.trash1, "docs/report.txt", "admin"),
            6 => restore(&w.state.trash1, "docs/sub/report.txt", "admin"),
            7 => list(".luna-trash", "admin"),
            8 => delete("docs/sub/report.txt", "admin"),
            9 => list(".luna-trash", "admin"),
            10 => purge(&w.state.trash2, "admin"),
            11 => purge("docs/sub/deep.txt", "admin"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(action)]
    }

    fn act(&self, w: &mut World<'_, Model>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        w.state.step += 1;
        Ok(())
    }

    fn reply(&self, w: &mut World<'_, Model>, _sent: &Sent, reply: Value) -> Result<(), Failure> {
        let app = w.app::<LunaApp>("luna");
        let body = json_body(&reply);
        match w.state.step {
            1 => {
                expect_status("delete-status", &reply, 200)?;
                expect_eq("delete-ok", &body["ok"], true)?;
                let trash = trash_path(&reply, "delete-trash-path")?;
                expect_disk_file("delete-file-gone", app, "docs/report.txt", None)?;
                expect_disk_file(
                    "delete-sibling-kept",
                    app,
                    "docs/sub/deep.txt",
                    Some(b"deep"),
                )?;
                w.state.trash1 = trash;
            }
            2 => {
                expect_status("list-after-delete-status", &reply, 200)?;
                let entries = body.as_array().ok_or_else(|| {
                    Failure::assert("list-after-delete-body", format!("not an array: {body}"))
                })?;
                expect_eq("list-after-delete-len", entries.len(), 1)?;
                expect_eq("list-after-delete-name", &entries[0]["name"], "sub")?;
                expect_eq("list-after-delete-kind", &entries[0]["kind"], "dir")?;
            }
            3 => {
                expect_status("stat-trash-status", &reply, 200)?;
                expect_eq("stat-trash-name", &body["name"], "report.txt")?;
                expect_eq("stat-trash-kind", &body["kind"], "file")?;
                expect_eq("stat-trash-size", &body["size"], 6)?;
                expect_eq(
                    "stat-trash-origin",
                    &body["trashed_from"],
                    "docs/report.txt",
                )?;
                expect_eq(
                    "stat-trash-original-name",
                    &body["original_name"],
                    "report.txt",
                )?;
                expect_eq("stat-trash-writable", &body["writable"], true)?;
            }
            4 => {
                expect_status("list-trash-status", &reply, 200)?;
                let entries = body.as_array().ok_or_else(|| {
                    Failure::assert("list-trash-body", format!("not an array: {body}"))
                })?;
                expect_eq("list-trash-len", entries.len(), 1)?;
                expect_eq(
                    "list-trash-original-path",
                    &entries[0]["original_path"],
                    "docs/report.txt",
                )?;
                expect_eq(
                    "list-trash-original-name",
                    &entries[0]["original_name"],
                    "report.txt",
                )?;
                expect_eq("list-trash-kind", &entries[0]["kind"], "file")?;
                let entry_name = entries[0]["name"]
                    .as_str()
                    .ok_or_else(|| Failure::assert("list-trash-name", "entry has no name"))?;
                expect_eq(
                    "list-trash-alias-path",
                    format!(".luna-trash/{entry_name}"),
                    &w.state.trash1,
                )?;
            }
            5 => {
                expect_status("create-blocker-status", &reply, 200)?;
                expect_disk_file("create-blocker-empty", app, "docs/report.txt", Some(b""))?;
            }
            6 => {
                expect_status("restore-conflict-status", &reply, 409)?;
                expect_disk_file(
                    "restore-conflict-preserves-blocker",
                    app,
                    "docs/report.txt",
                    Some(b""),
                )?;
                expect_disk_file("restore-conflict-no-dest", app, "docs/sub/report.txt", None)?;
            }
            7 => {
                expect_status("restore-success-status", &reply, 200)?;
                expect_eq("restore-success-ok", &body["ok"], true)?;
                expect_disk_file(
                    "restore-success-bytes",
                    app,
                    "docs/sub/report.txt",
                    Some(b"report"),
                )?;
                expect_disk_file(
                    "restore-success-blocker-kept",
                    app,
                    "docs/report.txt",
                    Some(b""),
                )?;
            }
            8 => {
                expect_status("list-trash-after-restore-status", &reply, 200)?;
                let entries = body.as_array().ok_or_else(|| {
                    Failure::assert(
                        "list-trash-after-restore-body",
                        format!("not an array: {body}"),
                    )
                })?;
                expect_eq("list-trash-after-restore-empty", entries.len(), 0)?;
            }
            9 => {
                expect_status("delete-restored-status", &reply, 200)?;
                let trash = trash_path(&reply, "delete-restored-trash-path")?;
                expect_disk_file("delete-restored-gone", app, "docs/sub/report.txt", None)?;
                w.state.trash2 = trash;
            }
            10 => {
                expect_status("list-trash-second-status", &reply, 200)?;
                let entries = body.as_array().ok_or_else(|| {
                    Failure::assert("list-trash-second-body", format!("not an array: {body}"))
                })?;
                expect_eq("list-trash-second-len", entries.len(), 1)?;
                expect_eq(
                    "list-trash-second-origin",
                    &entries[0]["original_path"],
                    "docs/sub/report.txt",
                )?;
                expect_eq(
                    "list-trash-second-name",
                    &entries[0]["original_name"],
                    "report.txt",
                )?;
            }
            11 => {
                expect_status("purge-status", &reply, 200)?;
                expect_eq("purge-ok", &body["ok"], true)?;
                expect_disk_file("purge-file-gone", app, "docs/sub/report.txt", None)?;
            }
            12 => {
                expect_status("purge-non-trash-status", &reply, 400)?;
                expect_disk_file(
                    "purge-non-trash-kept",
                    app,
                    "docs/sub/deep.txt",
                    Some(b"deep"),
                )?;
            }
            other => {
                return Err(Failure::assert(
                    "unexpected-step",
                    format!("reply hook saw unexpected step {other}"),
                ));
            }
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, Model>) -> Result<(), Failure> {
        let app = w.app::<LunaApp>("luna");
        let step = w.state.step;
        expect_disk_file("check-deep-always", app, "docs/sub/deep.txt", Some(b"deep"))?;
        if step >= 5 {
            expect_disk_file("check-blocker", app, "docs/report.txt", Some(b""))?;
        } else if step >= 1 {
            expect_disk_file("check-report-trashed", app, "docs/report.txt", None)?;
        }
        if (7..9).contains(&step) {
            expect_disk_file(
                "check-restored-sub",
                app,
                "docs/sub/report.txt",
                Some(b"report"),
            )?;
        } else if step >= 9 {
            expect_disk_file("check-sub-gone", app, "docs/sub/report.txt", None)?;
        }
        if step >= 11 && !w.state.trash2.is_empty() {
            let entry = w
                .state
                .trash2
                .strip_prefix(".luna-trash/")
                .unwrap_or(&w.state.trash2);
            let suffix = format!("/{entry}");
            let files = app.snapshot()["files"]
                .as_object()
                .cloned()
                .unwrap_or_default();
            if files.keys().any(|k| k.ends_with(&suffix)) {
                return Err(Failure::assert(
                    "check-purged-entry-gone",
                    format!("purged trash entry {entry} is still in the drive snapshot"),
                ));
            }
        }
        Ok(())
    }
}

//! Folder and file lifecycle over the real HTTP router: listing, stat, content,
//! rename, creation conflicts, path validation and member denial.

use lunad_tear_host::{LunaApp, LunaHost, Request};
use serde::Serialize;
use serde_json::Value;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::common::*;

pub struct FolderFileLifecycleTest;

#[derive(Default, Serialize)]
pub struct Model {
    step: usize,
}

impl Test for FolderFileLifecycleTest {
    type State = Model;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "folder-file-lifecycle".to_owned(),
            description: Some(
                "folder/file list, stat, content, rename, create conflicts, path validation and member denial"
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
            LunaHost::seeded_with_files(vec![("Projects/note.txt".to_owned(), b"hello".to_vec())]),
        )
    }

    fn state(&self) -> Model {
        Model::default()
    }

    fn choices(&self, w: &World<'_, Model>) -> Vec<Choice<Request>> {
        let action = match w.state.step {
            0 => list("Projects", "admin"),
            1 => stat("Projects/note.txt", "admin"),
            2 => content("Projects/note.txt", "admin"),
            3 => rename("Projects/note.txt", "notes.txt", "admin"),
            4 => create("Projects/notes.txt", "admin"),
            5 => mkdir("Projects", "admin"),
            6 => create("Projects/empty.txt", "admin"),
            7 => mkdir("Projects/Sub", "admin"),
            8 => mkdir("../escape", "admin"),
            9 => list("", "member"),
            10 => delete("Projects/notes.txt", "member"),
            11 => rename("Projects/notes.txt", "bad/name", "admin"),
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
                expect_status("list-projects-status", &reply, 200)?;
                let entries = body.as_array().ok_or_else(|| {
                    Failure::assert("list-projects-body", format!("not an array: {body}"))
                })?;
                expect_eq("list-projects-len", entries.len(), 1)?;
                expect_eq("list-projects-name", &entries[0]["name"], "note.txt")?;
                expect_eq("list-projects-kind", &entries[0]["kind"], "file")?;
                expect_eq("list-projects-size", &entries[0]["size"], 5)?;
            }
            2 => {
                expect_status("stat-file-status", &reply, 200)?;
                expect_eq("stat-file-name", &body["name"], "note.txt")?;
                expect_eq("stat-file-kind", &body["kind"], "file")?;
                expect_eq("stat-file-size", &body["size"], 5)?;
                expect_eq("stat-file-writable", &body["writable"], true)?;
                let caps = body["caps"].as_str().unwrap_or("");
                if !caps.contains("full") {
                    return Err(Failure::assert(
                        "stat-file-caps",
                        format!("admin caps should include full, got {caps:?}"),
                    ));
                }
            }
            3 => {
                expect_status("content-file-status", &reply, 200)?;
                expect_eq("content-file-body", body, "hello")?;
            }
            4 => {
                expect_status("rename-file-status", &reply, 200)?;
                expect_eq("rename-file-ok", &body["ok"], true)?;
                expect_disk_file("rename-old-gone", app, "Projects/note.txt", None)?;
                expect_disk_file(
                    "rename-new-bytes",
                    app,
                    "Projects/notes.txt",
                    Some(b"hello"),
                )?;
            }
            5 => {
                expect_status("create-duplicate-status", &reply, 409)?;
                expect_disk_file(
                    "create-duplicate-unchanged",
                    app,
                    "Projects/notes.txt",
                    Some(b"hello"),
                )?;
            }
            6 => {
                expect_status("mkdir-duplicate-status", &reply, 409)?;
            }
            7 => {
                expect_status("create-empty-status", &reply, 200)?;
                expect_eq("create-empty-path", &body["path"], "Projects/empty.txt")?;
                expect_disk_file("create-empty-bytes", app, "Projects/empty.txt", Some(b""))?;
            }
            8 => {
                expect_status("mkdir-sub-status", &reply, 200)?;
                expect_eq("mkdir-sub-path", &body["path"], "Projects/Sub")?;
                expect_disk_dir("mkdir-sub-dir", app, "Projects/Sub", true)?;
            }
            9 => {
                expect_status("mkdir-escape-status", &reply, 400)?;
                let escaped = app.drive_root().parent().unwrap().join("escape");
                if escaped.exists() {
                    return Err(Failure::assert(
                        "mkdir-escape-not-created",
                        "a folder was created outside the drive root",
                    ));
                }
            }
            10 => {
                expect_status("member-list-status", &reply, 403)?;
            }
            11 => {
                expect_status("member-delete-status", &reply, 403)?;
                expect_disk_file(
                    "member-delete-preserved",
                    app,
                    "Projects/notes.txt",
                    Some(b"hello"),
                )?;
            }
            12 => {
                expect_status("rename-bad-name-status", &reply, 400)?;
                expect_disk_file(
                    "rename-bad-name-preserved",
                    app,
                    "Projects/notes.txt",
                    Some(b"hello"),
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
        if step < 4 {
            expect_disk_file(
                "check-initial-note",
                app,
                "Projects/note.txt",
                Some(b"hello"),
            )?;
        } else {
            expect_disk_file("check-old-note-gone", app, "Projects/note.txt", None)?;
            expect_disk_file(
                "check-renamed-note",
                app,
                "Projects/notes.txt",
                Some(b"hello"),
            )?;
        }
        if step >= 7 {
            expect_disk_file("check-empty-file", app, "Projects/empty.txt", Some(b""))?;
        }
        if step >= 8 {
            expect_disk_dir("check-sub-dir", app, "Projects/Sub", true)?;
        }
        Ok(())
    }
}

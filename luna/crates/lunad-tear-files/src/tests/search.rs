//! Search, recents and Photos/Search exclusions over the real HTTP API,
//! including member visibility and folder marker files on disk.

use lunad_tear_host::{LunaApp, LunaHost, Request};
use serde::Serialize;
use serde_json::Value;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

use super::common::*;

pub struct SearchRecentsExcludedTest;

#[derive(Default, Serialize)]
pub struct Model {
    step: usize,
}

fn search(q: &str, extra: &str, client: &str) -> Request {
    Request::get(format!("/api/v1/search?q={}{extra}", enc(q))).as_client(client)
}

fn exclusion(path: &str, excluded: bool, scope: Option<&str>, client: &str) -> Request {
    let mut body = serde_json::json!({ "path": path, "excluded": excluded });
    if let Some(scope) = scope {
        body["scope"] = serde_json::json!(scope);
    }
    Request::put("/api/v1/drives/photos/files/photos-excluded", body).as_client(client)
}

impl Test for SearchRecentsExcludedTest {
    type State = Model;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "search-recents-excluded".to_owned(),
            description: Some(
                "search hits/filters, recents add/list/delete, and Photos vs Search exclusion markers"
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
                (
                    "AlphaFolder/alpha-report.txt".to_owned(),
                    b"hello world".to_vec(),
                ),
                ("AlphaFolder/notes.txt".to_owned(), b"notes".to_vec()),
                ("Other/alpha-pic.jpg".to_owned(), b"jpeg".to_vec()),
            ]),
        )
    }

    fn state(&self) -> Model {
        Model::default()
    }

    fn choices(&self, w: &World<'_, Model>) -> Vec<Choice<Request>> {
        let recent_path = "AlphaFolder/alpha-report.txt";
        let action = match w.state.step {
            0 => Request::post("/api/v1/drives/photos/rescan", serde_json::json!({}))
                .as_client("admin"),
            1 => search("alpha", "&quick=1", "admin"),
            2 => search("alpha", "&kind=dir&quick=1", "admin"),
            3 => search("a", "&quick=1", "admin"),
            4 => search("alpha", "&quick=1", "member"),
            5 => Request::post(
                "/api/v1/me/recents",
                serde_json::json!({
                    "driveId": "photos",
                    "path": recent_path,
                    "kind": "file",
                }),
            )
            .as_client("admin"),
            6 => Request::get("/api/v1/me/recents").as_client("admin"),
            7 => Request::delete(format!(
                "/api/v1/me/recents?driveId=photos&path={}",
                enc(recent_path)
            ))
            .as_client("admin"),
            8 => Request::get("/api/v1/me/recents").as_client("admin"),
            9 => exclusion("AlphaFolder", true, Some("search"), "admin"),
            10 => exclusion("AlphaFolder", true, None, "admin"),
            11 => exclusion("AlphaFolder", false, Some("search"), "admin"),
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
                expect_status("rescan-status", &reply, 200)?;
                expect_eq("rescan-ok", &body["ok"], true)?;
            }
            2 => {
                expect_status("search-all-status", &reply, 200)?;
                expect_eq("search-all-scanning", &body["scan"]["scanning"], false)?;
                let hits = body["hits"].as_array().ok_or_else(|| {
                    Failure::assert("search-all-body", format!("hits not an array: {body}"))
                })?;
                let paths: Vec<&str> = hits.iter().filter_map(|h| h["path"].as_str()).collect();
                for expected in [
                    "AlphaFolder",
                    "AlphaFolder/alpha-report.txt",
                    "Other/alpha-pic.jpg",
                ] {
                    if !paths.contains(&expected) {
                        return Err(Failure::assert(
                            "search-all-hit",
                            format!("expected hit {expected:?}, got {paths:?}"),
                        ));
                    }
                }
                if paths.iter().any(|p| p.ends_with("notes.txt")) {
                    return Err(Failure::assert(
                        "search-all-no-irrelevant",
                        format!("unexpected notes.txt hit: {paths:?}"),
                    ));
                }
                if hits.iter().any(|h| h["drive_id"] != "photos") {
                    return Err(Failure::assert(
                        "search-all-drive",
                        format!("hits must be on the photos drive: {hits:?}"),
                    ));
                }
            }
            3 => {
                expect_status("search-dir-status", &reply, 200)?;
                let hits = body["hits"].as_array().ok_or_else(|| {
                    Failure::assert("search-dir-body", format!("hits not an array: {body}"))
                })?;
                if hits.is_empty() {
                    return Err(Failure::assert(
                        "search-dir-nonempty",
                        "no folder hits returned",
                    ));
                }
                let paths: Vec<&str> = hits.iter().filter_map(|h| h["path"].as_str()).collect();
                if !paths.contains(&"AlphaFolder") {
                    return Err(Failure::assert(
                        "search-dir-hit",
                        format!("expected AlphaFolder folder hit, got {paths:?}"),
                    ));
                }
                for hit in hits {
                    expect_eq("search-dir-kind", &hit["kind"], "dir")?;
                }
            }
            4 => {
                expect_status("search-short-status", &reply, 400)?;
            }
            5 => {
                expect_status("member-search-status", &reply, 200)?;
                let hits = body["hits"].as_array().ok_or_else(|| {
                    Failure::assert("member-search-body", format!("hits not an array: {body}"))
                })?;
                expect_eq("member-search-hidden", hits.len(), 0)?;
            }
            6 => {
                expect_status("record-recent-status", &reply, 200)?;
                expect_eq("record-recent-ok", &body["ok"], true)?;
            }
            7 => {
                expect_status("list-recents-status", &reply, 200)?;
                let items = body.as_array().ok_or_else(|| {
                    Failure::assert("list-recents-body", format!("not an array: {body}"))
                })?;
                expect_eq("list-recents-len", items.len(), 1)?;
                expect_eq("list-recents-drive", &items[0]["driveId"], "photos")?;
                expect_eq(
                    "list-recents-path",
                    &items[0]["path"],
                    "AlphaFolder/alpha-report.txt",
                )?;
                expect_eq("list-recents-kind", &items[0]["kind"], "file")?;
            }
            8 => {
                expect_status("delete-recent-status", &reply, 200)?;
                expect_eq("delete-recent-ok", &body["ok"], true)?;
            }
            9 => {
                expect_status("list-recents-empty-status", &reply, 200)?;
                let items = body.as_array().ok_or_else(|| {
                    Failure::assert("list-recents-empty-body", format!("not an array: {body}"))
                })?;
                expect_eq("list-recents-empty", items.len(), 0)?;
            }
            10 => {
                expect_status("exclude-search-status", &reply, 200)?;
                expect_eq("exclude-search-ok", &body["ok"], true)?;
                expect_eq("exclude-search-excluded", &body["excluded"], true)?;
                expect_eq("exclude-search-photos", &body["photos_excluded"], false)?;
                expect_eq("exclude-search-all", &body["all_excluded"], true)?;
                expect_disk_file(
                    "exclude-search-marker",
                    app,
                    "AlphaFolder/.noindex",
                    Some(b""),
                )?;
                expect_disk_file(
                    "exclude-search-no-photos-marker",
                    app,
                    "AlphaFolder/.nomedia",
                    None,
                )?;
            }
            11 => {
                expect_status("exclude-photos-status", &reply, 200)?;
                expect_eq("exclude-photos-excluded", &body["excluded"], true)?;
                expect_eq("exclude-photos-photos", &body["photos_excluded"], true)?;
                expect_eq("exclude-photos-all", &body["all_excluded"], true)?;
                if !disk_marker(app, "AlphaFolder", ".nomedia")? {
                    return Err(Failure::assert("exclude-photos-marker", "missing .nomedia"));
                }
                if !disk_marker(app, "AlphaFolder", ".noindex")? {
                    return Err(Failure::assert(
                        "exclude-photos-noindex",
                        "missing .noindex",
                    ));
                }
            }
            12 => {
                expect_status("unexclude-search-status", &reply, 200)?;
                expect_eq("unexclude-search-excluded", &body["excluded"], false)?;
                expect_eq("unexclude-search-photos", &body["photos_excluded"], true)?;
                expect_eq("unexclude-search-all", &body["all_excluded"], false)?;
                expect_disk_file(
                    "unexclude-search-noindex-gone",
                    app,
                    "AlphaFolder/.noindex",
                    None,
                )?;
                expect_disk_file(
                    "unexclude-search-photos-marker-kept",
                    app,
                    "AlphaFolder/.nomedia",
                    Some(b""),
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
        expect_disk_file(
            "check-seeded-report",
            app,
            "AlphaFolder/alpha-report.txt",
            Some(b"hello world"),
        )?;
        let noindex = disk_marker(app, "AlphaFolder", ".noindex")?;
        let nomedia = disk_marker(app, "AlphaFolder", ".nomedia")?;
        let (want_noindex, want_nomedia) = match step {
            0..=9 => (false, false),
            10 => (true, false),
            11 => (true, true),
            _ => (false, true),
        };
        if noindex != want_noindex || nomedia != want_nomedia {
            return Err(Failure::assert(
                "check-markers",
                format!(
                    "at step {step}, markers .noindex={noindex} .nomedia={nomedia}, wanted {want_noindex}/{want_nomedia}"
                ),
            ));
        }
        Ok(())
    }
}

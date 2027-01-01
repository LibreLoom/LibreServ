//! People API guards and invariants: listing shape, settings toggles, naming,
//! merging, splitting, hiding, face lookups, and admin-only destructive calls.

use super::common::*;
use lunad_tear_host::{LunaHost, Request};
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

pub struct PeopleGuardsTest;

impl Test for PeopleGuardsTest {
    type State = ();
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "photos-people-guards".to_owned(),
            description: Some(
                "people listing, settings, and naming/merge/split/hide/delete API guards"
                    .to_owned(),
            ),
            max_steps: Some(38),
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
            LunaHost::seeded_with_files(vec![("pics/a.png".into(), png_bytes())]),
        )
    }

    fn state(&self) {}

    fn choices(&self, w: &World<'_, ()>) -> Vec<Choice<Request>> {
        let name = |id: &str, value: Value| -> Request {
            admin_put(
                format!("/api/v1/photos/people/{id}/name"),
                json!({ "name": value }),
            )
        };
        let req = match w.step.saturating_sub(1) {
            0 => rescan_admin(),
            1 => admin_get("/api/v1/photos/people"),
            2 => member_get("/api/v1/photos/people"),
            3 => admin_get("/api/v1/photos/people?all=1&hidden=1"),
            4 => member_get("/api/v1/photos/people/settings"),
            5 => admin_get("/api/v1/photos/people/settings"),
            6 => member_put(
                "/api/v1/photos/people/settings",
                json!({ "enabled": false }),
            ),
            7 => admin_put(
                "/api/v1/photos/people/settings",
                json!({ "enabled": false }),
            ),
            8 => admin_get("/api/v1/photos/people"),
            9 => admin_put("/api/v1/photos/people/settings", json!({ "enabled": true })),
            10 => admin_get("/api/v1/photos/people"),
            11 => name("not-a-token", Value::from("Ada")),
            12 => name("p:missing", Value::from("   ")),
            13 => name("p:missing", Value::from("Ada")),
            14 => name("p:missing", Value::from("x".repeat(81))),
            15 => name("f:missing", Value::from("Ada")),
            16 => name("g:photos:missing", Value::from("Ada")),
            17 => admin_put(
                "/api/v1/photos/people/p:missing/hidden",
                json!({ "hidden": true }),
            ),
            18 => admin_put(
                "/api/v1/photos/people/not-a-token/hidden",
                json!({ "hidden": true }),
            ),
            19 => admin_get("/api/v1/photos/people/p:missing/faces"),
            20 => admin_get("/api/v1/photos/people/not-a-token/faces"),
            21 => admin_get("/api/v1/photos/people/p:missing/suggestions"),
            22 => admin_get("/api/v1/photos/people/not-a-token/suggestions"),
            23 => admin_post(
                "/api/v1/photos/people/merge",
                json!({ "source_id": "p:missing", "target_id": "p:other" }),
            ),
            24 => admin_post(
                "/api/v1/photos/people/merge",
                json!({ "source_id": "p:x", "target_id": "p:x" }),
            ),
            25 => admin_post(
                "/api/v1/photos/people/merge",
                json!({ "source_id": "bogus", "target_id": "p:other" }),
            ),
            26 => admin_post(
                "/api/v1/photos/people/p:missing/split",
                json!({ "faces": [] }),
            ),
            27 => admin_post(
                "/api/v1/photos/people/p:missing/split",
                json!({ "faces": ["f:abc"] }),
            ),
            28 => admin_post(
                "/api/v1/photos/people/f:abc/split",
                json!({ "faces": ["f:abc"] }),
            ),
            29 => admin_post(
                "/api/v1/photos/faces/f:missing/not-person",
                json!({ "person_id": "p:missing" }),
            ),
            30 => admin_get("/api/v1/photos/faces?drive_id=photos&path=pics/a.png"),
            31 => member_get("/api/v1/photos/faces?drive_id=photos&path=pics/a.png"),
            32 => member_delete("/api/v1/photos/people"),
            33 => admin_delete("/api/v1/photos/people"),
            34 => admin_get("/api/v1/photos/people"),
            35 => admin_get("/api/v1/photos/people/settings"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(req)]
    }

    fn act(&self, w: &mut World<'_, ()>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(&self, _w: &mut World<'_, ()>, sent: &Sent, reply: Value) -> Result<(), Failure> {
        let step = sent.step.saturating_sub(1);
        match step {
            0 => {
                expect_status(&reply, 200, "rescan")?;
            }
            1 | 3 | 10 => {
                expect_status(&reply, 200, "people-list")?;
                let b = body(&reply);
                expect_eq(&b["enabled"], &Value::Bool(true), "people-enabled", "")?;
                expect(b["memory_ok"].is_boolean(), "people-memory", format!("{b}"))?;
                expect(
                    b["scanning"].is_boolean(),
                    "people-scanning",
                    format!("{b}"),
                )?;
                expect(b["left"].is_number(), "people-left", format!("{b}"))?;
                expect_eq(
                    &b["people"].as_array().map_or(99, Vec::len),
                    &0,
                    "people-empty",
                    "no faces in synthetic images",
                )?;
                expect_eq(
                    &b["hidden_people"].as_array().map_or(99, Vec::len),
                    &0,
                    "people-hidden-empty",
                    "",
                )?;
            }
            2 => {
                expect_status(&reply, 200, "member-people-list")?;
                let b = body(&reply);
                expect_eq(
                    &b["enabled"],
                    &Value::Bool(true),
                    "member-people-enabled",
                    "",
                )?;
                expect_eq(
                    &b["left"],
                    &Value::from(0),
                    "member-people-left",
                    "member gets no counts",
                )?;
                expect_eq(
                    &b["people"].as_array().map_or(99, Vec::len),
                    &0,
                    "member-people-empty",
                    "",
                )?;
            }
            4 => {
                expect_status(&reply, 403, "member-settings-get")?;
            }
            5 => {
                expect_status(&reply, 200, "admin-settings-get")?;
                let b = body(&reply);
                expect_eq(&b["enabled"], &Value::Bool(true), "settings-enabled", "")?;
                expect(
                    b["memory_ok"].is_boolean(),
                    "settings-memory",
                    format!("{b}"),
                )?;
                expect(
                    b["has_data"].is_boolean(),
                    "settings-has-data",
                    format!("{b}"),
                )?;
                expect(
                    b["pending_drives"].is_array(),
                    "settings-pending",
                    format!("{b}"),
                )?;
                expect(
                    b["scan"]["left"].is_number(),
                    "settings-scan-left",
                    format!("{b}"),
                )?;
                expect(
                    b["scan"]["paused"].is_null() || b["scan"]["paused"].is_string(),
                    "settings-scan-paused",
                    format!("{b}"),
                )?;
            }
            6 => {
                expect_status(&reply, 403, "member-settings-put")?;
            }
            7 | 9 => {
                expect_status(&reply, 200, "settings-put")?;
                let b = body(&reply);
                expect_eq(&b["ok"], &Value::Bool(true), "settings-ok", "")?;
                let expected = step == 9;
                expect_eq(
                    &b["enabled"],
                    &Value::Bool(expected),
                    "settings-enabled-echo",
                    "",
                )?;
            }
            8 => {
                expect_status(&reply, 200, "people-disabled")?;
                let b = body(&reply);
                expect_eq(&b["enabled"], &Value::Bool(false), "disabled-flag", "")?;
                expect_eq(&b["scanning"], &Value::Bool(false), "disabled-scanning", "")?;
                expect_eq(&b["left"], &Value::from(0), "disabled-left", "")?;
                expect_eq(
                    &b["people"].as_array().map_or(99, Vec::len),
                    &0,
                    "disabled-empty",
                    "",
                )?;
            }
            11 | 12 | 14 | 18 | 25 | 26 | 28 => {
                expect_status(&reply, 400, "people-bad-request")?;
            }
            13 | 15 | 16 | 17 | 23 | 27 | 29 => {
                expect_status(&reply, 404, "people-not-found")?;
            }
            19 | 20 => {
                expect_status(&reply, 200, "person-faces-empty")?;
                let b = body(&reply);
                expect_eq(
                    &b["faces"].as_array().map_or(99, Vec::len),
                    &0,
                    "person-faces",
                    "",
                )?;
            }
            21 | 22 => {
                expect_status(&reply, 200, "suggestions")?;
                let b = body(&reply);
                expect_eq(
                    &b["suggestions"].as_array().map_or(99, Vec::len),
                    &0,
                    "suggestions-empty",
                    "",
                )?;
            }
            24 => {
                expect_ok(&reply, "merge-same-id")?;
            }
            30 => {
                expect_status(&reply, 200, "photo-faces-admin")?;
                let b = body(&reply);
                expect_eq(
                    &b["faces"].as_array().map_or(99, Vec::len),
                    &0,
                    "photo-faces-empty",
                    "",
                )?;
                expect_eq(
                    &b["can_edit"],
                    &Value::Bool(true),
                    "photo-faces-can-edit",
                    "",
                )?;
            }
            31 => {
                expect_status(&reply, 403, "photo-faces-member")?;
            }
            32 => {
                expect_status(&reply, 403, "member-delete-people")?;
            }
            33 => {
                expect_status(&reply, 200, "admin-delete-people")?;
                expect(
                    body(&reply)["pending_drives"].is_array(),
                    "delete-people-pending",
                    format!("{}", body(&reply)),
                )?;
            }
            34 => {
                expect_status(&reply, 200, "people-after-delete")?;
                let b = body(&reply);
                expect_eq(
                    &b["enabled"],
                    &Value::Bool(false),
                    "people-deleted-disabled",
                    "",
                )?;
                expect_eq(
                    &b["people"].as_array().map_or(99, Vec::len),
                    &0,
                    "people-deleted-empty",
                    "",
                )?;
            }
            35 => {
                expect_status(&reply, 200, "settings-after-delete")?;
                let b = body(&reply);
                expect_eq(
                    &b["enabled"],
                    &Value::Bool(false),
                    "settings-deleted-disabled",
                    "",
                )?;
            }
            other => {
                return Err(Failure::assert(
                    "unexpected-step",
                    format!("no check for step {other}"),
                ));
            }
        }
        Ok(())
    }
}

//! Concurrent album item add/remove and favorite toggles: requests run in a
//! Tear concurrent round, and the final album, items list, favorites filter
//! and timeline must agree.

use super::common::*;
use lunad_tear_host::{LunaHost, Method, Request};
use serde::Serialize;
use serde_json::Value;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

#[derive(Default, Serialize)]
pub struct RaceState {
    album_id: Option<String>,
    added_c: bool,
    removed_a: bool,
    favorites_had_c: bool,
}

pub struct ConsistencyRaceTest;

impl Test for ConsistencyRaceTest {
    type State = RaceState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "photos-consistency-race".to_owned(),
            description: Some(
                "concurrent album add/remove and favorite toggles keep items, counts and flags consistent"
                    .to_owned(),
            ),
            max_steps: Some(12),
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
        Hosts::new().host(
            "luna",
            LunaHost::seeded_with_files(vec![
                ("pics/a.png".into(), png_bytes()),
                ("pics/b.png".into(), png_bytes()),
                ("pics/c.png".into(), png_bytes()),
            ]),
        )
    }

    fn state(&self) -> RaceState {
        RaceState::default()
    }

    fn choices(&self, w: &World<'_, RaceState>) -> Vec<Choice<Request>> {
        let id = w.state.album_id.as_deref().unwrap_or("missing");
        let album = format!("/api/v1/photos/albums/photos/{id}");
        let items = format!("/api/v1/photos/albums/photos/{id}/items");
        let requests = match w.step.saturating_sub(1) {
            0 => vec![rescan_admin()],
            1 => vec![admin_post(
                "/api/v1/photos/albums",
                serde_json::json!({ "name": "Race" }),
            )],
            2 => vec![admin_post(
                items.clone(),
                serde_json::json!({
                    "items": [photo_ref("pics/a.png"), photo_ref("pics/b.png")]
                }),
            )],
            3 => vec![
                admin_post(
                    items.clone(),
                    serde_json::json!({ "items": [photo_ref("pics/c.png")] }),
                ),
                admin_delete_json(items.clone(), photo_ref("pics/a.png")),
            ],
            4 => vec![admin_get(items.clone())],
            5 => vec![admin_get(album.clone())],
            6 => vec![
                admin_put("/api/v1/photos/favorites", photo_ref("pics/c.png")),
                admin_delete_json("/api/v1/photos/favorites", photo_ref("pics/c.png")),
            ],
            7 => vec![admin_get("/api/v1/photos?favorites=true")],
            8 => vec![admin_get("/api/v1/photos?limit=100")],
            _ => Vec::new(),
        };
        requests.into_iter().map(Choice::exact).collect()
    }

    fn act(&self, w: &mut World<'_, RaceState>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, RaceState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let req = sent.decode::<Request>()?;
        match sent.step.saturating_sub(1) {
            0 => {
                expect_status(&reply, 200, "rescan")?;
            }
            1 => {
                expect_status(&reply, 200, "create-album")?;
                let b = body(&reply);
                let id = b["id"].as_str().expect("album id").to_string();
                expect(!id.is_empty(), "album-id", format!("{b}"))?;
                expect_eq(
                    &b["home_drive_id"],
                    &Value::from("photos"),
                    "album-home",
                    "",
                )?;
                expect_eq(&b["name"], &Value::from("Race"), "album-name", "")?;
                if w.state.album_id.is_none() {
                    w.state.album_id = Some(id);
                }
            }
            2 => {
                expect_status(&reply, 200, "seed-items")?;
                let b = body(&reply);
                expect_eq(&b["ok"], &Value::Bool(true), "seed-ok", "")?;
                expect_eq(&b["added"], &Value::from(2), "seed-added", "")?;
                expect_eq(
                    &b["skipped_forbidden"],
                    &Value::from(0),
                    "seed-forbidden",
                    "",
                )?;
                expect_eq(
                    &b["skipped_not_media"],
                    &Value::from(0),
                    "seed-not-media",
                    "",
                )?;
            }
            3 => match req.method {
                Method::Post => {
                    expect_status(&reply, 200, "add-c")?;
                    let b = body(&reply);
                    expect_eq(&b["ok"], &Value::Bool(true), "add-c-ok", "")?;
                    expect_eq(&b["added"], &Value::from(1), "add-c-added", "")?;
                    expect_eq(
                        &b["skipped_forbidden"],
                        &Value::from(0),
                        "add-c-forbidden",
                        "",
                    )?;
                    expect_eq(
                        &b["skipped_not_media"],
                        &Value::from(0),
                        "add-c-not-media",
                        "",
                    )?;
                    w.state.added_c = true;
                }
                Method::Delete => {
                    expect_ok(&reply, "remove-a")?;
                    w.state.removed_a = true;
                }
                other => {
                    return Err(Failure::assert(
                        "race-method",
                        format!("unexpected method in album race: {other:?}"),
                    ));
                }
            },
            4 => {
                expect_status(&reply, 200, "album-items")?;
                let mut expected = vec!["pics/b.png".to_string()];
                if !w.state.removed_a {
                    expected.push("pics/a.png".to_string());
                }
                if w.state.added_c {
                    expected.push("pics/c.png".to_string());
                }
                expected.sort();
                let items = body(&reply).as_array().expect("items array");
                let mut paths: Vec<String> = items
                    .iter()
                    .filter_map(|i| i["path"].as_str().map(str::to_string))
                    .collect();
                paths.sort();
                expect_eq(
                    &paths,
                    &expected,
                    "race-items-paths",
                    "items list inconsistent",
                )?;
            }
            5 => {
                expect_status(&reply, 200, "album-get")?;
                let b = body(&reply);
                let mut expected = vec!["pics/b.png".to_string()];
                if !w.state.removed_a {
                    expected.push("pics/a.png".to_string());
                }
                if w.state.added_c {
                    expected.push("pics/c.png".to_string());
                }
                let expected_count = expected.len();
                expect_eq(
                    &b["item_count"],
                    &Value::from(expected_count as u64),
                    "race-album-count",
                    "item_count must match items list",
                )?;
                let cover = b["cover_path"].as_str().unwrap_or("");
                expect(
                    expected.iter().any(|p| p == cover),
                    "race-album-cover",
                    format!("cover {cover:?} is not one of {expected:?}"),
                )?;
            }
            6 => match req.method {
                Method::Put | Method::Delete => {
                    expect_ok(&reply, "favorite-toggle")?;
                }
                other => {
                    return Err(Failure::assert(
                        "favorite-method",
                        format!("unexpected method in favorite race: {other:?}"),
                    ));
                }
            },
            7 => {
                expect_status(&reply, 200, "favorites-list")?;
                let paths = items_paths(body(&reply));
                let expected = if paths.is_empty() {
                    Vec::new()
                } else {
                    vec!["pics/c.png".to_string()]
                };
                expect_eq(&paths, &expected, "race-favorites-paths", "")?;
                for item in body(&reply)["items"].as_array().expect("favorites items") {
                    expect_eq(&item["favorited"], &Value::Bool(true), "race-fav-flag", "")?;
                }
                w.state.favorites_had_c = !paths.is_empty();
            }
            8 => {
                expect_status(&reply, 200, "timeline")?;
                let b = body(&reply);
                let items = b["items"].as_array().expect("timeline items");
                expect_eq(
                    &items.len(),
                    &3,
                    "race-timeline-count",
                    "all three photos remain",
                )?;
                let a = items
                    .iter()
                    .find(|p| p["path"] == "pics/a.png")
                    .expect("photo a");
                let b_item = items
                    .iter()
                    .find(|p| p["path"] == "pics/b.png")
                    .expect("photo b");
                let c = items
                    .iter()
                    .find(|p| p["path"] == "pics/c.png")
                    .expect("photo c");
                expect_eq(&a["favorited"], &Value::Bool(false), "race-a-fav", "")?;
                expect_eq(&b_item["favorited"], &Value::Bool(false), "race-b-fav", "")?;
                expect_eq(
                    &c["favorited"],
                    &Value::Bool(w.state.favorites_had_c),
                    "race-c-fav",
                    "timeline flag must agree with favorites filter",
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

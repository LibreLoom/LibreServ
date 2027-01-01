//! Timeline, indexing of real media, metadata filters, places, duplicates,
//! favorites, thumbnails, and deletion from the photo library.

use super::common::*;
use lunad_tear_host::{LunaHost, Request};
use serde_json::Value;
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

pub struct TimelineIndexTest;

impl Test for TimelineIndexTest {
    type State = ();
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "photos-timeline-index".to_owned(),
            description: Some(
                "real media indexes into the timeline, filters, places, duplicates and favorites"
                    .to_owned(),
            ),
            max_steps: Some(28),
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
        let phone = simple_exif("2021:03:04 05:06:07", Some("Apple"), Some("iPhone"));
        Hosts::new().host(
            "luna",
            LunaHost::seeded_with_files(vec![
                ("pics/canon.jpg".into(), rich_exif()),
                ("pics/phone.jpg".into(), phone.clone()),
                ("backup/phone.jpg".into(), phone),
                ("pics/plain.png".into(), png_bytes()),
                ("pics/notes.txt".into(), b"not a photo".to_vec()),
            ]),
        )
    }

    fn state(&self) {}

    fn choices(&self, w: &World<'_, ()>) -> Vec<Choice<Request>> {
        let req = match w.step.saturating_sub(1) {
            0 => rescan_admin(),
            1 => admin_get("/api/v1/photos/status"),
            2 => admin_get("/api/v1/photos/filter-facets"),
            3 => admin_get("/api/v1/photos/cameras"),
            4 => admin_get("/api/v1/photos/places"),
            5 => admin_get("/api/v1/photos/duplicates"),
            6 => admin_get("/api/v1/photos/thumb?drive_id=photos&path=pics/plain.png"),
            7 => admin_put("/api/v1/photos/favorites", photo_ref("pics/canon.jpg")),
            8 => admin_delete_json("/api/v1/photos/favorites", photo_ref("pics/canon.jpg")),
            9 => member_put("/api/v1/photos/favorites", photo_ref("pics/canon.jpg")),
            10 => admin_get("/api/v1/photos?limit=100"),
            11 => admin_get("/api/v1/photos?place=51.5,-0.1"),
            12 => admin_get("/api/v1/photos?camera_make=canon&camera_model=EOS%20R5"),
            13 => admin_get("/api/v1/photos?format=png&undated=true"),
            14 => admin_put("/api/v1/photos/favorites", photo_ref("pics/canon.jpg")),
            15 => admin_put("/api/v1/photos/favorites", photo_ref("pics/plain.png")),
            16 => admin_get("/api/v1/photos?favorites=true"),
            17 => member_get("/api/v1/photos?favorites=true"),
            18 => admin_delete("/api/v1/drives/photos/files?path=pics/plain.png"),
            19 => admin_get("/api/v1/photos?limit=100"),
            20 => admin_get("/api/v1/photos?favorites=true"),
            21 => admin_delete_json("/api/v1/photos/favorites", photo_ref("pics/canon.jpg")),
            22 => admin_get("/api/v1/photos?favorites=true"),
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
                let b = body(&reply);
                expect(
                    b["queued"].as_u64().unwrap_or(0) >= 1,
                    "rescan-queued",
                    format!("{b}"),
                )?;
            }
            1 => {
                expect_status(&reply, 200, "status")?;
                let b = body(&reply);
                expect_eq(
                    &b["phase"],
                    &Value::from("idle"),
                    "status-phase",
                    "after scan",
                )?;
                expect_eq(&b["busy"], &Value::Bool(false), "status-busy", "after scan")?;
                expect_eq(
                    &b["scanning"],
                    &Value::Bool(false),
                    "status-scanning",
                    "after scan",
                )?;
                expect_eq(
                    &b["pending"],
                    &Value::from(0),
                    "status-pending",
                    "after scan",
                )?;
                expect_eq(
                    &b["found_count"],
                    &Value::from(4),
                    "status-found",
                    "4 media files",
                )?;
                expect(
                    b["issues"].as_array().is_some_and(Vec::is_empty),
                    "status-issues",
                    format!("issues: {}", b["issues"]),
                )?;
            }
            2 => {
                expect_status(&reply, 200, "facets")?;
                let b = body(&reply);
                let cameras = b["cameras"].as_array().expect("facets.cameras");
                expect(
                    cameras
                        .iter()
                        .any(|c| c["make"] == "Canon" && c["model"] == "EOS R5" && c["count"] == 1),
                    "facets-canon",
                    format!("{cameras:?}"),
                )?;
                expect(
                    cameras
                        .iter()
                        .any(|c| c["make"] == "Apple" && c["model"] == "iPhone" && c["count"] == 2),
                    "facets-apple",
                    format!("{cameras:?}"),
                )?;
                let lenses = b["lenses"].as_array().expect("facets.lenses");
                expect(
                    lenses
                        .iter()
                        .any(|l| l["lens"] == "RF50mm F1.2 L USM" && l["count"] == 1),
                    "facets-lens",
                    format!("{lenses:?}"),
                )?;
                let formats = b["formats"].as_array().expect("facets.formats");
                expect(
                    formats.iter().any(|f| f["ext"] == "jpg" && f["count"] == 3),
                    "facets-jpg",
                    format!("{formats:?}"),
                )?;
                expect(
                    formats.iter().any(|f| f["ext"] == "png" && f["count"] == 1),
                    "facets-png",
                    format!("{formats:?}"),
                )?;
                let iso = &b["iso_range"];
                expect_eq(&iso["min"], &Value::from(800.0), "facets-iso-min", "")?;
                expect_eq(&iso["max"], &Value::from(800.0), "facets-iso-max", "")?;
                let focal = &b["focal_range"];
                expect(
                    (focal["min"].as_f64().unwrap_or(0.0) - 50.0).abs() < 0.01,
                    "facets-focal",
                    format!("{focal}"),
                )?;
                expect(
                    b["people"].as_array().is_some(),
                    "facets-people",
                    format!("{b}"),
                )?;
            }
            3 => {
                expect_status(&reply, 200, "cameras")?;
                let cameras = body(&reply)["cameras"].as_array().expect("cameras");
                expect(
                    cameras
                        .iter()
                        .any(|c| c["make"] == "Canon" && c["model"] == "EOS R5"),
                    "cameras-canon",
                    format!("{cameras:?}"),
                )?;
            }
            4 => {
                expect_status(&reply, 200, "places")?;
                let markers = body(&reply).as_array().expect("places array");
                expect_eq(&markers.len(), &1, "places-count", &format!("{markers:?}"))?;
                let marker = &markers[0];
                expect_eq(&marker["key"], &Value::from("51.5,-0.1"), "place-key", "")?;
                expect_eq(
                    &marker["id"],
                    &Value::from("photos:pics/canon.jpg"),
                    "place-id",
                    "",
                )?;
                expect(
                    (marker["lat"].as_f64().unwrap_or(0.0) - 51.5074).abs() < 0.01,
                    "place-lat",
                    format!("{marker}"),
                )?;
                expect(
                    (marker["lon"].as_f64().unwrap_or(0.0) + 0.1278).abs() < 0.01,
                    "place-lon",
                    format!("{marker}"),
                )?;
            }
            5 => {
                expect_status(&reply, 200, "duplicates")?;
                let groups = body(&reply)["groups"].as_array().expect("duplicate groups");
                expect_eq(
                    &groups.len(),
                    &1,
                    "duplicates-count",
                    &format!("{groups:?}"),
                )?;
                let group = &groups[0];
                expect_eq(&group["name"], &Value::from("phone.jpg"), "dup-name", "")?;
                let phone_len =
                    simple_exif("2021:03:04 05:06:07", Some("Apple"), Some("iPhone")).len() as u64;
                expect_eq(&group["size"].as_u64(), &Some(phone_len), "dup-size", "")?;
                let paths: Vec<String> = group["items"]
                    .as_array()
                    .expect("dup items")
                    .iter()
                    .filter_map(|p| p["path"].as_str().map(str::to_string))
                    .collect();
                expect_eq(
                    &sorted(paths),
                    &vec!["backup/phone.jpg".to_string(), "pics/phone.jpg".to_string()],
                    "dup-paths",
                    "",
                )?;
            }
            6 => {
                expect_status(&reply, 200, "thumb")?;
                let content_type = reply["headers"]
                    .get("content-type")
                    .and_then(Value::as_array)
                    .and_then(|v| v.first())
                    .and_then(Value::as_str)
                    .unwrap_or("");
                expect(
                    content_type.starts_with("image/jpeg"),
                    "thumb-type",
                    format!("content-type: {content_type}"),
                )?;
                let encoded = body(&reply)["base64"].as_str().unwrap_or("");
                expect(
                    encoded.starts_with("/9j/"),
                    "thumb-jpeg",
                    format!("body prefix: {}", &encoded[..encoded.len().min(16)]),
                )?;
            }
            7 | 14 | 15 => {
                expect_ok(&reply, "put-favorite")?;
            }
            8 | 21 => {
                expect_ok(&reply, "delete-favorite")?;
            }
            9 => {
                expect_status(&reply, 403, "member-favorite-forbidden")?;
            }
            10 => {
                expect_status(&reply, 200, "timeline")?;
                let b = body(&reply);
                let paths = sorted(items_paths(b));
                expect_eq(
                    &paths,
                    &vec![
                        "backup/phone.jpg".to_string(),
                        "pics/canon.jpg".to_string(),
                        "pics/phone.jpg".to_string(),
                        "pics/plain.png".to_string(),
                    ],
                    "timeline-paths",
                    "indexed media only, notes.txt excluded",
                )?;
                let items = b["items"].as_array().expect("items array");
                let canon = items
                    .iter()
                    .find(|p| p["path"] == "pics/canon.jpg")
                    .expect("canon item");
                expect_eq(
                    &canon["drive_id"],
                    &Value::from("photos"),
                    "canon-drive",
                    "",
                )?;
                expect_eq(&canon["kind"], &Value::from("image"), "canon-kind", "")?;
                expect_eq(
                    &canon["camera_make"],
                    &Value::from("Canon"),
                    "canon-make",
                    "",
                )?;
                expect_eq(
                    &canon["camera_model"],
                    &Value::from("EOS R5"),
                    "canon-model",
                    "",
                )?;
                expect_eq(
                    &canon["lens"],
                    &Value::from("RF50mm F1.2 L USM"),
                    "canon-lens",
                    "",
                )?;
                expect_eq(&canon["iso"], &Value::from(800), "canon-iso", "")?;
                expect_eq(&canon["flash"], &Value::from(1), "canon-flash", "")?;
                expect_eq(&canon["favorited"], &Value::Bool(false), "canon-fav", "")?;
                let focal = canon["focal_mm"].as_f64().unwrap_or(0.0);
                expect(
                    (focal - 50.0).abs() < 0.01,
                    "canon-focal",
                    format!("{focal}"),
                )?;
                let lat = canon["lat"].as_f64().unwrap_or(0.0);
                let lon = canon["lon"].as_f64().unwrap_or(0.0);
                expect((lat - 51.5074).abs() < 0.01, "canon-lat", format!("{lat}"))?;
                expect((lon + 0.1278).abs() < 0.01, "canon-lon", format!("{lon}"))?;
                expect(
                    canon["place_label"].as_str().is_some_and(|s| !s.is_empty()),
                    "canon-place-label",
                    format!("{canon}"),
                )?;
                let plain = items
                    .iter()
                    .find(|p| p["path"] == "pics/plain.png")
                    .expect("plain item");
                expect_eq(&plain["width"], &Value::from(1), "plain-width", "")?;
                expect_eq(&plain["height"], &Value::from(1), "plain-height", "")?;
                expect_eq(
                    &plain["date_estimated"],
                    &Value::Bool(true),
                    "plain-estimated",
                    "PNG has no EXIF date",
                )?;
            }
            11 => {
                expect_status(&reply, 200, "place-filter")?;
                let paths = items_paths(body(&reply));
                expect_eq(
                    &paths,
                    &vec!["pics/canon.jpg".to_string()],
                    "place-filter-paths",
                    "",
                )?;
            }
            12 => {
                expect_status(&reply, 200, "camera-filter")?;
                let paths = items_paths(body(&reply));
                expect_eq(
                    &paths,
                    &vec!["pics/canon.jpg".to_string()],
                    "camera-filter-paths",
                    "",
                )?;
            }
            13 => {
                expect_status(&reply, 200, "format-filter")?;
                let paths = items_paths(body(&reply));
                expect_eq(
                    &paths,
                    &vec!["pics/plain.png".to_string()],
                    "format-filter-paths",
                    "",
                )?;
            }
            16 => {
                expect_status(&reply, 200, "favorites-list")?;
                let paths = sorted(items_paths(body(&reply)));
                expect_eq(
                    &paths,
                    &vec!["pics/canon.jpg".to_string(), "pics/plain.png".to_string()],
                    "favorites-paths",
                    "both favorites listed",
                )?;
                for item in body(&reply)["items"].as_array().expect("favorites items") {
                    expect_eq(&item["favorited"], &Value::Bool(true), "fav-flag", "")?;
                }
            }
            17 => {
                expect_status(&reply, 200, "member-favorites")?;
                let paths = items_paths(body(&reply));
                expect(
                    paths.is_empty(),
                    "member-favorites-hidden",
                    format!("member without drive grant saw {paths:?}"),
                )?;
            }
            18 => {
                expect_ok(&reply, "delete-file")?;
                expect(
                    body(&reply)["trash_path"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty()),
                    "delete-trash-path",
                    format!("{}", body(&reply)),
                )?;
            }
            19 => {
                expect_status(&reply, 200, "timeline-after-delete")?;
                let paths = sorted(items_paths(body(&reply)));
                expect_eq(
                    &paths,
                    &vec![
                        "backup/phone.jpg".to_string(),
                        "pics/canon.jpg".to_string(),
                        "pics/phone.jpg".to_string(),
                    ],
                    "timeline-after-delete-paths",
                    "",
                )?;
            }
            20 => {
                expect_status(&reply, 200, "favorites-after-delete")?;
                let paths = items_paths(body(&reply));
                expect_eq(
                    &paths,
                    &vec!["pics/canon.jpg".to_string()],
                    "favorites-after-delete-paths",
                    "deleted photo leaves favorites",
                )?;
            }
            22 => {
                expect_status(&reply, 200, "favorites-empty")?;
                let paths = items_paths(body(&reply));
                expect(
                    paths.is_empty(),
                    "favorites-empty-after-delete",
                    format!("expected no favorites, got {paths:?}"),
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

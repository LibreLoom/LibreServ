//! Album lifecycle: create, read, patch, cover, items, membership grants,
//! permission boundaries, and cleanup when a photo or the album is deleted.

use super::common::*;
use lunad_tear_host::{LunaHost, MEMBER_ID, Request};
use serde::Serialize;
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Hosts, Sent, Test, TestInfo, World};

#[derive(Default, Serialize)]
pub struct AlbumState {
    album_id: Option<String>,
}

pub struct AlbumsLifecycleTest;

impl Test for AlbumsLifecycleTest {
    type State = AlbumState;
    type Action = Request;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "photos-albums-lifecycle".to_owned(),
            description: Some(
                "album CRUD, cover, items, member view grants and cleanup on photo/album delete"
                    .to_owned(),
            ),
            max_steps: Some(44),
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
                ("pics/a.png".into(), png_bytes()),
                ("pics/b.png".into(), png_bytes()),
                ("pics/note.txt".into(), b"not a photo".to_vec()),
            ]),
        )
    }

    fn state(&self) -> AlbumState {
        AlbumState::default()
    }

    fn choices(&self, w: &World<'_, AlbumState>) -> Vec<Choice<Request>> {
        let id = w.state.album_id.as_deref().unwrap_or("missing");
        let album = format!("/api/v1/photos/albums/photos/{id}");
        let items = format!("/api/v1/photos/albums/photos/{id}/items");
        let album_view = format!("/api/v1/photos?album_id={id}&album_home=photos&limit=100");
        let req = match w.step.saturating_sub(1) {
            0 => rescan_admin(),
            1 => admin_get("/api/v1/photos/albums"),
            2 => admin_post("/api/v1/photos/albums", json!({ "name": "   " })),
            3 => admin_post("/api/v1/photos/albums", json!({ "name": "Trip" })),
            4 => admin_get("/api/v1/photos/albums"),
            5 => admin_get(album.clone()),
            6 => admin_patch(album.clone(), json!({ "name": "Summer trip" })),
            7 => admin_get(album.clone()),
            8 => admin_patch(album.clone(), json!({ "cover_path": "pics/a.png" })),
            9 => admin_get(album.clone()),
            10 => admin_get(format!("{album}/cover")),
            11 => admin_post(
                items.clone(),
                json!({ "items": [photo_ref("pics/a.png"), photo_ref("pics/b.png")] }),
            ),
            12 => admin_get(items.clone()),
            13 => admin_get(album.clone()),
            14 => admin_get(album_view.clone()),
            15 => admin_post(
                items.clone(),
                json!({ "items": [photo_ref("pics/note.txt")] }),
            ),
            16 => admin_get(album.clone()),
            17 => admin_post(items.clone(), json!({ "items": [photo_ref("pics/a.png")] })),
            18 => admin_get(items.clone()),
            19 => admin_delete_json(items.clone(), photo_ref("pics/a.png")),
            20 => admin_get(items.clone()),
            21 => admin_get(album.clone()),
            22 => member_get(album.clone()),
            23 => member_get(album_view.clone()),
            24 => member_post(items.clone(), json!({ "items": [photo_ref("pics/b.png")] })),
            25 => admin_post(
                "/api/v1/access/members",
                json!({
                    "kind": "album",
                    "drive_id": "photos",
                    "album_id": id,
                    "user_id": MEMBER_ID,
                    "caps": "view",
                }),
            ),
            26 => member_get("/api/v1/photos/albums"),
            27 => member_get(album.clone()),
            28 => member_get(items.clone()),
            29 => member_get(album_view.clone()),
            30 => member_patch(album.clone(), json!({ "name": "Hacked" })),
            31 => member_post(items.clone(), json!({ "items": [photo_ref("pics/b.png")] })),
            32 => member_delete(album.clone()),
            33 => admin_delete("/api/v1/drives/photos/files?path=pics/b.png"),
            34 => admin_get(items.clone()),
            35 => admin_get(album.clone()),
            36 => admin_delete(album.clone()),
            37 => admin_get(album.clone()),
            38 => admin_get("/api/v1/photos/albums"),
            39 => member_get(album.clone()),
            40 => member_get("/api/v1/photos/albums"),
            _ => return Vec::new(),
        };
        vec![Choice::exact(req)]
    }

    fn act(&self, w: &mut World<'_, AlbumState>, action: Request) -> Result<(), Failure> {
        w.send("luna", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, AlbumState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let step = sent.step.saturating_sub(1);
        let album_id = w.state.album_id.clone();
        match step {
            0 => {
                expect_status(&reply, 200, "rescan")?;
                expect(
                    body(&reply)["queued"].as_u64().unwrap_or(0) >= 1,
                    "rescan-queued",
                    format!("{}", body(&reply)),
                )?;
            }
            1 => {
                expect_status(&reply, 200, "albums-empty")?;
                expect_eq(
                    &body(&reply).as_array().map_or(99, Vec::len),
                    &0,
                    "albums-initial-count",
                    "fresh drive has no albums",
                )?;
            }
            2 => {
                expect_status(&reply, 400, "album-empty-name")?;
            }
            3 => {
                expect_status(&reply, 200, "album-create")?;
                let b = body(&reply);
                let id = b["id"].as_str().expect("album id").to_string();
                expect(!id.is_empty(), "album-id", format!("{b}"))?;
                expect_eq(
                    &b["home_drive_id"],
                    &Value::from("photos"),
                    "album-home",
                    "",
                )?;
                expect_eq(
                    &b["owner_user_id"],
                    &Value::from("user-admin"),
                    "album-owner",
                    "",
                )?;
                expect_eq(&b["name"], &Value::from("Trip"), "album-name", "")?;
                expect_eq(&b["item_count"], &Value::from(0), "album-count", "")?;
                expect_eq(&b["cover_path"], &Value::from(""), "album-cover", "")?;
                expect_eq(&b["contrib_path"], &Value::from(""), "album-contrib", "")?;
                w.state.album_id = Some(id);
            }
            4 => {
                expect_status(&reply, 200, "albums-list")?;
                let albums = body(&reply).as_array().expect("albums array");
                expect_eq(&albums.len(), &1, "albums-count", "")?;
                expect_eq(
                    &albums[0]["id"],
                    &Value::from(album_id.as_deref().unwrap_or("")),
                    "albums-id",
                    "",
                )?;
                expect(
                    albums[0].get("owner_user_id").is_some(),
                    "albums-manager-view",
                    format!("{}", albums[0]),
                )?;
            }
            5 => {
                expect_status(&reply, 200, "album-get")?;
                let b = body(&reply);
                expect_eq(
                    &b["id"],
                    &Value::from(album_id.as_deref().unwrap_or("")),
                    "get-id",
                    "",
                )?;
                expect_eq(&b["name"], &Value::from("Trip"), "get-name", "")?;
                expect_eq(&b["item_count"], &Value::from(0), "get-count", "")?;
            }
            6 | 8 => {
                expect_ok(&reply, "album-patch")?;
            }
            7 => {
                expect_status(&reply, 200, "album-after-name")?;
                expect_eq(
                    &body(&reply)["name"],
                    &Value::from("Summer trip"),
                    "renamed",
                    "",
                )?;
            }
            9 => {
                expect_status(&reply, 200, "album-after-cover")?;
                let b = body(&reply);
                expect_eq(
                    &b["cover_path"],
                    &Value::from("pics/a.png"),
                    "cover-path",
                    "",
                )?;
                expect_eq(
                    &b["cover_drive_id"],
                    &Value::from("photos"),
                    "cover-drive",
                    "",
                )?;
                expect(
                    b["cover_thumb"].as_str().is_some_and(|s| !s.is_empty()),
                    "cover-thumb",
                    format!("{b}"),
                )?;
            }
            10 => {
                expect_status(&reply, 200, "cover-route")?;
                let content_type = reply["headers"]
                    .get("content-type")
                    .and_then(Value::as_array)
                    .and_then(|v| v.first())
                    .and_then(Value::as_str)
                    .unwrap_or("");
                expect(
                    content_type.starts_with("image/jpeg"),
                    "cover-type",
                    format!("content-type: {content_type}"),
                )?;
                let encoded = body(&reply)["base64"].as_str().unwrap_or("");
                expect(
                    encoded.starts_with("/9j/"),
                    "cover-jpeg",
                    format!("{}", &encoded[..encoded.len().min(12)]),
                )?;
            }
            11 => {
                expect_status(&reply, 200, "add-items")?;
                let b = body(&reply);
                expect_eq(&b["ok"], &Value::Bool(true), "add-ok", "")?;
                expect_eq(&b["added"], &Value::from(2), "add-added", "")?;
                expect_eq(
                    &b["skipped_forbidden"],
                    &Value::from(0),
                    "add-forbidden",
                    "",
                )?;
                expect_eq(
                    &b["skipped_not_media"],
                    &Value::from(0),
                    "add-not-media",
                    "",
                )?;
            }
            12 | 18 => {
                expect_status(&reply, 200, "album-items")?;
                let items = body(&reply).as_array().expect("items array");
                expect_eq(&items.len(), &2, "items-count", &format!("{items:?}"))?;
                let mut paths: Vec<String> = items
                    .iter()
                    .filter_map(|i| i["path"].as_str().map(str::to_string))
                    .collect();
                paths.sort();
                expect_eq(
                    &paths,
                    &vec!["pics/a.png".to_string(), "pics/b.png".to_string()],
                    "items-paths",
                    "",
                )?;
                for item in items {
                    expect_eq(&item["drive_id"], &Value::from("photos"), "item-drive", "")?;
                    expect(
                        item["id"].as_str().is_some_and(|id| id.len() == 64),
                        "item-opaque-id",
                        format!("{item}"),
                    )?;
                    expect(
                        item["name"].as_str().is_some_and(|n| n.ends_with(".png")),
                        "item-name",
                        format!("{item}"),
                    )?;
                }
            }
            13 => {
                expect_status(&reply, 200, "album-count-after-add")?;
                expect_eq(
                    &body(&reply)["item_count"],
                    &Value::from(2),
                    "album-count-2",
                    "",
                )?;
            }
            14 => {
                expect_status(&reply, 200, "album-view")?;
                let paths = sorted(items_paths(body(&reply)));
                expect_eq(
                    &paths,
                    &vec!["pics/a.png".to_string(), "pics/b.png".to_string()],
                    "album-view-paths",
                    "",
                )?;
            }
            15 => {
                expect_status(&reply, 400, "add-non-media")?;
            }
            16 => {
                expect_status(&reply, 200, "album-unchanged")?;
                expect_eq(
                    &body(&reply)["item_count"],
                    &Value::from(2),
                    "album-count-still-2",
                    "",
                )?;
            }
            17 => {
                expect_status(&reply, 200, "add-duplicate")?;
                expect_eq(&body(&reply)["added"], &Value::from(1), "dup-added", "")?;
            }
            19 => {
                expect_ok(&reply, "remove-item")?;
            }
            20 => {
                expect_status(&reply, 200, "items-after-remove")?;
                let items = body(&reply).as_array().expect("items array");
                expect_eq(&items.len(), &1, "items-one", &format!("{items:?}"))?;
                expect_eq(
                    &items[0]["path"],
                    &Value::from("pics/b.png"),
                    "remaining-path",
                    "",
                )?;
            }
            21 => {
                expect_status(&reply, 200, "album-after-remove")?;
                let b = body(&reply);
                expect_eq(&b["item_count"], &Value::from(1), "album-count-1", "")?;
                expect_eq(
                    &b["cover_path"],
                    &Value::from("pics/b.png"),
                    "cover-moved",
                    "cover should move to the remaining item",
                )?;
                expect_eq(
                    &b["cover_drive_id"],
                    &Value::from("photos"),
                    "cover-moved-drive",
                    "",
                )?;
            }
            22 | 23 => {
                expect_status(&reply, 403, "member-no-grant")?;
            }
            24 => {
                expect_status(&reply, 403, "member-cannot-contribute")?;
            }
            25 => {
                expect_status(&reply, 200, "grant-album-view")?;
                let b = body(&reply);
                expect_eq(&b["user_id"], &Value::from(MEMBER_ID), "grant-user", "")?;
                expect_eq(&b["caps"], &Value::from("view"), "grant-caps", "")?;
            }
            26 => {
                expect_status(&reply, 200, "member-albums")?;
                let albums = body(&reply).as_array().expect("albums array");
                expect_eq(&albums.len(), &1, "member-albums-count", "")?;
                let album = &albums[0];
                expect_eq(
                    &album["id"],
                    &Value::from(album_id.as_deref().unwrap_or("")),
                    "member-album-id",
                    "",
                )?;
                expect(
                    album.get("owner_user_id").is_none() && album.get("contrib_path").is_none(),
                    "member-album-projection",
                    format!("{album}"),
                )?;
            }
            27 => {
                expect_status(&reply, 200, "member-album-get")?;
                let b = body(&reply);
                expect_eq(
                    &b["id"],
                    &Value::from(album_id.as_deref().unwrap_or("")),
                    "member-get-id",
                    "",
                )?;
                expect_eq(
                    &b["name"],
                    &Value::from("Summer trip"),
                    "member-get-name",
                    "",
                )?;
                expect_eq(&b["item_count"], &Value::from(1), "member-get-count", "")?;
                expect(
                    b.get("owner_user_id").is_none()
                        && b.get("contrib_path").is_none()
                        && b.get("cover_path").is_none()
                        && b.get("cover_drive_id").is_none(),
                    "member-get-projection",
                    format!("{b}"),
                )?;
                let expected_cover = format!(
                    "/api/v1/photos/albums/photos/{}/cover",
                    album_id.as_deref().unwrap_or("")
                );
                expect_eq(
                    &b["cover_thumb"],
                    &Value::from(expected_cover),
                    "member-cover-url",
                    "",
                )?;
            }
            28 => {
                expect_status(&reply, 200, "member-items")?;
                let items = body(&reply).as_array().expect("items array");
                expect_eq(&items.len(), &1, "member-items-count", "")?;
                expect_eq(
                    &items[0]["path"],
                    &Value::from("pics/b.png"),
                    "member-item-path",
                    "",
                )?;
            }
            29 => {
                expect_status(&reply, 200, "member-album-view")?;
                let paths = items_paths(body(&reply));
                expect_eq(
                    &paths,
                    &vec!["pics/b.png".to_string()],
                    "member-album-view-paths",
                    "",
                )?;
            }
            30 | 31 | 32 => {
                expect_status(&reply, 403, "member-manage-forbidden")?;
            }
            33 => {
                expect_ok(&reply, "delete-photo")?;
            }
            34 => {
                expect_status(&reply, 200, "items-after-photo-delete")?;
                let items = body(&reply).as_array().expect("items array");
                expect(
                    items.is_empty(),
                    "items-purged-on-photo-delete",
                    format!("album still lists deleted photo: {items:?}"),
                )?;
            }
            35 => {
                expect_status(&reply, 200, "album-after-photo-delete")?;
                let b = body(&reply);
                expect_eq(&b["item_count"], &Value::from(0), "album-count-0", "")?;
                expect_eq(&b["cover_path"], &Value::from(""), "cover-cleared", "")?;
                expect_eq(
                    &b["cover_thumb"],
                    &Value::from(""),
                    "cover-thumb-cleared",
                    "",
                )?;
            }
            36 => {
                expect_ok(&reply, "delete-album")?;
            }
            37 => {
                expect_status(&reply, 404, "album-gone")?;
            }
            38 => {
                expect_status(&reply, 200, "albums-after-delete")?;
                expect_eq(
                    &body(&reply).as_array().map_or(99, Vec::len),
                    &0,
                    "albums-gone",
                    "",
                )?;
            }
            39 => {
                expect_status(&reply, 404, "member-album-gone")?;
            }
            40 => {
                expect_status(&reply, 200, "member-albums-after-delete")?;
                expect_eq(
                    &body(&reply).as_array().map_or(99, Vec::len),
                    &0,
                    "member-albums-gone",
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

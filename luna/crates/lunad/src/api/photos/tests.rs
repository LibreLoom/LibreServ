use super::THUMB_CACHE_CONTROL;
use crate::drives::DriveManager;
use crate::drives::mount::shared_mock;
use crate::{AppState, db, photos};
use axum::body::Body;
use axum::http::{Request, StatusCode};
use rusqlite::Connection;
use serde_json::Value;
#[cfg(unix)]
use std::os::unix::ffi::OsStrExt;
use std::path::PathBuf;
use tower::ServiceExt;

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn thumb_revalidation_does_not_read_the_file() {
    // A FIFO read only returns when the writer closes, so a read-first
    // 304 path waits out the writer's hold; a metadata-only 304 returns
    // at once. The elapsed-time assertion is the signal — a hanging read
    // would otherwise still *eventually* answer.
    let dir = tempfile::tempdir().unwrap();
    let conn = db::open(&dir.path().join("luna.db")).unwrap();
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = std::sync::Arc::new(AppState::new(conn, drive_manager, dir.path()));
    let fifo = dir.path().join("thumb.fifo");
    let c_path = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
    assert_eq!(
        unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) },
        0,
        "mkfifo failed"
    );
    let meta = std::fs::metadata(&fifo).unwrap();
    let mtime_secs = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let etag = crate::drives::ram_cache::thumb_etag(meta.len(), mtime_secs);

    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<()>();
    // The writer keeps the fifo open (so a read would block) until the test
    // is done with it — released by dropping the sender, not by a timer.
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let writer_fifo = fifo.clone();
    let writer = std::thread::spawn(move || {
        let _held = std::fs::OpenOptions::new()
            .write(true)
            .open(&writer_fifo)
            .expect("open fifo for writing");
        ready_tx.send(()).unwrap();
        let _ = release_rx.recv();
    });

    let mut headers = axum::http::HeaderMap::new();
    headers.insert(axum::http::header::IF_NONE_MATCH, etag.parse().unwrap());
    let t0 = std::time::Instant::now();
    let revalidated = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        super::serve_thumb_file(&state, "d1", "a.jpg", fifo.clone(), &headers),
    )
    .await
    .expect("304 must be answered without reading the file")
    .unwrap();
    let elapsed = t0.elapsed();
    assert_eq!(revalidated.status(), StatusCode::NOT_MODIFIED);
    assert!(
        revalidated
            .headers()
            .get(axum::http::header::ETAG)
            .is_some()
    );
    assert!(
        elapsed < std::time::Duration::from_secs(1),
        "revalidation must not read the file (took {elapsed:?})"
    );
    ready_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("watchdog writer must open");
    // Let the writer go and make sure it exits cleanly.
    drop(release_tx);
    writer.join().unwrap();
}

#[test]
fn thumbs_are_private() {
    assert!(THUMB_CACHE_CONTROL.starts_with("private"));
    assert!(!THUMB_CACHE_CONTROL.contains("public"));
    assert!(THUMB_CACHE_CONTROL.contains("max-age="));
    assert!(THUMB_CACHE_CONTROL.contains("must-revalidate"));
}

#[tokio::test]
async fn status_includes_phase_and_compat_busy_fields() {
    let dir = tempfile::tempdir().unwrap();
    let conn = db::open(&dir.path().join("luna.db")).unwrap();
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = AppState::new(conn, drive_manager, dir.path());
    let auth = state.auth.clone();
    let user = auth
        .register("Gale", "Gale", "hunter22hunter1", "admin")
        .unwrap();
    let token = auth.issue_device_token(&user).unwrap();
    let router = axum::Router::new()
        .merge(super::router())
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::auth::guard,
        ))
        .with_state(state);
    let response = router
        .oneshot(
            Request::builder()
                .uri("/api/v1/photos/status")
                .header("Authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
        .await
        .unwrap();
    let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert!(v["busy"].is_boolean());
    assert!(v["scanning"].is_boolean());
    assert!(v["pending"].is_number());
    assert_eq!(v["phase"], "idle");
    assert!(v.get("found_count").is_some());
    assert!(v.get("drive_id").is_some());
    assert!(v.get("drive_label").is_some());
    assert!(v.get("issues").is_some());
}

#[tokio::test]
async fn status_reports_a_structured_issue_only_for_visible_drives() {
    let dir = tempfile::tempdir().unwrap();
    let conn = db::open(&dir.path().join("luna.db")).unwrap();
    db::upsert_drive(
        &conn,
        "d-photos",
        "Family Photos",
        "as_is",
        "ext4",
        "sdz",
        "/mnt/d-photos",
    )
    .unwrap();
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = AppState::new(conn, drive_manager, dir.path());
    let auth = state.auth.clone();
    let user = auth
        .register("Err", "Err", "hunter22hunter1", "admin")
        .unwrap();
    let token = auth.issue_device_token(&user).unwrap();
    state.photos.debug_set_error("d-photos");
    let make_router = || {
        axum::Router::new()
            .merge(super::router())
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::auth::guard,
            ))
            .with_state(state.clone())
    };
    let get_status = |router: axum::Router| {
        let token = token.clone();
        async move {
            let response = router
                .oneshot(
                    Request::builder()
                        .uri("/api/v1/photos/status")
                        .header("Authorization", format!("Bearer {token}"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
                .await
                .unwrap();
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()
        }
    };

    let v = get_status(make_router()).await;
    assert_eq!(v["issues"][0]["kind"], "photos_update");
    assert_eq!(v["issues"][0]["drive_id"], "d-photos");

    // A drive the caller cannot resolve exposes no issue at all.
    state.photos.debug_set_error("d-gone");
    let v = get_status(make_router()).await;
    assert!(v["issues"].as_array().unwrap().is_empty());
}

#[test]
fn album_item_allowed_matches_items_and_contrib() {
    let dir = tempfile::tempdir().unwrap();
    let central = Connection::open_in_memory().unwrap();
    crate::db::ensure_album_schema(&central).unwrap();
    let root = dir.path();
    crate::drives::drive_db::create(
        root,
        &luna_core::marker::Marker::new("home", "Home"),
        &luna_core::marker::pick_prefix(root).unwrap(),
    )
    .unwrap();
    // The contrib branch resolves on the filesystem — a lexical prefix
    // match is not enough; the folder and file must really exist, and
    // the content must sniff as media (JPEG magic bytes here).
    let contrib = root.join("Shared Photos/Shared");
    std::fs::create_dir_all(&contrib).unwrap();
    std::fs::write(contrib.join("guest.jpg"), [0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
    let album = crate::photos::create_album(&central, "home", "u1", "Shared").unwrap();
    crate::photos::add_album_items(&central, &album.id, &[("d1".into(), "a.jpg".into())]).unwrap();
    let mut album = crate::photos::get_album(&central, "home", &album.id)
        .unwrap()
        .unwrap();
    album.contrib_path = "Shared Photos/Shared".into();
    assert!(super::album_item_allowed(
        &central,
        "home",
        Some(root),
        &album,
        "d1",
        "a.jpg"
    ));
    assert!(!super::album_item_allowed(
        &central,
        "home",
        Some(root),
        &album,
        "d1",
        "other.jpg"
    ));
    assert!(super::album_item_allowed(
        &central,
        "home",
        Some(root),
        &album,
        "home",
        "Shared Photos/Shared/guest.jpg"
    ));
    assert!(!super::album_item_allowed(
        &central,
        "home",
        Some(root),
        &album,
        "other",
        "Shared Photos/Shared/guest.jpg"
    ));
}

#[test]
fn album_item_allowed_denies_non_media_and_contrib_symlinks() {
    let dir = tempfile::tempdir().unwrap();
    let central = Connection::open_in_memory().unwrap();
    crate::db::ensure_album_schema(&central).unwrap();
    let root = dir.path();
    crate::drives::drive_db::create(
        root,
        &luna_core::marker::Marker::new("home", "Home"),
        &luna_core::marker::pick_prefix(root).unwrap(),
    )
    .unwrap();
    let contrib = root.join("Shared Photos/Shared");
    std::fs::create_dir_all(&contrib).unwrap();
    std::fs::write(contrib.join("guest.jpg"), [0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
    // A real media file outside the contrib folder on the same drive.
    std::fs::write(root.join("outside.jpg"), [0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
    let album = crate::photos::create_album(&central, "home", "u1", "Shared").unwrap();
    // A pre-existing bad row: a non-media file already in album_items.
    crate::photos::add_album_items(&central, &album.id, &[("home".into(), "evil.html".into())])
        .unwrap();
    let mut album = crate::photos::get_album(&central, "home", &album.id)
        .unwrap()
        .unwrap();
    album.contrib_path = "Shared Photos/Shared".into();

    // The media gate covers rows added before the add-time check existed.
    assert!(!super::album_item_allowed(
        &central,
        "home",
        Some(root),
        &album,
        "home",
        "evil.html"
    ));
    // A non-media file sitting inside the contrib folder is denied too.
    std::fs::write(contrib.join("page.html"), b"<html>").unwrap();
    assert!(!super::album_item_allowed(
        &central,
        "home",
        Some(root),
        &album,
        "home",
        "Shared Photos/Shared/page.html"
    ));

    // A symlink inside contrib pointing elsewhere on the drive must not
    // widen the album's scope — the canonical target leaves the folder.
    std::os::unix::fs::symlink(root.join("outside.jpg"), contrib.join("escape.jpg")).unwrap();
    assert!(!super::album_item_allowed(
        &central,
        "home",
        Some(root),
        &album,
        "home",
        "Shared Photos/Shared/escape.jpg"
    ));
    // A symlinked contrib *directory* is refused the same way.
    let real = root.join("real-contrib");
    std::fs::create_dir_all(&real).unwrap();
    std::fs::write(real.join("shot.jpg"), b"x").unwrap();
    std::fs::remove_dir_all(&contrib).unwrap();
    std::os::unix::fs::symlink(&real, &contrib).unwrap();
    assert!(!super::album_item_allowed(
        &central,
        "home",
        Some(root),
        &album,
        "home",
        "Shared Photos/Shared/shot.jpg"
    ));
}

#[test]
fn album_item_allowed_denies_markup_named_as_media() {
    let dir = tempfile::tempdir().unwrap();
    let central = Connection::open_in_memory().unwrap();
    crate::db::ensure_album_schema(&central).unwrap();
    let root = dir.path();
    crate::drives::drive_db::create(
        root,
        &luna_core::marker::Marker::new("home", "Home"),
        &luna_core::marker::pick_prefix(root).unwrap(),
    )
    .unwrap();
    let contrib = root.join("Shared Photos/Shared");
    std::fs::create_dir_all(&contrib).unwrap();
    // An HTML document dropped in under a photo's name must not serve —
    // extension checks alone let it through.
    std::fs::write(
        contrib.join("party.jpg"),
        b"<html><body>not a photo</body></html>",
    )
    .unwrap();
    let album = crate::photos::create_album(&central, "home", "u1", "Shared").unwrap();
    let mut album = crate::photos::get_album(&central, "home", &album.id)
        .unwrap()
        .unwrap();
    album.contrib_path = "Shared Photos/Shared".into();
    assert!(!super::album_item_allowed(
        &central,
        "home",
        Some(root),
        &album,
        "home",
        "Shared Photos/Shared/party.jpg"
    ));
}

#[test]
fn album_item_allowed_denies_symlinked_and_internal_items() {
    let dir = tempfile::tempdir().unwrap();
    let central = Connection::open_in_memory().unwrap();
    crate::db::ensure_album_schema(&central).unwrap();
    let root = dir.path();
    let prefix = luna_core::marker::pick_prefix(root).unwrap();
    crate::drives::drive_db::create(
        root,
        &luna_core::marker::Marker::new("home", "Home"),
        &prefix,
    )
    .unwrap();
    // A photo inside Luna's own namespace.
    let internal_dir = root.join(format!("{prefix}-trash/entry"));
    std::fs::create_dir_all(&internal_dir).unwrap();
    std::fs::write(internal_dir.join("private.jpg"), [0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
    let internal_rel = format!("{prefix}-trash/entry/private.jpg");
    // A `.jpg` whose leaf is a symlink — whether the target is inside
    // Luna's namespace or a path outside the drive, serving it would
    // leak bytes the album was never granted.
    std::os::unix::fs::symlink(internal_dir.join("private.jpg"), root.join("link.jpg")).unwrap();
    std::os::unix::fs::symlink("/etc/passwd", root.join("escape.jpg")).unwrap();
    // The real photo, as a control.
    std::fs::write(root.join("real.jpg"), [0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
    let album = crate::photos::create_album(&central, "home", "u1", "Trip").unwrap();
    crate::photos::add_album_items(
        &central,
        &album.id,
        &[
            ("home".into(), internal_rel.clone()),
            ("home".into(), "link.jpg".into()),
            ("home".into(), "escape.jpg".into()),
            ("home".into(), "real.jpg".into()),
        ],
    )
    .unwrap();
    let album = crate::photos::get_album(&central, "home", &album.id)
        .unwrap()
        .unwrap();

    assert!(
        !super::album_item_allowed(&central, "home", Some(root), &album, "home", &internal_rel),
        "Luna-internal paths must never be album content"
    );
    assert!(
        !super::album_item_allowed(&central, "home", Some(root), &album, "home", "link.jpg"),
        "a symlinked item aliasing Luna's namespace must not serve"
    );
    assert!(
        !super::album_item_allowed(&central, "home", Some(root), &album, "home", "escape.jpg"),
        "a symlinked item escaping the drive must not serve"
    );
    assert!(
        super::album_item_allowed(&central, "home", Some(root), &album, "home", "real.jpg"),
        "a genuine photo row must still serve"
    );
}

#[test]
fn zip_entry_name_uses_only_the_display_name() {
    assert_eq!(super::zip_entry_name("d1", "a/b/photo.jpg"), "photo.jpg");
    assert_eq!(super::zip_entry_name("d1", "photo.jpg"), "photo.jpg");
    assert_eq!(super::zip_entry_name("d1", "a\\b\\photo.jpg"), "photo.jpg");
    assert_eq!(super::zip_entry_name("d1", ""), "file");
}

#[tokio::test]
async fn serve_media_path_never_serves_markup_inline() {
    let dir = tempfile::tempdir().unwrap();
    let page = dir.path().join("page.html");
    std::fs::write(&page, b"<html><body>x</body></html>").unwrap();
    let response = super::serve_media_path(
        page,
        "text/html",
        "page.html",
        "inline",
        &axum::http::HeaderMap::new(),
    )
    .await
    .unwrap();
    let disposition = response
        .headers()
        .get(axum::http::header::CONTENT_DISPOSITION)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(
        disposition.starts_with("attachment"),
        "markup must download, never render inline — got {disposition}"
    );
}

#[test]
fn write_items_zip_packs_files() {
    let dir = tempfile::tempdir().unwrap();
    let a = dir.path().join("a.jpg");
    let b = dir.path().join("b.png");
    std::fs::write(&a, b"aaa").unwrap();
    std::fs::write(&b, b"bbbb").unwrap();
    let zip_path = dir.path().join("out.zip");
    let file = std::fs::File::create(&zip_path).unwrap();
    let n =
        crate::photos::write_items_zip(&[("d1/a.jpg".into(), a), ("d1/b.png".into(), b)], file, 10)
            .unwrap();
    assert_eq!(n, 2);
    assert!(zip_path.metadata().unwrap().len() > 20);
}

#[tokio::test]
async fn member_album_id_without_home_is_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let conn = db::open(&dir.path().join("luna.db")).unwrap();
    let mount = dir.path().join("photos-vol");
    std::fs::create_dir_all(&mount).unwrap();
    let png = image::RgbaImage::from_pixel(4, 4, image::Rgba([9, 9, 9, 255]));
    png.save(mount.join("secret.png")).unwrap();
    let prefix = luna_core::marker::pick_prefix(&mount).unwrap();
    crate::drives::drive_db::create(
        &mount,
        &luna_core::marker::Marker::new("d-photos", "Family Photos"),
        &prefix,
    )
    .unwrap();
    crate::photos::scan_drive("d-photos", &mount).unwrap();
    let album = crate::photos::create_album(&conn, "d-photos", "owner", "Private").unwrap();
    crate::photos::add_album_items(
        &conn,
        &album.id,
        &[("d-photos".into(), "secret.png".into())],
    )
    .unwrap();
    db::upsert_drive(
        &conn,
        "d-photos",
        "Family Photos",
        "as_is",
        "ext4",
        "sdz",
        mount.to_str().unwrap(),
    )
    .unwrap();
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = AppState::new(conn, drive_manager, dir.path());
    let auth = state.auth.clone();
    // First account is always Admin; Member must be the second user.
    let _admin = auth
        .register("Admin", "Admin", "hunter22hunter1", "admin")
        .unwrap();
    let member = auth
        .register("Member", "Member", "hunter22hunter1", "user")
        .unwrap();
    assert_eq!(member.role, "user");
    let token = auth.issue_device_token(&member).unwrap();
    let router = axum::Router::new()
        .merge(super::router())
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::auth::guard,
        ))
        .with_state(state);

    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/v1/photos?album_id={}", album.id))
                .header("Authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        response.status(),
        StatusCode::BAD_REQUEST,
        "album_id alone must not open the full library"
    );

    let response = router
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/api/v1/photos?album_id={}&album_home=d-photos",
                    album.id
                ))
                .header("Authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        response.status(),
        StatusCode::FORBIDDEN,
        "non-members must not view albums they were not invited to"
    );
}

/// An admin + an album-contributor member, one mounted drive with a real
/// file tree, one album owned by the admin. Returns everything a test
/// needs to drive the album items endpoints.
struct AlbumFixture {
    _dir: tempfile::TempDir,
    state: AppState,
    router: axum::Router,
    admin_token: String,
    member_token: String,
    admin_id: String,
    member_id: String,
    album: photos::Album,
    mount: PathBuf,
}

async fn album_fixture() -> AlbumFixture {
    let dir = tempfile::tempdir().unwrap();
    let conn = db::open(&dir.path().join("luna.db")).unwrap();
    let mount = dir.path().join("photos-vol");
    std::fs::create_dir_all(&mount).unwrap();
    // Real media bytes — item acceptance sniffs content, not names.
    let img = image::RgbImage::from_pixel(4, 4, image::Rgb([3, 6, 9]));
    img.save(mount.join("pic.jpg")).unwrap();
    std::fs::write(
        mount.join("clip.mp4"),
        b"\x00\x00\x00\x18ftypisom\x00\x00\x00\x00",
    )
    .unwrap();
    std::fs::write(mount.join("evil.html"), b"<script>alert(1)</script>").unwrap();
    crate::drives::drive_db::create(
        &mount,
        &luna_core::marker::Marker::new("d-photos", "Family Photos"),
        &luna_core::marker::pick_prefix(&mount).unwrap(),
    )
    .unwrap();
    db::upsert_drive(
        &conn,
        "d-photos",
        "Family Photos",
        "as_is",
        "ext4",
        "sdz",
        mount.to_str().unwrap(),
    )
    .unwrap();
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = AppState::new(conn, drive_manager, dir.path());
    let auth = state.auth.clone();
    let admin = auth
        .register("Admin", "Admin", "hunter22hunter1", "admin")
        .unwrap();
    let member = auth
        .register("Member", "Member", "hunter22hunter1", "user")
        .unwrap();
    let album = {
        let db = state.db.lock().unwrap();
        photos::create_album(&db, "d-photos", &admin.id, "Trip").unwrap()
    };
    {
        let conn = state.db.lock().unwrap();
        // Contributor on the album…
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "m-album".into(),
                subject_kind: crate::access::KIND_ALBUM.into(),
                drive_id: "d-photos".into(),
                path: String::new(),
                album_id: album.id.clone(),
                user_id: member.id.clone(),
                caps: crate::access::CAP_VIEW | crate::access::CAP_UPLOAD,
                created_by: admin.id.clone(),
            },
        )
        .unwrap();
        // …and a whole-drive view+share grant so the file paths resolve
        // and republishing into albums is permitted for them.
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "m-drive".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "d-photos".into(),
                path: String::new(),
                album_id: String::new(),
                user_id: member.id.clone(),
                caps: crate::access::CAP_VIEW | crate::access::CAP_SHARE,
                created_by: admin.id.clone(),
            },
        )
        .unwrap();
    }
    let router = axum::Router::new()
        .merge(super::router())
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::auth::guard,
        ))
        .with_state(state.clone());
    AlbumFixture {
        _dir: dir,
        state,
        router,
        admin_token: auth.issue_device_token(&admin).unwrap(),
        member_token: auth.issue_device_token(&member).unwrap(),
        admin_id: admin.id.clone(),
        member_id: member.id.clone(),
        album,
        mount,
    }
}

fn json_req(method: &str, uri: &str, token: &str, body: &str) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(uri)
        .header("Authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

async fn call(router: &axum::Router, req: Request<Body>) -> axum::response::Response {
    router.clone().oneshot(req).await.unwrap()
}

async fn call_json(router: &axum::Router, req: Request<Body>) -> (StatusCode, Value) {
    let res = call(router, req).await;
    let status = res.status();
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn add_items_rejects_non_media() {
    let f = album_fixture().await;
    let base = format!("/api/v1/photos/albums/d-photos/{}/items", f.album.id);
    // A contributor cannot drop an HTML file into the album — inline
    // preview of it would be stored XSS on this origin.
    let (status, _) = call_json(
        &f.router,
        json_req(
            "POST",
            &base,
            &f.member_token,
            r#"{"items":[{"drive_id":"d-photos","path":"evil.html"}]}"#,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Mixed batches keep the media and report the rest skipped.
    let (status, v) = call_json(
        &f.router,
        json_req(
            "POST",
            &base,
            &f.member_token,
            r#"{"items":[
                {"drive_id":"d-photos","path":"pic.jpg"},
                {"drive_id":"d-photos","path":"clip.mp4"},
                {"drive_id":"d-photos","path":"evil.html"}
            ]}"#,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(v["added"], 2);
    assert_eq!(v["skipped_not_media"], 1);
    let refs = photos::list_album_item_refs(&f.state.db.lock().unwrap(), &f.album.id).unwrap();
    assert_eq!(refs.len(), 2);
    assert!(refs.iter().all(|(_, p)| p != "evil.html"));
}

#[tokio::test]
async fn add_items_rejects_fake_media_and_needs_share() {
    let f = album_fixture().await;
    // HTML bytes wearing a photo's name — extension checks alone would
    // publish it to every album viewer.
    std::fs::write(f.mount.join("party.jpg"), b"<html><body>x</body></html>").unwrap();
    let base = format!("/api/v1/photos/albums/d-photos/{}/items", f.album.id);
    let (status, v) = call_json(
        &f.router,
        json_req(
            "POST",
            &base,
            &f.member_token,
            r#"{"items":[{"drive_id":"d-photos","path":"party.jpg"}]}"#,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let _ = v;

    // A view-only contributor can see the file but must not republish
    // it into a shared album — adding is a sharing act.
    let auth = f.state.auth.clone();
    let viewer = auth
        .register("Viewer", "Viewer", "hunter22hunter1", "user")
        .unwrap();
    let viewer_token = auth.issue_device_token(&viewer).unwrap();
    {
        let conn = f.state.db.lock().unwrap();
        let admin = crate::db::list_users(&conn).unwrap()[0].id.clone();
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "v-album".into(),
                subject_kind: crate::access::KIND_ALBUM.into(),
                drive_id: "d-photos".into(),
                path: String::new(),
                album_id: f.album.id.clone(),
                user_id: viewer.id.clone(),
                caps: crate::access::CAP_VIEW | crate::access::CAP_UPLOAD,
                created_by: admin.clone(),
            },
        )
        .unwrap();
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "v-drive".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "d-photos".into(),
                path: String::new(),
                album_id: String::new(),
                user_id: viewer.id.clone(),
                caps: crate::access::CAP_VIEW, // view only — no share
                created_by: admin,
            },
        )
        .unwrap();
    }
    let (status, _) = call_json(
        &f.router,
        json_req(
            "POST",
            &base,
            &viewer_token,
            r#"{"items":[{"drive_id":"d-photos","path":"pic.jpg"}]}"#,
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "a view-only member must not republish photos into the album"
    );
    assert!(
        photos::list_album_item_refs(&f.state.db.lock().unwrap(), &f.album.id)
            .unwrap()
            .is_empty()
    );

    // Grant share and the same request succeeds.
    {
        let conn = f.state.db.lock().unwrap();
        let admin = crate::db::list_users(&conn).unwrap()[0].id.clone();
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "v-drive-share".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "d-photos".into(),
                path: String::new(),
                album_id: String::new(),
                user_id: viewer.id.clone(),
                caps: crate::access::CAP_VIEW | crate::access::CAP_SHARE,
                created_by: admin,
            },
        )
        .unwrap();
    }
    let (status, v) = call_json(
        &f.router,
        json_req(
            "POST",
            &base,
            &viewer_token,
            r#"{"items":[{"drive_id":"d-photos","path":"pic.jpg"}]}"#,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(v["added"], 1);
}

#[tokio::test]
async fn status_hides_global_count_from_members() {
    let f = album_fixture().await;
    let uri = "/api/v1/photos/status";
    let (_, v) = call_json(&f.router, json_req("GET", uri, &f.admin_token, "")).await;
    assert!(
        v["found_count"].is_number(),
        "admins keep the full-index count"
    );
    let (_, v) = call_json(&f.router, json_req("GET", uri, &f.member_token, "")).await;
    assert!(
        v["found_count"].is_null(),
        "members must not learn the global photo count"
    );
    assert!(
        v["search_reading"].is_boolean(),
        "members still learn whether search is catching up"
    );
    assert!(
        v["photos_unread"].is_null() && v["files_unread"].is_null(),
        "members must not learn how many files are waiting"
    );
}

#[tokio::test]
async fn member_view_gets_opaque_cover_url_and_item_ids() {
    let f = album_fixture().await;
    photos::add_album_items(
        &f.state.db.lock().unwrap(),
        &f.album.id,
        &[("d-photos".into(), "pic.jpg".into())],
    )
    .unwrap();
    photos::update_album(
        &f.state.db.lock().unwrap(),
        &f.album.id,
        None,
        Some(("d-photos".into(), "pic.jpg".into())),
    )
    .unwrap();

    // Member-facing album JSON carries an album-scoped cover URL — no
    // drive path inside it.
    let (status, v) = call_json(
        &f.router,
        json_req(
            "GET",
            &format!("/api/v1/photos/albums/d-photos/{}", f.album.id),
            &f.member_token,
            "",
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let cover = v["cover_thumb"].as_str().unwrap_or("");
    assert_eq!(
        cover,
        format!("/api/v1/photos/albums/d-photos/{}/cover", f.album.id)
    );
    assert!(!cover.contains("pic.jpg"));

    // The cover route serves the thumbnail through that opaque URL.
    let res = call(&f.router, json_req("GET", cover, &f.member_token, "")).await;
    assert_eq!(res.status(), StatusCode::OK);
    let ctype = res
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert_eq!(ctype, "image/jpeg");

    // Admin full view still shows the real coordinates.
    let (status, v) = call_json(
        &f.router,
        json_req(
            "GET",
            &format!("/api/v1/photos/albums/d-photos/{}", f.album.id),
            &f.admin_token,
            "",
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(v["cover_path"], "pic.jpg");

    // Item listing carries an opaque id + display name per item, and
    // rows that could never serve are dropped.
    let (status, v) = call_json(
        &f.router,
        json_req(
            "GET",
            &format!("/api/v1/photos/albums/d-photos/{}/items", f.album.id),
            &f.member_token,
            "",
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let items = v.as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["name"], "pic.jpg");
    assert!(items[0]["id"].as_str().unwrap().len() > 20);
}

#[tokio::test]
async fn album_cover_cannot_name_another_owners_private_photo() {
    let f = album_fixture().await;
    // A private folder owned by the admin, with a real photo inside.
    std::fs::create_dir(f.mount.join("Vault")).unwrap();
    let img = image::RgbImage::from_pixel(4, 4, image::Rgb([4, 5, 6]));
    img.save(f.mount.join("Vault/secret.jpg")).unwrap();
    crate::private::privatize(&f.mount, "Vault", &f.admin_id).unwrap();

    // An album the member owns. Managing an album is not a right to name any
    // path as its cover: the cover is served to every album viewer.
    let mine = photos::create_album(
        &f.state.db.lock().unwrap(),
        "d-photos",
        &f.member_id,
        "Mine",
    )
    .unwrap();
    let uri = format!("/api/v1/photos/albums/d-photos/{}", mine.id);
    let (status, _) = call_json(
        &f.router,
        json_req(
            "PATCH",
            &uri,
            &f.member_token,
            r#"{"cover_drive_id":"d-photos","cover_path":"Vault/secret.jpg"}"#,
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "another person's private photo is not a cover the member may set"
    );
    let stored = photos::get_album(&f.state.db.lock().unwrap(), "d-photos", &mine.id)
        .unwrap()
        .unwrap();
    assert_eq!(stored.cover_path, "", "a refused cover must not be stored");

    // A photo the member can see still works.
    let (status, _) = call_json(
        &f.router,
        json_req(
            "PATCH",
            &uri,
            &f.member_token,
            r#"{"cover_drive_id":"d-photos","cover_path":"pic.jpg"}"#,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn cover_route_404s_once_the_caller_loses_the_photo() {
    let f = album_fixture().await;
    std::fs::create_dir(f.mount.join("Shared")).unwrap();
    let img = image::RgbImage::from_pixel(4, 4, image::Rgb([7, 8, 9]));
    img.save(f.mount.join("Shared/cover.jpg")).unwrap();
    let auth = f.state.auth.clone();
    let viewer = auth
        .register("Viewer", "Viewer", "hunter22hunter1", "user")
        .unwrap();
    let viewer_token = auth.issue_device_token(&viewer).unwrap();
    {
        let conn = f.state.db.lock().unwrap();
        // The viewer can see the folder the cover lives in…
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "v-shared".into(),
                subject_kind: crate::access::KIND_PATH.into(),
                drive_id: "d-photos".into(),
                path: "Shared".into(),
                album_id: String::new(),
                user_id: viewer.id.clone(),
                caps: crate::access::CAP_VIEW,
                created_by: f.admin_id.clone(),
            },
        )
        .unwrap();
        // …and the album, whose cover is a photo that is not one of its items.
        db::insert_access_member(
            &conn,
            &db::AccessMemberRow {
                id: "v-album".into(),
                subject_kind: crate::access::KIND_ALBUM.into(),
                drive_id: "d-photos".into(),
                path: String::new(),
                album_id: f.album.id.clone(),
                user_id: viewer.id.clone(),
                caps: crate::access::CAP_VIEW,
                created_by: f.admin_id.clone(),
            },
        )
        .unwrap();
    }
    photos::update_album(
        &f.state.db.lock().unwrap(),
        &f.album.id,
        None,
        Some(("d-photos".into(), "Shared/cover.jpg".into())),
    )
    .unwrap();
    let uri = format!("/api/v1/photos/albums/d-photos/{}/cover", f.album.id);
    let res = call(&f.router, json_req("GET", &uri, &viewer_token, "")).await;
    assert_eq!(res.status(), StatusCode::OK);

    // The folder grant is revoked. The album stays visible; its cover is a
    // photo this person may no longer see, so it falls back to no cover —
    // a 404, not an error.
    {
        let conn = f.state.db.lock().unwrap();
        db::delete_access_member(&conn, "v-shared").unwrap();
    }
    let res = call(&f.router, json_req("GET", &uri, &viewer_token, "")).await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn cover_route_never_serves_a_private_photo_to_album_viewers() {
    let f = album_fixture().await;
    // A cover saved before the set-time check existed, naming another
    // person's private picture.
    std::fs::create_dir(f.mount.join("Vault")).unwrap();
    let img = image::RgbImage::from_pixel(4, 4, image::Rgb([10, 11, 12]));
    img.save(f.mount.join("Vault/secret.jpg")).unwrap();
    crate::private::privatize(&f.mount, "Vault", &f.admin_id).unwrap();
    photos::update_album(
        &f.state.db.lock().unwrap(),
        &f.album.id,
        None,
        Some(("d-photos".into(), "Vault/secret.jpg".into())),
    )
    .unwrap();

    // The member holds a whole-drive view grant and album membership; the
    // private wall still denies the path, so the cover route must not serve
    // it (and must not turn that denial into a server error).
    let uri = format!("/api/v1/photos/albums/d-photos/{}/cover", f.album.id);
    let res = call(&f.router, json_req("GET", &uri, &f.member_token, "")).await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn list_items_drops_symlinked_rows() {
    let f = album_fixture().await;
    // Row pointing through a symlink — could never serve, so it must
    // not be advertised to album members either.
    std::os::unix::fs::symlink("/etc/passwd", f.mount.join("escape.jpg")).unwrap();
    photos::add_album_items(
        &f.state.db.lock().unwrap(),
        &f.album.id,
        &[
            ("d-photos".into(), "pic.jpg".into()),
            ("d-photos".into(), "escape.jpg".into()),
        ],
    )
    .unwrap();
    let (status, v) = call_json(
        &f.router,
        json_req(
            "GET",
            &format!("/api/v1/photos/albums/d-photos/{}/items", f.album.id),
            &f.member_token,
            "",
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let items = v.as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["path"], "pic.jpg");
}

#[tokio::test]
async fn remove_item_needs_a_manager() {
    let f = album_fixture().await;
    photos::add_album_items(
        &f.state.db.lock().unwrap(),
        &f.album.id,
        &[("d-photos".into(), "pic.jpg".into())],
    )
    .unwrap();
    let base = format!("/api/v1/photos/albums/d-photos/{}/items", f.album.id);

    // A contributor (CAP_UPLOAD) must not remove anyone's items.
    let (status, _) = call_json(
        &f.router,
        json_req(
            "DELETE",
            &base,
            &f.member_token,
            r#"{"drive_id":"d-photos","path":"pic.jpg"}"#,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        photos::list_album_item_refs(&f.state.db.lock().unwrap(), &f.album.id)
            .unwrap()
            .len(),
        1
    );

    // The owner (an Admin here) can remove it.
    let (status, _) = call_json(
        &f.router,
        json_req(
            "DELETE",
            &base,
            &f.admin_token,
            r#"{"drive_id":"d-photos","path":"pic.jpg"}"#,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        photos::list_album_item_refs(&f.state.db.lock().unwrap(), &f.album.id)
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn album_json_hides_layout_from_non_managers() {
    let f = album_fixture().await;
    // Give the album the internals a viewer must never see.
    photos::allocate_contrib_dir(
        &f.mount,
        &f.state.db.lock().unwrap(),
        &f.album.id,
        &f.album.name,
    )
    .unwrap();
    photos::update_album(
        &f.state.db.lock().unwrap(),
        &f.album.id,
        None,
        Some(("d-photos".into(), "pic.jpg".into())),
    )
    .unwrap();
    let album_uri = format!("/api/v1/photos/albums/d-photos/{}", f.album.id);

    let (status, v) = call_json(&f.router, json_req("GET", &album_uri, &f.member_token, "")).await;
    assert_eq!(status, StatusCode::OK);
    for leaked in [
        "contrib_path",
        "cover_path",
        "cover_drive_id",
        "owner_user_id",
    ] {
        assert!(
            v.get(leaked).is_none(),
            "member view must not leak {leaked}: {v}"
        );
    }
    for kept in ["id", "home_drive_id", "name", "cover_thumb", "item_count"] {
        assert!(v.get(kept).is_some(), "member view needs {kept}: {v}");
    }

    // list_albums applies the same projection.
    let (status, v) = call_json(
        &f.router,
        json_req("GET", "/api/v1/photos/albums", &f.member_token, ""),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let list = v.as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert!(list[0].get("contrib_path").is_none());
    assert!(list[0].get("owner_user_id").is_none());

    // The owner still gets the full row.
    let (status, v) = call_json(&f.router, json_req("GET", &album_uri, &f.admin_token, "")).await;
    assert_eq!(status, StatusCode::OK);
    assert!(v["owner_user_id"].is_string());
    assert!(v["contrib_path"].is_string());
    assert_eq!(v["cover_path"], "pic.jpg");
}

#[tokio::test]
async fn deleting_a_photo_removes_its_cached_previews() {
    let dir = tempfile::tempdir().unwrap();
    let conn = db::open(&dir.path().join("luna.db")).unwrap();
    let mount = dir.path().join("photos-vol");
    std::fs::create_dir_all(&mount).unwrap();
    let img = image::RgbImage::from_pixel(8, 8, image::Rgb([20, 30, 40]));
    img.save(mount.join("pic.jpg")).unwrap();
    crate::drives::drive_db::create(
        &mount,
        &luna_core::marker::Marker::new("d-photos", "Family Photos"),
        &luna_core::marker::pick_prefix(&mount).unwrap(),
    )
    .unwrap();
    db::upsert_drive(
        &conn,
        "d-photos",
        "Family Photos",
        "as_is",
        "ext4",
        "sdz",
        mount.to_str().unwrap(),
    )
    .unwrap();
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = AppState::new(conn, drive_manager, dir.path());
    let auth = state.auth.clone();
    let admin = auth
        .register("Admin", "Admin", "hunter22hunter1", "admin")
        .unwrap();
    let token = auth.issue_device_token(&admin).unwrap();
    let router = axum::Router::new()
        .merge(crate::api::router())
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::auth::guard,
        ))
        .with_state(state.clone());

    let thumb_uri = "/api/v1/photos/thumb?drive_id=d-photos&path=pic.jpg";
    let res = call(&router, json_req("GET", thumb_uri, &token, "")).await;
    assert_eq!(res.status(), StatusCode::OK);
    let big = photos::thumb_path(&mount, "d-photos", "pic.jpg").unwrap();
    // Pretend the grid-sized variant was built too (a background build).
    let small = photos::small_thumb_path(&big).unwrap();
    std::fs::write(&small, b"webp").unwrap();
    assert!(big.exists() && small.exists());

    let (status, _) = call_json(
        &router,
        json_req(
            "DELETE",
            "/api/v1/drives/d-photos/files?path=pic.jpg",
            &token,
            "",
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!big.exists(), "the preview must go with the photo");
    assert!(!small.exists(), "the grid-sized preview too");

    let res = call(&router, json_req("GET", thumb_uri, &token, "")).await;
    assert_eq!(
        res.status(),
        StatusCode::NOT_FOUND,
        "a deleted photo's old preview URL must not keep serving the picture"
    );
}

#[tokio::test]
async fn a_missing_thumbnail_is_built_on_demand_and_recorded() {
    let dir = tempfile::tempdir().unwrap();
    let conn = db::open(&dir.path().join("luna.db")).unwrap();
    let mount = dir.path().join("photos-vol");
    std::fs::create_dir_all(&mount).unwrap();
    let img = image::RgbImage::from_pixel(64, 48, image::Rgb([20, 30, 40]));
    img.save(mount.join("pic.jpg")).unwrap();
    crate::drives::drive_db::create(
        &mount,
        &luna_core::marker::Marker::new("d-photos", "Family Photos"),
        &luna_core::marker::pick_prefix(&mount).unwrap(),
    )
    .unwrap();
    db::upsert_drive(
        &conn,
        "d-photos",
        "Family Photos",
        "as_is",
        "ext4",
        "sdz",
        mount.to_str().unwrap(),
    )
    .unwrap();
    crate::photos::scan_drive("d-photos", &mount).unwrap();
    let big = photos::thumb_path(&mount, "d-photos", "pic.jpg").unwrap();
    assert!(!big.exists(), "the scan leaves no thumbnail on disk");
    let has_thumb = |m: &std::path::Path| -> i64 {
        photos::open_drive_db(m)
            .unwrap()
            .query_row(
                "SELECT has_thumb FROM photos WHERE path = 'pic.jpg'",
                [],
                |r| r.get(0),
            )
            .unwrap()
    };
    assert_eq!(has_thumb(&mount), photos::THUMB_NONE);

    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = AppState::new(conn, drive_manager, dir.path());
    let auth = state.auth.clone();
    let admin = auth
        .register("Admin", "Admin", "hunter22hunter1", "admin")
        .unwrap();
    let token = auth.issue_device_token(&admin).unwrap();
    let router = axum::Router::new()
        .merge(super::router())
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::auth::guard,
        ))
        .with_state(state);

    let uri = "/api/v1/photos/thumb?drive_id=d-photos&path=pic.jpg";
    let (a, b) = tokio::join!(
        call(&router, json_req("GET", uri, &token, "")),
        call(&router, json_req("GET", uri, &token, "")),
    );
    for res in [a, b] {
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers().get(axum::http::header::CONTENT_TYPE).unwrap(),
            "image/jpeg"
        );
        let bytes = axum::body::to_bytes(res.into_body(), 4 << 20)
            .await
            .unwrap();
        assert!(bytes.starts_with(&[0xFF, 0xD8]), "a JPEG thumbnail");
    }
    assert!(big.exists());
    assert_eq!(
        image::image_dimensions(&big).unwrap(),
        (64, 48),
        "both concurrent requests yield one valid thumbnail"
    );
    assert_eq!(has_thumb(&mount), photos::THUMB_FULL);
}

#[tokio::test]
async fn opening_the_full_photo_upgrades_a_preview_thumbnail() {
    let dir = tempfile::tempdir().unwrap();
    let conn = db::open(&dir.path().join("luna.db")).unwrap();
    let mount = dir.path().join("photos-vol");
    std::fs::create_dir_all(&mount).unwrap();
    let img = image::RgbImage::from_pixel(1200, 800, image::Rgb([20, 30, 40]));
    img.save(mount.join("pic.png")).unwrap();
    crate::drives::drive_db::create(
        &mount,
        &luna_core::marker::Marker::new("d-photos", "Family Photos"),
        &luna_core::marker::pick_prefix(&mount).unwrap(),
    )
    .unwrap();
    db::upsert_drive(
        &conn,
        "d-photos",
        "Family Photos",
        "as_is",
        "ext4",
        "sdz",
        mount.to_str().unwrap(),
    )
    .unwrap();
    crate::photos::scan_drive("d-photos", &mount).unwrap();
    // A cached preview smaller than the 640 px box, as an earlier scan left.
    let big = photos::thumb_path(&mount, "d-photos", "pic.png").unwrap();
    image::RgbImage::from_pixel(150, 100, image::Rgb([20, 30, 40]))
        .save(&big)
        .unwrap();
    photos::record_thumb(&mount, "pic.png", 1200, 800, photos::THUMB_PREVIEW).unwrap();

    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = AppState::new(conn, drive_manager, dir.path());
    let auth = state.auth.clone();
    let admin = auth
        .register("Admin", "Admin", "hunter22hunter1", "admin")
        .unwrap();
    let token = auth.issue_device_token(&admin).unwrap();
    let router = axum::Router::new()
        .merge(super::router())
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::auth::guard,
        ))
        .with_state(state);

    let res = call(
        &router,
        json_req(
            "GET",
            "/api/v1/photos/preview?drive_id=d-photos&path=pic.png",
            &token,
            "",
        ),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        image::image_dimensions(&big).unwrap(),
        (640, 427),
        "opening the full photo upgrades the preview to full quality"
    );
    let has_thumb: i64 = photos::open_drive_db(&mount)
        .unwrap()
        .query_row(
            "SELECT has_thumb FROM photos WHERE path = 'pic.png'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(has_thumb, photos::THUMB_FULL);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_thumb_serves_dont_stall_workers() {
    // Mirrors the production runtime (2 workers): 16 concurrent
    // cold-thumb serves must all finish. The file reads run on the
    // blocking pool, never on the async workers.
    let dir = tempfile::tempdir().unwrap();
    let conn = db::open(&dir.path().join("luna.db")).unwrap();
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = std::sync::Arc::new(AppState::new(conn, drive_manager, dir.path()));
    let thumb_path = dir.path().join("thumb.jpg");
    let body = vec![0xFFu8; 256 * 1024];
    std::fs::write(&thumb_path, &body).unwrap();

    let futs: Vec<_> = (0..16)
        .map(|_| {
            let state = state.clone();
            let path = thumb_path.clone();
            let headers = axum::http::HeaderMap::new();
            tokio::spawn(async move {
                super::serve_thumb_file(&state, "d1", "a.jpg", path, &headers).await
            })
        })
        .collect();
    // Smoke test, not a stall detector: local tempfile reads finish
    // microseconds after a worker is parked, so this passes even if the
    // read runs inline. `slow_thumb_read_does_not_stall_workers` is the
    // test that actually fails on a parked worker.
    let resps = tokio::time::timeout(std::time::Duration::from_secs(30), async {
        let mut out = Vec::new();
        for f in futs {
            out.push(f.await.unwrap());
        }
        out
    })
    .await
    .expect("16 concurrent thumb serves must finish with 2 workers");
    for r in &resps {
        assert_eq!(r.as_ref().unwrap().status(), StatusCode::OK);
    }
    // Served bytes match the file; the cache holds the shared copy.
    let cached = state.ram_cache.get_thumb("d1", "a.jpg").unwrap();
    assert_eq!(&cached.bytes[..], &body[..]);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn slow_thumb_read_does_not_stall_workers() {
    // A FIFO read only returns when the writer closes, so this is the one
    // honest way to hold a read open. Two concurrent serves park both
    // async workers if the read runs inline, and a heartbeat task then
    // never gets a worker. The writer is an OS thread; the blocking pool
    // — not the async runtime — is what waits.
    let dir = tempfile::tempdir().unwrap();
    let conn = db::open(&dir.path().join("luna.db")).unwrap();
    let drive_manager = std::sync::Arc::new(DriveManager::new(shared_mock(), dir.path()));
    let state = std::sync::Arc::new(AppState::new(conn, drive_manager, dir.path()));
    let fifo = dir.path().join("thumb.fifo");
    let c_path = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
    assert_eq!(
        unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) },
        0,
        "mkfifo failed"
    );
    let fifo_for_writer = fifo.clone();
    // The writer holds both reads open until the test releases it, so a parked
    // worker cannot hide behind a timer: the data only arrives on the signal.
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let watchdog = std::thread::spawn(move || {
        let mut writer = std::fs::OpenOptions::new()
            .write(true)
            .open(&fifo_for_writer)
            .expect("open fifo for writing");
        release_rx.recv().unwrap();
        std::io::Write::write_all(&mut writer, b"thumb").unwrap();
    });

    let (serves_tx, mut serves_rx) = tokio::sync::mpsc::channel(2);
    for _ in 0..2 {
        let (state, path) = (state.clone(), fifo.clone());
        let serves_tx = serves_tx.clone();
        tokio::spawn(async move {
            let headers = axum::http::HeaderMap::new();
            let result = super::serve_thumb_file(&state, "d1", "a.jpg", path, &headers)
                .await
                .map(|r| r.status())
                .map_err(|e| e.0);
            serves_tx.send(result).await.unwrap();
        });
    }
    drop(serves_tx);

    // `sleep` reaching its timer is the heartbeat: on a parked runtime no
    // worker runs it, and the 3s timeout fails the test. (A fixed 400ms wait plus
    // an is_finished() check used to sit here; it also failed on a merely busy
    // machine, which is not what this test is about.)
    let heartbeat = tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    });
    tokio::time::timeout(std::time::Duration::from_secs(3), heartbeat)
        .await
        .expect("async workers were parked on the slow read")
        .unwrap();

    // The async runtime stayed free while both reads were parked; let the data through.
    release_tx.send(()).unwrap();
    for _ in 0..2 {
        let status = tokio::time::timeout(std::time::Duration::from_secs(5), serves_rx.recv())
            .await
            .expect("parked reads must finish once the writer closes")
            .expect("serve task must report a status");
        assert_eq!(status, Ok(StatusCode::OK));
    }
    watchdog.join().unwrap();
}

#[tokio::test]
async fn timeline_search_reports_reason_snippet_and_quick_split() {
    let f = album_fixture().await;
    {
        let conn = photos::open_drive_db(&f.mount).unwrap();
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind)
             VALUES ('pic.jpg', 'pic.jpg', 5, 1, 1700000000, 'image')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO index_entries (drive_id, parent, name, kind, size, modified, hidden)
             VALUES ('d-photos', '', 'pic.jpg', 'file', 5, 1, 0)",
            [],
        )
        .unwrap();
        let pending = crate::files::content::store::Pending {
            parent: String::new(),
            name: "pic.jpg".into(),
            size: 5,
            modified: 1,
        };
        crate::files::content::store::record(
            &conn,
            "d-photos",
            &pending,
            crate::files::content::store::State::Text,
            "",
            Some("Grocer total 12.50"),
        )
        .unwrap();
    }

    // Quick pass checks names/metadata/filters only.
    let (status, quick) = call_json(
        &f.router,
        json_req("GET", "/api/v1/photos?q=grocer&quick=1", &f.admin_token, ""),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(quick["search"]["quick"], true);
    assert_eq!(quick["search"]["ranked"], true);
    assert!(quick["items"].as_array().unwrap().is_empty());

    // Full pass adds the words read from the photo, with a short snippet.
    let (status, full) = call_json(
        &f.router,
        json_req("GET", "/api/v1/photos?q=grocer", &f.admin_token, ""),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let items = full["items"].as_array().unwrap();
    assert_eq!(items.len(), 1, "{full}");
    assert_eq!(items[0]["match"], "content");
    let snippet = items[0]["snippet"].as_array().unwrap();
    let text: String = snippet
        .iter()
        .filter_map(|part| part["text"].as_str())
        .collect();
    assert!(text.contains("Grocer"), "{text}");
    // A pure date/place/filter query stays in timeline order.
    let (status, filtered) = call_json(
        &f.router,
        json_req("GET", "/api/v1/photos?q=no%20location", &f.admin_token, ""),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(filtered["search"]["ranked"], false);
    assert_eq!(filtered["items"][0]["match"], "filter");

    // Someone with no access to the drive never sees the match or snippet.
    let outsider = f
        .state
        .auth
        .register("Out", "Out", "hunter22hunter1", "user")
        .unwrap();
    let out_token = f.state.auth.issue_device_token(&outsider).unwrap();
    let (status, hidden) = call_json(
        &f.router,
        json_req("GET", "/api/v1/photos?q=grocer", &out_token, ""),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(hidden["items"].as_array().unwrap().is_empty(), "{hidden}");
}
